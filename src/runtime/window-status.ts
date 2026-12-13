import type { UsageData } from '../types/state.js'
// @env node
import type { ProcessIdentity } from './process-identity.js'
import type { BindingReason } from './session-binding.js'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { HUD_VERSION } from '../version.js'
import { readProcessTable } from './process-identity.js'
import { runtimeFiles, runtimeFingerprint } from './runtime-integrity.js'

const REPORT_REFRESH_MS = 5_000

export interface WindowStatus {
  renderer: ProcessIdentity
  timestamp: number
  fingerprint: string | null
  hudVersion: string
  backend: 'tmux' | 'cmux' | 'terminal'
  binding: BindingReason
  sessionId: string | null
  usage: {
    visible: boolean
    source: UsageData['source'] | 'external-snapshot' | null
    observedAt: string | null
    refreshFailed: boolean
    hiddenReason: string | null
    windows: Array<{ label: string, percent: number | null, windowMinutes: number | null, resetAt: string | null }>
  }
}

function reportPath(bindingPath: string): string {
  return `${bindingPath}.renderer.json`
}

export function readWindowStatus(bindingPath: string): WindowStatus | null {
  const file = reportPath(bindingPath)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 16 * 1024 || (process.getuid && stat.uid !== process.getuid()))
      return null
    const report = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WindowStatus>
    return report.renderer && Number.isInteger(report.renderer.pid) && typeof report.renderer.birth === 'string'
      && typeof report.timestamp === 'number' && typeof report.hudVersion === 'string' && report.usage
      ? report as WindowStatus
      : null
  }
  catch {
    return null
  }
}

export function watchWindowStatus(bindingPath: string, backend: WindowStatus['backend']) {
  const renderer = readProcessTable([process.pid])?.get(process.pid)
  let fingerprint: string | null = null
  try {
    fingerprint = runtimeFingerprint(runtimeFiles(path.dirname(process.argv[1] ?? '')))
  }
  catch { /* A source checkout may not have installed bundle files. */ }
  const file = reportPath(bindingPath)
  let last: string | null = null
  let lastAt = 0
  return {
    publish(frame: Pick<WindowStatus, 'binding' | 'sessionId' | 'usage'>, now = Date.now()) {
      if (!renderer)
        return
      const content = JSON.stringify(frame)
      if (content === last && now - lastAt < REPORT_REFRESH_MS)
        return
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
      try {
        fs.writeFileSync(temporary, JSON.stringify({
          ...frame,
          renderer: { pid: renderer.pid, birth: renderer.birth },
          fingerprint,
          timestamp: now,
          hudVersion: HUD_VERSION,
          backend,
        }), { mode: 0o600, flag: 'wx' })
        fs.renameSync(temporary, file)
        last = content
        lastAt = now
      }
      catch { /* A stopped launcher can remove the state directory. */ }
      finally {
        try {
          fs.rmSync(temporary, { force: true })
        }
        catch { /* The state directory may be unavailable. */ }
      }
    },
    dispose() {
      const current = readWindowStatus(bindingPath)
      if (current?.renderer.pid === renderer?.pid && current?.renderer.birth === renderer?.birth) {
        try {
          fs.rmSync(file, { force: true })
        }
        catch { /* Exit remains available if the state directory is read-only. */ }
      }
    },
  }
}

export function summarizeWindowUsage(usage: UsageData | null, hiddenReason: string | null): WindowStatus['usage'] {
  return {
    visible: Boolean(usage && !hiddenReason),
    source: !hiddenReason && usage ? usage.source ?? 'external-snapshot' : null,
    observedAt: usage?.observedAt?.toISOString() ?? null,
    refreshFailed: Boolean(usage?.refreshFailed),
    hiddenReason,
    windows: hiddenReason
      ? []
      : [usage?.primary, usage?.secondary, usage?.individual].flatMap(window => window
          ? [{
              label: window.label,
              percent: window.percent,
              windowMinutes: window.windowMinutes ?? null,
              resetAt: window.resetAt?.toISOString() ?? null,
            }]
          : []),
  }
}

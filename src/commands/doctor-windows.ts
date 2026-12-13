import type { HudConfig } from '../types/config.js'
// @env node
import type { ManagedInstallInspection } from './install.js'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { inspectAccountUsage, selectAccountUsage } from '../codex/account-usage.js'
import { resolveUsageData } from '../codex/external-usage.js'
import { readLatestLoggedRateLimits } from '../codex/log-rate-limits.js'
import { RolloutParser } from '../codex/rollout-parser.js'
import { resolveSessionEndpoint } from '../codex/session-endpoint.js'
import { resolveUsageAccess } from '../collectors/session-metadata.js'
import { getHudStateDirectory } from '../config/paths.js'
import { identifyLegacyRendererVersion, inspectTmuxWindows } from '../runtime/managed-windows.js'
import { isSameProcess, processDescendsFrom } from '../runtime/process-identity.js'
import { BINDING_FILE_PATTERN, createLiveBindingResolver, normalizedPath, readSessionBinding } from '../runtime/session-binding.js'
import { readWindowStatus, summarizeWindowUsage } from '../runtime/window-status.js'
import { HUD_VERSION } from '../version.js'

function legacyUsage(rolloutPath: string | null, problem: string, config: HudConfig) {
  if (!config.display.showUsage)
    return summarizeWindowUsage(null, 'display-disabled')
  if (!rolloutPath)
    return summarizeWindowUsage(null, problem)
  const parser = new RolloutParser({ captureConversationBodies: false, maxInitialHistoryBytes: 8 * 1024 * 1024 })
  parser.setFile(rolloutPath)
  const rollout = parser.parse()
  const endpoint = rollout.session ? resolveSessionEndpoint(rollout.session.id) : null
  const trust = resolveUsageAccess(endpoint?.url ?? null, rollout.session)
  const logged = trust.trusted && trust.effectiveEndpoint
    ? readLatestLoggedRateLimits(process.env, Date.now(), trust.effectiveEndpoint)?.usage ?? null
    : null
  const account = trust.accountEndpoint ? inspectAccountUsage(trust.accountEndpoint) : null
  const usage = resolveUsageData(selectAccountUsage(rollout.usage, logged, account, trust), {
    ...config.display,
    externalUsageWritePath: '',
  })
  return summarizeWindowUsage(usage, usage ? null : account?.failed ? 'account-refresh-failed' : trust.trusted || trust.accountEndpoint ? 'no-fresh-usage-observation' : trust.reason)
}

export function diagnoseWindows(install: ManagedInstallInspection, config: HudConfig, cwd: string) {
  const inspection = inspectTmuxWindows()
  const currentSocket = process.env.TMUX?.match(/^(.*),\d+,\d+$/)?.[1] ?? null
  const currentPane = process.env.TMUX_PANE
  const windows = inspection.windows.map((window) => {
    const binding = createLiveBindingResolver(window.bindingPath, window.cwd)({ recover: window.recovery, table: inspection.table })
    const reported = readWindowStatus(window.bindingPath)
    const frame = reported && isSameProcess(reported.renderer, window.renderer ?? undefined) ? reported : null
    const version = frame?.hudVersion ?? identifyLegacyRendererVersion(window)
    const installTime = fs.statSync(path.join(install.runtimeDirectory, 'render-cli.mjs'), { throwIfNoEntry: false })?.mtimeMs
    const managedRuntime = normalizedPath(window.args[3]!) === normalizedPath(path.join(install.runtimeDirectory, 'render-cli.mjs'))
    const oldProcess = window.renderer && installTime && window.renderer.startedAt + 1000 < installTime
    const runtimeStatus = !window.renderer
      ? 'renderer-not-confirmed'
      : frame?.fingerprint && install.fingerprint
        ? frame.fingerprint === install.fingerprint ? 'current' : 'different-runtime'
        : version && version !== HUD_VERSION
          ? 'version-mismatch'
          : managedRuntime && oldProcess ? 'started-before-runtime' : 'runtime-build-unverified'
    const current = currentSocket === window.socket && (currentPane === window.pane.id
      || Boolean(binding.binding?.owner && inspection.table
        && [...inspection.table.values()].some(owner => owner.pid === binding.binding!.owner!.pid
          && processDescendsFrom(inspection.table!, process.pid, owner.pid))))
    const sessionId = binding.binding?.thread?.id ?? null
    const frameCurrent = frame && Date.now() - frame.timestamp <= 30_000 && frame.sessionId === (binding.rolloutPath ? sessionId : null) && frame.binding === binding.reason
    return {
      backend: 'tmux',
      socket: window.socket,
      pane: window.pane.id,
      rendererPid: window.renderer?.pid ?? null,
      codexPid: binding.process?.pid ?? null,
      bindingPath: window.bindingPath,
      cwd: window.cwd,
      current,
      binding: binding.reason,
      bindingSource: binding.binding?.thread?.source ?? null,
      sessionId,
      rolloutPath: binding.rolloutPath,
      hudVersion: version,
      rendererFingerprint: frame?.fingerprint ?? null,
      runtimeStatus,
      rendererObservedAt: frame ? new Date(frame.timestamp).toISOString() : null,
      usageSource: frameCurrent ? 'renderer-frame' : window.renderer ? 'current-session-estimate' : 'unverified',
      usage: frameCurrent
        ? frame.usage
        : window.renderer
          ? legacyUsage(binding.rolloutPath, binding.reason, config)
          : summarizeWindowUsage(null, 'renderer-not-confirmed'),
    }
  })
  // A cmux or terminal renderer can report its own verified process even
  // when the doctor command was launched outside that desktop workspace.
  const directory = path.join(getHudStateDirectory(), 'bindings')
  let names: string[] = []
  try {
    names = fs.readdirSync(directory)
  }
  catch { /* A machine with no HUD launches has no bindings directory. */ }
  for (const name of names.filter(name => BINDING_FILE_PATTERN.test(name))) {
    const bindingPath = path.join(directory, name)
    const reported = readWindowStatus(bindingPath)
    const binding = readSessionBinding(bindingPath)
    if (!reported || reported.backend === 'tmux' || !binding?.cwd || !inspection.table
      || !isSameProcess(reported.renderer, inspection.table.get(reported.renderer.pid))) {
      continue
    }
    const live = createLiveBindingResolver(bindingPath, binding.cwd)({ table: inspection.table })
    const current = Boolean(binding.owner && processDescendsFrom(inspection.table, process.pid, binding.owner.pid))
    const sessionId = live.binding?.thread?.id ?? null
    const frameCurrent = Date.now() - reported.timestamp <= 30_000 && reported.sessionId === (live.rolloutPath ? sessionId : null) && reported.binding === live.reason
    windows.push({
      backend: reported.backend,
      socket: null,
      pane: reported.backend === 'cmux' ? 'cmux' : 'terminal',
      rendererPid: reported.renderer.pid,
      codexPid: live.process?.pid ?? null,
      bindingPath,
      cwd: binding.cwd,
      current,
      binding: live.reason,
      bindingSource: live.binding?.thread?.source ?? null,
      sessionId,
      rolloutPath: live.rolloutPath,
      hudVersion: reported.hudVersion,
      rendererFingerprint: reported.fingerprint,
      runtimeStatus: reported.fingerprint && install.fingerprint
        ? reported.fingerprint === install.fingerprint ? 'current' : 'different-runtime'
        : 'runtime-build-unverified',
      rendererObservedAt: new Date(reported.timestamp).toISOString(),
      usageSource: frameCurrent ? 'renderer-frame' : 'current-session-estimate',
      usage: frameCurrent ? reported.usage : legacyUsage(live.rolloutPath, live.reason, config),
    })
  }
  const current = windows.filter(window => window.current)
  const matches = windows.filter(window => normalizedPath(window.cwd) === normalizedPath(cwd))
  const threadId = process.env.CODEX_THREAD_ID
  const exact = threadId
    ? matches.filter(window => window.sessionId === threadId && window.codexPid
      && (window.binding === 'bound' || window.binding === 'rollout-missing'))
    : []
  const selected = threadId
    ? exact.length === 1 ? exact[0] : null
    : current.length === 1 ? current[0] : !currentSocket && matches.length === 1 ? matches[0] : null
  if (threadId)
    windows.forEach((window) => { window.current = window === selected })
  return {
    windows,
    selected: selected ?? null,
    suppressProjectPreview: Boolean(threadId || currentSocket || matches.length),
    inactiveSockets: inspection.deadSockets.filter(socket => path.dirname(socket) === path.join(getHudStateDirectory(), 'tmux')).length,
  }
}

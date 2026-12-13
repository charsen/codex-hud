// @env node
import type { LiveProcess } from './process-identity.js'
import type { SessionBinding } from './session-binding.js'
import type { TmuxRunner } from './tmux.js'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { readSessionCandidate } from '../codex/session-finder.js'
import { getCodexHome, getHudStateDirectory, getLegacyStateDirectory } from '../config/paths.js'
import { processAbsent, processDescendsFrom, readProcessTable } from './process-identity.js'
import { shellCommand } from './process.js'
import { BINDING_FILE_PATTERN, isRootInProject, normalizedPath, readSessionBinding, verifiedBindingProcess } from './session-binding.js'
import { createTmuxRunner } from './tmux.js'

const SOCKET_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{3}\.sock$/
const STALE_AGE_MS = 5 * 60_000
const PANE_FORMAT = '#{pane_id}\t#{window_id}\t#{pid}\t#{pane_pid}\t#{pane_dead}\t#{pane_start_command}'

interface Pane {
  id: string
  window: string
  serverPid: number
  pid: number
  dead: boolean
  command: string
}

export interface ManagedTmuxWindow {
  socket: string | null
  pane: Pane
  renderer: LiveProcess | null
  bindingPath: string
  cwd: string
  args: string[]
  recovery: SessionBinding | null
  launcherPid: number | null
}

interface TmuxInspection {
  windows: ManagedTmuxWindow[]
  deadSockets: string[]
  table: ReadonlyMap<number, LiveProcess> | null
}

function namedFiles(directory: string, pattern: RegExp): string[] {
  try {
    return fs.readdirSync(directory).filter(name => pattern.test(name)).map(name => path.join(directory, name))
  }
  catch {
    return []
  }
}

function ownedStat(file: string) {
  try {
    const stat = fs.lstatSync(file)
    return !process.getuid || stat.uid === process.getuid() ? stat : null
  }
  catch {
    return null
  }
}

function sameFile(file: string, before: fs.Stats): boolean {
  const after = ownedStat(file)
  return after?.dev === before.dev && after.ino === before.ino && after.mtimeMs === before.mtimeMs
}

function processId(value: string | undefined): number {
  return value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0
}

function parsePane(row: string): Pane | null {
  const [id, window, server, pane, dead, command, ...extra] = row.split('\t')
  const serverPid = processId(server)
  const pid = processId(pane)
  if (!id || !/^%\d+$/.test(id) || !window || !/^@\d+$/.test(window) || !serverPid || !pid
    || (dead !== '0' && dead !== '1') || !command || extra.length) {
    return null
  }
  return { id, window, serverPid, pid, dead: dead === '1', command }
}

// tmux quotes single-string shell commands for display. Decode only its
// outer display quoting, then accept exactly the shellQuote grammar we emit.
function rendererArgs(raw: string): string[] | null {
  if (raw.startsWith('"') && raw.endsWith('"'))
    raw = raw.slice(1, -1).replace(/\\([\\"$\x60])/g, '$1')
  if (raw.startsWith('exec '))
    raw = raw.slice(5)
  const argumentsPattern = /'[^']*'(?:"'"'[^']*')*/gy
  const args: string[] = []
  let offset = 0
  while (offset < raw.length) {
    argumentsPattern.lastIndex = offset
    const match = argumentsPattern.exec(raw)
    if (!match)
      return null
    args.push(match[0].slice(1, -1).replaceAll(`'"'"'`, '\''))
    offset = argumentsPattern.lastIndex
    if (offset < raw.length && raw[offset++] !== ' ')
      return null
  }
  return args
}

function managedRenderPath(file: string, env: NodeJS.ProcessEnv): boolean {
  const absolute = path.resolve(file)
  const managed = [getHudStateDirectory(env), getLegacyStateDirectory(env)]
    .some(directory => absolute === path.join(directory, 'runtime', 'render-cli.mjs'))
  const cache = path.join(getCodexHome(env), 'plugins', 'cache')
  const relative = path.relative(cache, absolute)
  return path.isAbsolute(file) && (managed || (!relative.startsWith('..')
    && /(?:^|\/)codex-hud\/[^/]+\/runtime\/render-cli\.mjs$/.test(relative)))
}

function parseRenderer(command: string, env: NodeJS.ProcessEnv) {
  const args = rendererArgs(command)
  if (!args || !path.isAbsolute(args[0] ?? '') || !/^node(?:js)?$/.test(path.basename(args[0]!))
    || args[1] !== '--max-old-space-size=64' || args[2] !== '--max-semi-space-size=2'
    || !args[3] || !managedRenderPath(args[3], env)) {
    return null
  }
  const options = new Map<string, string>()
  for (let index = 4; index < args.length; index++) {
    const option = args[index]!
    if (options.has(option))
      return null
    if (option === '--allow-modified-session') {
      options.set(option, '')
      continue
    }
    const value = args[++index]
    if (!['--cwd', '--session-binding', '--launched-after', '--max-height'].includes(option) || !value)
      return null
    options.set(option, value)
  }
  const bindingPath = options.get('--session-binding')
  const cwd = options.get('--cwd')
  const launched = options.get('--launched-after')
  const maxHeight = options.get('--max-height')
  if (!cwd || !path.isAbsolute(cwd) || /[\r\n\t]/.test(cwd) || !bindingPath
    || ![getHudStateDirectory(env), getLegacyStateDirectory(env)].some(directory => path.dirname(bindingPath) === path.join(directory, 'bindings'))
    || !BINDING_FILE_PATTERN.test(path.basename(bindingPath)) || !launched || !Number.isFinite(Date.parse(launched))
    || !maxHeight || !/^\d{1,2}$/.test(maxHeight)) {
    return null
  }
  return { args, bindingPath, cwd }
}

function codexLauncherArgs(command: string, cwd: string, bindingPath: string, env: NodeJS.ProcessEnv): string[] | null {
  const marker = ` --cwd ${cwd} --session-binding ${bindingPath}`
  const index = command.indexOf(marker)
  if (index < 0)
    return null
  const prefix = command.slice(0, index)
  const launcher = /^\/[^\n]*?\/node(?:js)? (\/[^\n]*\/cli\.mjs) __run-codex(?: --tmux-session codex-hud-[\w-]+)?$/.exec(prefix)
  if (!launcher || !managedRenderPath(path.join(path.dirname(launcher[1]!), 'render-cli.mjs'), env))
    return null
  const tail = command.slice(index + marker.length)
  const argumentsMatch = /^(?: --wait-for-client)? --(?: |$)(.*)$/.exec(tail)
  return argumentsMatch ? argumentsMatch[1]!.split(/ +/).filter(Boolean) : null
}

function pairedLauncher(
  renderer: NonNullable<ReturnType<typeof parseRenderer>>,
  siblingPanes: Pane[],
  table: ReadonlyMap<number, LiveProcess>,
  env: NodeJS.ProcessEnv,
) {
  const owners = [...table.values()].flatMap((process) => {
    const args = codexLauncherArgs(process.command, renderer.cwd, renderer.bindingPath, env)
    return args && siblingPanes.some(pane => !pane.dead && processDescendsFrom(table, process.pid, pane.pid)) ? [{ process, args }] : []
  })
  return owners.length === 1 ? owners[0]! : null
}

function recoveryFromPane(
  renderer: NonNullable<ReturnType<typeof parseRenderer>>,
  launcher: NonNullable<ReturnType<typeof pairedLauncher>>,
  table: ReadonlyMap<number, LiveProcess>,
): SessionBinding | null {
  const { cwd, bindingPath } = renderer
  const previous = readSessionBinding(bindingPath)
  if (previous?.owner)
    return null
  const { process: owner, args: argsForCodex } = launcher
  // A legacy PID is useful only when the exact launcher owns it. For a lost
  // binding accept the one direct Codex child of that same launcher.
  const children = [...table.values()].filter(child => child.parentPid === owner.pid
    && /(?:^|[/ ])codex(?:\.js)?(?: |$)/.test(child.command))
  if (children.length !== 1 || (previous?.codexPid && children[0]!.pid !== previous.codexPid))
    return null
  const child = children[0]!
  const resume = argsForCodex[0] === 'resume'
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(argsForCodex[1] ?? '')
    ? argsForCodex[1]!.toLowerCase()
    : null
  const previousRollout = previous?.rolloutPath ? readSessionCandidate(previous.rolloutPath) : null
  const legacyId = previousRollout && isRootInProject(previousRollout, cwd)
    ? previousRollout.sessionId
    : previous?.rolloutPath?.match(/-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1]
  return {
    cwd: normalizedPath(cwd),
    codexPid: child.pid,
    owner: { pid: owner.pid, birth: owner.birth },
    codex: { pid: child.pid, birth: child.birth },
    rolloutPath: previous?.rolloutPath ?? null,
    thread: resume
      ? { id: resume, source: 'resume', confirmedAt: child.startedAt }
      : legacyId ? { id: legacyId, source: 'legacy', confirmedAt: child.startedAt } : undefined,
  }
}

function sockets(env: NodeJS.ProcessEnv): Array<string | null> {
  const directory = path.join(getHudStateDirectory(env), 'tmux')
  const current = env.TMUX?.match(/^(.*),\d+,\d+$/)?.[1]
  const discovered = namedFiles(directory, SOCKET_FILE_PATTERN).filter(candidate => ownedStat(candidate)?.isSocket())
  return [...new Set([...discovered, ...(current && path.isAbsolute(current) ? [current] : []), null])]
}

function listPanes(runner: TmuxRunner, socket: string | null) {
  const result = runner.run(['list-panes', '-a', '-F', PANE_FORMAT])
  const panes = result.status === 0
    ? result.stdout.split('\n').flatMap((line) => {
        const pane = parsePane(line)
        return pane ? [pane] : []
      })
    : []
  const refused = result.status === 1 && !result.error && socket !== null
    && (result.stderr.trimEnd() === `no server running on ${socket}`
      || result.stderr.trimEnd() === `error connecting to ${socket} (Connection refused)`)
  return { panes, refused }
}

export function inspectTmuxWindows(
  env = process.env,
  table: ReadonlyMap<number, LiveProcess> | null = readProcessTable(),
  targets = sockets(env),
): TmuxInspection {
  const windows: ManagedTmuxWindow[] = []
  const deadSockets: string[] = []
  const seenPanes = new Set<string>()
  for (const socket of targets) {
    const { panes, refused } = listPanes(createTmuxRunner(env, socket), socket)
    if (socket && refused)
      deadSockets.push(socket)
    for (const pane of panes) {
      const key = `${pane.serverPid}:${pane.id}`
      const renderer = parseRenderer(pane.command, env)
      if (!renderer || seenPanes.has(key))
        continue
      seenPanes.add(key)
      const siblings = panes.filter(candidate => candidate.id !== pane.id && candidate.window === pane.window)
      const launcher = table ? pairedLauncher(renderer, siblings, table, env) : null
      const recovery = launcher && table ? recoveryFromPane(renderer, launcher, table) : null
      const running = table && !pane.dead
        ? [...table.values()].filter(candidate => (
            processDescendsFrom(table, candidate.pid, pane.pid)
            && candidate.command.startsWith(`${renderer.args.slice(0, 4).join(' ')} --cwd ${renderer.cwd} `)
            && candidate.command.includes(` --session-binding ${renderer.bindingPath} `)
          ))
        : []
      windows.push({ ...renderer, pane, socket, renderer: running.length === 1 ? running[0]! : null, recovery, launcherPid: launcher?.process.pid ?? null })
    }
  }
  return { windows, deadSockets, table }
}

export function canRefreshTmuxWindow(window: ManagedTmuxWindow, table: TmuxInspection['table']): boolean {
  const binding = window.recovery ?? readSessionBinding(window.bindingPath)
  return Boolean(window.renderer && binding?.owner && window.launcherPid === binding.owner.pid
    && verifiedBindingProcess(binding, table).live)
}

export function refreshTmuxWindows(inspection: TmuxInspection, runtimeDirectory: string, env = process.env) {
  let refreshed = 0
  let skipped = 0
  for (const window of inspection.windows) {
    const runner = createTmuxRunner(env, window.socket)
    const checked = inspectTmuxWindows(env, readProcessTable(), [window.socket])
    const current = checked.windows.find(candidate => candidate.pane.id === window.pane.id
      && candidate.pane.serverPid === window.pane.serverPid && candidate.bindingPath === window.bindingPath)
    if (!current || !canRefreshTmuxWindow(current, checked.table)) {
      skipped++
      continue
    }
    // Check both server and pane process inside tmux before replacing a pane.
    // IDs are only unique for the lifetime of their own server.
    const target = current.pane.id
    const guard = `#{&&:#{==:#{pid},${current.pane.serverPid}},#{==:#{pane_pid},${current.pane.pid}}}`
    const args = [...current.args]
    args[0] = process.execPath
    args[3] = path.join(runtimeDirectory, 'render-cli.mjs')
    const command = shellCommand(args[0]!, args.slice(1))
    const respawn = shellCommand('respawn-pane', ['-k', '-t', target, '-c', current.cwd, command])
    const result = runner.run(['if-shell', '-F', '-t', target, guard, respawn, ''])
    const after = runner.run(['display-message', '-p', '-t', target, PANE_FORMAT])
    const pane = after.status === 0 ? parsePane(after.stdout.trimEnd()) : null
    if (result.status === 0 && pane && pane.serverPid === current.pane.serverPid && pane.pid !== current.pane.pid && !pane.dead)
      refreshed++
    else
      skipped++
  }
  return { refreshed, skipped }
}

export function reclaimHudState(inspection: TmuxInspection, env = process.env, now = Date.now()) {
  let bindings = 0
  let sockets = 0
  const directory = getHudStateDirectory(env)
  for (const file of namedFiles(path.join(directory, 'bindings'), BINDING_FILE_PATTERN)) {
    const stat = ownedStat(file)
    if (!stat?.isFile() || now - stat.mtimeMs < STALE_AGE_MS || inspection.windows.some(window => window.bindingPath === file))
      continue
    const binding = readSessionBinding(file)
    if (!binding?.codexPid)
      continue
    const table = readProcessTable([binding.codexPid, ...(binding.owner ? [binding.owner.pid] : [])])
    const live = table?.get(binding.codexPid)
    const status = verifiedBindingProcess(binding, table).reason
    const stale = binding.codex && binding.owner
      ? status === 'process-exited' || status === 'process-replaced'
      : processAbsent(binding.codexPid) || (live && live.startedAt > stat.mtimeMs)
    if (stale && sameFile(file, stat)) {
      try {
        fs.unlinkSync(file)
        bindings++
      }
      catch { /* File changed during maintenance. */ }
    }
  }
  for (const file of inspection.deadSockets) {
    if (path.dirname(file) !== path.join(directory, 'tmux') || !SOCKET_FILE_PATTERN.test(path.basename(file)))
      continue
    const stat = ownedStat(file)
    if (!stat?.isSocket() || now - stat.mtimeMs < STALE_AGE_MS)
      continue
    if (listPanes(createTmuxRunner(env, file), file).refused && sameFile(file, stat)) {
      try {
        fs.unlinkSync(file)
        sockets++
      }
      catch { /* Socket changed during maintenance. */ }
    }
  }
  return { bindings, sockets }
}

export function identifyLegacyRendererVersion(window: ManagedTmuxWindow, env = process.env): string | null {
  if (!window.renderer)
    return null
  const result = createTmuxRunner(env, window.socket).run(['capture-pane', '-p', '-t', window.pane.id])
  const versions = result.status === 0
    ? [...new Set([...result.stdout.matchAll(/(?:^| {2,})HUD v(\d+\.\d+\.\d+(?:[-+][\w.]+)?)(?=\s|$)/gm)].map(match => match[1]!))]
    : []
  return versions.length === 1 ? versions[0]! : null
}

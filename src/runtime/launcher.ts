import type { TmuxLaunchResult } from './tmux.js'
// @env node
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { constants } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { readSessionCandidate } from '../codex/session-finder.js'
import { getCodexHome } from '../config/paths.js'
import {
  closeCmuxHud,
  cmuxAvailable,
  createCmuxRunner,
  isCmuxEnvironment,
  launchCmuxHud,
} from './cmux.js'
import { codexControlSocketState, codexExitMessage, recordHudLaunchFailure } from './diagnostics.js'
import { readProcessTable } from './process-identity.js'
import { findExecutable } from './process.js'
import {
  acquireSessionDiscoveryLock,
  createSessionBindingPath,
  findLateRootSession,
  findRootSessionById,
  LATE_DISCOVERY_GRACE_MS,
  normalizedPath,
  readSessionBinding,
  sessionClaimGuard,
  snapshotRootSessions,
  updateSessionBinding,
  waitForNewRootSession,
  writeSessionBinding,
} from './session-binding.js'
import {
  createPrivateTmuxSocketPath,
  createTmuxRunner,
  launchInsideTmux,
  launchNewTmuxSession,

} from './tmux.js'

const CODEX_OPTIONS_WITH_VALUES = new Set([
  '-C',
  '-a',
  '-c',
  '-i',
  '-m',
  '-p',
  '--add-dir',
  '--ask-for-approval',
  '--cd',
  '--config',
  '--disable',
  '--enable',
  '--env',
  '--image',
  '--local-provider',
  '--model',
  '--profile',
  '--remote',
  '--remote-auth-token-env',
  '--sandbox',
])

// Commands that open the interactive TUI and can share the app-server daemon.
// Other top-level commands either refuse --no-daemon or do not use the HUD.
const INTERACTIVE_DAEMON_COMMANDS = new Set(['fork', 'resume'])
const CODEX_TOP_LEVEL_COMMANDS = new Set([
  'agents',
  'app',
  'app-server',
  'apply',
  'archive',
  'cloud',
  'completion',
  'debug',
  'delete',
  'doctor',
  'exec',
  'exec-server',
  'features',
  'fork',
  'help',
  'login',
  'logout',
  'mcp',
  'migrate-nfs-db',
  'migrate-rollouts',
  'plugin',
  'queue',
  'remote-control',
  'resume',
  'review',
  'sandbox',
  'unarchive',
  'update',
])

function removeFile(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true })
  }
  catch {
    // The parent path may have become unavailable during fallback cleanup.
  }
}

function resumeCommandIndex(args: string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--') {
      return -1
    }
    if (CODEX_OPTIONS_WITH_VALUES.has(argument)) {
      index += 1
      continue
    }
    if (!argument.startsWith('-')) {
      return argument === 'resume' ? index : -1
    }
  }
  return -1
}

export function isResumeInvocation(args: string[]): boolean {
  return resumeCommandIndex(args) >= 0
}

function supportsNoDaemonFallback(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--') {
      return true
    }
    if (
      argument === '--cloud'
      || argument === '--no-daemon'
      || argument === '--remote'
      || argument.startsWith('--remote=')
      || argument === '--remote-auth-token-env'
      || argument.startsWith('--remote-auth-token-env=')
    ) {
      return false
    }
    if (CODEX_OPTIONS_WITH_VALUES.has(argument)) {
      index += 1
      continue
    }
    if (argument.startsWith('-')) {
      continue
    }
    return !CODEX_TOP_LEVEL_COMMANDS.has(argument) || INTERACTIVE_DAEMON_COMMANDS.has(argument)
  }
  return true
}

export function codexLaunchArgs(args: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (codexControlSocketState(env) !== 'dangling' || !supportsNoDaemonFallback(args)) {
    return args
  }
  return ['--no-daemon', ...args]
}

export function explicitResumeSessionId(args: string[]): string | null {
  const commandIndex = resumeCommandIndex(args)
  if (commandIndex < 0) {
    return null
  }
  for (let index = commandIndex + 1; index < args.length; index += 1) {
    const argument = args[index]
    if (CODEX_OPTIONS_WITH_VALUES.has(argument)) {
      index += 1
      continue
    }
    if (argument === '--') {
      const value = args[index + 1] ?? ''
      return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null
    }
    if (!argument.startsWith('-')) {
      return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(argument) ? argument.toLowerCase() : null
    }
  }
  return null
}

export interface LaunchOptions {
  cwd: string
  codexArgs: string[]
  height: number
  detached: boolean
  noHud: boolean
  backend?: HudBackendPreference
  env?: NodeJS.ProcessEnv
}

export type HudBackendPreference = 'auto' | 'cmux' | 'tmux' | 'none'
export type HudBackend = Exclude<HudBackendPreference, 'auto'>

export interface LaunchResult extends TmuxLaunchResult {
  backend: HudBackend
  cmuxSurfaceId?: string | null
}

const TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
type TerminationSignal = typeof TERMINATION_SIGNALS[number]

interface TerminationSignalTarget {
  pid: number
  once: (signal: TerminationSignal, listener: () => void) => unknown
  off: (signal: TerminationSignal, listener: () => void) => unknown
  kill: (pid: number, signal: TerminationSignal) => boolean
}

export function installTerminationCleanup(
  cleanup: () => void,
  target: TerminationSignalTarget = process,
): () => void {
  let active = true
  const handlers = new Map<TerminationSignal, () => void>()
  const dispose = (): void => {
    if (!active) {
      return
    }
    active = false
    for (const [signal, handler] of handlers) {
      target.off(signal, handler)
    }
  }
  for (const signal of TERMINATION_SIGNALS) {
    const handler = (): void => {
      if (!active) {
        return
      }
      try {
        cleanup()
      }
      finally {
        dispose()
        target.kill(target.pid, signal)
      }
    }
    handlers.set(signal, handler)
    target.once(signal, handler)
  }
  return dispose
}

export function runtimePaths(): { cliPath: string, renderCliPath: string } {
  const modulePath = fileURLToPath(import.meta.url)
  const cliPath = modulePath.endsWith('.ts')
    ? path.resolve('dist/cli.mjs')
    : path.join(path.dirname(modulePath), 'cli.mjs')
  return {
    cliPath,
    renderCliPath: path.join(path.dirname(cliPath), 'render-cli.mjs'),
  }
}

export async function launchCodex(options: LaunchOptions): Promise<LaunchResult> {
  const env = options.env ?? process.env
  const backend = options.backend ?? 'auto'
  const codexArgs = codexLaunchArgs(options.codexArgs, env)
  if (codexArgs !== options.codexArgs) {
    process.stderr.write('Codex HUD: the Codex app-server control socket is stale; starting this session with --no-daemon. Existing sessions are left untouched.\n')
  }
  const codex = findExecutable('codex', env)
  if (!codex) {
    throw new Error('Codex executable not found. Install @openai/codex or set CODEX_HUD_CODEX_BIN.')
  }
  const runDirect = (): LaunchResult => {
    const result = spawnSync(codex, codexArgs, { cwd: options.cwd, env, stdio: 'inherit' })
    return {
      backend: 'none',
      sessionName: null,
      hudPaneId: null,
      socketPath: null,
      exitCode: result.status ?? 1,
    }
  }
  if (options.noHud || backend === 'none') {
    return runDirect()
  }
  const paths = runtimePaths()
  const launchedAfter = new Date()
  const bindingPath = createSessionBindingPath(options.cwd, env)
  const allowModifiedSession = isResumeInvocation(codexArgs)

  if (!env.TMUX && !options.detached && (backend === 'auto' || backend === 'cmux') && isCmuxEnvironment(env)) {
    const cmux = findExecutable('cmux', env)
    if (!cmux) {
      process.stderr.write('Codex HUD: cmux is unavailable; starting Codex without the HUD.\n')
      return runDirect()
    }
    const runner = createCmuxRunner(cmux, env)
    if (!cmuxAvailable(runner)) {
      process.stderr.write('Codex HUD: cmux control socket is unavailable; starting Codex without the HUD.\n')
      return runDirect()
    }
    let hud
    try {
      hud = launchCmuxHud({
        cwd: options.cwd,
        renderCliPath: paths.renderCliPath,
        launchedAfter,
        bindingPath,
        maximumHeight: options.height,
        allowModifiedSession,
        env,
      }, runner)
    }
    catch (error) {
      removeFile(bindingPath)
      const message = error instanceof Error ? error.message : String(error)
      recordHudLaunchFailure({ cwd: options.cwd, backend: 'cmux', error: message }, env)
      process.stderr.write(`Codex HUD: cmux HUD startup failed (${message}); starting Codex without the HUD.\n`)
      return runDirect()
    }
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) {
        return
      }
      cleaned = true
      closeCmuxHud(hud, runner)
      removeFile(bindingPath)
    }
    const disposeTerminationCleanup = installTerminationCleanup(cleanup)
    try {
      const exitCode = await runCodexChild(
        codexArgs,
        null,
        false,
        options.cwd,
        bindingPath,
        env,
      )
      return {
        backend: 'cmux',
        sessionName: null,
        hudPaneId: null,
        socketPath: null,
        cmuxSurfaceId: hud.surfaceId,
        exitCode,
      }
    }
    finally {
      disposeTerminationCleanup()
      cleanup()
    }
  }

  if (backend === 'cmux') {
    process.stderr.write('Codex HUD: cmux backend requires an interactive cmux surface; starting Codex without the HUD.\n')
    return runDirect()
  }

  const tmux = findExecutable('tmux', env)
  if (!tmux) {
    process.stderr.write('Codex HUD: tmux is unavailable; starting Codex without the HUD.\n')
    return runDirect()
  }
  let socketPath: string | null = null
  try {
    socketPath = env.TMUX ? null : createPrivateTmuxSocketPath(env)
    const tmuxOptions = {
      cwd: options.cwd,
      cliPath: paths.cliPath,
      renderCliPath: paths.renderCliPath,
      codexArgs,
      height: options.height,
      detached: options.detached,
      launchedAfter,
      bindingPath,
      allowModifiedSession,
      socketPath,
      env,
    }
    const runner = createTmuxRunner(env, socketPath)
    if (env.TMUX) {
      const hud = launchInsideTmux(tmuxOptions, runner)
      const result = spawnSync(process.execPath, [
        paths.cliPath,
        '__run-codex',
        '--cwd',
        options.cwd,
        '--session-binding',
        bindingPath,
        '--',
        ...codexArgs,
      ], { cwd: options.cwd, env, stdio: 'inherit' })
      if (hud.hudPaneId) {
        runner.run(['kill-pane', '-t', hud.hudPaneId])
      }
      removeFile(bindingPath)
      return { ...hud, backend: 'tmux', exitCode: result.status ?? 1 }
    }
    const launched = launchNewTmuxSession(tmuxOptions, runner)
    const code = launched.codexExitCode
    if (code !== undefined && code > 0 && code < 128) {
      const error = codexExitMessage(code, env)
      recordHudLaunchFailure({ cwd: options.cwd, backend: 'codex', error }, env)
      process.stderr.write(`Codex HUD: ${error}\n`)
    }
    if (code !== undefined)
      removeFile(bindingPath)
    return { ...launched, backend: 'tmux' }
  }
  catch (error) {
    removeFile(bindingPath)
    if (socketPath) {
      removeFile(socketPath)
    }
    const message = error instanceof Error ? error.message : String(error)
    recordHudLaunchFailure({ cwd: options.cwd, backend: env.TMUX ? 'tmux-existing' : 'tmux', error: message }, env)
    process.stderr.write(`Codex HUD: HUD startup failed (${message}); starting Codex directly.\n`)
    return runDirect()
  }
}

export async function runCodexChild(
  args: string[],
  sessionName: string | null,
  waitForClient = false,
  cwd = process.cwd(),
  bindingPath: string | null = null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const codex = findExecutable('codex', env)
  if (!codex) {
    return 127
  }
  if (waitForClient && sessionName && env.TMUX) {
    waitForTmuxClient(sessionName)
  }
  const codexHome = getCodexHome(env)
  const resume = isResumeInvocation(args)
  const requestedSessionId = bindingPath ? explicitResumeSessionId(args) : null
  // The shared server sometimes owns the thread. A dedicated new launch can
  // claim one unique root from its guarded startup window, once only.
  const release = bindingPath && !resume ? await acquireSessionDiscoveryLock(cwd, env) : null
  const snapshot = release ? snapshotRootSessions(cwd, codexHome) : null
  const startedAt = Date.now()
  const child = spawn(codex, args, { cwd, stdio: 'inherit', env })
  const controller = new AbortController()
  const exitCodePromise = new Promise<number>((resolve) => {
    const finish = (code: number) => {
      controller.abort()
      resolve(code)
    }
    child.once('error', () => finish(1))
    child.once('exit', (code, signal) => finish(code ?? (signal ? 128 + constants.signals[signal] : 1)))
  })
  if (bindingPath && child.pid) {
    const table = readProcessTable([process.pid, child.pid])
    const owner = table?.get(process.pid)
    const processIdentity = table?.get(child.pid)
    // Publish the launch even before Codex creates a rollout. Only an
    // explicit resume can authoritatively name a root at this point.
    if (owner && processIdentity && processIdentity.parentPid === owner.pid) {
      const requested = requestedSessionId ? findRootSessionById(cwd, requestedSessionId, codexHome) : null
      try {
        writeSessionBinding(bindingPath, {
          cwd: normalizedPath(cwd),
          owner: { pid: owner.pid, birth: owner.birth },
          codex: { pid: processIdentity.pid, birth: processIdentity.birth },
          codexPid: processIdentity.pid,
          resume,
          rolloutPath: requested?.path ?? null,
          thread: requestedSessionId ? { id: requestedSessionId, source: 'resume', confirmedAt: startedAt } : undefined,
        })
      }
      catch {
        // A HUD state write must leave the Codex process running.
      }
    }
  }
  if (bindingPath && release && snapshot) {
    const canClaim = sessionClaimGuard(cwd, bindingPath, env)
    const accept = (rolloutPath: string) => {
      const binding = readSessionBinding(bindingPath)
      const root = readSessionCandidate(rolloutPath)
      if (!binding?.owner || binding.thread || !root || !canClaim(rolloutPath))
        return false
      return updateSessionBinding(bindingPath, binding, {
        ...binding,
        rolloutPath,
        thread: { id: root.sessionId, source: 'launch', confirmedAt: Date.now() },
      })
    }
    const startWindow = { after: startedAt, before: startedAt + 10_000 }
    try {
      const early = await waitForNewRootSession(cwd, snapshot, codexHome, 10_000, controller.signal, false, startWindow, canClaim)
      if (early && !controller.signal.aborted)
        accept(early)
    }
    finally {
      release()
    }
    while (!controller.signal.aborted && !readSessionBinding(bindingPath)?.thread && canClaim()) {
      const early = await waitForNewRootSession(cwd, snapshot, codexHome, 1_000, controller.signal, false, startWindow, canClaim)
      if (controller.signal.aborted)
        break
      if (early && accept(early))
        break
      if (Date.now() >= startWindow.before + LATE_DISCOVERY_GRACE_MS) {
        const late = findLateRootSession(cwd, snapshot, codexHome, { ...startWindow, before: startWindow.before + LATE_DISCOVERY_GRACE_MS })
        if (late && accept(late.path))
          break
      }
    }
  }
  const exitCode = await exitCodePromise
  if (bindingPath) {
    removeFile(bindingPath)
  }
  // The foreground launcher needs the tmux pane's exit status before teardown.
  if (sessionName && env.TMUX && !waitForClient) {
    if (exitCode > 0 && exitCode < 128) {
      recordHudLaunchFailure({ cwd, backend: 'codex', error: codexExitMessage(exitCode, env) }, env)
    }
    const cleanup = spawn('tmux', ['kill-session', '-t', sessionName], {
      detached: true,
      stdio: 'ignore',
    })
    cleanup.unref()
  }
  return exitCode
}

type TmuxClientProbe = (sessionName: string) => number

function defaultClientProbe(sessionName: string): number {
  const result = spawnSync('tmux', ['display-message', '-p', '-t', sessionName, '#{session_attached}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return result.status === 0 ? Number.parseInt(result.stdout.trim(), 10) || 0 : 0
}

export function waitForTmuxClient(
  sessionName: string,
  timeoutMs = 30_000,
  probe: TmuxClientProbe = defaultClientProbe,
  pause: (milliseconds: number) => void = (milliseconds) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
  },
): boolean {
  const deadline = Date.now() + timeoutMs
  do {
    if (probe(sessionName) > 0) {
      return true
    }
    pause(50)
  } while (Date.now() < deadline)
  return false
}

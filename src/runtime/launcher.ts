import type { TmuxLaunchResult } from './tmux.js'
// @env node
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { constants } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { getCodexHome } from '../config/paths.js'
import {
  closeCmuxHud,
  cmuxAvailable,
  createCmuxRunner,
  isCmuxEnvironment,
  launchCmuxHud,
} from './cmux.js'
import { codexExitMessage, recordHudLaunchFailure } from './diagnostics.js'
import { findExecutable } from './process.js'
import {
  acquireSessionDiscoveryLock,
  createSessionBindingPath,
  findLateRootSession,
  findRootSessionById,
  LATE_DISCOVERY_GRACE_MS,
  readSessionBinding,
  sessionClaimGuard,
  snapshotRootSessions,
  waitForNewRootSession,
  waitForRootSessionById,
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
  '-c',
  '-i',
  '-m',
  '-p',
  '--ask-for-approval',
  '--cd',
  '--config',
  '--disable',
  '--enable',
  '--image',
  '--local-provider',
  '--model',
  '--profile',
  '--sandbox',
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
  const codex = findExecutable('codex', env)
  if (!codex) {
    throw new Error('Codex executable not found. Install @openai/codex or set CODEX_HUD_CODEX_BIN.')
  }
  const runDirect = (): LaunchResult => {
    const result = spawnSync(codex, options.codexArgs, { cwd: options.cwd, env, stdio: 'inherit' })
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
  const allowModifiedSession = isResumeInvocation(options.codexArgs)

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
        options.codexArgs,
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
      codexArgs: options.codexArgs,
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
        ...options.codexArgs,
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
  const requestedSessionId = explicitResumeSessionId(args)
  const requestedSession = bindingPath && requestedSessionId
    ? findRootSessionById(cwd, requestedSessionId, codexHome)
    : null
  const release = bindingPath && !requestedSessionId ? await acquireSessionDiscoveryLock(cwd, env) : null
  const snapshot = release ? snapshotRootSessions(cwd, codexHome) : null
  const allowModifiedSession = isResumeInvocation(args)
  const childStartedAt = Date.now()
  const child = spawn(codex, args, { cwd, stdio: 'inherit', env })
  if (bindingPath && child.pid) {
    // Codex only writes a rollout once the user sends a message, so publish the
    // process now: until then it is the HUD's only handle on this session.
    writeSessionBinding(bindingPath, requestedSession?.path ?? null, child.pid)
  }
  const discoveryController = new AbortController()
  let childExited = false
  const exitCodePromise = new Promise<number>((resolve) => {
    const finish = (code: number): void => {
      childExited = true
      discoveryController.abort()
      resolve(code)
    }
    child.once('error', () => finish(1))
    child.once('exit', (code, signal) => finish(code ?? (signal ? 128 + constants.signals[signal] : 1)))
  })
  if (bindingPath && requestedSessionId && !requestedSession) {
    // An explicit resume target is authoritative even before its rollout appears.
    // Never substitute another session just because its file was updated.
    const rolloutPath = await waitForRootSessionById(cwd, requestedSessionId, codexHome, discoveryController.signal)
    if (rolloutPath) {
      writeSessionBinding(bindingPath, rolloutPath, child.pid)
    }
  }
  if (bindingPath && snapshot && release) {
    const canClaim = allowModifiedSession ? undefined : sessionClaimGuard(cwd, bindingPath, env)
    let rolloutPath: string | null = null
    let discoveryEndedAt = childStartedAt
    try {
      rolloutPath = await waitForNewRootSession(
        cwd,
        snapshot,
        codexHome,
        // Shared app-server startup can take several seconds before the rollout
        // appears, and its logs are not owned by the spawned TUI process.
        10_000,
        discoveryController.signal,
        allowModifiedSession,
        allowModifiedSession ? undefined : { after: childStartedAt, before: Number.POSITIVE_INFINITY },
        canClaim,
      )
      if (!rolloutPath && childExited) {
        rolloutPath = await waitForNewRootSession(
          cwd,
          snapshot,
          codexHome,
          250,
          undefined,
          allowModifiedSession,
          allowModifiedSession ? undefined : { after: childStartedAt, before: Number.POSITIVE_INFINITY },
          canClaim,
        )
      }
      // The renderer or an explicit bind may have resolved the window first.
      const bound = readSessionBinding(bindingPath).rolloutPath
      if (bound)
        rolloutPath = bound
      else if (rolloutPath)
        writeSessionBinding(bindingPath, rolloutPath, child.pid)
    }
    finally {
      discoveryEndedAt = Date.now()
      release()
    }
    // The shared server can defer the rollout until the first user message.
    // Keep watching without blocking another launch. Only accept threads started
    // while we held the discovery lock, so a later launch cannot be borrowed.
    while (!rolloutPath) {
      if (childExited || allowModifiedSession) {
        break
      }
      rolloutPath = await waitForNewRootSession(
        cwd,
        snapshot,
        codexHome,
        1_000,
        discoveryController.signal,
        false,
        { after: childStartedAt, before: discoveryEndedAt },
        canClaim,
      )
      if (readSessionBinding(bindingPath).rolloutPath)
        break
      if (!rolloutPath && !childExited && Date.now() >= discoveryEndedAt + LATE_DISCOVERY_GRACE_MS) {
        const late = findLateRootSession(cwd, snapshot, codexHome, {
          after: childStartedAt,
          before: discoveryEndedAt + LATE_DISCOVERY_GRACE_MS,
        })
        if (late && canClaim?.(late.path))
          rolloutPath = late.path
      }
      if (rolloutPath) {
        writeSessionBinding(bindingPath, rolloutPath, child.pid)
      }
    }
  }
  const exitCode = await exitCodePromise
  if (bindingPath) {
    fs.rmSync(bindingPath, { force: true })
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

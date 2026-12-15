// @env node
import type { LiveProcess, ProcessIdentity } from './process-identity.js'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { resolveOwnedProcessSession } from '../codex/session-endpoint.js'
import { isSubagentSource, listSessionCandidates, readSessionCandidate } from '../codex/session-finder.js'
import { getCodexHome, getHudStateDirectory } from '../config/paths.js'
import { isSameProcess, processAbsent, readProcessTable } from './process-identity.js'

export const BINDING_FILE_PATTERN = /^[0-9a-f]{12}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/
const SESSION_ID = /^[\w-]{1,128}$/
const RECHECK_SESSION_MS = 5_000
const DISCOVERY_TIMEOUT_MS = 10_000
export const LATE_DISCOVERY_GRACE_MS = 20_000
const LOCK_STALE_MS = 30_000

export function normalizedPath(value: string): string {
  let resolved: string
  try {
    resolved = fs.realpathSync.native(value)
  }
  catch {
    resolved = path.resolve(value)
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isRootInProject(candidate: ReturnType<typeof readSessionCandidate>, cwd: string) {
  return candidate && !isSubagentSource(candidate.source) && !candidate.parentThreadId && !candidate.agentPath
    && normalizedPath(candidate.cwd) === normalizedPath(cwd)
}

function rootSessions(cwd: string, codexHome = getCodexHome()) {
  return listSessionCandidates(codexHome).filter(candidate => isRootInProject(candidate, cwd))
}

export function findRootSessionById(cwd: string, sessionId: string, codexHome = getCodexHome()) {
  const candidates = rootSessions(cwd, codexHome).filter(candidate => candidate.sessionId === sessionId)
  return candidates.length === 1 ? candidates[0]! : null
}

export type SessionSnapshot = ReadonlyMap<string, number>

export interface SessionStartWindow {
  after: number
  before: number
}

export function snapshotRootSessions(cwd: string, codexHome = getCodexHome()): Map<string, number> {
  return new Map(rootSessions(cwd, codexHome).map(candidate => [candidate.path, candidate.mtimeMs]))
}

export function findNewRootSession(
  cwd: string,
  snapshot: SessionSnapshot,
  codexHome = getCodexHome(),
  allowModified = false,
  startWindow?: SessionStartWindow,
) {
  const candidates = rootSessions(cwd, codexHome)
    .filter(candidate => !snapshot.has(candidate.path)
      || (allowModified && candidate.mtimeMs > (snapshot.get(candidate.path) ?? 0)))
    .filter(candidate => !startWindow
      || (candidate.startTime.getTime() >= startWindow.after
        && candidate.startTime.getTime() < startWindow.before))
  return candidates.length === 1 ? candidates[0]! : null
}

export function createSessionBindingPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const digest = createHash('sha1').update(normalizedPath(cwd)).digest('hex').slice(0, 12)
  return path.join(getHudStateDirectory(env), 'bindings', `${digest}-${randomUUID()}.json`)
}

interface ThreadBinding {
  id: string
  source: 'resume' | 'manual' | 'process' | 'launch' | 'legacy'
  confirmedAt: number
}

export interface SessionBinding {
  rolloutPath: string | null
  codexPid: number | null
  owner?: ProcessIdentity
  codex?: ProcessIdentity
  cwd?: string
  resume?: boolean
  thread?: ThreadBinding
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function pid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function identity(value: unknown): ProcessIdentity | undefined {
  const record = object(value)
  if (record && pid(record.pid) && typeof record.birth === 'string' && /^\d+(?::\d+)?$/.test(record.birth))
    return { pid: record.pid, birth: record.birth }
}

export function readSessionBinding(bindingPath: string): SessionBinding | null {
  try {
    const stat = fs.lstatSync(bindingPath)
    if (!stat.isFile() || stat.size > 16 * 1024 || (process.getuid && stat.uid !== process.getuid()))
      return null
    const value = object(JSON.parse(fs.readFileSync(bindingPath, 'utf8')))
    if (!value)
      return null
    const binding: SessionBinding = {
      rolloutPath: typeof value.rolloutPath === 'string' && path.isAbsolute(value.rolloutPath) ? value.rolloutPath : null,
      codexPid: pid(value.codexPid) ? value.codexPid : null,
    }
    if (value.version === 2) {
      const owner = identity(value.owner)
      const codex = identity(value.codex)
      if (!owner || !codex || codex.pid !== binding.codexPid || typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd))
        return null
      binding.owner = owner
      binding.codex = codex
      binding.cwd = value.cwd
      if (typeof value.resume === 'boolean')
        binding.resume = value.resume
      const thread = object(value.thread)
      if (thread && typeof thread.id === 'string' && SESSION_ID.test(thread.id)
        && (thread.source === 'resume' || thread.source === 'manual' || thread.source === 'process' || thread.source === 'launch' || thread.source === 'legacy')
        && typeof thread.confirmedAt === 'number' && Number.isFinite(thread.confirmedAt)) {
        binding.thread = { id: thread.id, source: thread.source, confirmedAt: thread.confirmedAt }
      }
    }
    else if (value.version !== undefined) {
      return null
    }
    return binding
  }
  catch {
    return null
  }
}

export function writeSessionBinding(bindingPath: string, binding: SessionBinding): void {
  fs.mkdirSync(path.dirname(bindingPath), { recursive: true, mode: 0o700 })
  const temporaryPath = `${bindingPath}.${process.pid}.${randomUUID()}.tmp`
  const payload = binding.owner && binding.codex ? { version: 2, ...binding } : binding
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(payload)}\n`, { mode: 0o600, flag: 'wx' })
    fs.renameSync(temporaryPath, bindingPath)
  }
  finally {
    fs.rmSync(temporaryPath, { force: true })
  }
}

// Serialize manual updates and renderer discoveries. Recheck the binding
// after acquiring the lock so a previously committed manual choice wins.
export function updateSessionBinding(
  bindingPath: string,
  expected: SessionBinding | null,
  binding: SessionBinding,
): boolean {
  const lock = `${bindingPath}.lock`
  try {
    fs.mkdirSync(lock, { mode: 0o700 })
  }
  catch {
    return false
  }
  try {
    if (JSON.stringify(readSessionBinding(bindingPath)) !== JSON.stringify(expected))
      return false
    writeSessionBinding(bindingPath, binding)
    return true
  }
  finally {
    fs.rmdirSync(lock)
  }
}

export type BindingReason = 'bound' | 'binding-missing' | 'process-unverified' | 'process-exited' | 'process-replaced'
  | 'project-mismatch' | 'rollout-missing' | 'thread-unverified' | 'thread-ambiguous' | 'thread-in-other-window'

export interface LiveBinding {
  reason: BindingReason
  process: LiveProcess | null
  binding: SessionBinding | null
  rolloutPath: string | null
}

export function verifiedBindingProcess(binding: SessionBinding, table: ReadonlyMap<number, LiveProcess> | null) {
  if (!binding.codex || !binding.owner || !table)
    return { reason: 'process-unverified', live: null } as const
  const child = table.get(binding.codex.pid)
  const owner = table.get(binding.owner.pid)
  if (!child || !owner) {
    const dead = (!child && processAbsent(binding.codex.pid)) || (!owner && processAbsent(binding.owner.pid))
    return { reason: dead ? 'process-exited' : 'process-unverified', live: null } as const
  }
  if (!isSameProcess(binding.codex, child) || !isSameProcess(binding.owner, owner) || child.parentPid !== owner.pid)
    return { reason: 'process-replaced', live: null } as const
  return { reason: 'bound', live: child } as const
}

export function claimedByAnotherWindow(bindingPath: string, sessionId: string, cwd: string, env: NodeJS.ProcessEnv, existing = false): boolean {
  const directory = path.join(getHudStateDirectory(env), 'bindings')
  try {
    for (const name of fs.readdirSync(directory)) {
      if (!BINDING_FILE_PATTERN.test(name))
        continue
      const other = path.join(directory, name)
      if (path.resolve(other) === path.resolve(bindingPath))
        continue
      const binding = readSessionBinding(other)
      if (!binding?.codexPid)
        continue
      if (!binding.owner && binding.rolloutPath) {
        const previous = readSessionCandidate(binding.rolloutPath)
        const filenameId = path.basename(binding.rolloutPath).match(/-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1]
        if (previous ? previous.sessionId !== sessionId || !isRootInProject(previous, cwd) : filenameId !== sessionId)
          continue
        const stat = fs.lstatSync(other, { throwIfNoEntry: false })
        const live = readProcessTable([binding.codexPid])?.get(binding.codexPid)
        if (stat && !processAbsent(binding.codexPid) && (!live || live.startedAt <= stat.mtimeMs))
          return true
        continue
      }
      if (!binding.thread || binding.thread.id !== sessionId || binding.cwd !== cwd || !binding.codex || !binding.owner)
        continue
      // A resumed viewer may follow a confirmed root without evicting its
      // original window. New discoveries and manual binds still check every claim.
      if (existing && binding.thread.source === 'resume')
        continue
      const table = readProcessTable([binding.codex.pid, binding.owner.pid])
      const { reason } = verifiedBindingProcess(binding, table)
      if (reason !== 'process-exited' && reason !== 'process-replaced')
        return true
    }
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  return false
}

export function createLiveBindingResolver(bindingPath: string, cwd: string, env = process.env) {
  cwd = normalizedPath(cwd)
  let lastVerified: SessionBinding | null = null
  let lastCheckedAt = Number.NEGATIVE_INFINITY
  let lastEvidence: ReturnType<typeof resolveOwnedProcessSession> = null
  let lastCodexBirth: string | undefined
  return (options: { now?: number, recover?: SessionBinding | null, write?: boolean, table?: ReadonlyMap<number, LiveProcess> | null } = {}): LiveBinding => {
    const stored = readSessionBinding(bindingPath)
    let binding = stored?.owner ? stored : options.recover ?? (!stored ? lastVerified : null)
    if (!binding)
      return { reason: stored ? 'process-unverified' : 'binding-missing', binding: stored, process: null, rolloutPath: null }
    if (binding.cwd !== cwd)
      return { reason: 'project-mismatch', binding, process: null, rolloutPath: null }
    const table = options.table !== undefined
      ? options.table
      : readProcessTable([binding.owner!.pid, binding.codex!.pid])
    const { reason, live } = verifiedBindingProcess(binding, table)
    if (!live) {
      lastVerified = null
      return { reason, binding, process: null, rolloutPath: null }
    }
    lastVerified = binding
    const now = options.now ?? Date.now()
    // Older launchers did not persist the command. Only accept the native
    // executable followed immediately by the subcommand for those windows.
    const resume = binding.resume ?? /^(?:\S*\/)?codex\s+resume(?:\s|$)/.test(live.command)
    if (lastCodexBirth !== binding.codex!.birth || now - lastCheckedAt >= RECHECK_SESSION_MS) {
      lastCodexBirth = binding.codex!.birth
      lastCheckedAt = now
      lastEvidence = resolveOwnedProcessSession(live, cwd, env, options.table, resume && !binding.thread)
    }
    let thread = binding.thread
    if (lastEvidence && lastEvidence.status === 'confirmed' && (!thread
      || (lastEvidence.source === 'tui' && lastEvidence.observedAt > thread.confirmedAt && lastEvidence.sessionId !== thread.id))) {
      // The picker supplies no UUID on argv. A PID-scoped TUI observation
      // identifies the selected root even when the original tmux client detached.
      const resumed = resume && lastEvidence.source === 'tui'
      if (!resumed && claimedByAnotherWindow(bindingPath, lastEvidence.sessionId, cwd, env))
        return { reason: 'thread-in-other-window', binding, process: live, rolloutPath: null }
      thread = { id: lastEvidence.sessionId, source: resumed ? 'resume' : 'process', confirmedAt: lastEvidence.observedAt }
      binding = { ...binding, rolloutPath: lastEvidence.rolloutPath, thread }
    }
    if (!thread) {
      if (options.write && binding !== stored)
        updateSessionBinding(bindingPath, stored, binding)
      return { reason: lastEvidence?.status === 'ambiguous' ? 'thread-ambiguous' : 'thread-unverified', binding, process: live, rolloutPath: null }
    }
    const supplied = binding.rolloutPath ? readSessionCandidate(binding.rolloutPath) : null
    const current = supplied?.sessionId === thread.id && isRootInProject(supplied, cwd) ? supplied : null
    const rollout = current ?? findRootSessionById(cwd, thread.id, getCodexHome(env))
    if (rollout && thread.source !== 'resume' && claimedByAnotherWindow(bindingPath, thread.id, cwd, env, true))
      return { reason: 'thread-in-other-window', binding, process: live, rolloutPath: null }
    if (options.write && (binding !== stored || (rollout?.path ?? null) !== binding.rolloutPath)) {
      const updated = { ...binding, rolloutPath: rollout?.path ?? null }
      if (updateSessionBinding(bindingPath, stored, updated))
        lastVerified = updated
      else
        return { reason: 'thread-unverified', binding: readSessionBinding(bindingPath), process: live, rolloutPath: null }
    }
    return { reason: rollout ? 'bound' : 'rollout-missing', binding, process: live, rolloutPath: rollout?.path ?? null }
  }
}

/** Observe other managed windows without using cwd as proof of ownership. */
export function sessionClaimGuard(cwd: string, bindingPath: string, env: NodeJS.ProcessEnv = process.env): (rolloutPath?: string) => boolean {
  const directory = path.join(getHudStateDirectory(env), 'bindings')
  const prefix = `${createHash('sha1').update(normalizedPath(cwd)).digest('hex').slice(0, 12)}-`
  let competingLaunchObserved = false
  return (rolloutPath) => {
    let entries: string[]
    try {
      entries = fs.readdirSync(directory).filter(name => name.startsWith(prefix) && name.endsWith('.json'))
    }
    catch (error) {
      return !competingLaunchObserved && (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    let claimedByOther = false
    const proposedId = rolloutPath ? readSessionCandidate(rolloutPath)?.sessionId : null
    for (const entry of entries) {
      const otherPath = path.join(directory, entry)
      if (path.resolve(otherPath) === path.resolve(bindingPath))
        continue
      const other = readSessionBinding(otherPath)
      if (!other?.codexPid)
        continue
      const table = readProcessTable([other.codexPid, ...(other.owner ? [other.owner.pid] : [])])
      const reason = verifiedBindingProcess(other, table).reason
      if (reason === 'process-exited' || reason === 'process-replaced' || processAbsent(other.codexPid))
        continue
      // Legacy live processes without verified ownership are deliberately
      // treated as competitors, never as positive thread evidence.
      if (!other.thread && (!other.rolloutPath || !fs.existsSync(other.rolloutPath)))
        competingLaunchObserved = true
      if ((proposedId && other.thread?.id === proposedId)
        || (rolloutPath && other.rolloutPath && normalizedPath(other.rolloutPath) === normalizedPath(rolloutPath))) {
        claimedByOther = true
      }
    }
    // Once two unresolved launches overlap, later completion/death cannot prove
    // which one created a thread. Require process evidence or an explicit bind.
    return !competingLaunchObserved && !claimedByOther
  }
}

/** Late metadata is usable only after a bounded grace period and when unique. */
export function findLateRootSession(cwd: string, snapshot: SessionSnapshot, codexHome: string, window: SessionStartWindow) {
  const candidates = rootSessions(cwd, codexHome).filter(candidate => !snapshot.has(candidate.path)
    && candidate.startTime.getTime() >= window.after
    && candidate.startTime.getTime() < window.before)
  return candidates.length === 1 ? candidates[0] : null
}

function lockPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const digest = createHash('sha1').update(normalizedPath(cwd)).digest('hex')
  return path.join(getHudStateDirectory(env), 'bindings', 'locks', digest)
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout
    const finish = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, milliseconds)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

export async function acquireSessionDiscoveryLock(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<() => void> {
  const target = lockPath(cwd, env)
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  while (true) {
    try {
      fs.mkdirSync(target, { mode: 0o700 })
      return () => fs.rmSync(target, { recursive: true, force: true })
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      try {
        if (Date.now() - fs.statSync(target).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(target, { recursive: true, force: true })
          continue
        }
      }
      catch {
        continue
      }
      await delay(25)
    }
  }
}

export async function waitForNewRootSession(
  cwd: string,
  snapshot: SessionSnapshot,
  codexHome = getCodexHome(),
  timeoutMs = DISCOVERY_TIMEOUT_MS,
  signal?: AbortSignal,
  allowModified = false,
  startWindow?: SessionStartWindow,
  canClaim?: (rolloutPath?: string) => boolean,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  do {
    if (signal?.aborted) {
      return null
    }
    const session = findNewRootSession(cwd, snapshot, codexHome, allowModified, startWindow)
    if ((canClaim?.(session?.path) ?? true) && session) {
      return session.path
    }
    await delay(startWindow ? 250 : 25, signal)
  } while (Date.now() < deadline)
  return null
}

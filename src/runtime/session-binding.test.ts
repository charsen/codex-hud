import type { LiveProcess } from './process-identity.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as endpoint from '../codex/session-endpoint.js'
import { readProcessTable } from './process-identity.js'
import {
  createLiveBindingResolver,
  createSessionBindingPath,
  findLateRootSession,
  findNewRootSession,
  findRootSessionById,
  normalizedPath,
  readSessionBinding,
  sessionClaimGuard,
  snapshotRootSessions,
  waitForNewRootSession,
  writeSessionBinding,
} from './session-binding.js'

const directories: string[] = []

function writeSession(codexHome: string, name: string, cwd: string, timestamp: string): string {
  const directory = path.join(codexHome, 'sessions', '2026', '07', '17')
  fs.mkdirSync(directory, { recursive: true })
  const filePath = path.join(directory, `rollout-${name}.jsonl`)
  fs.writeFileSync(filePath, `${JSON.stringify({
    timestamp,
    type: 'session_meta',
    payload: { id: name, timestamp, cwd, source: 'cli' },
  })}\n`)
  return filePath
}

afterEach(() => {
  directories.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }))
})

describe('managed session binding', () => {
  it('recovers one late root but refuses ambiguous or out-of-window roots', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-late-binding-'))
    directories.push(home)
    const cwd = path.join(home, 'project')
    fs.mkdirSync(cwd)
    writeSession(home, 'old', cwd, '2026-07-17T00:59:00Z')
    const snapshot = snapshotRootSessions(cwd, home)
    const window = { after: Date.parse('2026-07-17T01:00:00Z'), before: Date.parse('2026-07-17T01:00:30Z') }
    writeSession(home, 'too-late', cwd, '2026-07-17T01:00:31Z')
    const owned = writeSession(home, 'owned', cwd, '2026-07-17T01:00:11Z')
    expect(findLateRootSession(cwd, snapshot, home, window)?.path).toBe(owned)
    writeSession(home, 'ambiguous', cwd, '2026-07-17T01:00:12Z')
    expect(findLateRootSession(cwd, snapshot, home, window)).toBeNull()
  })

  it('never guesses after overlapping unresolved launches, even if the other window exits', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-claim-binding-'))
    directories.push(home)
    const cwd = path.join(home, 'project')
    const env = { CODEX_HOME: home }
    const own = createSessionBindingPath(cwd, env)
    writeSessionBinding(own, { rolloutPath: null, codexPid: process.pid })
    const guard = sessionClaimGuard(cwd, own, env)
    expect(guard()).toBe(true)
    const otherProject = createSessionBindingPath(path.join(home, 'other'), env)
    writeSessionBinding(otherProject, { rolloutPath: null, codexPid: process.pid })
    expect(guard()).toBe(true)
    const other = createSessionBindingPath(cwd, env)
    writeSessionBinding(other, { rolloutPath: null, codexPid: process.pid })
    expect(guard()).toBe(false)
    fs.rmSync(other)
    expect(guard()).toBe(false)
    fs.rmSync(path.dirname(own), { recursive: true })
    expect(guard()).toBe(false)
  })

  it('does not borrow a root already bound to another window', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-claimed-root-'))
    directories.push(home)
    const cwd = path.join(home, 'project')
    fs.mkdirSync(cwd)
    const env = { CODEX_HOME: home }
    const own = createSessionBindingPath(cwd, env)
    const other = createSessionBindingPath(cwd, env)
    const rollout = writeSession(home, 'claimed', cwd, '2026-07-17T01:00:11Z')
    writeSessionBinding(own, { rolloutPath: null, codexPid: process.pid })
    writeSessionBinding(other, { rolloutPath: rollout, codexPid: process.pid })
    const guard = sessionClaimGuard(cwd, own, env)
    expect(guard()).toBe(true)
    expect(guard(rollout)).toBe(false)
  })

  it('observes competing launches even before metadata exists', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-empty-discovery-'))
    directories.push(home)
    const controller = new AbortController()
    let observed = false
    expect(await waitForNewRootSession(home, new Map(), home, 1000, controller.signal, false, undefined, (candidate) => {
      expect(candidate).toBeUndefined()
      observed = true
      controller.abort()
      return false
    })).toBeNull()
    expect(observed).toBe(true)
  })

  it('selects only the root session created after the launch snapshot', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(cwd)
    writeSession(codexHome, 'existing-a', cwd, '2026-07-17T01:00:00Z')
    writeSession(codexHome, 'existing-b', cwd, '2026-07-17T01:01:00Z')
    const snapshot = snapshotRootSessions(cwd, codexHome)
    const created = writeSession(codexHome, 'created-by-this-launch', cwd, '2026-07-17T01:02:00Z')

    expect(findNewRootSession(cwd, snapshot, codexHome)?.path).toBe(created)
  })

  it('finds only the requested root ID in the launch project', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-id-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(cwd)
    const target = writeSession(codexHome, 'target', cwd, '2026-07-17T01:00:00Z')
    writeSession(codexHome, 'other', cwd, '2026-07-17T01:01:00Z')
    expect(findRootSessionById(cwd, 'target', codexHome)?.path).toBe(target)
    expect(findRootSessionById(path.join(cwd, 'nested'), 'target', codexHome)).toBeNull()
    const data = JSON.parse(fs.readFileSync(target, 'utf8'))
    data.payload.source = { subagent: { thread_spawn: {} } }
    fs.writeFileSync(target, `${JSON.stringify(data)}\n`)
    expect(findRootSessionById(cwd, 'target', codexHome)).toBeNull()
  })

  it('does not bind a session launched from a nested or sibling directory', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(path.join(cwd, 'nested'), { recursive: true })
    const snapshot = snapshotRootSessions(cwd, codexHome)
    writeSession(codexHome, 'nested', path.join(cwd, 'nested'), '2026-07-17T01:02:00Z')

    expect(findNewRootSession(cwd, snapshot, codexHome)).toBeNull()
  })

  it('binds a resumed session when Codex modifies its existing rollout', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(cwd)
    const resumed = writeSession(codexHome, 'resumed', cwd, '2026-07-17T01:00:00Z')
    const snapshot = snapshotRootSessions(cwd, codexHome)
    const modified = new Date(Date.now() + 1_000)
    fs.utimesSync(resumed, modified, modified)

    expect(findNewRootSession(cwd, snapshot, codexHome)).toBeNull()
    expect(findNewRootSession(cwd, snapshot, codexHome, true)?.path).toBe(resumed)
  })

  it('does not let an updated old session win a normal new launch', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(cwd)
    const existing = writeSession(codexHome, 'existing', cwd, '2026-07-17T01:00:00Z')
    const snapshot = snapshotRootSessions(cwd, codexHome)
    const modified = new Date(Date.now() + 1_000)
    fs.utimesSync(existing, modified, modified)

    expect(findNewRootSession(cwd, snapshot, codexHome)).toBeNull()
    const created = writeSession(codexHome, 'new-session', cwd, '2026-07-17T01:02:00Z')
    expect(findNewRootSession(cwd, snapshot, codexHome)?.path).toBe(created)
  })

  it('writes and reads one fixed rollout path', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-'))
    directories.push(directory)
    const bindingPath = path.join(directory, 'binding.json')
    const rolloutPath = path.join(directory, 'rollout.jsonl')
    fs.writeFileSync(rolloutPath, '')

    writeSessionBinding(bindingPath, { rolloutPath, codexPid: null })

    expect(readSessionBinding(bindingPath)).toEqual({ rolloutPath, codexPid: null })
  })

  it('uses thread start time to isolate delayed rollouts from adjacent launches', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-window-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(cwd)
    const snapshot = snapshotRootSessions(cwd, codexHome)
    writeSession(codexHome, 'earlier-launch', cwd, '2026-07-17T01:00:00Z')
    writeSession(codexHome, 'later-launch', cwd, '2026-07-17T01:00:20Z')
    const window = {
      after: Date.parse('2026-07-17T01:00:10Z'),
      before: Date.parse('2026-07-17T01:00:20Z'),
    }
    expect(findNewRootSession(cwd, snapshot, codexHome, false, window)).toBeNull()
    const owned = writeSession(codexHome, 'owned-delayed', cwd, '2026-07-17T01:00:10Z')
    expect(findNewRootSession(cwd, snapshot, codexHome, false, window)?.path).toBe(owned)
  })

  it('publishes the Codex process before a rollout exists', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-pid-'))
    directories.push(directory)
    const bindingPath = path.join(directory, 'binding.json')

    // Codex writes no rollout until the first message; the pid is all there is.
    writeSessionBinding(bindingPath, { rolloutPath: null, codexPid: 4242 })

    expect(readSessionBinding(bindingPath)).toEqual({ rolloutPath: null, codexPid: 4242 })
  })

  it('recovers the same root after its rollout moves and rejects a replacement process', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-recover-id-'))
    directories.push(home)
    const cwd = normalizedPath(home)
    const env = { CODEX_HOME: home }
    const file = createSessionBindingPath(cwd, env)
    const now = Date.now()
    const timestamp = new Date(now).toISOString()
    const firstPath = writeSession(home, 'ours', cwd, timestamp)
    writeSession(home, 'neighbor', cwd, timestamp)
    const owner: LiveProcess = { pid: 1500, parentPid: 1, startedAt: now, birth: String(now), command: '/test/node' }
    const codex: LiveProcess = { pid: 1600, parentPid: owner.pid, startedAt: now, birth: String(now), command: '/test/codex' }
    const table = new Map([[owner.pid, owner], [codex.pid, codex]])
    writeSessionBinding(file, {
      cwd,
      codexPid: codex.pid,
      owner,
      codex,
      rolloutPath: firstPath,
      thread: { id: 'ours', confirmedAt: now, source: 'manual' },
    })
    const resolve = createLiveBindingResolver(file, cwd, env)
    expect(resolve({ table }).rolloutPath).toBe(firstPath)
    fs.unlinkSync(firstPath)
    expect(resolve({ table, write: true })).toMatchObject({ reason: 'rollout-missing', rolloutPath: null })
    expect(readSessionBinding(file)?.thread?.id).toBe('ours')
    const restored = path.join(path.dirname(firstPath), 'rollout-restored.jsonl')
    fs.renameSync(writeSession(home, 'ours', cwd, timestamp), restored)
    expect(resolve({ table, write: true })).toMatchObject({ reason: 'bound', rolloutPath: restored })
    table.set(codex.pid, { ...codex, birth: String(now + 10_000) })
    expect(resolve({ table })).toMatchObject({ reason: 'process-replaced', rolloutPath: null })
  })

  it('lets confirmed resume viewers follow the same root without displacing the original HUD', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-resume-'))
    directories.push(home)
    const cwd = normalizedPath(home)
    const env = { CODEX_HOME: home }
    const original = createSessionBindingPath(cwd, env)
    const viewer = createSessionBindingPath(cwd, env)
    const rolloutPath = writeSession(home, 'ours', cwd, new Date().toISOString())
    const table = readProcessTable([process.pid, process.ppid])!
    const owner = table.get(process.ppid)!
    const codex = table.get(process.pid)!
    const base = { cwd, owner, codex, codexPid: codex.pid, rolloutPath }
    const thread = { id: 'ours', confirmedAt: Date.now(), source: 'launch' as const }
    writeSessionBinding(original, { ...base, thread })
    const inspect = (file: string) => createLiveBindingResolver(file, cwd, env)({ table, write: true })
    const evidence = vi.spyOn(endpoint, 'resolveOwnedProcessSession').mockReturnValue(null)
    writeSessionBinding(viewer, { ...base, thread: { ...thread, source: 'resume' } })
    expect(inspect(viewer).reason).toBe('bound')
    expect(inspect(original).reason).toBe('bound')
    const selected = { status: 'confirmed' as const, sessionId: 'ours', rolloutPath, observedAt: Date.now() }
    writeSessionBinding(viewer, { ...base, rolloutPath: null, resume: true })
    evidence.mockReturnValue({ ...selected, source: 'process' })
    expect(inspect(viewer).reason).toBe('thread-in-other-window')
    evidence.mockReturnValue({ ...selected, source: 'tui' })
    expect(inspect(viewer)).toMatchObject({ reason: 'bound', rolloutPath })
    expect(readSessionBinding(viewer)?.thread?.source).toBe('resume')
    evidence.mockReturnValue(null)
    expect(inspect(viewer).reason).toBe('bound')
    expect(inspect(original).reason).toBe('bound')
    writeSessionBinding(viewer, { ...base, rolloutPath: null, resume: false })
    evidence.mockReturnValue({ ...selected, source: 'tui' })
    expect(inspect(viewer).reason).toBe('thread-in-other-window')
  })

  it('stops rollout discovery when the launch is aborted', async () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-binding-'))
    directories.push(codexHome)
    const cwd = path.join(codexHome, 'project')
    fs.mkdirSync(cwd)
    const controller = new AbortController()
    controller.abort()
    expect(await waitForNewRootSession(cwd, new Map(), codexHome, 10_000, controller.signal)).toBeNull()
  })
})

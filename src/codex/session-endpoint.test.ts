import type { LiveProcess } from '../runtime/process-identity.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearEndpointCaches,
  findCodexLogDatabase,
  findCodexStateDatabase,
  inspectCodexLogSchema,
  isOfficialOpenAIEndpoint,
  parseTuiLogLatestThread,
  parseTuiLogStartupWindow,
  resolveOwnedProcessSession,
  resolveProcessEndpoint,
  resolveSessionEndpoint,
} from './session-endpoint.js'

const processSnapshot = vi.hoisted(() => ({ stdout: null as string | null, status: 0 }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  return {
    ...original,
    spawnSync: (...args: Parameters<typeof original.spawnSync>) => {
      if (args[0] === 'ps' && processSnapshot.stdout !== null) {
        return { stdout: processSnapshot.stdout, status: processSnapshot.status }
      }
      return original.spawnSync(...args)
    },
  }
})

const directories: string[] = []
let clock = 1_000_000

afterEach(() => {
  processSnapshot.stdout = null
  processSnapshot.status = 0
  clearEndpointCaches()
  directories.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }))
})

interface LogRow {
  ts: number
  tsNanos?: number
  processUuid: string
  threadId: string | null
  target: string
  body: string
}

function codexHomeWithLogs(rows: LogRow[], databaseName = 'logs_2.sqlite'): string {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-endpoint-'))
  directories.push(codexHome)
  const values = rows.map((row, index) => [
    index + 1,
    row.ts,
    row.tsNanos ?? 0,
    `'${row.processUuid}'`,
    row.threadId === null ? 'NULL' : `'${row.threadId}'`,
    `'${row.target}'`,
    `'${row.body.replaceAll('\'', '\'\'')}'`,
  ].join(', '))
  execFileSync('sqlite3', [path.join(codexHome, databaseName), [
    'CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT, target TEXT, feedback_log_body TEXT);',
    ...values.map(value => `INSERT INTO logs VALUES (${value});`),
  ].join('\n')])
  return codexHome
}

interface StateThread {
  id: string
  rolloutPath: string
  cwd: string
  threadSource?: string | null
  agentPath?: string | null
  createdAtMs?: number
}

function addStateThreads(codexHome: string, threads: StateThread[]): void {
  const sqlValue = (value: string | null): string => value === null
    ? 'NULL'
    : `'${value.replaceAll('\'', '\'\'')}'`
  execFileSync('sqlite3', [path.join(codexHome, 'state_5.sqlite'), [
    'CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, thread_source TEXT, agent_path TEXT, created_at_ms INTEGER);',
    ...threads.map(thread => `INSERT INTO threads VALUES (${[
      sqlValue(thread.id),
      sqlValue(thread.rolloutPath),
      sqlValue(thread.cwd),
      sqlValue(thread.threadSource === undefined ? 'user' : thread.threadSource),
      sqlValue(thread.agentPath ?? null),
      thread.createdAtMs ?? 1,
    ].join(', ')});`),
  ].join('\n')])
}

function fakeProcess(pid: number, parentPid: number, command = '/fixture/bin/codex'): LiveProcess {
  return { pid, parentPid, birth: '1000000', startedAt: 1_000_000, command }
}

function request(ts: number, threadId: string, url: string): LogRow {
  return {
    ts,
    tsNanos: 0,
    processUuid: 'pid:1:uuid',
    threadId,
    target: 'codex_http_client::default_client',
    body: `Request completed method=POST url=${url} status=200 OK headers={"date": "Sun"}`,
  }
}

function init(ts: number, processUuid: string, baseUrl: string): LogRow {
  return {
    ts,
    processUuid,
    threadId: null,
    target: 'codex_core::session::session',
    body: `session_init: Configuring session: model=gpt-5; provider=ModelProviderInfo { name: "custom", base_url: Some("${baseUrl}"), env_key: None }`,
  }
}

/** Every call needs a fresh timestamp because results are cached for 30s. */
function resolve(codexHome: string, sessionId: string) {
  clock += 60_000
  return resolveSessionEndpoint(sessionId, { CODEX_HOME: codexHome }, clock)
}

describe('session endpoint resolution', () => {
  it('recognizes only official OpenAI origins as subscription-limit authorities', () => {
    expect(isOfficialOpenAIEndpoint('https://chatgpt.com/backend-api/codex/responses')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://sub.chatgpt.com/codex')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://api.openai.com/v1/responses')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://agentrouter.org/v1/responses')).toBe(false)
    expect(isOfficialOpenAIEndpoint(null)).toBe(false)
  })

  it('reports the most recent request URL for the session', () => {
    const codexHome = codexHomeWithLogs([
      request(30, 'thread-a', 'https://newest.example.com/v1/responses'),
      request(20, 'thread-a', 'https://older.example.com/v1/responses'),
      request(40, 'thread-a', 'https://newer.example.com/v1/responses'),
    ])
    // Insertion order must not decide the answer; the newest timestamp does.
    expect(resolve(codexHome, 'thread-a')).toEqual({
      url: 'https://newer.example.com/v1/responses',
      source: 'log-request',
    })
  })

  it('reads request URLs from the current Codex client log target', () => {
    const codexHome = codexHomeWithLogs([
      { ...request(10, 'thread-client', 'https://current.example.com/v1/responses'), target: 'codex_http_client::client' },
    ])

    expect(resolve(codexHome, 'thread-client')?.url).toBe('https://current.example.com/v1/responses')
  })

  it.each([
    ['wss://chatgpt.com/backend-api/codex/responses', 'https://chatgpt.com/backend-api/codex/responses', true],
    ['wss://relay.example.com/v1/responses', 'https://relay.example.com/v1/responses', false],
    ['ws://localhost:8080/responses', 'http://localhost:8080/responses', false],
  ])('reads the successful WebSocket endpoint %s without trusting relays', (websocket, http, trusted) => {
    const codexHome = codexHomeWithLogs([
      { ...request(10, 'thread-socket', ''), target: 'codex_api::endpoint::responses_websocket', body: `successfully connected to websocket: ${websocket}` },
      request(20, 'another-thread', 'https://other.example.com/responses'),
    ])
    const endpoint = resolve(codexHome, 'thread-socket')
    expect(endpoint).toEqual({ url: http, source: 'log-request' })
    expect(isOfficialOpenAIEndpoint(endpoint?.url)).toBe(trusted)
  })

  it('orders HTTP and successful WebSocket observations together and ignores connection attempts', () => {
    const socket = (ts: number, body: string): LogRow => ({
      ...request(ts, 'thread-socket', ''),
      target: 'codex_api::endpoint::responses_websocket',
      body,
    })
    const codexHome = codexHomeWithLogs([
      request(10, 'thread-socket', 'https://older.example.com/responses'),
      socket(20, 'successfully connected to websocket: wss://chatgpt.com/responses'),
      socket(30, 'connecting to websocket: wss://failed.example.com/responses'),
    ])
    expect(resolve(codexHome, 'thread-socket')?.url).toBe('https://chatgpt.com/responses')
    const sql = 'INSERT INTO logs VALUES (4, 40, 0, \'pid:1:uuid\', \'thread-socket\', \'codex_http_client::client\', \'url=https://newer.example.com/responses\');'
    execFileSync('sqlite3', [path.join(codexHome, 'logs_2.sqlite'), sql])
    expect(resolve(codexHome, 'thread-socket')?.url).toBe('https://newer.example.com/responses')
  })

  it('breaks ties within one second by insertion order', () => {
    const codexHome = codexHomeWithLogs([
      request(10, 'thread-a', 'https://first.example.com/v1/responses'),
      request(10, 'thread-a', 'https://second.example.com/v1/responses'),
    ])
    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://second.example.com/v1/responses')
  })

  it('ignores another session sharing the log database', () => {
    const codexHome = codexHomeWithLogs([
      request(10, 'thread-a', 'https://mine.example.com/v1/responses'),
      request(30, 'thread-b', 'https://theirs.example.com/v1/responses'),
    ])
    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://mine.example.com/v1/responses')
  })

  it('falls back to the provider Codex resolved for the session', () => {
    const codexHome = codexHomeWithLogs([
      init(10, 'pid:1:uuid', 'https://resolved.example.com/v1'),
      { ts: 20, processUuid: 'pid:1:uuid', threadId: 'thread-a', target: 'codex_core::session::session', body: 'session_configured' },
    ])
    expect(resolve(codexHome, 'thread-a')).toEqual({
      url: 'https://resolved.example.com/v1',
      source: 'log-init',
    })
  })

  it('does not adopt an init row written after the session began', () => {
    const codexHome = codexHomeWithLogs([
      init(10, 'pid:1:uuid', 'https://mine.example.com/v1'),
      { ts: 20, processUuid: 'pid:1:uuid', threadId: 'thread-a', target: 'codex_core::session::session', body: 'session_configured' },
      // Same Codex process, later session, endpoint swapped in between.
      init(30, 'pid:1:uuid', 'https://later.example.com/v1'),
    ])
    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://mine.example.com/v1')
  })

  it('ignores a thread-tagged row that merely mentions a provider', () => {
    const codexHome = codexHomeWithLogs([
      init(5, 'pid:1:uuid', 'https://mine.example.com/v1'),
      { ...init(10, 'pid:1:uuid', 'https://mentioned.example.com/v1'), threadId: 'thread-a' },
      { ts: 20, processUuid: 'pid:1:uuid', threadId: 'thread-a', target: 'codex_core::session::session', body: 'session_configured' },
    ])
    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://mine.example.com/v1')
  })

  it('keeps the accurate answer when the fallback query cannot run', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-endpoint-schema-'))
    directories.push(codexHome)
    // A future Codex schema without process_uuid breaks only the second query.
    execFileSync('sqlite3', [path.join(codexHome, 'logs_2.sqlite'), [
      'CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, thread_id TEXT, target TEXT, feedback_log_body TEXT);',
      `INSERT INTO logs VALUES (1, 10, 'thread-a', 'codex_http_client::default_client', 'Request completed method=POST url=https://mine.example.com/v1/responses status=200 OK');`,
    ].join('\n')])
    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://mine.example.com/v1/responses')
    expect(inspectCodexLogSchema(codexHome)).toMatchObject({
      endpointCompatible: false,
      rateLimitCompatible: false,
    })
  })

  it('ignores an init row belonging to a different Codex process', () => {
    const codexHome = codexHomeWithLogs([
      init(10, 'pid:2:other', 'https://other.example.com/v1'),
      { ts: 20, processUuid: 'pid:1:uuid', threadId: 'thread-a', target: 'codex_core::session::session', body: 'session_configured' },
    ])
    expect(resolve(codexHome, 'thread-a')).toBeNull()
  })

  it('returns nothing for a session the log database has never seen', () => {
    const codexHome = codexHomeWithLogs([request(10, 'thread-a', 'https://mine.example.com/v1/responses')])
    expect(resolve(codexHome, 'thread-missing')).toBeNull()
  })

  it('rejects a session id that is not an identifier', () => {
    const codexHome = codexHomeWithLogs([request(10, 'thread-a', 'https://mine.example.com/v1/responses')])
    expect(resolve(codexHome, 'thread-a\' OR \'1\'=\'1')).toBeNull()
  })

  it('keeps the last confirmed endpoint when source logs are pruned', () => {
    const codexHome = codexHomeWithLogs([request(10, 'thread-a', 'https://mine.example.com/v1/responses')])
    const first = resolve(codexHome, 'thread-a')
    expect(resolveSessionEndpoint('thread-a', { CODEX_HOME: codexHome }, clock + 1_000)).toEqual(first)
    execFileSync('sqlite3', [path.join(codexHome, 'logs_2.sqlite'), 'DELETE FROM logs;'])
    expect(resolveSessionEndpoint('thread-a', { CODEX_HOME: codexHome }, clock + 60_000)).toEqual(first)
  })

  it('restores the confirmed origin in a new HUD process after source logs are pruned', () => {
    const codexHome = codexHomeWithLogs([request(10, 'thread-persisted', 'https://chatgpt.com/backend-api/codex/responses')])
    expect(resolve(codexHome, 'thread-persisted')).toMatchObject({
      url: 'https://chatgpt.com/backend-api/codex/responses',
      source: 'log-request',
    })
    execFileSync('sqlite3', [path.join(codexHome, 'logs_2.sqlite'), 'DELETE FROM logs;'])
    clearEndpointCaches()

    expect(resolve(codexHome, 'thread-persisted')).toEqual({
      url: 'https://chatgpt.com',
      source: 'persisted',
    })
    expect(fs.statSync(path.join(codexHome, 'codex-hud', 'session-endpoints', 'thread-persisted.json')).mode & 0o777).toBe(0o600)
  })

  it('replaces a cached endpoint when newer positive evidence exists', () => {
    const codexHome = codexHomeWithLogs([request(10, 'thread-a', 'https://first.example.com/v1/responses')])
    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://first.example.com/v1/responses')
    execFileSync('sqlite3', [path.join(codexHome, 'logs_2.sqlite'), [
      'INSERT INTO logs VALUES (2, 20, 0, \'pid:1:uuid\', \'thread-a\', \'codex_http_client::default_client\',',
      '  \'Request completed method=POST url=https://second.example.com/v1/responses status=200 OK\');',
    ].join('\n')])

    expect(resolve(codexHome, 'thread-a')?.url).toBe('https://second.example.com/v1/responses')
  })

  it('prefers the newest log schema and skips non-files', () => {
    const codexHome = codexHomeWithLogs([request(10, 'thread-a', 'https://old.example.com/v1/responses')], 'logs_9.sqlite')
    fs.writeFileSync(path.join(codexHome, 'logs.sqlite'), '')
    fs.mkdirSync(path.join(codexHome, 'logs_10.sqlite'))
    expect(findCodexLogDatabase(codexHome)).toBe(path.join(codexHome, 'logs_9.sqlite'))
    expect(inspectCodexLogSchema(codexHome)).toMatchObject({
      database: path.join(codexHome, 'logs_9.sqlite'),
      endpointCompatible: true,
      rateLimitCompatible: true,
    })
  })

  it('prefers the newest state schema and skips non-files', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-state-'))
    directories.push(codexHome)
    fs.writeFileSync(path.join(codexHome, 'state_4.sqlite'), '')
    fs.writeFileSync(path.join(codexHome, 'state_9.sqlite'), '')
    fs.writeFileSync(path.join(codexHome, 'state.sqlite'), '')
    fs.mkdirSync(path.join(codexHome, 'state_10.sqlite'))
    expect(findCodexStateDatabase(codexHome)).toBe(path.join(codexHome, 'state_9.sqlite'))

    fs.writeFileSync(path.join(codexHome, 'state_11.sqlite'), '')
    expect(findCodexStateDatabase(codexHome)).toBe(path.join(codexHome, 'state_11.sqlite'))
  })

  it('resolves a Codex process that has not created a session yet', () => {
    const codexHome = codexHomeWithLogs([init(2_000, `pid:${process.pid}:uuid`, 'https://mine.example.com/v1')])
    clock += 60_000
    expect(resolveProcessEndpoint(process.pid, new Date(1_000_000), { CODEX_HOME: codexHome }, clock)).toEqual({
      url: 'https://mine.example.com/v1',
      source: 'log-init',
    })
  })

  it('keeps a confirmed process endpoint when its init log is pruned', () => {
    const codexHome = codexHomeWithLogs([init(2_000, `pid:${process.pid}:uuid`, 'https://mine.example.com/v1')])
    clock += 60_000
    const first = resolveProcessEndpoint(process.pid, new Date(1_000_000), { CODEX_HOME: codexHome }, clock)
    execFileSync('sqlite3', [path.join(codexHome, 'logs_2.sqlite'), 'DELETE FROM logs;'])

    expect(resolveProcessEndpoint(
      process.pid,
      new Date(1_000_000),
      { CODEX_HOME: codexHome },
      clock + 60_000,
    )).toEqual(first)
  })

  it('resolves the root session owned by the Codex process', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-project-'))
    directories.push(cwd)
    const mine = path.join(cwd, 'rollout-mine.jsonl')
    const theirs = path.join(cwd, 'rollout-theirs.jsonl')
    fs.writeFileSync(mine, '')
    fs.writeFileSync(theirs, '')
    const codexHome = codexHomeWithLogs([
      { ts: 2_000, processUuid: `pid:${process.pid}:mine`, threadId: 'thread-mine', target: 'session', body: '' },
      { ts: 2_001, processUuid: 'pid:999999:theirs', threadId: 'thread-theirs', target: 'session', body: '' },
    ])
    addStateThreads(codexHome, [
      { id: 'thread-mine', rolloutPath: mine, cwd, createdAtMs: 2_000_000 },
      { id: 'thread-theirs', rolloutPath: theirs, cwd, createdAtMs: 2_001_000 },
    ])
    clock += 2_000
    const child = fakeProcess(process.pid, 1)
    expect(resolveOwnedProcessSession(child, cwd, { CODEX_HOME: codexHome }, new Map([[child.pid, child]])))
      .toMatchObject({ sessionId: 'thread-mine', rolloutPath: mine })
  })

  it('refuses to choose a neighbor when the TUI logs contain no thread ID', () => {
    const home = codexHomeWithLogs([
      { ts: 2_000, processUuid: 'pid:51001:tui', threadId: null, target: 'codex_tui::app', body: '' },
    ])
    const rollout = path.join(home, 'rollout-window.jsonl')
    fs.writeFileSync(rollout, '')
    addStateThreads(home, [{ id: 'thread-window', rolloutPath: rollout, cwd: home }])
    const root = fakeProcess(51001, 1)
    expect(resolveOwnedProcessSession(root, home, { CODEX_HOME: home }, new Map([[root.pid, root]]))).toBeNull()
  })

  it('requires a unique capability marker during this picker’s own initial frame', () => {
    const row = { ts: 1400, processUuid: 'pid:51001:tui', threadId: null, target: 'codex_tui::app::startup' }
    const home = codexHomeWithLogs([
      { ...row, body: 'connected app-server platform has_platform_family=true' },
      { ...row, tsNanos: 100_000_000, body: 'tui startup initial frame scheduled duration_ms=110' },
    ])
    const id = '00000000-0000-4000-8000-000000000001'
    const dir = path.join(home, 'tui-thread-reference-capabilities')
    fs.mkdirSync(dir)
    const file = path.join(dir, id)
    fs.writeFileSync(file, '')
    addStateThreads(home, [{ id, rolloutPath: path.join(home, 'rollout.jsonl'), cwd: home }])
    const root = fakeProcess(51001, 1)
    const inspect = (picker: boolean) => resolveOwnedProcessSession(root, home, { CODEX_HOME: home }, new Map([[root.pid, root]]), picker)
    expect(inspect(true)).toBeNull()
    fs.utimesSync(file, 1400.05, 1400.05)
    expect(inspect(false)).toBeNull()
    expect(inspect(true)).toMatchObject({ sessionId: id, source: 'tui' })
    const peer = path.join(dir, '00000000-0000-4000-8000-000000000002')
    fs.writeFileSync(peer, '')
    fs.utimesSync(peer, 1400.07, 1400.07)
    expect(inspect(true)).toBeNull()
  })

  it('parses the startup pair from Codex per-process TUI logs', () => {
    const connected = '2026-12-27T13:13:19.971389Z DEBUG connected app-server platform has_platform_family=true'
    const frame = '2026-12-27T13:13:20.026557Z  INFO tui startup initial frame scheduled duration_ms=129'
    expect(parseTuiLogStartupWindow(`${connected}\n${frame}\n`)).toEqual({
      start: Date.parse('2026-12-27T13:13:19.971Z'),
      end: Date.parse('2026-12-27T13:13:20.026Z'),
    })
    expect(parseTuiLogStartupWindow(`${frame}\n${connected}\n`)).toBeNull()
    expect(parseTuiLogStartupWindow(`${connected}\n2026-12-27T13:13:21.000000Z  INFO tui startup initial frame scheduled\n`)).toBeNull()
  })

  it('resolves a shared-daemon resume picker from its own per-process TUI log', () => {
    const home = codexHomeWithLogs([])
    const id = '00000000-0000-4000-8000-000000000001'
    const startedAt = Date.parse('2026-12-27T13:13:15.000Z')
    const logDirectory = path.join(home, 'log', 'tui')
    fs.mkdirSync(logDirectory, { recursive: true })
    const logPath = path.join(logDirectory, 'launch.log')
    fs.writeFileSync(logPath, [
      '2026-12-27T13:13:19.971389Z DEBUG connected app-server platform has_platform_family=true',
      '2026-12-27T13:13:20.026557Z  INFO tui startup initial frame scheduled duration_ms=129',
    ].join('\n'))
    const capabilityDirectory = path.join(home, 'tui-thread-reference-capabilities')
    fs.mkdirSync(capabilityDirectory)
    const capability = path.join(capabilityDirectory, id)
    fs.writeFileSync(capability, '')
    const markerAt = Date.parse('2026-12-27T13:13:20.019Z') / 1000
    fs.utimesSync(capability, markerAt, markerAt)
    const rollout = path.join(home, 'rollout-shared.jsonl')
    fs.writeFileSync(rollout, '')
    addStateThreads(home, [{ id, rolloutPath: rollout, cwd: home }])
    const root = { ...fakeProcess(51001, 1), startedAt }
    const table = new Map([[root.pid, root]])
    const inspect = (paths: string[], process = root) => resolveOwnedProcessSession(
      process,
      home,
      { CODEX_HOME: home },
      new Map([[process.pid, process]]),
      true,
      () => paths,
    )

    expect(inspect([])).toBeNull()
    expect(inspect([logPath])).toMatchObject({ status: 'confirmed', source: 'tui', sessionId: id, rolloutPath: rollout })
    const replacement = { ...root, startedAt: Date.parse('2026-12-27T13:13:21.000Z') }
    expect(inspect([logPath], replacement)).toBeNull()
    expect(table.get(root.pid)).toBe(root)
  })

  it('keeps per-process TUI log ownership when the SQLite log database is absent', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-tui-file-only-'))
    directories.push(home)
    const id = '00000000-0000-4000-8000-000000000002'
    const startedAt = Date.parse('2026-12-27T13:13:15.000Z')
    const logDirectory = path.join(home, 'log', 'tui')
    fs.mkdirSync(logDirectory, { recursive: true })
    const logPath = path.join(logDirectory, 'launch.log')
    fs.writeFileSync(logPath, [
      '2026-12-27T13:13:19.971389Z DEBUG connected app-server platform has_platform_family=true',
      '2026-12-27T13:13:20.026557Z  INFO tui startup initial frame scheduled duration_ms=129',
    ].join('\n'))
    const capabilityDirectory = path.join(home, 'tui-thread-reference-capabilities')
    fs.mkdirSync(capabilityDirectory)
    const capability = path.join(capabilityDirectory, id)
    fs.writeFileSync(capability, '')
    const markerAt = Date.parse('2026-12-27T13:13:20.019Z') / 1000
    fs.utimesSync(capability, markerAt, markerAt)
    const rollout = path.join(home, 'rollout-shared.jsonl')
    fs.writeFileSync(rollout, '')
    addStateThreads(home, [{ id, rolloutPath: rollout, cwd: home }])
    const root = { ...fakeProcess(51001, 1), startedAt }

    expect(findCodexLogDatabase(home)).toBeNull()
    expect(resolveOwnedProcessSession(
      root,
      home,
      { CODEX_HOME: home },
      new Map([[root.pid, root]]),
      true,
      () => [logPath],
    )).toMatchObject({ status: 'confirmed', source: 'tui', sessionId: id, rolloutPath: rollout })
  })

  it('reads only structured active-transcript thread ids from TUI log tails', () => {
    const id = '00000000-0000-4000-8000-000000000003'
    const content = [
      `2026-12-27T13:13:20.078128Z DEBUG loading older transcript history page thread_id=${id} cursor={"requestedThreadId":"${id}"}`,
      '2026-12-27T13:13:31.694812Z TRACE push_delta: "thread_id=00000000-0000-4000-8000-000000000004"',
    ].join('\n')
    expect(parseTuiLogLatestThread(content)).toEqual({
      id,
      observedAt: Date.parse('2026-12-27T13:13:20.078Z'),
    })
    expect(parseTuiLogLatestThread('2026-12-27T13:13:20.078128Z TRACE push_delta: "thread_id=00000000-0000-4000-8000-000000000004"')).toBeNull()
  })

  it('follows an in-process transcript switch from the TUI log without SQLite TUI rows', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-tui-switch-'))
    directories.push(home)
    const originalId = '00000000-0000-4000-8000-000000000005'
    const nextId = '00000000-0000-4000-8000-000000000006'
    const startedAt = Date.parse('2026-12-27T12:00:00.000Z')
    const logDirectory = path.join(home, 'log', 'tui')
    fs.mkdirSync(logDirectory, { recursive: true })
    const logPath = path.join(logDirectory, 'launch.log')
    fs.writeFileSync(logPath, [
      '2026-12-27T12:00:01.000000Z DEBUG connected app-server platform has_platform_family=true',
      '2026-12-27T12:00:01.020000Z  INFO tui startup initial frame scheduled duration_ms=20',
      `2026-12-27T12:00:01.030000Z DEBUG loading older transcript history page thread_id=${originalId} cursor={"requestedThreadId":"${originalId}"}`,
      `2026-12-27T12:30:00.000000Z DEBUG loading older transcript history page thread_id=${nextId} cursor={"requestedThreadId":"${nextId}"}`,
    ].join('\n'))
    const rolloutOriginal = path.join(home, 'original.jsonl')
    const rolloutNext = path.join(home, 'next.jsonl')
    fs.writeFileSync(rolloutOriginal, '')
    fs.writeFileSync(rolloutNext, '')
    addStateThreads(home, [
      { id: originalId, rolloutPath: rolloutOriginal, cwd: home },
      { id: nextId, rolloutPath: rolloutNext, cwd: home },
    ])
    const root = { ...fakeProcess(51001, 1), startedAt }
    expect(resolveOwnedProcessSession(
      root,
      home,
      { CODEX_HOME: home },
      new Map([[root.pid, root]]),
      false,
      () => [logPath],
    )).toMatchObject({ status: 'confirmed', source: 'tui', sessionId: nextId, rolloutPath: rolloutNext })
  })

  it('finds evidence in the npm child family without borrowing adjacent windows', () => {
    const home = codexHomeWithLogs([
      { ts: 1_420, processUuid: 'pid:51003:daemon', threadId: 'thread-mine', target: 'session', body: '' },
      { ts: 1_430, processUuid: 'pid:52002:neighbor', threadId: 'thread-theirs', target: 'session', body: '' },
      { ts: 1_440, processUuid: 'pid:51006:tool', threadId: 'thread-tool', target: 'session', body: '' },
    ])
    const cwd = path.join(home, 'project')
    const mine = path.join(home, 'mine.jsonl')
    addStateThreads(home, [
      { id: 'thread-mine', rolloutPath: mine, cwd },
      { id: 'thread-theirs', rolloutPath: '/other.jsonl', cwd },
      { id: 'thread-tool', rolloutPath: '/tool.jsonl', cwd },
    ])
    const processes = [
      fakeProcess(51001, 1),
      fakeProcess(51002, 51001),
      fakeProcess(51003, 51002),
      fakeProcess(52001, 1),
      fakeProcess(52002, 52001),
      fakeProcess(51005, 51003, '/bin/zsh'),
      fakeProcess(51006, 51005),
    ]
    expect(resolveOwnedProcessSession(processes[0]!, cwd, { CODEX_HOME: home }, new Map(processes.map(child => [child.pid, child]))))
      .toMatchObject({ status: 'confirmed', source: 'process', sessionId: 'thread-mine', rolloutPath: mine })
  })

  it('uses recent TUI switching evidence and refuses ambiguous server activity', () => {
    const logs: LogRow[] = [
      { ts: 1_420, processUuid: 'pid:51002:daemon', threadId: 'thread-a', target: 'session', body: '' },
      { ts: 1_430, processUuid: 'pid:51002:daemon', threadId: 'thread-b', target: 'session', body: '' },
    ]
    const root = fakeProcess(51001, 1)
    const child = fakeProcess(51002, 51001)
    const table = new Map([[root.pid, root], [child.pid, child]])
    const home = codexHomeWithLogs(logs)
    addStateThreads(home, ['thread-a', 'thread-b'].map(id => ({ id, rolloutPath: '/fixture.jsonl', cwd: home })))
    expect(resolveOwnedProcessSession(root, home, { CODEX_HOME: home }, table)).toEqual({ status: 'ambiguous' })
    const switched = codexHomeWithLogs([
      ...logs,
      { ts: 1_440, tsNanos: 900_000_000, processUuid: 'pid:51001:tui', threadId: 'thread-a', target: 'codex_tui::app', body: '' },
      { ts: 1_450, processUuid: 'pid:51002:daemon', threadId: 'thread-b', target: 'session', body: '' },
    ])
    addStateThreads(switched, ['thread-a', 'thread-b'].map(id => ({ id, rolloutPath: '/fixture.jsonl', cwd: home })))
    expect(resolveOwnedProcessSession(root, home, { CODEX_HOME: switched }, table))
      .toMatchObject({ status: 'confirmed', source: 'tui', sessionId: 'thread-a', observedAt: 1_440_900 })
  })

  it('ignores malformed process rows and cycles while finding a descendant endpoint', () => {
    processSnapshot.stdout = '51001 51003\n51002 51001\n51003 51002\n51004junk 51001\n52001 1\n'
    const codexHome = codexHomeWithLogs([
      init(1_420, 'pid:51003:daemon', 'https://mine.example.com'),
      init(1_430, 'pid:51004:invalid', 'https://invalid.example.com'),
      init(1_440, 'pid:52001:neighbor', 'https://neighbor.example.com'),
    ])
    expect(resolveProcessEndpoint(51001, new Date(1_000_000), { CODEX_HOME: codexHome }))
      .toEqual({ url: 'https://mine.example.com', source: 'log-init' })
  })

  it('does not trust partial process output after a failed snapshot', () => {
    processSnapshot.stdout = '51002 51001\n'
    processSnapshot.status = 1
    const codexHome = codexHomeWithLogs([init(1_420, 'pid:51002:daemon', 'https://partial.example.com')])
    expect(resolveProcessEndpoint(51001, new Date(1_000_000), { CODEX_HOME: codexHome })).toBeNull()
  })

  it('bounds oversized descendant trees without adopting a partial family', () => {
    processSnapshot.stdout = Array.from({ length: 256 }, (_, i) => `${51002 + i} 51001`).join('\n')
    const codexHome = codexHomeWithLogs([init(1_420, 'pid:51002:daemon', 'https://partial.example.com')])
    expect(resolveProcessEndpoint(51001, new Date(1_000_000), { CODEX_HOME: codexHome })).toBeNull()
  })

  it('ignores a process launched before this HUD pane', () => {
    const codexHome = codexHomeWithLogs([init(2_000, `pid:${process.pid}:uuid`, 'https://stale.example.com/v1')])
    clock += 60_000
    // The row predates the launch, so it belongs to an earlier Codex run.
    expect(resolveProcessEndpoint(process.pid, new Date(9_000_000), { CODEX_HOME: codexHome }, clock)).toBeNull()
  })

  it('ignores another Codex process in the same log database', () => {
    const codexHome = codexHomeWithLogs([init(2_000, 'pid:999999:uuid', 'https://theirs.example.com/v1')])
    clock += 60_000
    expect(resolveProcessEndpoint(process.pid, new Date(1_000_000), { CODEX_HOME: codexHome }, clock)).toBeNull()
  })

  it('rejects a process id that is not a positive integer', () => {
    const codexHome = codexHomeWithLogs([init(2_000, 'pid:0:uuid', 'https://mine.example.com/v1')])
    clock += 60_000
    expect(resolveProcessEndpoint(0, new Date(1_000_000), { CODEX_HOME: codexHome }, clock)).toBeNull()
  })

  it('returns nothing when the Codex home holds no log database', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-endpoint-empty-'))
    directories.push(codexHome)
    expect(findCodexLogDatabase(codexHome)).toBeNull()
    expect(resolve(codexHome, 'thread-a')).toBeNull()
  })
})

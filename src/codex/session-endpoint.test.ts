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
  resolveProcessEndpoint,
  resolveProcessSession,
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
    expect(resolveProcessSession(
      process.pid,
      cwd,
      new Date(1_000_000),
      { CODEX_HOME: codexHome },
      clock,
    )).toEqual({ sessionId: 'thread-mine', rolloutPath: mine })
  })

  it('uses a unique thread created after launch when logs omit thread ids', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-project-'))
    directories.push(cwd)
    const mine = path.join(cwd, 'rollout-mine.jsonl')
    fs.writeFileSync(mine, '')
    const codexHome = codexHomeWithLogs([
      { ts: 2_000, processUuid: `pid:${process.pid}:tui`, threadId: null, target: 'codex_tui::app', body: '' },
    ])
    addStateThreads(codexHome, [
      { id: 'thread-mine', rolloutPath: mine, cwd, createdAtMs: 1_010_000 },
    ])
    expect(resolveProcessSession(
      process.pid,
      cwd,
      new Date(1_000_000),
      { CODEX_HOME: codexHome },
      1_020_000,
    )).toEqual({ sessionId: 'thread-mine', rolloutPath: mine })
  })

  it('rechecks ownership and refuses fallback for resume or absent process evidence', () => {
    const home = codexHomeWithLogs([
      { ts: 2_000, processUuid: 'pid:51001:tui', threadId: null, target: 'codex_tui::app', body: '' },
    ])
    const rolloutPath = path.join(home, 'rollout-window.jsonl')
    fs.writeFileSync(rolloutPath, '')
    addStateThreads(home, [{ id: 'thread-window', rolloutPath, cwd: home, createdAtMs: 1_001_000 }])
    processSnapshot.stdout = ''
    const resolve = (pid: number, guard: (candidate?: string) => boolean, since = 1_000_000) =>
      resolveProcessSession(pid, home, new Date(since), { CODEX_HOME: home }, 1_005_000, guard)

    expect(resolve(51001, () => true)?.rolloutPath).toBe(rolloutPath)
    expect(resolve(51001, candidate => candidate !== rolloutPath)).toBeNull()
    clearEndpointCaches()
    expect(resolve(51001, () => false)).toBeNull()
    expect(resolve(51002, () => true)).toBeNull()
    expect(resolve(51001, () => true, 1_002_000)).toBeNull()
  })

  it('does not guess when several new threads match the launch window', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-project-'))
    directories.push(cwd)
    const first = path.join(cwd, 'rollout-first.jsonl')
    const second = path.join(cwd, 'rollout-second.jsonl')
    fs.writeFileSync(first, '')
    fs.writeFileSync(second, '')
    const codexHome = codexHomeWithLogs([
      { ts: 2_000, processUuid: `pid:${process.pid}:tui`, threadId: null, target: 'codex_tui::app', body: '' },
    ])
    addStateThreads(codexHome, [
      { id: 'thread-first', rolloutPath: first, cwd, createdAtMs: 1_010_000 },
      { id: 'thread-second', rolloutPath: second, cwd, createdAtMs: 1_020_000 },
    ])
    expect(resolveProcessSession(
      process.pid,
      cwd,
      new Date(1_000_000),
      { CODEX_HOME: codexHome },
      1_030_000,
    )).toBeNull()
  })

  it('does not borrow another process session from the same cwd', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-project-'))
    directories.push(cwd)
    const theirs = path.join(cwd, 'rollout-theirs.jsonl')
    fs.writeFileSync(theirs, '')
    const codexHome = codexHomeWithLogs([
      { ts: 2_000, processUuid: 'pid:999999:theirs', threadId: 'thread-theirs', target: 'session', body: '' },
    ])
    addStateThreads(codexHome, [
      { id: 'thread-theirs', rolloutPath: theirs, cwd, createdAtMs: 2_000_000 },
    ])
    clock += 2_000
    expect(resolveProcessSession(
      process.pid,
      cwd,
      new Date(1_000_000),
      { CODEX_HOME: codexHome },
      clock,
    )).toBeNull()
  })

  it('discovers a delayed app-server rollout through multiple process generations', () => {
    processSnapshot.stdout = '51001 1\n51002 51001\n51003 51002\n51004 51003\n52001 1\n52002 52001\n'
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-project-'))
    directories.push(cwd)
    const mine = path.join(cwd, 'mine.jsonl')
    const theirs = path.join(cwd, 'theirs.jsonl')
    fs.writeFileSync(mine, '')
    fs.writeFileSync(theirs, '')
    const codexHome = codexHomeWithLogs([
      { ts: 1_420, processUuid: 'pid:51003:daemon', threadId: 'thread-mine', target: 'session', body: '' },
      { ts: 1_410, processUuid: 'pid:52002:neighbor', threadId: 'thread-theirs', target: 'session', body: '' },
    ])
    addStateThreads(codexHome, [
      { id: 'thread-mine', rolloutPath: mine, cwd, createdAtMs: 1_420_000 },
      { id: 'thread-theirs', rolloutPath: theirs, cwd, createdAtMs: 1_410_000 },
    ])
    expect(resolveProcessSession(51001, cwd, new Date(1_000_000), { CODEX_HOME: codexHome }))
      .toEqual({ sessionId: 'thread-mine', rolloutPath: mine })
  })

  it('does not guess between root threads owned by the same descendant server', () => {
    processSnapshot.stdout = '51001 1\n51002 51001\n51003 51002\n'
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-project-'))
    directories.push(cwd)
    const rollout = path.join(cwd, 'rollout.jsonl')
    fs.writeFileSync(rollout, '')
    const codexHome = codexHomeWithLogs([
      { ts: 1_420, processUuid: 'pid:51003:daemon', threadId: 'thread-a', target: 'session', body: '' },
      { ts: 1_430, processUuid: 'pid:51003:daemon', threadId: 'thread-b', target: 'session', body: '' },
    ])
    addStateThreads(codexHome, ['thread-a', 'thread-b'].map(id => ({ id, rolloutPath: rollout, cwd })))
    expect(resolveProcessSession(51001, cwd, new Date(1_000_000), { CODEX_HOME: codexHome })).toBeNull()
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

// @env node
import type { LiveProcess } from '../runtime/process-identity.js'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { getCodexHome, getHudStateDirectory } from '../config/paths.js'
import { isSameProcess, readProcessTable } from '../runtime/process-identity.js'
import { pruneTimedCache, setTimedCache } from '../runtime/timed-cache.js'

/**
 * Where an endpoint came from. `log-request` is a URL Codex posted to or
 * successfully connected to over WebSocket;
 * `log-init` is the provider Codex resolved when the session started, looked up
 * by session or, before a session exists, by the Codex process itself.
 */
export type EndpointSource = 'log-request' | 'log-init' | 'persisted'

export interface SessionEndpoint {
  url: string
  source: EndpointSource
}

const SESSION_ID_PATTERN = /^[\w-]{1,128}$/
const LOG_DATABASE_PATTERN = /^logs(?:_(\d+))?\.sqlite$/
const QUERY_TIMEOUT_MS = 750
const ENDPOINT_CACHE_MS = 30_000
const CACHE_MAX_AGE_MS = 30 * 60_000
const CACHE_MAX_ENTRIES = 256
const DATABASE_CACHE_MS = 30_000
const DATABASE_CACHE_MAX_ENTRIES = 32
const TUI_LOG_PATH_CACHE_MS = 60_000
const STORED_ENDPOINT_MAX_AGE_MS = 30 * 24 * 60 * 60_000
const STORED_ENDPOINT_MAX_ENTRIES = 256
const STORED_ENDPOINT_MAX_BYTES = 4 * 1024
// `ts` stores whole seconds, so several rows routinely share one value; the
// rowid tiebreak keeps "newest" meaning insertion order rather than scan order.
const NEWEST_FIRST = 'ORDER BY ts DESC, id DESC LIMIT 1'
const WEBSOCKET_CONNECTED = 'successfully connected to websocket: '

const endpointCache = new Map<string, { at: number, value: SessionEndpoint | null }>()
const databaseCache = new Map<string, { at: number, signature: number, value: string | null }>()
const tuiLogPathCache = new Map<string, { at: number, paths: string[] }>()

interface StoredEndpoint {
  version: 1
  origin: string
  evidenceSource: Exclude<EndpointSource, 'persisted'>
  observedAt: string
}

export interface CodexLogSchemaInspection {
  database: string | null
  columns: string[]
  endpointCompatible: boolean
  rateLimitCompatible: boolean
}

function storedEndpointDirectory(env: NodeJS.ProcessEnv): string {
  return path.join(getHudStateDirectory(env), 'session-endpoints')
}

function storedEndpointPath(sessionId: string, env: NodeJS.ProcessEnv): string {
  return path.join(storedEndpointDirectory(env), `${sessionId}.json`)
}

function readStoredEndpoint(sessionId: string, env: NodeJS.ProcessEnv, now: number): SessionEndpoint | null {
  const filePath = storedEndpointPath(sessionId, env)
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size > STORED_ENDPOINT_MAX_BYTES || now - stat.mtimeMs > STORED_ENDPOINT_MAX_AGE_MS) {
      return null
    }
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredEndpoint>
    const observedAt = typeof stored.observedAt === 'string' ? new Date(stored.observedAt) : null
    if (stored.version !== 1
      || typeof stored.origin !== 'string'
      || (stored.evidenceSource !== 'log-request' && stored.evidenceSource !== 'log-init')
      || !observedAt
      || Number.isNaN(observedAt.getTime())
      || now - observedAt.getTime() > STORED_ENDPOINT_MAX_AGE_MS) {
      return null
    }
    const origin = endpointOrigin(stored.origin)
    return origin ? { url: origin, source: 'persisted' } : null
  }
  catch {
    return null
  }
}

function pruneStoredEndpoints(directory: string, now: number): void {
  try {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && SESSION_ID_PATTERN.test(entry.name.replace(/\.json$/, '')))
      .map((entry) => {
        const filePath = path.join(directory, entry.name)
        return { filePath, mtimeMs: fs.statSync(filePath).mtimeMs }
      })
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
    for (const [index, entry] of entries.entries()) {
      if (index >= STORED_ENDPOINT_MAX_ENTRIES || now - entry.mtimeMs > STORED_ENDPOINT_MAX_AGE_MS) {
        fs.rmSync(entry.filePath, { force: true })
      }
    }
  }
  catch {
    // Endpoint evidence is an optional resilience cache.
  }
}

function writeStoredEndpoint(
  sessionId: string,
  endpoint: SessionEndpoint,
  env: NodeJS.ProcessEnv,
  now: number,
): void {
  if (endpoint.source === 'persisted') {
    return
  }
  const origin = endpointOrigin(endpoint.url)
  if (!origin) {
    return
  }
  const directory = storedEndpointDirectory(env)
  const filePath = storedEndpointPath(sessionId, env)
  const temporaryPath = `${filePath}.${process.pid}.tmp`
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stored: StoredEndpoint = {
      version: 1,
      origin,
      evidenceSource: endpoint.source,
      observedAt: new Date(now).toISOString(),
    }
    fs.writeFileSync(temporaryPath, `${JSON.stringify(stored)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temporaryPath, filePath)
    fs.chmodSync(filePath, 0o600)
    pruneStoredEndpoints(directory, now)
  }
  catch {
    try {
      fs.rmSync(temporaryPath, { force: true })
    }
    catch {
      // Endpoint evidence must never break the HUD.
    }
  }
}

export function clearEndpointCaches(): void {
  endpointCache.clear()
  databaseCache.clear()
  tuiLogPathCache.clear()
}

/**
 * Codex writes its tracing log to `logs_<schema>.sqlite`; pick the newest
 * schema so a Codex upgrade that bumps the suffix keeps working.
 */
export function findCodexLogDatabase(codexHome: string = getCodexHome()): string | null {
  return findVersionedDatabase(codexHome, LOG_DATABASE_PATTERN)
}

const STATE_DATABASE_PATTERN = /^state(?:_(\d+))?\.sqlite$/

/** Codex bumps the numeric state-database suffix across releases, like logs. */
export function findCodexStateDatabase(codexHome: string = getCodexHome()): string | null {
  return findVersionedDatabase(codexHome, STATE_DATABASE_PATTERN)
}

function findVersionedDatabase(codexHome: string, pattern: RegExp): string | null {
  const key = `${path.resolve(codexHome)}|${pattern.toString()}`
  let signature = 0
  try {
    signature = fs.statSync(codexHome).mtimeMs
  }
  catch {
    // A missing directory is handled by the scan below.
  }
  const cached = databaseCache.get(key)
  const cacheTtl = cached?.value ? DATABASE_CACHE_MS : 1_000
  if (cached && cached.signature === signature && Date.now() - cached.at < cacheTtl) {
    return cached.value
  }
  let best: { file: string, version: number } | null = null
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(codexHome, { withFileTypes: true })
  }
  catch {
    databaseCache.set(key, { at: Date.now(), signature, value: null })
    return null
  }
  for (const entry of entries) {
    const match = pattern.exec(entry.name)
    if (!match || !entry.isFile()) {
      continue
    }
    const version = Number(match[1] ?? 0)
    if (!best || version > best.version) {
      best = { file: path.join(codexHome, entry.name), version }
    }
  }
  const value = best?.file ?? null
  databaseCache.set(key, { at: Date.now(), signature, value })
  if (databaseCache.size > DATABASE_CACHE_MAX_ENTRIES) {
    databaseCache.delete(databaseCache.keys().next().value!)
  }
  return value
}

function query(database: string, sql: string, timeout = QUERY_TIMEOUT_MS): string[] {
  const result = spawnSync('sqlite3', ['-readonly', '-noheader', '-batch', database, sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout,
  })
  // sqlite3 aborts on the first failing statement but keeps whatever earlier
  // ones already printed, so a broken fallback query must not discard a good
  // answer from the query before it.
  return !result.error && typeof result.stdout === 'string' ? result.stdout.split('\n') : []
}

export function inspectCodexLogSchema(
  codexHome: string = getCodexHome(),
): CodexLogSchemaInspection {
  const database = findCodexLogDatabase(codexHome)
  if (!database) {
    return { database: null, columns: [], endpointCompatible: false, rateLimitCompatible: false }
  }
  const columns = query(database, 'SELECT name FROM pragma_table_info(\'logs\') ORDER BY cid;')
    .map(value => value.trim())
    .filter(Boolean)
  const available = new Set(columns)
  return {
    database,
    columns,
    endpointCompatible: ['id', 'ts', 'process_uuid', 'thread_id', 'target', 'feedback_log_body']
      .every(column => available.has(column)),
    rateLimitCompatible: ['id', 'ts', 'process_uuid', 'target', 'feedback_log_body']
      .every(column => available.has(column)),
  }
}

function firstUrl(value: string): string | null {
  const url = value.trim().split(/[\s"]/)[0]
  // Quota/auth consumers use the HTTP origin of the same WebSocket endpoint.
  if (url.startsWith('wss://'))
    return `https://${url.slice(6)}`
  if (url.startsWith('ws://'))
    return `http://${url.slice(5)}`
  return url.startsWith('http') ? url : null
}

export function endpointOrigin(value: string): string | null {
  try {
    return new URL(value).origin.toLowerCase()
  }
  catch {
    return null
  }
}

/** Only official OpenAI origins are authoritative for Codex subscription limits. */
export function isOfficialOpenAIEndpoint(value: string | null | undefined): boolean {
  if (!value) {
    return false
  }
  try {
    const hostname = new URL(value).hostname.toLowerCase()
    return hostname === 'api.openai.com'
      || hostname === 'chatgpt.com'
      || hostname.endsWith('.chatgpt.com')
  }
  catch {
    return false
  }
}

const INIT_ROW = [
  `SELECT 'init|' || substr(feedback_log_body, instr(feedback_log_body, 'base_url: Some("') + 16, 200)`,
  `  FROM logs`,
  ` WHERE thread_id IS NULL`,
  `   AND target = 'codex_core::session::session'`,
  `   AND instr(feedback_log_body, 'base_url: Some("') > 0`,
].join('\n')

/** `process_uuid` is `pid:<PID>:<uuid>`, so a PID is a prefix range on it. */
function processRange(pid: number): string {
  return `(process_uuid >= 'pid:${pid}:' AND process_uuid < 'pid:${pid};')`
}

/**
 * npm wrappers and managed app-server daemons can put the log writer several
 * generations below the launcher. Read one bounded snapshot and follow only
 * descendants; cwd alone cannot distinguish concurrent Codex sessions.
 */
function processFamily(pid: number): number[] {
  const result = spawnSync('ps', ['-axo', 'pid=,ppid='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: QUERY_TIMEOUT_MS,
  })
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return [pid]
  }
  const children = new Map<number, number[]>()
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (!match)
      continue
    const child = Number(match[1])
    const parent = Number(match[2])
    if (!Number.isSafeInteger(child) || child <= 0 || !Number.isSafeInteger(parent))
      continue
    const siblings = children.get(parent) ?? []
    siblings.push(child)
    children.set(parent, siblings)
  }
  const family = new Set([pid])
  for (const parent of family) {
    for (const child of children.get(parent) ?? []) {
      family.add(child)
      // Avoid an oversized SQL predicate on an unexpectedly large process tree.
      if (family.size > 256)
        return [pid]
    }
  }
  return [...family]
}

function shellSql(value: string): string {
  return value.replaceAll('\'', '\'\'')
}

interface StartupWindow {
  start: number
  end: number
}

/** Parse the startup pair Codex writes to its per-process TUI log. */
export function parseTuiLogStartupWindow(content: string): StartupWindow | null {
  let connectedAt: number | null = null
  for (const line of content.split(/\r?\n/)) {
    const stamp = /^(\d{4}-\d{2}-\d{2}T\S+)\s+/.exec(line)
    const observedAt = stamp ? Date.parse(stamp[1]!) : Number.NaN
    if (!Number.isFinite(observedAt))
      continue
    if (line.includes('connected app-server platform')) {
      connectedAt ??= observedAt
      continue
    }
    if (connectedAt !== null && line.includes('tui startup initial frame scheduled')) {
      return observedAt >= connectedAt && observedAt - connectedAt <= 1000
        ? { start: connectedAt, end: observedAt }
        : null
    }
  }
  return null
}

const TUI_LOG_HEAD_BYTES = 64 * 1024

function readTuiLogStartupWindow(filePath: string): StartupWindow | null {
  let fd: number | null = null
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size === 0)
      return null
    const length = Math.min(stat.size, TUI_LOG_HEAD_BYTES)
    const buffer = Buffer.allocUnsafe(length)
    fd = fs.openSync(filePath, 'r')
    const bytes = fs.readSync(fd, buffer, 0, length, 0)
    return parseTuiLogStartupWindow(buffer.subarray(0, bytes).toString('utf8'))
  }
  catch {
    return null
  }
  finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      }
      catch {
        // Closing a read-only diagnostics handle must not affect the HUD.
      }
    }
  }
}

function canonicalPath(value: string): string {
  try {
    return fs.realpathSync.native(value)
  }
  catch {
    return path.resolve(value)
  }
}

/** Only logs currently held open by this Codex process are usable evidence. */
export function openCodexTuiLogPaths(codexHome: string, pid: number): string[] {
  const directory = canonicalPath(path.join(codexHome, 'log', 'tui'))
  const cacheKey = `${directory}:${pid}`
  const cached = tuiLogPathCache.get(cacheKey)
  if (cached && Date.now() - cached.at < TUI_LOG_PATH_CACHE_MS)
    return [...cached.paths]
  const paths = new Set<string>()
  const accept = (value: string): void => {
    const candidate = canonicalPath(value)
    if (candidate.endsWith('.log') && path.dirname(candidate) === directory)
      paths.add(candidate)
  }
  if (process.platform === 'linux') {
    try {
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        try {
          accept(fs.readlinkSync(`/proc/${pid}/fd/${fd}`))
        }
        catch {
          // File descriptors can close while the snapshot is being read.
        }
      }
    }
    catch {
      tuiLogPathCache.delete(cacheKey)
      return []
    }
    const result = [...paths]
    tuiLogPathCache.set(cacheKey, { at: Date.now(), paths: result })
    return [...result]
  }
  let lsof = 'lsof'
  for (const candidate of ['/usr/sbin/lsof', '/usr/bin/lsof']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      lsof = candidate
      break
    }
    catch {
      // Try the next standard location before falling back to PATH.
    }
  }
  const result = spawnSync(lsof, ['-a', '-p', String(pid), '-Fn'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: QUERY_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  })
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    tuiLogPathCache.delete(cacheKey)
    return []
  }
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('n'))
      accept(line.slice(1))
  }
  const resultPaths = [...paths]
  tuiLogPathCache.set(cacheKey, { at: Date.now(), paths: resultPaths })
  return [...resultPaths]
}

const TUI_LATEST_THREAD = /^(\d{4}-\d{2}-\d{2}T\S+)\s+\S+\s+loading older transcript history page thread_id=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i
const TUI_LOG_TAIL_BYTES = 128 * 1024

/** Parse the newest explicit active-transcript thread id from a TUI log tail. */
export function parseTuiLogLatestThread(content: string): { id: string, observedAt: number } | null {
  let latest: { id: string, observedAt: number } | null = null
  for (const line of content.split(/\r?\n/)) {
    const match = TUI_LATEST_THREAD.exec(line)
    if (!match)
      continue
    const observedAt = Date.parse(match[1]!)
    if (!Number.isFinite(observedAt))
      continue
    latest = { id: match[2]!.toLowerCase(), observedAt }
  }
  return latest
}

function readTuiLogLatestThread(filePath: string, startedAt: number): { id: string, observedAt: number } | null {
  let fd: number | null = null
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size === 0)
      return null
    const length = Math.min(stat.size, TUI_LOG_TAIL_BYTES)
    const buffer = Buffer.allocUnsafe(length)
    fd = fs.openSync(filePath, 'r')
    const bytes = fs.readSync(fd, buffer, 0, length, stat.size - length)
    const latest = parseTuiLogLatestThread(buffer.subarray(0, bytes).toString('utf8'))
    return latest && latest.observedAt >= startedAt - 1000 ? latest : null
  }
  catch {
    return null
  }
  finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      }
      catch {
        // Closing a read-only diagnostics handle must not affect the HUD.
      }
    }
  }
}

function uniqueCapabilityMarker(home: string, start: number, end: number): string | null {
  const directory = path.join(home, 'tui-thread-reference-capabilities')
  try {
    const ids = fs.readdirSync(directory).filter((id) => {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        return false
      const stat = fs.lstatSync(path.join(directory, id))
      return stat.isFile() && stat.mtimeMs >= start && stat.mtimeMs < end + 1
    })
    return ids.length === 1 ? ids[0]! : null
  }
  catch {
    // Older clients may not publish capability markers.
    return null
  }
}

export type OwnedProcessSession = { status: 'ambiguous' } | {
  status: 'confirmed'
  source: 'tui' | 'process'
  sessionId: string
  rolloutPath: string
  observedAt: number
}

// Some shared-server clients omit thread_id. Codex touches the selected
// thread's capability marker between connecting and scheduling its first
// frame. Require both events from the same PID and a unique marker inside
// that interval. A recent rollout or a matching directory alone proves nothing.
function resumedThread(
  home: string,
  logs: string | null,
  member: LiveProcess,
  tuiLogPaths: (codexHome: string, pid: number) => string[] = openCodexTuiLogPaths,
) {
  const rows = logs
    ? query(logs, [
        'SELECT ts * 1000 + ts_nanos / 1000000,',
        'CASE WHEN feedback_log_body LIKE \'connected app-server platform%\' THEN \'connect\'',
        'WHEN feedback_log_body LIKE \'tui startup initial frame scheduled%\' THEN \'frame\' END',
        `FROM logs WHERE thread_id IS NULL AND ${processRange(member.pid)}`,
        `AND ts > ${Math.floor(member.startedAt / 1000)} AND target = 'codex_tui::app::startup'`,
        'ORDER BY ts, ts_nanos LIMIT 3;',
      ].join(' ')).filter(Boolean)
    : []
  let window: StartupWindow | null = rows.length === 2 && rows[0]?.endsWith('|connect') && rows[1]?.endsWith('|frame')
    ? { start: Number(rows[0].split('|')[0]), end: Number(rows[1].split('|')[0]) }
    : null
  if (window && !(window.end >= window.start && window.end - window.start <= 1000))
    window = null
  if (!window) {
    for (const logPath of tuiLogPaths(home, member.pid)) {
      const candidate = readTuiLogStartupWindow(logPath)
      if (!candidate || candidate.start < member.startedAt - 1000)
        continue
      if (window && (window.start !== candidate.start || window.end !== candidate.end))
        return null
      window = candidate
    }
  }
  if (!window)
    return null
  const id = uniqueCapabilityMarker(home, window.start, window.end)
  return id ? { id, observedAt: window.end, source: 'tui' } : null
}

/** Find thread evidence emitted by this launch's Codex processes. */
export function resolveOwnedProcessSession(
  codex: LiveProcess,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  table = readProcessTable() as ReadonlyMap<number, LiveProcess> | null,
  resumePicker = false,
  tuiLogPaths: (codexHome: string, pid: number) => string[] = openCodexTuiLogPaths,
): OwnedProcessSession | null {
  const home = getCodexHome(env)
  const logs = findCodexLogDatabase(home)
  const state = findCodexStateDatabase(home)
  if (!state || !table || !isSameProcess(codex, table.get(codex.pid)))
    return null

  // The npm launcher and the native Codex process can have separate PIDs.
  // Only walk through Codex wrappers, never through arbitrary tool processes.
  const family = new Map([[codex.pid, codex]])
  for (const parent of family.values()) {
    for (const child of table.values()) {
      if (child.parentPid === parent.pid && /(?:^|[/ ])codex(?:\.js)?(?: |$)/.test(child.command)) {
        family.set(child.pid, child)
        if (family.size > 16)
          return null
      }
    }
  }
  const ranges = [...family.values()].map(member => (
    // ps exposes whole seconds on macOS. Skip the first second to exclude
    // rows from an earlier process that could have used the same PID.
    `(${processRange(member.pid)} AND ts > ${Math.floor(member.startedAt / 1_000)})`
  )).join(' OR ')
  const rows = logs
    ? query(logs, [
        'SELECT printf(\'%s|%d|%d|%s\', thread_id, ts, ts_nanos,',
        '             CASE WHEN target LIKE \'codex_tui::%\' THEN \'tui\' ELSE \'process\' END)',
        '  FROM logs',
        ' WHERE thread_id IS NOT NULL',
        `   AND (${ranges})`,
        ' ORDER BY ts DESC, ts_nanos DESC, id DESC',
        ' LIMIT 128;',
      ].join('\n'), QUERY_TIMEOUT_MS)
    : []
  const evidence = rows.flatMap((row) => {
    const [id, seconds, nanos, source] = row.split('|')
    const observedAt = Number(seconds) * 1000 + Math.floor(Number(nanos) / 1_000_000)
    return id && SESSION_ID_PATTERN.test(id) && Number.isFinite(observedAt) && (source === 'tui' || source === 'process')
      ? [{ id, observedAt, source }]
      : []
  })
  if (evidence.length === 0 || evidence.every(item => item.source !== 'tui')) {
    const fileEvidence = new Map<string, { id: string, observedAt: number, source: 'tui' }>()
    for (const member of family.values()) {
      for (const logPath of tuiLogPaths(home, member.pid)) {
        const latest = readTuiLogLatestThread(logPath, member.startedAt)
        if (!latest)
          continue
        const previous = fileEvidence.get(latest.id)
        if (!previous || latest.observedAt > previous.observedAt)
          fileEvidence.set(latest.id, { ...latest, source: 'tui' })
      }
    }
    evidence.push(...fileEvidence.values())
    evidence.sort((left, right) => right.observedAt - left.observedAt)
  }
  if (resumePicker && evidence.length === 0) {
    for (const member of family.values()) {
      const selected = resumedThread(home, logs, member, tuiLogPaths)
      if (selected)
        evidence.push(selected)
    }
    if (evidence.length > 1)
      return { status: 'ambiguous' }
  }
  if (evidence.length === 0)
    return null

  const ids = [...new Set(evidence.map(item => item.id))]
  const roots = new Map<string, string>()
  for (const row of query(state, [
    'SELECT id || \'|\' || rollout_path FROM threads',
    ` WHERE id IN (${ids.map(id => `'${shellSql(id)}'`).join(',')})`,
    `   AND cwd = '${shellSql(cwd)}'`,
    '   AND (thread_source = \'user\' OR thread_source IS NULL)',
    '   AND (agent_path IS NULL OR agent_path = \'\');',
  ].join('\n'), QUERY_TIMEOUT_MS)) {
    const separator = row.indexOf('|')
    if (separator > 0)
      roots.set(row.slice(0, separator), row.slice(separator + 1))
  }
  const tui = evidence.find(item => item.source === 'tui' && roots.has(item.id))
  if (!tui && roots.size > 1)
    return { status: 'ambiguous' }
  const match = tui ?? evidence.find(item => roots.has(item.id))
  return match
    ? { status: 'confirmed', source: match.source as 'tui' | 'process', sessionId: match.id, rolloutPath: roots.get(match.id)!, observedAt: match.observedAt }
    : null
}

/**
 * The endpoint of a Codex process that has not created a session yet. Codex
 * writes no rollout until the first message, so between launch and that message
 * the process is the only thing the HUD can key on.
 *
 * `since` bounds the scan to this launch: the timestamp column is the indexed
 * one, and without a bound the lookup walks every threadless row ever logged.
 */
export function resolveProcessEndpoint(
  codexPid: number,
  since: Date,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): SessionEndpoint | null {
  if (!Number.isInteger(codexPid) || codexPid <= 0) {
    return null
  }
  const codexHome = getCodexHome(env)
  const cacheKey = `${codexHome}:pid:${codexPid}:${since.getTime()}`
  const cached = endpointCache.get(cacheKey)
  if (cached && now - cached.at < ENDPOINT_CACHE_MS) {
    return cached.value ? { ...cached.value } : null
  }
  const database = findCodexLogDatabase(codexHome)
  const ranges = database ? processFamily(codexPid).map(processRange).join(' OR ') : ''
  const lines = ranges
    ? query(database as string, [
        INIT_ROW,
        `   AND ts >= ${Math.floor(since.getTime() / 1_000) - 60}`,
        `   AND (${ranges})`,
        ` ${NEWEST_FIRST};`,
      ].join('\n'))
    : []
  let value: SessionEndpoint | null = null
  for (const line of lines) {
    const url = line.startsWith('init|') ? firstUrl(line.slice(5)) : null
    if (url) {
      value = { url, source: 'log-init' }
      break
    }
  }
  // Codex tracing logs are bounded and may evict the process init row while
  // the process is still alive. A missing refresh is not evidence that the
  // already-confirmed endpoint changed.
  value ??= cached?.value ?? null
  sweep(now)
  setTimedCache(endpointCache, cacheKey, { at: now, value }, CACHE_MAX_AGE_MS, CACHE_MAX_ENTRIES)
  return value ? { ...value } : null
}

function sweep(now: number): void {
  pruneTimedCache(endpointCache, now, CACHE_MAX_AGE_MS, CACHE_MAX_ENTRIES)
}

/**
 * The session id doubles as the tracing `thread_id`, so Codex's own log is the
 * only record of which endpoint a session really used: `config.toml` may have
 * been rewritten since, and the rollout stores just the provider id.
 *
 * Both queries are index-backed. `AND thread_id IS NULL` on the second one is
 * load-bearing for speed, not only correctness: without it the lookup degrades
 * to a full scan of a multi-hundred-megabyte table on the render path.
 */
export function resolveSessionEndpoint(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): SessionEndpoint | null {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    return null
  }
  const codexHome = getCodexHome(env)
  const cacheKey = `${codexHome}:${sessionId}`
  const cached = endpointCache.get(cacheKey)
  if (cached && now - cached.at < ENDPOINT_CACHE_MS) {
    return cached.value ? { ...cached.value } : null
  }
  const remember = (value: SessionEndpoint | null): SessionEndpoint | null => {
    if (value) {
      writeStoredEndpoint(sessionId, value, env, now)
    }
    sweep(now)
    setTimedCache(endpointCache, cacheKey, { at: now, value }, CACHE_MAX_AGE_MS, CACHE_MAX_ENTRIES)
    return value ? { ...value } : null
  }
  const database = findCodexLogDatabase(codexHome)
  if (!database) {
    return remember(cached?.value ?? readStoredEndpoint(sessionId, env, now))
  }
  const lines = query(database, [
    `SELECT 'request|' || CASE`,
    ` WHEN target = 'codex_api::endpoint::responses_websocket'`,
    ` THEN substr(feedback_log_body, instr(feedback_log_body, '${WEBSOCKET_CONNECTED}') + ${WEBSOCKET_CONNECTED.length}, 200)`,
    ` ELSE substr(feedback_log_body, instr(feedback_log_body, 'url=') + 4, 200) END`,
    `  FROM logs`,
    ` WHERE thread_id = '${sessionId}'`,
    `   AND ((target IN ('codex_http_client::default_client', 'codex_http_client::client')`,
    `         AND instr(feedback_log_body, 'url=') > 0)`,
    `     OR (target = 'codex_api::endpoint::responses_websocket'`,
    `         AND instr(feedback_log_body, '${WEBSOCKET_CONNECTED}') > 0))`,
    ` ${NEWEST_FIRST};`,
    // One Codex process can host several sessions in turn, each writing its own
    // threadless init row, so bound the fallback to this thread's own lifetime.
    INIT_ROW,
    `   AND process_uuid = (SELECT process_uuid FROM logs WHERE thread_id = '${sessionId}' ${NEWEST_FIRST})`,
    `   AND ts <= (SELECT min(ts) FROM logs WHERE thread_id = '${sessionId}')`,
    ` ${NEWEST_FIRST};`,
  ].join('\n'))
  let fallback: SessionEndpoint | null = null
  for (const line of lines) {
    const separator = line.indexOf('|')
    if (separator < 0) {
      continue
    }
    const tag = line.slice(0, separator)
    const url = firstUrl(line.slice(separator + 1))
    if (!url) {
      continue
    }
    if (tag === 'request') {
      return remember({ url, source: 'log-request' })
    }
    if (tag === 'init' && !fallback) {
      fallback = { url, source: 'log-init' }
    }
  }
  // The log database has bounded retention. Long-running sessions can outlive
  // both their request and init rows, so keep the last confirmed endpoint when
  // a refresh has no newer positive evidence.
  return remember(fallback ?? cached?.value ?? readStoredEndpoint(sessionId, env, now))
}

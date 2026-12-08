// @env node
import type { SessionInfo } from '../types/state.js'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'
import { getCodexHome } from '../config/paths.js'
import { setTimedCache } from '../runtime/timed-cache.js'
import { findCodexStateDatabase } from './session-endpoint.js'

interface SelectedModel {
  model: string
  reasoningEffort?: string
  updatedAt: number
}

const MODEL_QUERY_CACHE_MS = 5_000
const cache = new Map<string, { at: number, mtimeMs: number, value: SelectedModel | null }>()

function latestDatabaseMtime(database: string): number {
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(database).mtimeMs
  }
  catch {
    return 0
  }
  try {
    mtimeMs = Math.max(mtimeMs, fs.statSync(`${database}-wal`).mtimeMs)
  }
  catch {
    // WAL is optional; the main database mtime still invalidates the cache.
  }
  return mtimeMs
}

/** Read the selected settings for this exact thread, independently of its running turn. */
export function readSelectedModel(session: SessionInfo, env = process.env, now = Date.now()): SelectedModel | null {
  const database = findCodexStateDatabase(getCodexHome(env))
  if (!/^[\w-]{1,128}$/.test(session.id) || !database)
    return null
  const key = `${database}:${session.id}`
  const mtimeMs = latestDatabaseMtime(database)
  const cached = cache.get(key)
  let value = cached?.value ?? null
  if (!cached || now - cached.at >= MODEL_QUERY_CACHE_MS || cached.mtimeMs !== mtimeMs) {
    value = null
    try {
      const result = spawnSync('sqlite3', ['-readonly', '-json', database, `SELECT model, reasoning_effort, updated_at_ms FROM threads WHERE id = '${session.id}' LIMIT 1;`], { encoding: 'utf8', timeout: 750, maxBuffer: 64 * 1024, windowsHide: true })
      if (result.status === 0) {
        const row = JSON.parse(result.stdout || '[]')[0]
        if (typeof row?.model === 'string' && row.model.trim() && Number.isFinite(row.updated_at_ms)) {
          value = {
            model: row.model,
            reasoningEffort: typeof row.reasoning_effort === 'string' ? row.reasoning_effort : undefined,
            updatedAt: row.updated_at_ms,
          }
        }
      }
    }
    catch {
      // Missing SQLite, old schemas, and unavailable databases retain rollout behavior.
    }
    setTimedCache(cache, key, { at: now, mtimeMs, value }, 60_000, 256)
  }
  if (value && value.updatedAt >= (session.modelObservedAt?.getTime() ?? session.startTime.getTime()))
    return { ...value }
  return null
}

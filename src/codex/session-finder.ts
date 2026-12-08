import type { SessionSource } from '../types/rollout.js'
// @env node
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { getCodexHome } from '../config/paths.js'
import { readFirstLine } from './jsonl-tail.js'

const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

export interface SessionCandidate {
  path: string
  sessionId: string
  cwd: string
  startTime: Date
  mtimeMs: number
  source?: SessionSource
  parentThreadId?: string
  agentPath?: string
  agentNickname?: string
  agentRole?: string
}

export interface FindSessionOptions {
  cwd: string
  codexHome?: string
  launchedAfter?: Date | null
  allowModifiedBeforeLaunch?: boolean
  maxAgeMs?: number
  now?: Date
}

function realPath(value: string): string {
  try {
    return fs.realpathSync.native(value)
  }
  catch {
    return path.resolve(value)
  }
}

function normalizedPath(value: string): string {
  const resolved = realPath(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function collectRolloutPaths(directory: string, output: string[]): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  }
  catch {
    return
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      collectRolloutPaths(entryPath, output)
    }
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
      output.push(entryPath)
    }
  }
}

export function isSubagentSource(source: SessionSource | undefined): boolean {
  if (!source || typeof source === 'string') {
    return typeof source === 'string' && source.toLowerCase().includes('subagent')
  }
  return 'subagent' in source || 'thread_spawn' in source
}

function threadSpawnMetadata(source: unknown): Record<string, unknown> | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return null
  }
  const sourceRecord = source as Record<string, unknown>
  const subagent = sourceRecord.subagent
  if (subagent && typeof subagent === 'object' && !Array.isArray(subagent)) {
    const threadSpawn = (subagent as Record<string, unknown>).thread_spawn
    if (threadSpawn && typeof threadSpawn === 'object' && !Array.isArray(threadSpawn)) {
      return threadSpawn as Record<string, unknown>
    }
  }
  const direct = sourceRecord.thread_spawn
  return direct && typeof direct === 'object' && !Array.isArray(direct)
    ? direct as Record<string, unknown>
    : null
}

const candidateCache = new Map<string, { mtimeMs: number, size: number, candidate: SessionCandidate | null }>()
const pathListCache = new Map<string, { at: number, signature: number, paths: string[] }>()
const MAX_CANDIDATE_CACHE_ENTRIES = 2_048
const SESSION_PATH_CACHE_MS = 5_000

function sessionDirectorySignature(codexHome: string): number {
  const sessionsDirectory = path.join(codexHome, 'sessions')
  let signature = 0
  const visit = (directory: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue
      }
      const child = path.join(directory, entry.name)
      try {
        signature = Math.max(signature, fs.statSync(child).mtimeMs)
      }
      catch {
        // A concurrently removed date directory cannot invalidate the cache.
      }
      visit(child)
    }
  }
  try {
    signature = fs.statSync(sessionsDirectory).mtimeMs
  }
  catch {
    return 0
  }
  visit(sessionsDirectory)
  return signature
}

export function readSessionCandidate(filePath: string): SessionCandidate | null {
  try {
    // Session metadata is the first line only; cache by file version so a
    // renderer or discovery poll does not reopen every old rollout.
    const stat = fs.statSync(filePath)
    const cached = candidateCache.get(filePath)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.candidate
    }
    const line = readFirstLine(filePath)
    if (!line) {
      candidateCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, candidate: null })
      return null
    }
    const entry = JSON.parse(line) as {
      type?: string
      timestamp?: string
      payload?: Record<string, unknown>
    }
    if (entry.type !== 'session_meta' || !entry.payload) {
      candidateCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, candidate: null })
      return null
    }
    const payload = entry.payload
    const sessionId = payload.session_id ?? payload.id
    const cwd = payload.cwd
    if (typeof sessionId !== 'string' || typeof cwd !== 'string') {
      candidateCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, candidate: null })
      return null
    }
    const startTime = new Date(
      typeof payload.timestamp === 'string'
        ? payload.timestamp
        : entry.timestamp ?? stat.mtimeMs,
    )
    const source = (payload.thread_source ?? payload.source) as SessionSource | undefined
    const threadSpawn = threadSpawnMetadata(source)
    const candidate: SessionCandidate = {
      path: filePath,
      sessionId,
      cwd,
      startTime: Number.isNaN(startTime.getTime()) ? new Date(stat.mtimeMs) : startTime,
      mtimeMs: stat.mtimeMs,
      source,
      parentThreadId: typeof (payload.parent_thread_id ?? threadSpawn?.parent_thread_id) === 'string'
        ? (payload.parent_thread_id ?? threadSpawn?.parent_thread_id) as string
        : undefined,
      agentPath: typeof (payload.agent_path ?? threadSpawn?.agent_path) === 'string'
        ? (payload.agent_path ?? threadSpawn?.agent_path) as string
        : undefined,
      agentNickname: typeof threadSpawn?.agent_nickname === 'string' ? threadSpawn.agent_nickname : undefined,
      agentRole: typeof threadSpawn?.agent_role === 'string' ? threadSpawn.agent_role : undefined,
    }
    candidateCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, candidate })
    if (candidateCache.size > MAX_CANDIDATE_CACHE_ENTRIES) {
      candidateCache.delete(candidateCache.keys().next().value!)
    }
    return candidate
  }
  catch {
    candidateCache.delete(filePath)
    return null
  }
}

function listRolloutPaths(codexHome: string, fresh: boolean): string[] {
  const key = path.resolve(codexHome)
  let signature = 0
  if (!fresh) {
    const cached = pathListCache.get(key)
    signature = sessionDirectorySignature(codexHome)
    if (cached && Date.now() - cached.at < SESSION_PATH_CACHE_MS && cached.signature === signature) {
      return cached.paths
    }
  }
  const paths: string[] = []
  collectRolloutPaths(path.join(codexHome, 'sessions'), paths)
  if (!fresh) {
    pathListCache.set(key, { at: Date.now(), signature, paths })
    if (pathListCache.size > 32) {
      pathListCache.delete(pathListCache.keys().next().value!)
    }
  }
  return paths
}

export function listSessionCandidates(
  codexHome = getCodexHome(),
  options: { fresh?: boolean } = {},
): SessionCandidate[] {
  return listRolloutPaths(codexHome, options.fresh === true).flatMap((filePath) => {
    const candidate = readSessionCandidate(filePath)
    return candidate ? [candidate] : []
  })
}

export function findActiveSession(options: FindSessionOptions): SessionCandidate | null {
  const now = options.now ?? new Date()
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const launchedAfterMs = options.launchedAfter?.getTime() ?? 0
  const allowModifiedBeforeLaunch = options.allowModifiedBeforeLaunch ?? true
  const projectCwd = normalizedPath(options.cwd)
  const candidates = listSessionCandidates(options.codexHome)
    .filter(candidate => !isSubagentSource(candidate.source))
    .filter(candidate => normalizedPath(candidate.cwd) === projectCwd)
    .filter(candidate => candidate.mtimeMs >= now.getTime() - maxAgeMs)
    .filter(candidate => candidate.startTime.getTime() >= launchedAfterMs
      || (allowModifiedBeforeLaunch && candidate.mtimeMs >= launchedAfterMs))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
  return candidates[0] ?? null
}

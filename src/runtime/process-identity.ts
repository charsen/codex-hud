// @env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'

export interface ProcessIdentity {
  pid: number
  birth: string
}

export interface LiveProcess extends ProcessIdentity {
  parentPid: number
  startedAt: number
  command: string
}

export function readProcessTable(pids?: number[]): Map<number, LiveProcess> | null {
  if (pids && pids.length === 0)
    return new Map()
  const result = spawnSync('/bin/ps', [
    '-ww',
    ...(pids ? ['-p', [...new Set(pids)].join(',')] : ['-ax']),
    '-o',
    'pid=,ppid=,lstart=,stat=,command=',
  ], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 1000, maxBuffer: 8 * 1024 * 1024 })
  // ps with a PID filter returns 1 with no rows after the process exits.
  if (result.status !== 0 && !(pids && result.status === 1 && !result.stderr && !result.stdout?.trim()))
    return null
  const table = new Map<number, LiveProcess>()
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d{2}:\d{2}:\d{2} \d{4})\s+(\S+)\s+(\S.*)$/.exec(line)
    if (!match || match[4]!.startsWith('Z'))
      continue
    const pid = Number(match[1])
    const startedAt = Date.parse(match[3]!)
    if (!Number.isFinite(startedAt))
      continue
    let birth = String(startedAt)
    if (process.platform === 'linux') {
      try {
        // Linux exposes ticks since boot, with finer precision than ps.
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
        const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
        if (ticks && /^\d+$/.test(ticks))
          birth = `${startedAt}:${ticks}`
      }
      catch {
        continue
      }
    }
    table.set(pid, { pid, parentPid: Number(match[2]), birth, startedAt, command: match[5]! })
  }
  return table
}

export function isSameProcess(identity: ProcessIdentity, live?: LiveProcess): boolean {
  return live?.pid === identity.pid && live.birth === identity.birth
}

export function processAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export function processDescendsFrom(table: ReadonlyMap<number, LiveProcess>, pid: number, ancestor: number): boolean {
  const visited = new Set<number>()
  while (pid > 0 && !visited.has(pid)) {
    if (pid === ancestor)
      return true
    visited.add(pid)
    pid = table.get(pid)?.parentPid ?? 0
  }
  return false
}

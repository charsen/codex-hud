// @env node
import fs from 'node:fs'
import process from 'node:process'
import { getCodexHome } from '../config/paths.js'
import { inspectTmuxWindows } from '../runtime/managed-windows.js'
import { readProcessTable } from '../runtime/process-identity.js'
import {
  claimedByAnotherWindow,
  findRootSessionById,
  normalizedPath,
  readSessionBinding,
  updateSessionBinding,
  verifiedBindingProcess,
} from '../runtime/session-binding.js'

/** Explicit identity is required: cwd/mtime cannot identify a shared-server TUI. */
export function runBind(args: string[], env: NodeJS.ProcessEnv = process.env): number {
  let cwd = process.cwd()
  let sessionId = env.CODEX_THREAD_ID
  let bindingPath: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    if (!['--cwd', '--session-id', '--session-binding'].includes(option) || !args[index + 1]) {
      throw new Error(`Invalid bind option: ${option}`)
    }
    const value = args[++index]
    if (option === '--cwd')
      cwd = value
    else if (option === '--session-id')
      sessionId = value
    else
      bindingPath = value
  }
  if (!bindingPath || !fs.existsSync(bindingPath)) {
    throw new Error('bind requires an existing --session-binding file.')
  }
  if (!sessionId) {
    throw new Error('bind requires --session-id or CODEX_THREAD_ID.')
  }
  const session = findRootSessionById(cwd, sessionId, getCodexHome(env))
  if (!session) {
    throw new Error('The requested root session was not found in this project.')
  }
  const previous = readSessionBinding(bindingPath)
  const inventory = previous?.owner ? null : inspectTmuxWindows(env)
  const recovery = inventory?.windows.find(window => window.bindingPath === bindingPath)?.recovery
  const binding = previous?.owner ? previous : recovery
  const table = binding?.owner && binding.codex ? readProcessTable([binding.owner.pid, binding.codex.pid]) : null
  if (!binding || !verifiedBindingProcess(binding, table).live || binding.cwd !== normalizedPath(cwd)) {
    throw new Error('The binding has no verified live Codex process in this project.')
  }
  if (claimedByAnotherWindow(bindingPath, sessionId, binding.cwd, env)) {
    throw new Error('The root session is already bound to another live HUD window.')
  }
  if (!updateSessionBinding(bindingPath, previous, {
    ...binding,
    rolloutPath: session.path,
    thread: { id: sessionId, source: 'manual', confirmedAt: Date.now() },
  })) {
    throw new Error('The binding changed during repair. Run bind again.')
  }
  process.stdout.write(`HUD bound to session ${session.sessionId}.\n`)
  return 0
}

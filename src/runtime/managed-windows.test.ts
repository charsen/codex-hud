// @env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnoseWindows } from '../commands/doctor-windows.js'
import { inspectManagedInstall, runInstall } from '../commands/install.js'
import { loadConfig } from '../config/load.js'
import { inspectTmuxWindows, reclaimHudState } from './managed-windows.js'
import { readProcessTable } from './process-identity.js'
import { shellCommand } from './process.js'
import { createSessionBindingPath, normalizedPath, writeSessionBinding } from './session-binding.js'
import { createTmuxRunner } from './tmux.js'

const directories: string[] = []
const runners: Array<ReturnType<typeof createTmuxRunner>> = []
const hasTmux = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0

afterEach(() => {
  for (const runner of runners.splice(0))
    runner.run(['kill-server'])
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function fixture() {
  const home = fs.mkdtempSync('/tmp/hud-windows-')
  directories.push(home)
  vi.stubEnv('CODEX_HOME', home)
  vi.stubEnv('TMUX', '')
  vi.stubEnv('TMUX_PANE', '')
  vi.stubEnv('TMUX_TMPDIR', home)
  vi.stubEnv('CODEX_HUD_BIN_DIR', path.join(home, 'bin'))
  vi.stubEnv('CODEX_HUD_RUNTIME_DIR', path.join(home, 'source'))
  vi.stubEnv('CODEX_HUD_CODEX_BIN', '/bin/sleep')
  const directory = path.join(home, 'codex-hud', 'tmux')
  fs.mkdirSync(directory, { recursive: true })
  const cwd = path.join(home, 'project with \'quote\'')
  fs.mkdirSync(cwd)
  return { home, directory, cwd }
}

function server(socket: string, cwd: string, command = '/bin/sleep 60') {
  const runner = createTmuxRunner(process.env, socket)
  runners.push(runner)
  const start = runner.run(['-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'hud-fixture', '-c', cwd, command])
  expect(start.status, start.stderr).toBe(0)
  return { runner, mainPane: start.stdout.trim() }
}

describe.skipIf(!hasTmux)('managed tmux maintenance on isolated sockets', () => {
  it('refreshes each verified HUD renderer and preserves the main panes and Codex processes', async () => {
    const { home, directory, cwd } = fixture()
    const source = path.join(home, 'source')
    const installed = path.join(home, 'codex-hud', 'runtime')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'cli.mjs'), [
      'import { spawn } from \'node:child_process\'',
      'import { writeFileSync } from \'node:fs\'',
      'const child = spawn(\'/bin/sleep\', [\'60\'])',
      'writeFileSync(process.argv[6] + \'.pid\', String(child.pid))',
      'process.on(\'SIGHUP\', () => child.kill())',
      'process.on(\'SIGTERM\', () => child.kill())',
    ].join('\n'))
    const render = (generation: string) => fs.writeFileSync(path.join(source, 'render-cli.mjs'), `console.log('renderer-${generation}'); setInterval(() => {}, 1000);\n`)
    render('one')
    runInstall([])
    const fixtures = ['aaaaaaaa-aaa.sock', 'bbbbbbbb-bbb.sock'].map((name) => {
      const socket = path.join(directory, name)
      const bindingPath = createSessionBindingPath(cwd)
      fs.mkdirSync(path.dirname(bindingPath), { recursive: true })
      const command = shellCommand(process.execPath, [
        path.join(installed, 'cli.mjs'),
        '__run-codex',
        '--cwd',
        cwd,
        '--session-binding',
        bindingPath,
        '--',
      ])
      const { runner, mainPane } = server(socket, cwd, command)
      const query = (pane: string) => Number(runner.run(['display-message', '-p', '-t', pane, '#{pane_pid}']).stdout.trim())
      const split = runner.run(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', mainPane, shellCommand(process.execPath, [
        '--max-old-space-size=64',
        '--max-semi-space-size=2',
        path.join(installed, 'render-cli.mjs'),
        '--cwd',
        cwd,
        '--launched-after',
        new Date().toISOString(),
        '--session-binding',
        bindingPath,
        '--max-height',
        '8',
      ])])
      expect(split.status, split.stderr).toBe(0)
      const mainPid = query(mainPane)
      const pane = split.stdout.trim()
      return { runner, mainPane, mainPid, pane, query, rendererPid: query(pane), bindingPath }
    })
    const children = await Promise.all(fixtures.map(async (window) => {
      const pidFile = `${window.bindingPath}.pid`
      await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true))
      const pid = Number(fs.readFileSync(pidFile, 'utf8'))
      const table = readProcessTable()
      const childIdentity = table!.get(pid)!
      const ownerIdentity = table!.get(childIdentity.parentPid)!
      const thread = `thread-${pid}`
      const rolloutPath = path.join(home, 'sessions', `rollout-${thread}.jsonl`)
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true })
      fs.writeFileSync(rolloutPath, `${JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd } })}\n`)
      writeSessionBinding(window.bindingPath, {
        cwd: normalizedPath(cwd),
        codexPid: pid,
        owner: { pid: ownerIdentity.pid, birth: ownerIdentity.birth },
        codex: { pid, birth: childIdentity.birth },
        rolloutPath,
        thread: { id: thread, source: 'manual', confirmedAt: Date.now() },
      })
      return pid
    }))
    try {
      await vi.waitFor(() => {
        const windows = inspectTmuxWindows().windows
        expect(windows).toHaveLength(2)
        expect(windows.every(window => window.renderer)).toBe(true)
      })
      const first = fixtures[0]!
      const firstSocket = path.join(directory, 'aaaaaaaa-aaa.sock')
      vi.stubEnv('TMUX', `${firstSocket},1,0`)
      vi.stubEnv('TMUX_PANE', first.pane)
      vi.stubEnv('CODEX_THREAD_ID', `thread-${children[1]}`)
      const report = diagnoseWindows(inspectManagedInstall(), loadConfig().config, cwd)
      expect(report.selected?.bindingPath).toBe(fixtures[1]!.bindingPath)
      expect(report.windows.filter(window => window.current).map(window => window.bindingPath)).toEqual([fixtures[1]!.bindingPath])
      vi.stubEnv('CODEX_THREAD_ID', 'unknown-thread')
      const unknown = diagnoseWindows(inspectManagedInstall(), loadConfig().config, cwd)
      expect(unknown.selected).toBeNull()
      expect(unknown.windows.some(window => window.current)).toBe(false)

      render('two')
      expect(runInstall(['--dry-run'])).toBe(0)
      for (const window of fixtures)
        expect(window.query(window.pane)).toBe(window.rendererPid)
      expect(runInstall([])).toBe(0)
      for (const window of fixtures) {
        await vi.waitFor(() => expect(window.runner.run(['capture-pane', '-p', '-t', window.pane]).stdout).toContain('renderer-two'))
        expect(window.query(window.pane)).not.toBe(window.rendererPid)
        expect(window.query(window.mainPane)).toBe(window.mainPid)
      }
      for (const pid of children)
        expect(readProcessTable([pid])?.has(pid)).toBe(true)
    }
    finally {
      for (const pid of children)
        process.kill(pid)
    }
  })

  it('removes only aged unresponsive owned sockets and expired bindings', async () => {
    const { directory, cwd } = fixture()
    const stale = path.join(directory, 'cccccccc-ccc.sock')
    const live = path.join(directory, 'dddddddd-ddd.sock')
    const unowned = path.join(directory, 'custom.sock')
    const staleServer = server(stale, cwd)
    server(live, cwd)
    fs.writeFileSync(unowned, 'keep user files')
    const expired = createSessionBindingPath(cwd)
    const reused = createSessionBindingPath(cwd)
    const current = createSessionBindingPath(cwd)
    writeSessionBinding(expired, { codexPid: 999_999_999, rolloutPath: null })
    writeSessionBinding(reused, { codexPid: process.pid, rolloutPath: null })
    writeSessionBinding(current, { codexPid: process.pid, rolloutPath: null })
    const deadPid = Number(staleServer.runner.run(['display-message', '-p', '#{pid}']).stdout.trim())
    expect(deadPid).toBeGreaterThan(1)
    process.kill(deadPid, 'SIGKILL')
    const beforeProcessStart = (readProcessTable([process.pid])!.get(process.pid)!.startedAt - 3600_000) / 1000
    for (const file of [stale, live, expired, reused])
      fs.utimesSync(file, beforeProcessStart, beforeProcessStart)
    await vi.waitFor(() => expect(inspectTmuxWindows().deadSockets).toContain(stale))
    expect(reclaimHudState(inspectTmuxWindows())).toEqual({ bindings: 2, sockets: 1 })
    for (const file of [stale, expired, reused])
      expect(fs.existsSync(file)).toBe(false)
    for (const file of [live, unowned, current])
      expect(fs.existsSync(file)).toBe(true)
  })
})

#!/usr/bin/env node
import type { Buffer } from 'node:buffer'
import type { BindingReason, SessionBinding } from './runtime/session-binding.js'
import type { ConversationTurn, SessionImage } from './types/state.js'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
// @env node
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { readCachedAccountUsage, refreshAccountUsage } from './codex/account-usage.js'
import { readCachedConfiguredExternalUsage, readConfiguredExternalUsage } from './codex/external-usage.js'
import { persistRolloutRateLimits, readLatestLoggedRateLimits } from './codex/log-rate-limits.js'
import { RolloutParser } from './codex/rollout-parser.js'
import { isOfficialOpenAIEndpoint, resolveSessionEndpoint } from './codex/session-endpoint.js'
import { findActiveSession } from './codex/session-finder.js'
import { resolveUsageAccess } from './collectors/session-metadata.js'
import { loadConfig, reloadConfig } from './config/load.js'
import {
  copyImagePath,
  createImagePreview,
  createImageViewerState,
  openImage,
  renderImageViewer,
} from './images/viewer.js'
import {
  createNavigatorState,
  matchingTurnIndices,
  normalizeNavigatorSelection,
  renderNavigator,
  splitNavigatorInput,
} from './navigator/index.js'
import { truncateAnsi } from './render/format.js'
import { renderHud } from './render/index.js'
import { copyText } from './runtime/clipboard.js'
import { watchConfigPath } from './runtime/config-watch.js'
import { createHeartbeatScheduler } from './runtime/heartbeat.js'
import { inspectTmuxWindows } from './runtime/managed-windows.js'
import {
  DEFAULT_HUD_MAX_HEIGHT,
  desiredPaneHeight,
  hudRenderHeight,
  INITIAL_HUD_PANE_HEIGHT,
  readCmuxPaneGeometry,
  resizeCmuxPane,
  resizeHudPane,
  settleCmuxPaneHeight,
} from './runtime/pane-size.js'
import { createLiveBindingResolver } from './runtime/session-binding.js'
import { buildHudState } from './runtime/state.js'
import { summarizeWindowUsage, watchWindowStatus } from './runtime/window-status.js'

interface RenderCliOptions {
  cwd: string
  color: boolean
  once: boolean
  sessionPath: string | null
  sessionBindingPath: string | null
  launchedAfter: Date | null
  allowModifiedSession: boolean
  cmuxPaneId: string | null
  cmuxSourcePaneId: string | null
  cmuxWorkspaceId: string | null
  maxHeight: number
}

function parseOptions(args: string[]): RenderCliOptions {
  const options: RenderCliOptions = {
    cwd: process.cwd(),
    color: process.stdout.isTTY && !process.env.NO_COLOR,
    once: false,
    sessionPath: null,
    sessionBindingPath: null,
    launchedAfter: null,
    allowModifiedSession: false,
    cmuxPaneId: null,
    cmuxSourcePaneId: null,
    cmuxWorkspaceId: null,
    maxHeight: Number(process.env.CODEX_HUD_HEIGHT) || DEFAULT_HUD_MAX_HEIGHT,
  }
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--cwd' && args[index + 1]) {
      options.cwd = args[++index]
    }
    else if (argument === '--session' && args[index + 1]) {
      options.sessionPath = args[++index]
    }
    else if (argument === '--once') {
      options.once = true
    }
    else if (argument === '--session-binding' && args[index + 1]) {
      options.sessionBindingPath = args[++index]
    }
    else if (argument === '--launched-after' && args[index + 1]) {
      const value = new Date(args[++index])
      options.launchedAfter = Number.isNaN(value.getTime()) ? null : value
    }
    else if (argument === '--no-color') {
      options.color = false
    }
    else if (argument === '--allow-modified-session') {
      options.allowModifiedSession = true
    }
    else if (argument === '--cmux-pane' && args[index + 1]) {
      options.cmuxPaneId = args[++index]
    }
    else if (argument === '--cmux-source-pane' && args[index + 1]) {
      options.cmuxSourcePaneId = args[++index]
    }
    else if (argument === '--cmux-workspace' && args[index + 1]) {
      options.cmuxWorkspaceId = args[++index]
    }
    else if (argument === '--max-height' && args[index + 1]) {
      options.maxHeight = Math.max(
        INITIAL_HUD_PANE_HEIGHT,
        Math.min(30, Number(args[++index]) || DEFAULT_HUD_MAX_HEIGHT),
      )
    }
  }
  return options
}

export async function runRenderCli(args = process.argv.slice(2)): Promise<void> {
  const options = parseOptions(args)
  let loaded = loadConfig()
  const parser = new RolloutParser({
    captureConversationBodies: false,
    // A live HUD only needs the current/recent tail of a huge rollout; the
    // navigator still reparses with full conversation capture when opened.
    maxInitialHistoryBytes: 8 * 1024 * 1024,
  })
  const navigator = createNavigatorState()
  const imageViewer = createImageViewerState()
  const resolveBinding = options.sessionBindingPath && !options.sessionPath
    ? createLiveBindingResolver(options.sessionBindingPath, options.cwd)
    : null
  const report = options.sessionBindingPath && !options.once
    ? watchWindowStatus(options.sessionBindingPath, process.env.TMUX ? 'tmux' : options.cmuxPaneId ? 'cmux' : 'terminal')
    : null
  let recovery: SessionBinding | null = null
  let lastRecoveryAt = Number.NEGATIVE_INFINITY
  let bindingReason: BindingReason = 'binding-missing'
  let confirmedSessionId: string | null = null
  let codexProcess: { pid: number, launchedAt: Date } | null = null
  let currentSessionPath = options.sessionPath
  let lastDiscoveryAt = 0
  let sessionWatcher: fs.FSWatcher | null = null
  let debounceTimer: NodeJS.Timeout | null = null
  let resizeTimer: NodeJS.Timeout | null = null
  parser.setFile(currentSessionPath)
  const startedAt = new Date()
  let lastFrame = ''
  let lastViewport = ''
  let paneHeight: number | null = null
  let cmuxManualHeight = false
  let cmuxResizePending = false
  let cmuxSelfFraction: number | null = null
  let latestTurns: ConversationTurn[] = []
  let latestImages: SessionImage[] = []
  let latestSessionId: string | null = null
  const paneId = process.env.TMUX_PANE ?? null
  const configMtime = (): number => {
    try {
      return fs.statSync(loaded.path).mtimeMs
    }
    catch {
      return 0
    }
  }
  let lastConfigMtime = configMtime()
  let render: () => Promise<void>
  const heartbeat = createHeartbeatScheduler(() => void render())

  const loadLatestConfig = (): void => {
    loaded = reloadConfig(loaded)
  }

  const renderFrame = async (): Promise<void> => {
    const nowMs = Date.now()
    if (currentSessionPath && !fs.existsSync(currentSessionPath)) {
      currentSessionPath = null
      parser.setFile(null)
      sessionWatcher?.close()
      sessionWatcher = null
    }
    if (!options.sessionPath && (resolveBinding || !currentSessionPath) && nowMs - lastDiscoveryAt >= 250) {
      lastDiscoveryAt = nowMs
      let bound = resolveBinding?.({ now: nowMs, recover: recovery, write: !options.once })
      if (resolveBinding && bound && !bound.process && paneId && nowMs - lastRecoveryAt >= 5_000) {
        lastRecoveryAt = nowMs
        const socket = process.env.TMUX?.match(/^(.*),\d+,\d+$/)?.[1]
        if (socket) {
          recovery = inspectTmuxWindows(process.env, undefined, [socket]).windows.find(window => window.pane.id === paneId && window.bindingPath === options.sessionBindingPath)?.recovery ?? null
          if (recovery)
            bound = resolveBinding({ now: nowMs, recover: recovery, write: !options.once })
        }
      }
      bindingReason = bound?.reason ?? 'binding-missing'
      confirmedSessionId = bound?.binding?.thread?.id ?? null
      codexProcess = bound?.process ? { pid: bound.process.pid, launchedAt: new Date(bound.process.startedAt) } : null
      const discovered = resolveBinding
        ? bound?.rolloutPath ?? null
        : findActiveSession({
          cwd: options.cwd,
          launchedAfter: options.launchedAfter,
          allowModifiedBeforeLaunch: options.allowModifiedSession,
        })?.path ?? null
      if (discovered !== currentSessionPath) {
        currentSessionPath = discovered
        parser.setFile(currentSessionPath)
        sessionWatcher?.close()
        sessionWatcher = null
        if (currentSessionPath && !options.once) {
          try {
            sessionWatcher = fs.watch(currentSessionPath, () => {
              if (debounceTimer) {
                clearTimeout(debounceTimer)
              }
              debounceTimer = setTimeout(render, 40)
            })
          }
          catch {
            sessionWatcher = null
          }
        }
      }
    }
    let rollout = parser.parse()
    if (resolveBinding && rollout.session && rollout.session.id !== confirmedSessionId) {
      // A file can be atomically replaced after its metadata is checked.
      // Discard that parse before displaying any of the replacement's data.
      bindingReason = 'thread-unverified'
      currentSessionPath = null
      parser.setFile(null)
      rollout = parser.parse()
    }
    const now = new Date()
    const endpoint = rollout.session
      ? resolveSessionEndpoint(rollout.session.id)
      : null
    const usageTrust = resolveUsageAccess(endpoint?.url ?? null, rollout.session)
    if ((loaded.config.display.showUsage || loaded.config.display.showAuth) && usageTrust.trusted) {
      persistRolloutRateLimits(
        rollout.usage,
        rollout.usageObservedAt,
        usageTrust.effectiveEndpoint,
      )
    }
    const loggedUsage = (loaded.config.display.showUsage || loaded.config.display.showAuth)
      && usageTrust.trusted
      && isOfficialOpenAIEndpoint(usageTrust.effectiveEndpoint)
      ? readLatestLoggedRateLimits(process.env, now.getTime(), usageTrust.effectiveEndpoint)?.usage ?? null
      : null
    const queriedUsage = loaded.config.display.showAuth
      ? options.once
        ? await readConfiguredExternalUsage(loaded.config.display.externalUsageQueries, endpoint?.url ?? null, process.env, now.getTime())
        : readCachedConfiguredExternalUsage(
            loaded.config.display.externalUsageQueries,
            endpoint?.url ?? null,
            process.env,
            () => void render(),
            now.getTime(),
          )
      : null
    const accountUsage = loaded.config.display.showUsage && usageTrust.accountEndpoint
      ? options.once
        ? await refreshAccountUsage(usageTrust.accountEndpoint)
        : readCachedAccountUsage(usageTrust.accountEndpoint, process.env, () => void render())
      : null
    const state = buildHudState(
      options.cwd,
      rollout,
      startedAt,
      loaded.config,
      now,
      codexProcess,
      loggedUsage,
      queriedUsage,
      endpoint?.url ?? null,
      accountUsage,
    )
    const usageHidden = !loaded.config.display.showUsage
      ? 'display-disabled'
      : state.usage
        ? null
        : resolveBinding && bindingReason !== 'bound'
          ? bindingReason
          : accountUsage?.failed
            ? 'account-refresh-failed'
            : !usageTrust.trusted && !usageTrust.accountEndpoint ? usageTrust.reason : 'no-fresh-usage-observation'
    report?.publish({
      binding: options.sessionPath ? 'bound' : bindingReason,
      sessionId: state.session?.id ?? null,
      usage: summarizeWindowUsage(state.usage, usageHidden),
    }, nowMs)
    latestTurns = state.conversationTurns
    latestImages = state.images
    if (latestSessionId !== (state.session?.id ?? null)) {
      latestSessionId = state.session?.id ?? null
      navigator.copyStatus = 'idle'
    }
    const terminalWidth = process.stdout.columns || Number(process.env.COLUMNS) || 120
    const width = loaded.config.maxWidth
      ? loaded.config.forceMaxWidth
        ? loaded.config.maxWidth
        : Math.min(terminalWidth, loaded.config.maxWidth)
      : terminalWidth
    const constrainToViewport = options.once
      || Boolean(options.cmuxPaneId && (cmuxManualHeight || cmuxResizePending))
    const height = hudRenderHeight(options.maxHeight, process.stdout.rows, constrainToViewport)
    const lines = imageViewer.active
      ? renderImageViewer(latestImages, imageViewer, {
          width,
          height,
          color: options.color,
          language: loaded.config.language,
        })
      : navigator.active
        ? renderNavigator(latestTurns, navigator, {
            width,
            height,
            color: options.color,
            language: loaded.config.language,
            sessionId: state.session?.id ?? null,
          })
        : renderHud({
            config: loaded.config,
            state,
            options: {
              width,
              height,
              color: options.color,
            },
            now: new Date(),
          })
    if (resolveBinding && bindingReason !== 'bound' && !imageViewer.active && !navigator.active) {
      const label = loaded.config.language === 'zh-Hans'
        ? bindingReason === 'rollout-missing' ? 'HUD · 会话文件暂不可用' : 'HUD · 会话归属尚未确认'
        : bindingReason === 'rollout-missing' ? 'HUD · Session file unavailable' : 'HUD · Session ownership unverified'
      lines.unshift(truncateAnsi(label, width))
      if (lines.length > height)
        lines.pop()
    }
    const frame = lines.join('\n')
    if (options.once) {
      process.stdout.write(`${frame}\n`)
      return
    }
    const desiredHeight = imageViewer.active || navigator.active
      ? options.maxHeight
      : desiredPaneHeight(lines.length, options.maxHeight)
    if (options.cmuxPaneId) {
      if (!cmuxManualHeight && !cmuxResizePending) {
        const resized = resizeCmuxPane(
          options.cmuxPaneId,
          options.cmuxSourcePaneId,
          options.cmuxWorkspaceId,
          desiredHeight,
          process.stdout.rows,
          paneHeight,
        )
        paneHeight = resized.height
        if (resized.issued) {
          cmuxSelfFraction = resized.fraction
        }
      }
    }
    else {
      paneHeight = resizeHudPane(paneId, desiredHeight, paneHeight)
    }
    const viewport = `${width}x${String(process.stdout.rows ?? '')}`
    const viewportChanged = viewport !== lastViewport
    if (frame !== lastFrame || viewportChanged) {
      lastFrame = frame
      lastViewport = viewport
      const clear = viewportChanged ? '\u001B[2J\u001B[H' : '\u001B[H'
      process.stdout.write(`\u001B[?25l${clear}${lines.map(line => `\u001B[2K${line}`).join('\n')}\u001B[J`)
    }
  }

  let renderPromise: Promise<void> | null = null
  let renderQueued = false
  let renderErrorReported = false
  render = (): Promise<void> => {
    if (renderPromise) {
      renderQueued = true
      return renderPromise
    }
    const run = async (): Promise<void> => {
      do {
        renderQueued = false
        try {
          await renderFrame()
        }
        catch (error) {
          // A transient file or collector failure must not terminate a
          // long-lived HUD pane. Keep the last frame and report once.
          if (!renderErrorReported) {
            renderErrorReported = true
            process.stderr.write(`Codex HUD render error: ${error instanceof Error ? error.message : String(error)}\n`)
          }
        }
      } while (renderQueued)
    }
    renderPromise = run().finally(() => {
      renderPromise = null
    })
    return renderPromise
  }

  await render()
  if (options.once) {
    return
  }
  const scheduleHeartbeat = (): void => {
    heartbeat.reschedule(loaded.config.refreshIntervalMs)
  }
  scheduleHeartbeat()
  const configSafetyInterval = setInterval(() => {
    const nextMtime = configMtime()
    if (nextMtime !== lastConfigMtime) {
      loadLatestConfig()
      lastConfigMtime = nextMtime
      scheduleHeartbeat()
      render()
    }
  }, 10_000)
  const configWatcher = watchConfigPath(loaded.path, () => {
    loadLatestConfig()
    lastConfigMtime = configMtime()
    scheduleHeartbeat()
    render()
  })
  const onResize = (): void => {
    if (options.cmuxPaneId) {
      cmuxResizePending = true
      if (resizeTimer) {
        clearTimeout(resizeTimer)
      }
      resizeTimer = setTimeout(() => {
        cmuxResizePending = false
        const geometry = readCmuxPaneGeometry(options.cmuxWorkspaceId, options.cmuxPaneId)
        const settled = settleCmuxPaneHeight(process.stdout.rows, paneHeight, cmuxSelfFraction, geometry)
        paneHeight = settled.height
        if (settled.manual) {
          cmuxManualHeight = true
        }
        render()
      }, 150)
    }
    render()
  }
  process.on('SIGWINCH', onResize)
  const focusCodexPane = (): void => {
    if (options.cmuxPaneId) {
      const workspace = process.env.CMUX_WORKSPACE_ID
      spawnSync('cmux', [
        'last-pane',
        ...(workspace ? ['--workspace', workspace] : []),
      ], { stdio: 'ignore', timeout: 1_000 })
      return
    }
    if (paneId) {
      spawnSync('tmux', ['select-pane', '-U'], { stdio: 'ignore', timeout: 1_000 })
    }
  }
  const closeNavigator = (): void => {
    navigator.active = false
    navigator.view = 'list'
    navigator.searchMode = false
    navigator.detailScroll = 0
    navigator.copyStatus = 'idle'
    parser.setConversationCapture(false)
    render()
    focusCodexPane()
  }
  const closeImageViewer = (): void => {
    imageViewer.active = false
    imageViewer.view = 'list'
    imageViewer.previewScroll = 0
    imageViewer.previewPath = null
    imageViewer.previewLines = []
    render()
    focusCodexPane()
  }
  const selectedImage = () => latestImages[imageViewer.selectedIndex]
  const loadImagePreview = (): void => {
    const image = selectedImage()
    if (!image) {
      imageViewer.previewLines = []
      imageViewer.previewPath = null
      return
    }
    imageViewer.previewPath = image.path
    imageViewer.previewScroll = 0
    imageViewer.previewLines = createImagePreview(
      image,
      process.stdout.columns || 120,
      options.maxHeight,
      loaded.config.language,
    )
  }
  const moveImageSelection = (delta: number): void => {
    if (latestImages.length === 0)
      return
    imageViewer.selectedIndex = Math.min(
      latestImages.length - 1,
      Math.max(0, imageViewer.selectedIndex + delta),
    )
  }
  const moveSelection = (delta: number): void => {
    const matches = normalizeNavigatorSelection(navigator, latestTurns)
    if (matches.length === 0) {
      return
    }
    const current = Math.max(0, matches.indexOf(navigator.selectedIndex))
    const next = Math.min(matches.length - 1, Math.max(0, current + delta))
    navigator.selectedIndex = matches[next] ?? navigator.selectedIndex
    navigator.detailScroll = 0
  }
  let shutdown = (): void => {}
  let copyFeedbackTimer: NodeJS.Timeout | null = null
  const copySessionId = (): void => {
    if (!latestSessionId) {
      return
    }
    navigator.copyStatus = copyText(latestSessionId) ? 'copied' : 'failed'
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer)
    }
    copyFeedbackTimer = setTimeout(() => {
      copyFeedbackTimer = null
      navigator.copyStatus = 'idle'
      render()
    }, 1_500)
  }
  const onKey = (key: string): void => {
    if (key === '\u0003') {
      shutdown()
      return
    }
    if (!navigator.active && !imageViewer.active) {
      if (key === 'i' || key === 'I') {
        if (!loaded.config.display.showImages || latestImages.length === 0)
          return
        imageViewer.active = true
        imageViewer.view = 'list'
        imageViewer.selectedIndex = latestImages.length - 1
        render()
        return
      }
      if (
        loaded.config.display.showTurns
        && (key === 'n' || key === 'N' || key === '\r')
        && latestTurns.length > 0
      ) {
        parser.setConversationCapture(true)
        latestTurns = parser.parse().conversationTurns
        navigator.active = true
        navigator.view = 'list'
        navigator.searchMode = false
        navigator.detailScroll = 0
        navigator.copyStatus = 'idle'
        navigator.selectedIndex = latestTurns.length - 1
        render()
      }
      return
    }
    if (imageViewer.active) {
      if (key === 'q' || key === 'Q') {
        closeImageViewer()
        return
      }
      if (imageViewer.view === 'preview') {
        if (key === '\u001B' || key === 'h') {
          imageViewer.view = 'list'
          imageViewer.previewScroll = 0
        }
        else if (key === 'o' || key === 'O') {
          const image = selectedImage()
          if (image)
            openImage(image)
        }
        else if (key === 'y' || key === 'Y') {
          const image = selectedImage()
          if (image)
            copyImagePath(image)
        }
        else if (key === 'j' || key === '\u001B[B') {
          imageViewer.previewScroll += 1
        }
        else if (key === 'k' || key === '\u001B[A') {
          imageViewer.previewScroll = Math.max(0, imageViewer.previewScroll - 1)
        }
        else if (key === '\u001B[C') {
          moveImageSelection(1)
          loadImagePreview()
        }
        else if (key === '\u001B[D') {
          moveImageSelection(-1)
          loadImagePreview()
        }
        render()
        return
      }
      if (key === '\u001B') {
        closeImageViewer()
      }
      else if (key === 'j' || key === '\u001B[B') {
        moveImageSelection(1)
      }
      else if (key === 'k' || key === '\u001B[A') {
        moveImageSelection(-1)
      }
      else if (key === 'o' || key === 'O') {
        const image = selectedImage()
        if (image)
          openImage(image)
      }
      else if (key === 'y' || key === 'Y') {
        const image = selectedImage()
        if (image)
          copyImagePath(image)
      }
      else if (key === '\r' || key === 'l' || key === '\u001B[C') {
        if (selectedImage()) {
          imageViewer.view = 'preview'
          loadImagePreview()
        }
      }
      render()
      return
    }
    if (navigator.searchMode) {
      if (key === '\u001B' || key === '\r') {
        navigator.searchMode = false
      }
      else if (key === '\u007F' || key === '\b') {
        navigator.query = Array.from(navigator.query).slice(0, -1).join('')
      }
      else if (!key.startsWith('\u001B') && Array.from(key).every((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint > 31 && codePoint !== 127
      })) {
        navigator.query += key
      }
      normalizeNavigatorSelection(navigator, latestTurns)
      navigator.detailScroll = 0
      render()
      return
    }
    if (key === 'q' || key === 'Q') {
      closeNavigator()
      return
    }
    if (key === 'y' || key === 'Y') {
      copySessionId()
      render()
      return
    }
    if (navigator.view === 'detail') {
      if (key === '\u001B' || key === 'h' || key === '\u001B[D') {
        navigator.view = 'list'
        navigator.detailScroll = 0
      }
      else if (key === 'j' || key === '\u001B[B') {
        navigator.detailScroll += 1
      }
      else if (key === 'k' || key === '\u001B[A') {
        navigator.detailScroll = Math.max(0, navigator.detailScroll - 1)
      }
      else if (key === '\u001B[6~' || key === ' ') {
        navigator.detailScroll += Math.max(1, options.maxHeight - 4)
      }
      else if (key === '\u001B[5~') {
        navigator.detailScroll = Math.max(0, navigator.detailScroll - Math.max(1, options.maxHeight - 4))
      }
      render()
      return
    }
    if (key === '\u001B') {
      closeNavigator()
      return
    }
    if (key === '/') {
      navigator.searchMode = true
    }
    else if (key === 'j' || key === '\u001B[B') {
      moveSelection(1)
    }
    else if (key === 'k' || key === '\u001B[A') {
      moveSelection(-1)
    }
    else if (key === 'g') {
      navigator.selectedIndex = matchingTurnIndices(latestTurns, navigator.query)[0] ?? navigator.selectedIndex
    }
    else if (key === 'G') {
      navigator.selectedIndex = matchingTurnIndices(latestTurns, navigator.query).at(-1) ?? navigator.selectedIndex
    }
    else if (key === '\r' || key === 'l' || key === '\u001B[C') {
      if (latestTurns[navigator.selectedIndex]) {
        navigator.view = 'detail'
        navigator.detailScroll = 0
      }
    }
    render()
  }
  const onInput = (value: Buffer | string): void => {
    splitNavigatorInput(value.toString()).forEach(onKey)
  }
  shutdown = (): void => {
    heartbeat.stop()
    clearInterval(configSafetyInterval)
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    if (resizeTimer) {
      clearTimeout(resizeTimer)
    }
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer)
    }
    sessionWatcher?.close()
    configWatcher?.close()
    report?.dispose()
    process.off('SIGWINCH', onResize)
    process.stdin.off('data', onInput)
    if (process.stdin.isTTY && process.stdin.isRaw) {
      process.stdin.setRawMode(false)
    }
    process.stdout.write('\u001B[?25h\u001B[0m')
    process.exit(0)
  }
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onInput)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGHUP', shutdown)
}

const entrypoint = process.argv[1]
if (entrypoint && pathToFileURL(entrypoint).href === import.meta.url) {
  runRenderCli().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

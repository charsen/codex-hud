import type { RenderContext } from '../types/render.js'
import { color } from './colors.js'
import { formatDuration, formatTokens, safeText } from './format.js'
import { message } from './i18n.js'

function cacheUsage(ctx: RenderContext, inputTokens: number, cachedInputTokens: number): string {
  const percent = inputTokens > 0
    ? ` · ${Math.min(100, Math.max(0, Math.round((cachedInputTokens / inputTokens) * 100)))}%`
    : ''
  return `${message(ctx.config.language, 'cache')} ${formatTokens(cachedInputTokens)}${percent}`
}

export function renderSessionLine(ctx: RenderContext): string | null {
  const session = ctx.state.session
  const parts: string[] = []
  if (ctx.config.display.showDuration) {
    parts.push(`⏱️ ${formatDuration(ctx.now.getTime() - ctx.state.sessionStart.getTime())}`)
  }
  const activityAt = session?.activity?.lastActivityAt ?? session?.lastCompletedAt
  if (ctx.config.display.showLastCompletedAt && activityAt) {
    const date = activityAt
    const pad = (value: number): string => String(value).padStart(2, '0')
    const completed = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    const label = session?.activity?.active ? 'lastActive' : 'lastCompleted'
    parts.push(color(`${message(ctx.config.language, label)}: ${completed}`, 'cyan', ctx.options.color))
  }
  if (ctx.config.display.showSessionStartDate && session?.startTime) {
    const locale = ctx.config.language === 'en' ? 'en' : 'zh-CN'
    parts.push(`${message(ctx.config.language, 'started')} ${session.startTime.toLocaleString(locale)}`)
  }
  if (ctx.config.display.showSpeed && session?.outputTokensPerSecond !== undefined) {
    parts.push(`${message(ctx.config.language, 'output')}: ${session.outputTokensPerSecond.toFixed(1)} tok/s`)
  }
  if (ctx.config.display.showSessionTokens && ctx.state.sessionTokens) {
    const usage = ctx.state.sessionTokens
    const itemSeparator = ctx.config.language === 'en' ? ', ' : '，'
    const groupSeparator = ctx.config.language === 'en' ? '; ' : '；'
    const input = `${message(ctx.config.language, 'input')} ${formatTokens(usage.inputTokens)}${itemSeparator}${cacheUsage(ctx, usage.inputTokens, usage.cachedInputTokens)}`
    parts.push(`${message(ctx.config.language, 'tokens')}: ${formatTokens(usage.totalTokens)} (${input}${groupSeparator}${message(ctx.config.language, 'output')} ${formatTokens(usage.outputTokens)})`)
  }
  if (ctx.config.display.showCompactions && ctx.state.compactCount > 0) {
    parts.push(`${message(ctx.config.language, 'compactions')}: ${ctx.state.compactCount}`)
  }
  if (ctx.config.display.showCodexVersion && session?.cliVersion) {
    parts.push(`Codex ${safeText(session.cliVersion)}`)
  }
  if (ctx.config.display.showSessionId && session?.id) {
    parts.push(`${message(ctx.config.language, 'session')}: ${session.id.slice(0, 8)}`)
  }
  if (ctx.config.display.showLastResponseAt && session?.lastResponseAt) {
    parts.push(`${message(ctx.config.language, 'lastResponse')}: ${formatDuration(ctx.now.getTime() - session.lastResponseAt.getTime())}`)
  }
  return parts.length > 0 ? parts.join(' │ ') : null
}

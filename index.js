/**
 * Session Handoff — a Host-only DeepSeek Harness plugin.
 *
 * It does three things:
 *  1. folds each Session log into a small pressure projection (turn, step,
 *     context usage, token totals);
 *  2. publishes the pressure to the model as a dynamic <session-pressure>
 *     runtime-context block plus a policy section;
 *  3. exposes `session_handoff`, which writes a durable Markdown handoff,
 *     opens a fresh Session in the same working directory, sends it a
 *     self-contained continuation prompt, and ends the old turn.
 *
 * The Host half also wires the projection to the Client half (`client.js`), a
 * status strip in the composer dock that explains the current pressure and
 * sends a handoff request without the user copying any prompt.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { existingChainHandoff, persistContinuityHop, reserveContinuityHop, resolveContinuity, saveContinuity, withContinuityLock } from './continuity.js'
import { createAdmission } from './admission.js'

const PROJECTION_KEY = 'sessionHandoffPressure'
const TOOL_NAME = 'session_handoff'
/** Upper bound for a custom handoff instruction, in characters. */
const HANDOFF_PROMPT_MAX = 4000

const DEFAULTS = Object.freeze({
  turnsWatch: 10,
  turnsSoft: 20,
  turnsUrgent: 30,
  stepsWatch: 250,
  stepsSoft: 500,
  stepsUrgent: 900,
  contextWatch: 0.4,
  contextSoft: 0.6,
  contextUrgent: 0.85,
  handoffDir: '.dsh/handoffs',
  language: 'zh',
  // Empty = use the localized built-in wording in the Client half. A non-empty
  // template is what the "hand off now" button puts into the composer; the
  // Client may override it per browser from its own editor.
  handoffPrompt: '',
  concludeTurn: true,
  autoOpenNewSession: true,
  transcript: true,
  transcriptMaxChars: 120000,
  transcriptReasoning: false,
  transcriptToolOutput: true,
  subagents: 'interrupt',
  subagentTakeover: true,
  subagentMaxItems: 8,
  subagentChars: 900,
})

const countField = (value, description) => Schema.number()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .step(1)
  .default(value)
  .description(description)

const ratioField = (value, description) => Schema.number()
  .min(0)
  .max(1)
  .step(0.01)
  .default(value)
  .description(description)
  .volatile()

/** The three pressure thresholds for each metric are editable in DSH Settings. */
export const Config = Schema.object({
  turnsWatch: countField(DEFAULTS.turnsWatch, 'Turn count at which the session first shows a watch status.').volatile(),
  turnsSoft: countField(DEFAULTS.turnsSoft, 'Turn count at which handoff is recommended; keep this at or above turnsWatch.').volatile(),
  turnsUrgent: countField(DEFAULTS.turnsUrgent, 'Turn count at which handoff becomes urgent; keep this at or above turnsSoft.').volatile(),
  stepsWatch: countField(DEFAULTS.stepsWatch, 'Cumulative step count at which the session first shows a watch status.').volatile(),
  stepsSoft: countField(DEFAULTS.stepsSoft, 'Cumulative step count at which handoff is recommended; keep this at or above stepsWatch.').volatile(),
  stepsUrgent: countField(DEFAULTS.stepsUrgent, 'Cumulative step count at which handoff becomes urgent; keep this at or above stepsSoft.').volatile(),
  contextWatch: ratioField(DEFAULTS.contextWatch, 'Context-window usage ratio for watch status, from 0 to 1 (0.40 = 40%).'),
  contextSoft: ratioField(DEFAULTS.contextSoft, 'Context-window usage ratio for recommended handoff, from 0 to 1; keep this at or above contextWatch.'),
  contextUrgent: ratioField(DEFAULTS.contextUrgent, 'Context-window usage ratio for urgent handoff, from 0 to 1; keep this at or above contextSoft.'),
  handoffDir: Schema.string().default(DEFAULTS.handoffDir),
  language: Schema.string().default(DEFAULTS.language),
  handoffPrompt: Schema.string().max(HANDOFF_PROMPT_MAX).role('textarea').default(DEFAULTS.handoffPrompt),
  concludeTurn: Schema.boolean().default(DEFAULTS.concludeTurn),
  autoOpenNewSession: Schema.boolean().default(DEFAULTS.autoOpenNewSession),
  transcript: Schema.boolean().default(DEFAULTS.transcript),
  transcriptMaxChars: Schema.number().min(10000).max(2000000).step(1).default(DEFAULTS.transcriptMaxChars),
  transcriptReasoning: Schema.boolean().default(DEFAULTS.transcriptReasoning),
  transcriptToolOutput: Schema.boolean().default(DEFAULTS.transcriptToolOutput),
  subagents: Schema.union([Schema.const('off'), Schema.const('keep'), Schema.const('interrupt')]).default(DEFAULTS.subagents),
  subagentTakeover: Schema.boolean().default(DEFAULTS.subagentTakeover),
  subagentMaxItems: Schema.number().min(0).max(50).step(1).default(DEFAULTS.subagentMaxItems),
  subagentChars: Schema.number().min(200).max(8000).step(1).default(DEFAULTS.subagentChars),
})

const SUBAGENT_MODES = new Set(['off', 'keep', 'interrupt'])

const LEVEL_RANK = { low: 0, watch: 1, recommended: 2, urgent: 3 }

const LABELS = {
  zh: {
    title: '会话交接文档',
    createdAt: '创建时间',
    fromSession: '来源会话',
    turnStep: '轮次 / 步数',
    cwd: '工作目录',
    preset: 'Agent 预设',
    goal: '目标',
    state: '当前状态',
    completed: '已完成',
    remaining: '待办',
    decisions: '决策与约束',
    files: '关键文件',
    verification: '验证',
    reason: '交接原因',
    transcript: '完整转录',
    newSession: '新会话',
    transcriptHint: '需要核对细节时按需检索该文件（read/grep），不要整份读入上下文',
    continuity: '跨 Session 任务',
    continuityOrder: '任务链顺序',
    continuityIndex: '任务链索引',
    continuityPrevious: '上一轮交接文档',
    continuityPreviousTranscript: '上一轮完整转录',
    next: '继续指令',
    empty: '（未提供）',
    subagents: '子智能体',
    subagentId: '会话',
    subagentMode: '类型',
    subagentStatus: '状态',
    subagentProgress: '最近进度',
    subagentTask: '任务',
    subagentTools: '最后的工具',
    subagentTurns: '轮次 / 步数',
    subagentRunning: '交接时仍在运行',
    subagentInterruptRequested: '交接时仍在运行，已请求打断',
    subagentInterruptFailed: '交接时仍在运行，打断请求失败',
    subagentInactive: '交接时已停止',
    subagentOmitted: '另有 {n} 个子智能体未列出（超过 subagentMaxItems）。',
    subagentUnavailable: '未能读取子智能体列表',
    subagentTakeoverTitle: '子智能体接手',
    subagentTakeoverIntro: '旧会话在交接时还有 {n} 个子智能体没有完成。新会话不能直接给它们发消息，请用 `subagent` 工具按下面的自包含提示重新派出，让新子智能体接着做；若这些任务已经不需要，或当前工具集里没有 `subagent`，先说明再跳过。',
    subagentTakeoverDone: '旧会话的子智能体都已完成，无需重新派出（明细见交接文档）。',
    subagentResumeHeading: 'resume prompt',
  },
  en: {
    title: 'Session Handoff',
    createdAt: 'Created',
    fromSession: 'From session',
    turnStep: 'Turn / step',
    cwd: 'Working directory',
    preset: 'Agent preset',
    goal: 'Goal',
    state: 'Current state',
    completed: 'Completed',
    remaining: 'Remaining',
    decisions: 'Decisions and constraints',
    files: 'Key files',
    verification: 'Verification',
    reason: 'Reason for handoff',
    transcript: 'Full transcript',
    newSession: 'New session',
    transcriptHint: 'Read or grep this file on demand; do not load it whole into context',
    continuity: 'Cross-session task',
    continuityOrder: 'Chain order',
    continuityIndex: 'Chain index',
    continuityPrevious: 'Previous handoff',
    continuityPreviousTranscript: 'Previous transcript',
    next: 'Continuation prompt',
    empty: '(not provided)',
    subagents: 'Subagents',
    subagentId: 'Session',
    subagentMode: 'Mode',
    subagentStatus: 'Status',
    subagentProgress: 'Latest progress',
    subagentTask: 'Task',
    subagentTools: 'Last tools',
    subagentTurns: 'Turns / steps',
    subagentRunning: 'still running at handoff',
    subagentInterruptRequested: 'still running at handoff; interrupt requested',
    subagentInterruptFailed: 'still running at handoff; interrupt request failed',
    subagentInactive: 'stopped at handoff',
    subagentOmitted: '{n} more subagents are not listed (subagentMaxItems).',
    subagentUnavailable: 'Could not read the subagent list',
    subagentTakeoverTitle: 'Subagent takeover',
    subagentTakeoverIntro: 'At handoff the old Session had {n} unfinished subagent(s). The fresh Session cannot message them directly; re-dispatch each one with the `subagent` tool using the self-contained resume prompt below so a new subagent continues the work. If those tasks are no longer needed, or this toolset has no `subagent` tool, say so before skipping them.',
    subagentTakeoverDone: 'All subagents from the old Session had finished; nothing needs re-dispatching (details are in the handoff document).',
    subagentResumeHeading: 'resume prompt',
  },
}

/** Coerce a config value to a finite number, falling back when unusable. */
function finite(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** Clamp a value into an inclusive range. */
function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value))
}

/** Normalize the bundle config on read; volatile fields are unwrapped for current values. */
function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const input = Object.fromEntries(Object.entries(source).map(([key, value]) => {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
      try {
        return [key, value.get()]
      } catch {
        return [key, undefined]
      }
    }
    return [key, value]
  }))
  const turnsWatch = Math.max(0, finite(input.turnsWatch, DEFAULTS.turnsWatch))
  const turnsSoft = Math.max(turnsWatch, finite(input.turnsSoft, DEFAULTS.turnsSoft))
  const turnsUrgent = Math.max(turnsSoft, finite(input.turnsUrgent, DEFAULTS.turnsUrgent))
  const stepsWatch = Math.max(0, finite(input.stepsWatch, DEFAULTS.stepsWatch))
  const stepsSoft = Math.max(stepsWatch, finite(input.stepsSoft, DEFAULTS.stepsSoft))
  const stepsUrgent = Math.max(stepsSoft, finite(input.stepsUrgent, DEFAULTS.stepsUrgent))
  const contextWatch = clamp(finite(input.contextWatch, DEFAULTS.contextWatch), 0, 1)
  const contextSoft = clamp(Math.max(contextWatch, finite(input.contextSoft, DEFAULTS.contextSoft)), 0, 1)
  const contextUrgent = clamp(Math.max(contextSoft, finite(input.contextUrgent, DEFAULTS.contextUrgent)), 0, 1)
  const subagentMode = SUBAGENT_MODES.has(String(input.subagents ?? '').toLowerCase())
    ? String(input.subagents).toLowerCase()
    : DEFAULTS.subagents
  return {
    turnsWatch,
    turnsSoft,
    turnsUrgent,
    stepsWatch,
    stepsSoft,
    stepsUrgent,
    contextWatch,
    contextSoft,
    contextUrgent,
    handoffDir: typeof input.handoffDir === 'string' && input.handoffDir.trim() !== '' ? input.handoffDir.trim() : DEFAULTS.handoffDir,
    language: String(input.language ?? DEFAULTS.language).toLowerCase().startsWith('en') ? 'en' : 'zh',
    handoffPrompt: typeof input.handoffPrompt === 'string' ? input.handoffPrompt.trim().slice(0, HANDOFF_PROMPT_MAX) : DEFAULTS.handoffPrompt,
    concludeTurn: input.concludeTurn !== false,
    autoOpenNewSession: input.autoOpenNewSession !== false,
    transcript: input.transcript !== false,
    transcriptMaxChars: clamp(finite(input.transcriptMaxChars, DEFAULTS.transcriptMaxChars), 10000, 2000000),
    transcriptReasoning: input.transcriptReasoning === true,
    transcriptToolOutput: input.transcriptToolOutput !== false,
    subagents: subagentMode,
    subagentTakeover: input.subagentTakeover !== false,
    subagentMaxItems: Math.round(clamp(finite(input.subagentMaxItems, DEFAULTS.subagentMaxItems), 0, 50)),
    subagentChars: Math.round(clamp(finite(input.subagentChars, DEFAULTS.subagentChars), 200, 8000)),
  }
}

/** A compact human-readable token count. */
function formatTokens(value) {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`
  return String(Math.round(value))
}

/** The pressure level implied by one metric against its watch/soft/urgent thresholds. */
function metricLevel(value, watch, soft, urgent) {
  if (value >= urgent) return 'urgent'
  if (value >= soft) return 'recommended'
  if (value >= watch) return 'watch'
  return 'low'
}

/** Raise `level` to at least `candidate`; returns the winner. */
function higherLevel(level, candidate) {
  return LEVEL_RANK[candidate] > LEVEL_RANK[level] ? candidate : level
}

/** Compute the current handoff pressure from the folded Session state. */
function assess(state, config) {
  const ratio = state.contextWindow > 0 && state.lastInputTokens > 0 ? state.lastInputTokens / state.contextWindow : 0
  const turnLevel = metricLevel(state.turn, config.turnsWatch, config.turnsSoft, config.turnsUrgent)
  const stepLevel = metricLevel(state.step, config.stepsWatch, config.stepsSoft, config.stepsUrgent)
  const contextLevel = metricLevel(ratio, config.contextWatch, config.contextSoft, config.contextUrgent)
  const level = [turnLevel, stepLevel, contextLevel].reduce(higherLevel, 'low')
  const signals = []
  if (turnLevel !== 'low') signals.push(`turn ${state.turn} (${turnLevel})`)
  if (stepLevel !== 'low') signals.push(`step ${state.step} (${stepLevel})`)
  if (contextLevel !== 'low') signals.push(`context ${Math.round(ratio * 100)}% (${contextLevel})`)
  return { level, ratio, turnLevel, stepLevel, contextLevel, signals }
}

/** Build the model-facing pressure block. Empty string means "say nothing". */
function pressureText(state, assessment, config) {
  if (state === undefined) return ''
  const percent = Math.round(assessment.ratio * 100)
  const attributes = [
    `turn="${state.turn}"`,
    `step="${state.step}"`,
    `context="${percent}%"`,
    `context_tokens="${state.lastInputTokens}${state.contextWindow > 0 ? `/${state.contextWindow}` : ''}"`,
    `cumulative_tokens="${formatTokens(state.totalTokens)}"`,
  ]
  if (state.inputTokens > 0 && state.cacheReadTokens >= 0) {
    attributes.push(`cache_read="${Math.round((state.cacheReadTokens / state.inputTokens) * 100)}%"`)
  }

  const lines = [`<session-pressure ${attributes.join(' ')}>`, `level: ${assessment.level}`]
  if (state.handoffSucceeded) {
    lines.push('handoff: already completed in this session; do not call session_handoff again.')
  } else if (state.handoffPending.length > 0) {
    lines.push('handoff: a session_handoff call is already pending; do not start another.')
  } else if (assessment.level === 'urgent') {
    lines.push('handoff: urgent — finish the current atomic action, then call session_handoff before starting anything new.')
  } else if (assessment.level === 'recommended') {
    lines.push('handoff: recommended — call session_handoff at the next durable checkpoint.')
  } else if (assessment.level === 'watch') {
    lines.push('handoff: watch — keep the next durable checkpoint in mind; do not interrupt atomic work.')
  } else {
    lines.push('handoff: not needed yet; keep working.')
  }
  if (assessment.signals.length > 0) lines.push(`signals: ${assessment.signals.join(', ')}`)
  lines.push(`thresholds: recommended at turn>=${config.turnsSoft}, step>=${config.stepsSoft}, context>=${Math.round(config.contextSoft * 100)}%; urgent at turn>=${config.turnsUrgent}, step>=${config.stepsUrgent}, context>=${Math.round(config.contextUrgent * 100)}%`)
  lines.push('</session-pressure>')
  return lines.join('\n')
}

/** Static policy section shown in every system prompt. */
function policyText(config) {
  return `## Session longevity and handoff

Long sessions accumulate context and degrade reasoning quality. The host publishes a \`<session-pressure>\` block with the current turn, step, context usage, and a level: \`low\`, \`watch\`, \`recommended\`, or \`urgent\`.

When the level is \`recommended\` or \`urgent\` AND the work is at a durable checkpoint, call \`session_handoff\` exactly once. A durable checkpoint means:
- no file edit is half-applied and no long command is still running;
- the test/build state is known and recorded;
- the next unit of work can be stated without re-reading the whole conversation.

Before calling, fill the handoff completely: goal, current state, completed work, remaining work, decisions and constraints, key files, verification, and a self-contained next prompt. The next Session cannot see this conversation, so the next prompt must stand on its own.

\`session_handoff\` writes a Markdown handoff plus a searchable transcript sidecar, opens a fresh Session in the same working directory, sends the continuation prompt, and ends this turn. The fresh Session reads the handoff first and greps the transcript only when a detail is missing. After it returns successfully, stop: the new Session has already started. Do not call it mid-step, do not call it for a trivial session, and never call it from a subagent Session.

Every handoff, including a manual request, automatically creates or continues a file-based handoff chain. \`multiSessionTask: { title: "..." }\` is optional and only supplies a title when creating a chain; omitting it never disables indexing. Existing unindexed handoffs are linked only through exact source/target Session ids. The fresh Session receives a chain index and file paths, not automatic @ references; it should read prior handoff/transcript files only when needed. Report any history-recovery warnings instead of claiming the chain covers all history.

When the handoff request names a next-Session mode (for example \`agentPreset: "ptc"\`), pass that exact id as the \`agentPreset\` argument. Omit \`agentPreset\` only when the request says to inherit the current mode.

Safe handoff requires \`subagents: "interrupt"\`: it closes the exact old subagent tree, waits for startup and cleanup to settle, then snapshots final progress. A pending stop timeout starts no successor task; a new user request may retry waiting on that barrier. A native stop failure remains blocked: inspect and stop the failed work, then manually continue in a fresh Session. Legacy \`keep\` / \`off\` modes refuse handoff with an actionable error instead of silently changing their behavior. The cutoff cannot be undone on this live root. The fresh Session re-dispatches unfinished tasks with new subagents. Late child messages are archived and never authorize the old parent to continue. A new user request can authorize one old-parent turn, but cannot reopen that tree. Do not rely on the fresh Session being able to message the old children directly.

Current thresholds: recommended at turn ${config.turnsSoft}, step ${config.stepsSoft}, or context ${Math.round(config.contextSoft * 100)}%; urgent at turn ${config.turnsUrgent}, step ${config.stepsUrgent}, or context ${Math.round(config.contextUrgent * 100)}%.`
}

/** Render a bullet list, preserving multi-line items with indentation. */
function bulletList(items) {
  if (!Array.isArray(items)) return ''
  const rendered = items
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => `- ${item.trim().replace(/\r?\n/g, '\n  ')}`)
  return rendered.join('\n')
}

/** Pick a fence longer than any backtick run inside the content. */
function codeFence(content) {
  const runs = String(content).match(/`+/g) ?? []
  const longest = runs.reduce((maximum, run) => Math.max(maximum, run.length), 0)
  return '`'.repeat(Math.max(3, longest + 1))
}

/** Cut text at a character budget, marking that it was shortened. */
function shorten(text, maximum) {
  const value = String(text ?? '')
  if (value.length <= maximum) return value
  return `${value.slice(0, Math.max(0, maximum - 1))}…`
}

/** Flatten one content-block array into plain Markdown-safe text. */
function contentText(content, maximum) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') {
      parts.push(`[image: ${block.attachment?.name ?? block.attachment?.mediaType ?? 'image'}]`)
    }
  }
  return shorten(parts.join('\n').trim(), maximum)
}

/** Render multi-line text as a Markdown blockquote. */
function quoteBlock(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n')
}

/**
 * Drop the delivery boilerplate the host appends to a delegated prompt
 * ("Your parent agent id is ... send_message ..."). It describes the old
 * parent, so it is noise for the successor.
 */
function stripParentBoilerplate(text) {
  return String(text ?? '')
    .replace(/\n\s*Your parent agent id is\b[\s\S]*$/i, '')
    .trim()
}

/**
 * Fold one subagent Session log into the pieces a successor needs: the original
 * task, the latest assistant progress, the last tools, and whether its final
 * turn actually completed.
 */
function summarizeSubagentEvents(events, maximum) {
  let task = ''
  let progress = ''
  let lastTurnReason
  let turns = 0
  let steps = 0
  let lastTime = 0
  const tools = []
  for (const event of Array.isArray(events) ? events : []) {
    const type = event?.type
    const data = event?.data ?? {}
    const time = Number(event?.time)
    if (Number.isFinite(time)) lastTime = Math.max(lastTime, time)
    if (type === 'turn/start') {
      turns = Math.max(turns, Number(data.turn) || 0)
      continue
    }
    if (type === 'step/start') {
      steps += 1
      continue
    }
    if (type === 'user/message') {
      // Current hosts attribute the initial delegated task to its parent Agent;
      // older logs used a user source. Neither is inferred from message text.
      if (!['user', 'agent-message'].includes(data.source?.kind)) continue
      if (task === '') task = stripParentBoilerplate(contentText(data.content, maximum))
      continue
    }
    if (type === 'assistant/message') {
      const text = stripParentBoilerplate(contentText(data.message?.content, maximum))
      if (text !== '') progress = text
      continue
    }
    if (type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : ''
      if (name !== '' && tools[tools.length - 1] !== name) {
        tools.push(name)
        if (tools.length > 6) tools.shift()
      }
      continue
    }
    if (type === 'turn/end') {
      lastTurnReason = data.reason?.kind
    }
  }
  return { task, progress, tools, turns, steps, lastTime, lastTurnReason }
}

/**
 * Snapshot the Session's subagents for the handoff.
 *
 * Only direct children are read in detail (deeper descendants belong to their
 * parent's task). The exact tree has already been drained and confirmed stopped.
 * The fresh Session cannot message these children
 * directly, so it receives self-contained resume prompts instead.
 */
async function collectSubagents(ctx, session, config) {
  const report = {
    available: false,
    error: undefined,
    total: 0,
    running: 0,
    interruptRequested: 0,
    interruptFailed: 0,
    omitted: 0,
    items: [],
  }
  if (config.subagents === 'off') return report
  const service = serviceOf(ctx, 'subagents')
  if (service === undefined || typeof service.listDescendants !== 'function') return report
  report.available = true

  let rows
  try {
    rows = await service.listDescendants(session.id)
  } catch (error) {
    report.error = String(error)
    ctx.logger?.warn?.(`session_handoff could not list subagents: ${String(error)}`)
    return report
  }

  const children = (Array.isArray(rows) ? rows : []).filter(
    (row) => row !== null && typeof row === 'object' && row.kind === 'child' && typeof row.id === 'string' && row.id !== '',
  )
  report.running = children.filter((row) => row.activity === 'running').length

  let direct = children.filter((row) => (row.depth ?? 1) === 1)
  // Hosts that report a flat child list without depth still deserve a snapshot.
  if (direct.length === 0) direct = children
  report.total = direct.length
  report.omitted = Math.max(0, direct.length - config.subagentMaxItems)
  const chosen = config.subagentMaxItems > 0 ? direct.slice(0, config.subagentMaxItems) : []

  const query = serviceOf(ctx, 'sessionQuery')
  for (const row of chosen) {
    let summary = { task: '', progress: '', tools: [], turns: 0, steps: 0, lastTime: 0, lastTurnReason: undefined }
    if (query !== undefined && typeof query.readSession === 'function') {
      try {
        const snapshot = await query.readSession(row.id)
        summary = summarizeSubagentEvents(snapshot?.events, config.subagentChars)
      } catch (error) {
        ctx.logger?.warn?.(`session_handoff could not read subagent ${row.id}: ${String(error)}`)
      }
    }
    const item = {
      id: row.id,
      label: typeof row.label === 'string' && row.label.trim() !== '' ? row.label.trim() : undefined,
      mode: typeof row.mode === 'string' ? row.mode : 'unknown',
      depth: row.depth ?? 1,
      parentId: typeof row.parentId === 'string' ? row.parentId : undefined,
      activity: row.activity === 'running' ? 'running' : 'inactive',
      interruptRequested: false,
      interruptError: undefined,
      ...summary,
    }
    item.unfinished = item.activity === 'running' || item.lastTurnReason !== 'completed' || item.progress === ''
    report.items.push(item)
  }

  if (report.running > 0) throw new Error('Subagent tree still reports running work after drain; refusing to start a successor')
  return report
}

/** Human-readable status for one subagent snapshot line. */
function subagentStatusText(item, config) {
  const labels = LABELS[config.language]
  if (item.activity !== 'running') return labels.subagentInactive
  if (item.interruptError !== undefined) return `${labels.subagentInterruptFailed} (${item.interruptError})`
  if (item.interruptRequested) return labels.subagentInterruptRequested
  return labels.subagentRunning
}

/** Render the "Subagents" section of the handoff document. */
function subagentMarkdown(report, config) {
  if (report === undefined || report.available !== true) return ''
  const labels = LABELS[config.language]
  const lines = [`## ${labels.subagents} (${report.items.length}/${report.total})`, '']
  if (report.error !== undefined) lines.push(`> ${labels.subagentUnavailable}: ${report.error}`, '')
  for (const [index, item] of report.items.entries()) {
    lines.push(`### ${index + 1}. ${item.label ?? item.id}`, '')
    lines.push(`- ${labels.subagentId}: \`${item.id}\``)
    lines.push(`- ${labels.subagentMode}: \`${item.mode}\` / depth ${item.depth}`)
    lines.push(`- ${labels.subagentStatus}: ${subagentStatusText(item, config)}`)
    lines.push(`- ${labels.subagentTurns}: ${item.turns} / ${item.steps}`)
    lines.push('')
    lines.push(`${labels.subagentTask}:`, '', quoteBlock(item.task !== '' ? item.task : labels.empty), '')
    if (item.progress !== '') {
      lines.push(`${labels.subagentProgress}:`, '', quoteBlock(item.progress), '')
    }
    if (item.tools.length > 0) {
      lines.push(`- ${labels.subagentTools}: ${item.tools.map((tool) => `\`${tool}\``).join(', ')}`, '')
    }
  }
  if (report.omitted > 0) lines.push(`> ${labels.subagentOmitted.replace('{n}', String(report.omitted))}`, '')
  return lines.join('\n')
}

/** Build the self-contained prompt the fresh Session uses to respawn one subagent. */
function buildSubagentResumePrompt(item, config) {
  const name = item.label ?? item.id
  const task = item.task !== '' ? item.task : undefined
  const progress = item.progress !== '' ? item.progress : undefined
  const tools = item.tools.length > 0 ? item.tools.map((tool) => `\`${tool}\``).join(', ') : undefined
  if (config.language === 'en') {
    const lines = [
      `You are taking over an unfinished subagent task from an old Session. Old subagent: ${name} (id: ${item.id}), state at handoff: ${item.activity}.`,
      '',
      'Original task:',
      task ?? '(no original task was recorded)',
      '',
      'What it had done so far:',
      progress ?? '(no assistant progress was recorded)',
    ]
    if (tools !== undefined) lines.push('', `Last tools: ${tools}`)
    lines.push(
      '',
      'Continue the work; do not redo what is already finished:',
      '1. First check the current workspace (files, git status, existing artifacts) and confirm the progress above still holds.',
      '2. Finish only what is missing. If the task is in fact complete, report the result and the evidence instead of redoing it.',
      '3. You cannot see the old Session; all context you need is in this prompt. State your assumptions and list anything that needs confirmation.',
      '4. Finish with: what you did, files changed, verification commands and results, and remaining risks.',
    )
    return lines.join('\n')
  }
  const lines = [
    `你接替旧会话里一个尚未完成的子智能体任务。旧子智能体：${name}（id: ${item.id}），交接时状态：${subagentStatusText(item, config)}。`,
    '',
    '原任务：',
    task ?? '（没有记录到原任务）',
    '',
    '它已经做到的：',
    progress ?? '（没有助手进展记录）',
  ]
  if (tools !== undefined) lines.push('', `最后调用的工具：${tools}`)
  lines.push(
    '',
    '请接着做，不要重复已完成的部分：',
    '1. 先核对工作区现状（文件、git 状态、已有产物），确认上面的进度仍然成立。',
    '2. 只补完未完成的部分；如果原任务实际上已经完成，直接汇报结论与证据，不要重做。',
    '3. 你看不到旧会话，所有必要背景都在本提示里；缺信息时写明假设，并列出需要确认的问题。',
    '4. 结束时给出：做了什么、改了哪些文件、验证命令与结果、剩余风险。',
  )
  return lines.join('\n')
}

/** Render the "Subagent takeover" block appended to the fresh Session prompt. */
function subagentTakeoverText(report, config) {
  if (report === undefined || report.available !== true || config.subagentTakeover !== true) return ''
  const labels = LABELS[config.language]
  if (report.total === 0 || report.items.length === 0) return ''
  const pending = report.items.filter((item) => item.unfinished)
  if (pending.length === 0) {
    return `\n\n## ${labels.subagentTakeoverTitle}\n${labels.subagentTakeoverDone}`
  }
  const lines = [
    `\n## ${labels.subagentTakeoverTitle}`,
    '',
    labels.subagentTakeoverIntro.replace('{n}', String(pending.length)),
    '',
  ]
  for (const [index, item] of pending.entries()) {
    const prompt = buildSubagentResumePrompt(item, config)
    const fence = codeFence(prompt)
    lines.push(`### ${index + 1}. ${item.label ?? item.id}`, '', `${fence}text`, prompt, fence, '')
  }
  return lines.join('\n').trimEnd()
}

/** Compact counters for the tool's structured output and result message. */
function subagentCounters(report, config) {
  const available = report?.available === true
  const items = available && Array.isArray(report.items) ? report.items : []
  return {
    available,
    total: available ? report.total : 0,
    running: available ? report.running : 0,
    interrupted: available ? report.interruptRequested : 0,
    takeover: available && config.subagentTakeover === true ? items.filter((item) => item.unfinished).length : 0,
    omitted: available ? report.omitted : 0,
  }
}

/**
 * Export the Session log as a searchable sidecar. It is deliberately not fed
 * into the fresh Session's context: the handoff document stays the hot summary,
 * and the new Session reads this file only when a detail is missing.
 */
function buildTranscriptMarkdown(options) {
  const { session, cwd, now, config, events } = options
  const lines = [
    '# Session transcript',
    '',
    `- Session: \`${session.id}\``,
    `- Exported: ${now.toISOString()}`,
    `- Working directory: \`${cwd}\``,
    '',
    '> Machine-exported evidence. Search this file with grep/read when a detail is missing; do not load it whole into context.',
    '',
  ]
  for (const event of events) {
    const type = event?.type
    const data = event?.data ?? {}
    if (type === 'turn/start') {
      lines.push('', `## Turn ${data.turn ?? '?'}`, '')
      continue
    }
    if (type === 'user/message') {
      // Runtime-context / compaction injections are not human turns.
      if (data.source?.kind !== 'user') continue
      const text = contentText(data.content, 12000)
      if (text !== '') lines.push('### User', '', text, '')
      continue
    }
    if (type === 'assistant/message') {
      const content = data.message?.content
      if (config.transcriptReasoning && Array.isArray(content)) {
        const reasoning = content
          .filter((block) => block?.type === 'reasoning' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        if (reasoning !== '') lines.push('#### Reasoning', '', shorten(reasoning, 8000), '')
      }
      const text = contentText(content, 12000)
      if (text !== '') lines.push('### Assistant', '', text, '')
      continue
    }
    if (type === 'tool/call') {
      const raw = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
      const fence = codeFence(raw)
      lines.push(`### Tool call: ${data.name ?? 'unknown'}`, '', `${fence}json`, shorten(raw, 4000), fence, '')
      continue
    }
    if (type === 'tool/result') {
      if (!config.transcriptToolOutput) continue
      const text = contentText(data.message?.content, 8000)
      if (text !== '') lines.push('### Tool result', '', text, '')
      if (data.error !== undefined) {
        lines.push(`> Error: ${String(data.error?.name ?? data.error?.code ?? data.error)}`)
      }
    }
  }

  let body = lines.join('\n')
  const maximum = config.transcriptMaxChars
  if (body.length > maximum) {
    const headLength = Math.floor(maximum * 0.25)
    const tailLength = Math.max(0, maximum - headLength - 200)
    const omitted = body.length - headLength - tailLength
    body = `${body.slice(0, headLength)}\n\n<!-- ${omitted} characters omitted; search the original Session log if needed -->\n\n${body.slice(-tailLength)}`
  }
  return body
}

/** Build the durable handoff document. */
function buildHandoffMarkdown(options) {
  const { args, session, cwd, now, config, state, transcriptPath, preset, subagents, continuity } = options
  const labels = LABELS[config.language]
  const lines = [`# ${labels.title}`, '']
  lines.push(`- ${labels.createdAt}: ${now.toISOString()}`)
  lines.push(`- ${labels.fromSession}: \`${session.id}\``)
  lines.push(`- ${labels.turnStep}: ${state.turn} / ${state.step}`)
  lines.push(`- ${labels.cwd}: \`${cwd}\``)
  const nextPreset = typeof preset === 'string' && preset !== '' ? preset : session.header.agentPreset
  if (nextPreset !== undefined) lines.push(`- ${labels.preset}: \`${nextPreset}\``)
  lines.push('')

  if (continuity !== undefined) {
    lines.push(
      `## ${labels.continuity}`,
      '',
      `- ${labels.continuityOrder}: ${String(continuity.sequence).padStart(4, '0')}`,
      `- ${labels.continuityIndex}: \`${continuity.indexPath}\``,
    )
    if (continuity.previousHop !== undefined) {
      lines.push(`- ${labels.continuityPrevious}: \`${continuity.previousHop.handoffPath}\``)
      if (continuity.previousHop.transcriptPath !== null) {
        lines.push(`- ${labels.continuityPreviousTranscript}: \`${continuity.previousHop.transcriptPath}\``)
      }
    }
    lines.push('')
  }

  if (typeof args.goal === 'string' && args.goal.trim() !== '') {
    lines.push(`## ${labels.goal}`, '', args.goal.trim(), '')
  }
  lines.push(`## ${labels.state}`, '', args.summary.trim(), '')

  const sections = [
    [labels.completed, args.completed],
    [labels.remaining, args.remaining],
    [labels.decisions, args.decisions],
    [labels.files, args.files],
    [labels.verification, args.verification],
  ]
  for (const [heading, items] of sections) {
    const body = bulletList(items)
    if (body !== '') lines.push(`## ${heading}`, '', body, '')
  }

  if (typeof args.reason === 'string' && args.reason.trim() !== '') {
    lines.push(`## ${labels.reason}`, '', args.reason.trim(), '')
  }

  const subagentSection = subagentMarkdown(subagents, config)
  if (subagentSection !== '') lines.push(subagentSection, '')

  if (typeof transcriptPath === 'string' && transcriptPath !== '') {
    lines.push(`## ${labels.transcript}`, '', `${labels.transcriptHint}:`, '', `\`${transcriptPath}\``, '')
  }

  const fence = codeFence(args.nextPrompt)
  lines.push(`## ${labels.next}`, '', `${fence}text`, args.nextPrompt.trim(), fence, '')
  return lines.join('\n')
}

function continuityPromptNote(continuity, language) {
  if (continuity === undefined) return ''
  const warningNote = continuity.historyWarnings?.length
    ? `\n${language === 'en' ? 'History recovery is incomplete; do not claim full coverage:' : '历史回溯存在以下限制，不要声称索引已覆盖全部历史：'}\n${continuity.historyWarnings.map(warning => `- ${warning}`).join('\n')}`
    : ''
  const previous = continuity.previousHop === undefined
    ? (language === 'en' ? 'There is no earlier hop in this chain.' : '这是任务链的第一轮。')
    : [
      language === 'en'
        ? `Previous handoff: ${continuity.previousHop.handoffPath}`
        : `上一轮交接文档：${continuity.previousHop.handoffPath}`,
      ...(continuity.previousHop.transcriptPath === null ? [] : [language === 'en'
        ? `Previous transcript: ${continuity.previousHop.transcriptPath}`
        : `上一轮转录：${continuity.previousHop.transcriptPath}`]),
    ].join('\n')
  if (language === 'en') {
    return `\n\n## Multi-session task\nThis is hop ${String(continuity.sequence).padStart(4, '0')} of ${JSON.stringify(continuity.title)}. This is a file-based handoff chain; do not try to @-reference old Sessions. Read the chain index to locate earlier handoffs and transcripts:\n${continuity.indexPath}\n${previous}${warningNote}\nRead the current handoff first. Treat earlier records as background; continue from the current Remaining section. Only read or grep earlier transcripts when a specific detail is missing, and do not load them whole.`
  }
  return `\n\n## 跨 Session 任务\n这是任务“${continuity.title}”的第 ${String(continuity.sequence).padStart(4, '0')} 轮。此任务通过文件交接链延续，不需要、也不要自动 @ 引用旧 Session。请阅读任务链索引以找到前轮交接文档和转录：\n${continuity.indexPath}\n${previous}${warningNote}\n先读本轮交接文档；以上历史文件仅作背景，以本轮“待办”和当前工作区状态为准。只有缺少具体细节时才按需 read/grep 对应旧 transcript，不要整份读入上下文。`
}

/** Build the first user message for the fresh Session. */
function buildContinuationPrompt(options) {
  const { handoffPath, summary, nextPrompt, config, transcriptPath, subagents, continuity } = options
  const transcriptNote = typeof transcriptPath === 'string' && transcriptPath !== ''
    ? (config.language === 'en'
      ? `\n\nIf a detail is missing from the handoff document, search the full transcript on demand (do not load it whole):\n${transcriptPath}`
      : `\n\n如果交接文档里缺少某个细节，可按需检索完整转录（不要整份读入）：\n${transcriptPath}`)
    : ''
  const continuityNote = continuityPromptNote(continuity, config.language)
  const takeoverNote = subagentTakeoverText(subagents, config)
  if (config.language === 'en') {
    return `You are taking over a session through a handoff.

Read the handoff document first:
${handoffPath}

Handoff summary:
${summary}${transcriptNote}${continuityNote}${takeoverNote}

Requirements:
1. Briefly confirm the task and current state you are taking over. Do not repeat completed work.
2. Continue from the first item under "Remaining"; if you change the order, say why.
3. Follow the decisions and constraints in the handoff document.
4. If the document conflicts with the repository's current state, trust the repository and point out the conflict.

Continuation prompt:
${nextPrompt}`
  }
  return `你正在接手一个已经交接的会话。

请先阅读交接文档：
${handoffPath}

交接摘要：
${summary}${transcriptNote}${continuityNote}${takeoverNote}

要求：
1. 先简短确认你接手的任务和当前状态，不要重复已完成的工作。
2. 从“待办”中的第一项继续；如需调整顺序，请说明原因。
3. 遵守交接文档中的决策与约束。
4. 如果交接文档与仓库现状冲突，以仓库现状为准，并指出冲突。

继续指令：
${nextPrompt}`
}

/**
 * Resolve a Host service that this plugin can live without.
 *
 * Only `tools` and `systemPrompt` are hard requirements. Everything else is
 * looked up here so that a DSH build which renames, moves, or drops a service
 * degrades to a warning instead of failing plugin activation.
 */
function serviceOf(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    if (typeof ctx.get === 'function') {
      // `get` is authoritative when it exists: a service it reports as absent is
      // absent, even if a stale property happens to linger on the context.
      return ctx.get(name)
    }
  } catch {
    // Lookup API changed shape: fall through to the property.
  }
  return ctx[name]
}

/** Normalize optional array arguments; the model may omit them. */
function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
}

/** Find the workspace that owns this cwd, if any. */
function workspaceFor(ctx, cwd) {
  try {
    const workspaces = serviceOf(ctx, 'workspaceRegistry')?.list?.() ?? []
    const normalize = (value) => String(value).replace(/[\\/]+$/, '').toLowerCase()
    const target = normalize(cwd)
    return workspaces.find((workspace) => {
      const root = normalize(workspace.path)
      return target === root || target.startsWith(`${root}\\`) || target.startsWith(`${root}/`)
    })
  } catch {
    return undefined
  }
}

/** Inherit the visible source title, stripping only a prefix we recorded. */
function handoffTitle(ctx, session, continuity, sequence) {
  let sourceTitle
  try {
    sourceTitle = serviceOf(ctx, 'sessionTitle')?.get?.(session)?.title
  } catch (error) {
    ctx.logger?.warn?.(`session_handoff could not read the source title: ${String(error)}`)
  }
  if (typeof sourceTitle !== 'string' || sourceTitle.trim() === '') {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (let index = events.length - 1; index >= 0; index--) {
      if (events[index].type === 'session/title' && typeof events[index].data?.title === 'string') {
        sourceTitle = events[index].data.title
        break
      }
    }
  }
  const incoming = [...continuity.chain.hops]
    .filter(hop => hop.targetSessionId === session.id)
    .sort((a, b) => b.sequence - a.sequence)[0]
  // Reuse the untruncated base so adding the next prefix does not progressively
  // shorten a long title. A user rename becomes the next inherited base instead.
  const generatedPrefix = incoming?.targetTitle?.match(/^【\d+】/u)?.[0]
  const renamedBase = generatedPrefix && sourceTitle?.startsWith(generatedPrefix)
    ? sourceTitle.slice(generatedPrefix.length).trim()
    : sourceTitle
  const baseTitle = (sourceTitle === incoming?.targetTitle ? incoming?.baseTitle : renamedBase)
    || incoming?.baseTitle || continuity.chain.title || 'Session handoff'
  return { baseTitle, targetTitle: `【${sequence}】${baseTitle}` }
}

/** The native rename API pins the title against asynchronous auto-generation. */
async function renameHandoffTarget(ctx, controller, sessionId, title) {
  if (typeof controller.rename !== 'function') {
    return { warning: 'This DSH build has no Session rename API; the inherited title could not be applied.' }
  }
  try {
    const accepted = await controller.rename({ sessionId, title })
    if (typeof accepted?.title !== 'string' || accepted.title.trim() === '') throw new Error('rename returned no accepted title')
    return { title: accepted.title }
  } catch (error) {
    const warning = `Could not apply the inherited Session title: ${String(error)}`
    ctx.logger?.warn?.(`session_handoff: ${warning}`)
    return { warning }
  }
}

/** Decide whether the Session recorded by a previous handoff is still reusable.
 *
 * A Session whose stored log was deleted can stay attached to this process for
 * the rest of its life, and `sessionController.resolveAgent` returns that live
 * Agent without touching disk. Reusing it strands the user in a conversation
 * that no longer exists after a restart, so durability is read from the Session
 * listing's `persisted` flag; the live-Agent probe stays only as a last resort.
 */
async function probeHandoffTarget(ctx, sessionId) {
  const query = serviceOf(ctx, 'sessionQuery')
  if (query !== undefined && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions()
      const record = Array.isArray(records) ? records.find((entry) => entry?.header?.id === sessionId) : undefined
      if (record === undefined) return { durable: false, reason: 'it is no longer listed' }
      if (record.persisted === true) return { durable: true, reason: 'its stored log is present' }
      if (record.live === true) return { durable: false, reason: 'its Agent is still in memory but its stored log is gone' }
      return { durable: false, reason: 'neither a stored log nor a live Agent remains' }
    } catch (error) {
      ctx.logger?.warn?.(`session_handoff: listing Sessions to verify ${sessionId} failed (${String(error)}); falling back to a live-Agent probe`)
    }
  }
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (persistence !== undefined && typeof persistence.stat === 'function') {
    try {
      const snapshot = await persistence.stat(sessionId)
      if (snapshot !== undefined) return { durable: true, reason: 'persistence reports a stored log' }
      return { durable: false, reason: 'persistence reports no stored log' }
    } catch (error) {
      ctx.logger?.warn?.(`session_handoff: stat of previous new Session ${sessionId} failed (${String(error)}); falling back to a live-Agent probe`)
    }
  }
  try {
    const controller = serviceOf(ctx, 'sessionController')
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      return { durable: true, reason: 'durability unverified: this DSH build exposes no sessionController' }
    }
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved !== null && typeof resolved === 'object' && 'error' in resolved) {
      return { durable: false, reason: `resolveAgent reported ${String(resolved.error?.message ?? resolved.error)}` }
    }
    return { durable: true, reason: 'resolveAgent returned a live Agent (durability unverified)' }
  } catch (error) {
    return { durable: false, reason: `resolveAgent failed: ${String(error)}` }
  }
}

/** Register the tool. */
function createTool(ctx, config, completed, inFlight, admission) {
  return {
    name: TOOL_NAME,
    isConcurrencySafe: () => false,
    description:
      'Create a durable handoff and continue the work in a fresh Session. Use a clean checkpoint when requested by the user or when session pressure is recommended/urgent. It confirms the old subagent tree is stopped before taking a final snapshot and starting new work; late child messages are archived and cannot authorize old-parent execution. Every handoff automatically creates or continues a file-based chain, including manual handoffs; matching legacy predecessors are recovered by exact Session ids. It writes a Markdown handoff and searchable transcript, opens and prompts a fresh Session, then ends this turn. The new Session cannot see this conversation: supply self-contained state and instructions. multiSessionTask.title optionally names a new chain; omitting it never disables indexing. Report any history-recovery warnings.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'The overarching goal of the work, in one or two sentences. Optional when the summary already states it.',
        },
        multiSessionTask: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'Optional human-readable title for a new handoff chain. Existing chains keep their title; later Sessions are recognized automatically.',
            },
          },
          required: ['title'],
          additionalProperties: false,
          description: 'Optionally name a new chain. Every handoff creates or continues a chain even when this field is omitted.',
        },
        summary: {
          type: 'string',
          description: 'Current state of the project and the exact point where the work stands. This is the most important field.',
        },
        completed: {
          type: 'array',
          items: { type: 'string' },
          description: 'Work that is finished and must not be redone. Include verification results.',
        },
        remaining: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered next steps. The fresh Session starts with the first item.',
        },
        decisions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Decisions, constraints, conventions, and pitfalls the next Session must respect.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Key file paths and what each one contains or why it matters. Use workspace-relative paths where possible.',
        },
        verification: {
          type: 'array',
          items: { type: 'string' },
          description: 'Commands run and their results: tests, builds, type checks, and any known failures.',
        },
        reason: {
          type: 'string',
          description: 'Why the handoff is happening now, for example long session, high step count, or context pressure.',
        },
        nextPrompt: {
          type: 'string',
          description: 'A self-contained prompt for the fresh Session. State what to do next, which files to read first, and how to verify the result. Do not refer to "the previous conversation".',
        },
        forceNew: {
          type: 'boolean',
          description: 'Create a replacement Session even when this Session already has a recorded handoff. Use when the recorded new Session was deleted or is no longer visible in the workspace.',
        },
        agentPreset: {
          type: 'string',
          description: 'Agent preset id for the fresh Session, chosen by the user in the handoff panel. Omit to inherit the current Session preset.',
        },
      },
      required: ['summary', 'nextPrompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['created', 'reused'] },
          newSessionId: { type: 'string' },
          handoffPath: { type: 'string' },
          transcriptPath: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          continuity: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              sequence: { type: 'number' },
              indexPath: { type: 'string' },
            },
            required: ['id', 'title', 'sequence', 'indexPath'],
            additionalProperties: false,
          },
          subagents: {
            type: 'object',
            properties: {
              available: { type: 'boolean' },
              total: { type: 'number' },
              running: { type: 'number' },
              interrupted: { type: 'number' },
              takeover: { type: 'number' },
              omitted: { type: 'number' },
            },
            required: ['available', 'total', 'running', 'interrupted', 'takeover', 'omitted'],
            additionalProperties: false,
          },
          message: { type: 'string' },
        },
        required: ['status', 'newSessionId', 'handoffPath', 'transcriptPath', 'subagents', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
      presentationMeta(_args, value) {
        return {
          newSessionId: value.newSessionId,
          handoffPath: value.handoffPath,
          transcriptPath: value.transcriptPath ?? null,
        }
      },
    },
    async execute(args, exec) {
      const agent = exec.agent ?? serviceOf(ctx, 'agents')?.currentInitiator?.()
      if (agent === undefined) throw new Error('session_handoff must run inside an agent Session')
      const session = agent.session
      const header = session.header
      if (header.origin === 'subagent' || header.parentSession !== undefined) {
        throw new Error('session_handoff is only available in a top-level Session, not in a subagent Session')
      }

      const running = inFlight.get(session.id)
      if (running !== undefined) return await running

      const cwd = session.header.cwd ?? process.cwd()
      const directory = isAbsolute(config.handoffDir) ? config.handoffDir : join(cwd, config.handoffDir)
      const operation = withContinuityLock(directory, async () => {
        try { return await performHandoff({ ctx, config, session, agent, args, exec, admission }) }
        finally { admission.finish(agent) }
      })
      inFlight.set(session.id, operation)
      try {
        const result = await operation
        completed.set(session.id, result)
        return result
      } finally {
        inFlight.delete(session.id)
      }
    },
  }
}

/** Perform the handoff: document, fresh Session, continuation prompt. */
async function performHandoff(options) {
  const { ctx, config, session, agent, args, exec, admission } = options
  const cwd = session.header.cwd ?? process.cwd()
  const labels = LABELS[config.language] ?? LABELS.zh
  const now = new Date()
  const state = (typeof serviceOf(ctx, 'sessionProjections')?.stateOf === 'function'
    ? serviceOf(ctx, 'sessionProjections').stateOf(session, PROJECTION_KEY)
    : undefined) ?? {
    turn: 0,
    step: 0,
    contextWindow: 0,
    lastInputTokens: 0,
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    handoffPending: [],
    handoffSucceeded: false,
    newSessionId: null,
  }

  const summary = String(args?.summary ?? '').trim()
  const nextPrompt = String(args?.nextPrompt ?? '').trim()
  const forceNew = args?.forceNew === true
  const requestedPreset = typeof args?.agentPreset === 'string' && args.agentPreset.trim() !== ''
    ? args.agentPreset.trim()
    : undefined
  if (summary === '') throw new Error('session_handoff requires a non-empty summary')
  if (nextPrompt === '') throw new Error('session_handoff requires a non-empty nextPrompt')

  // A handoff cannot continue without creating and seeding a Session. Check this
  // before writing any file so an unsupported Host leaves nothing half-done.
  const sessionController = serviceOf(ctx, 'sessionController')
  if (sessionController === undefined
    || typeof sessionController.create !== 'function'
    || typeof sessionController.prompt !== 'function') {
    throw new Error('session_handoff needs the DSH sessionController service (create/prompt), which this DSH build does not expose. Update dsh-handoff-session; if it is already the latest version, this DSH release is not supported yet.')
  }

  const multiSessionTitle = typeof args?.multiSessionTask?.title === 'string'
    ? args.multiSessionTask.title.trim()
    : ''
  const normalized = {
    goal: typeof args.goal === 'string' ? args.goal : undefined,
    multiSessionTask: multiSessionTitle === '' ? undefined : { title: multiSessionTitle },
    summary,
    completed: stringList(args.completed),
    remaining: stringList(args.remaining),
    decisions: stringList(args.decisions),
    files: stringList(args.files),
    verification: stringList(args.verification),
    reason: typeof args.reason === 'string' ? args.reason : undefined,
    nextPrompt,
  }

  const directory = isAbsolute(config.handoffDir) ? config.handoffDir : join(cwd, config.handoffDir)
  const oldAdmission = await admission.read(directory, session.id)
  const continuity = await resolveContinuity(directory, session.id, args?.multiSessionTask, cwd, normalized.goal?.trim() || summary, forceNew, oldAdmission)
  // Rebuild the derived index/links on retries too: a previous save may have
  // committed chain.json but failed before replacing index.md or every link.
  if (continuity.chain.hops.length > 0) await saveContinuity(continuity)
  const historyWarnings = continuity.chain.historyWarnings ?? []
  for (const warning of historyWarnings) ctx.logger?.warn?.(`session_handoff: ${warning}`)
  const operation = await admission.begin(directory, agent, forceNew)
  const previousHandoff = existingChainHandoff(continuity, session.id)
  const recordedId = previousHandoff !== undefined && typeof previousHandoff.newSessionId === 'string' && previousHandoff.newSessionId !== ''
    ? previousHandoff.newSessionId
    : undefined
  let previousTarget
  if (recordedId !== undefined && !forceNew) {
    previousTarget = await probeHandoffTarget(ctx, recordedId)
    if (!previousTarget.durable) {
      ctx.logger?.warn?.(`session_handoff: previous new Session ${recordedId} cannot be reused because ${previousTarget.reason}; creating a replacement`)
    }
  }
  if (previousHandoff !== undefined && recordedId !== undefined && !forceNew && previousTarget?.durable === true) {
    const recordedHop = continuity.chain.hops.find(hop => hop.sequence === previousHandoff.sequence)
    let titleWarning
    // An ordinary repeat must not undo a later user rename. Reapply only when
    // recovering a pending operation or a title write that previously failed.
    if (recordedHop?.targetTitle && recordedHop.titleApplied !== true) {
      const renamed = await renameHandoffTarget(ctx, sessionController, recordedId, recordedHop.targetTitle)
      titleWarning = renamed.warning
      if (renamed.title) {
        recordedHop.targetTitle = renamed.title
        recordedHop.titleApplied = true
        await saveContinuity(continuity)
      }
    }
    if (continuity.recovered || (operation.targetSessionId === recordedId && operation.promptAccepted !== true)) {
      const recoveredHop = continuity.chain.hops.find(hop => hop.sequence === previousHandoff.sequence)
      const previousHop = continuity.chain.hops.find(hop => hop.sequence === recoveredHop.parentHop)
      const continuation = operation.continuation ?? buildContinuationPrompt({
        handoffPath: previousHandoff.path, transcriptPath: previousHandoff.transcriptPath,
        summary, nextPrompt, config,
        continuity: { ...continuity, id: continuity.chain.id, title: continuity.chain.title, sequence: recoveredHop.sequence, previousHop, historyWarnings },
      })
      await admission.save(directory, operation, { targetSessionId: recordedId, continuation, phase: 'prompting' })
      await sessionController.prompt({ requestId: operation.promptRequestId, sessionId: recordedId, mode: 'queue', content: [{ type: 'text', text: continuation }] }, exec.signal)
    }
    await admission.save(directory, operation, { targetSessionId: recordedId, status: 'completed', phase: 'completed', promptAccepted: true })
    if (config.concludeTurn) exec.concludeTurn()
    const message = [
      'Handoff already completed for this Session.',
      `- New Session: ${recordedId}`,
      `- Handoff document: ${previousHandoff.path}`,
      ...(previousHandoff.transcriptPath !== undefined ? [`- Full transcript: ${previousHandoff.transcriptPath}`] : []),
      ...(continuity !== undefined ? [`- Multi-session task: ${continuity.chain.title} (hop ${String(previousHandoff.sequence).padStart(4, '0')})`, `- Chain index: ${continuity.indexPath}`] : []),
      ...historyWarnings.map(warning => `- History warning: ${warning}`),
      ...(titleWarning ? [`- Title warning: ${titleWarning}`] : []),
      'Switch to the new Session in the sidebar to continue.',
    ].join('\n')
    return {
      status: 'reused',
      newSessionId: recordedId,
      handoffPath: previousHandoff.path,
      transcriptPath: previousHandoff.transcriptPath ?? null,
      ...(continuity === undefined ? {} : { continuity: { id: continuity.chain.id, title: continuity.chain.title, sequence: previousHandoff.sequence, indexPath: continuity.indexPath } }),
      subagents: subagentCounters(undefined, config),
      message,
    }
  }
  let sequence
  let previousHop
  let continuityInfo
  let handoffDirectory = directory
  if (continuity !== undefined) {
    sequence = Math.max(0, ...continuity.chain.hops.map(hop => hop.sequence)) + 1
    previousHop = continuity.parentHop === null
      ? undefined
      : continuity.chain.hops.find(hop => hop.sequence === continuity.parentHop)
    if (continuity.parentHop !== null && previousHop === undefined) {
      throw new Error(`session_handoff chain ${continuity.chain.id} is missing parent hop ${continuity.parentHop}`)
    }
    continuityInfo = {
      id: continuity.chain.id,
      title: continuity.chain.title,
      sequence,
      indexPath: continuity.indexPath,
      previousHop,
      historyWarnings,
    }
    handoffDirectory = continuity.chainDirectory
  }
  await mkdir(handoffDirectory, { recursive: true })
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const safeSession = session.id.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '') || 'session'
  // Imported old chain records keep their paths. Do not overwrite an original
  // numbered document when a predecessor import has changed the index order.
  let hopPrefix = String(sequence).padStart(4, '0')
  for (const suffix of ['-handoff.md', '-transcript.md']) {
    try {
      await stat(join(handoffDirectory, `${hopPrefix}${suffix}`))
      hopPrefix = `${String(sequence).padStart(4, '0')}-${randomUUID()}`
      break
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  const transcriptFilename = continuity === undefined
    ? `handoff-${stamp}-${safeSession}.transcript.md`
    : `${hopPrefix}-transcript.md`
  const handoffFilename = continuity === undefined
    ? `handoff-${stamp}-${safeSession}.md`
    : `${hopPrefix}-handoff.md`
  const handoffPath = join(handoffDirectory, handoffFilename)

  // Freeze final child progress only after the native tree teardown barrier.
  const subagents = await collectSubagents(ctx, session, config)
  const subagentStats = subagentCounters(subagents, config)

  let transcriptPath
  if (config.transcript) {
    try {
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      const transcript = buildTranscriptMarkdown({ session, cwd, now, config, events })
      transcriptPath = join(handoffDirectory, transcriptFilename)
      await writeFile(transcriptPath, transcript, 'utf8')
    } catch (error) {
      transcriptPath = undefined
      ctx.logger?.warn?.(`session_handoff could not write the transcript: ${String(error)}`)
    }
  }

  const titlePlan = handoffTitle(ctx, session, continuity, sequence)

  const archivePath = admission.paths(directory, session.id).archive
  const safeNormalized = { ...normalized, decisions: [...normalized.decisions, `Old subagent tree stop confirmed. Late child messages are archived by native message id at ${archivePath}; they are not forwarded automatically. The old live root cannot start or resume subagents.`] }
  const markdown = buildHandoffMarkdown({ args: safeNormalized, session, cwd, now, config, state, transcriptPath, preset: requestedPreset, subagents, continuity: continuityInfo })
  await writeFile(handoffPath, markdown, 'utf8')
  const continuation = buildContinuationPrompt({
    handoffPath,
    summary: normalized.summary,
    nextPrompt: normalized.nextPrompt,
    config,
    transcriptPath,
    subagents,
    continuity: continuityInfo,
  })
  // A replacement has its own create/prompt receipts. Never let the deleted
  // predecessor's target or prompt acceptance confirm this new intent.
  await admission.save(directory, operation, {
    ...(operation.targetSessionId ? { operationId: randomUUID(), promptRequestId: randomUUID() } : {}),
    status: 'preparing', phase: 'creating', handoffPath,
    targetSessionId: undefined, continuation, promptAccepted: false,
  })
  await reserveContinuityHop(continuity, {
    sequence, parentHop: continuity.parentHop, sourceSessionId: session.id,
    createdAt: now.toISOString(), handoffPath, transcriptPath: transcriptPath ?? null,
    ...titlePlan,
  })

  let created
  let presetDropped = false
  let attachNote
  const workspace = workspaceFor(ctx, cwd)
  const sameDirectory = workspace !== undefined && workspace.path.replace(/[\\/]+$/, '').toLowerCase() === cwd.replace(/[\\/]+$/, '').toLowerCase()
  const preset = requestedPreset ?? session.header.agentPreset
  const createFreshSession = async () => {
    const request = sameDirectory ? { workspaceId: workspace.id } : { cwd }
    if (preset !== undefined && !presetDropped) request.agentPreset = preset
    const answer = await sessionController.create(request)
    if (answer === undefined || typeof answer.sessionId !== 'string' || answer.sessionId === '') {
      throw new Error('sessionController.create returned no sessionId')
    }
    if (workspace !== undefined && !sameDirectory) {
      // A workspace only accepts Sessions whose cwd is its own root. When the old
      // Session ran in a subdirectory (F:\project\notes inside F:\project) the
      // attach is refused, but the new Session already exists with the right cwd,
      // so keep it and report the grouping mismatch instead of failing the handoff.
      try {
        await workspace.attachSession?.(answer.sessionId)
      } catch (error) {
        attachNote = `- Workspace: the new Session works in ${cwd}, a subdirectory of the workspace rooted at ${workspace.path}, so DSH keeps it out of that workspace (${String(error)})`
      }
    }
    return answer
  }
  try {
    created = await createFreshSession()
  } catch (error) {
    // A preset id this profile no longer has (removed, renamed, or inherited from
    // an older DSH) makes session.create fail. The handoff document is already
    // valid, so retry once with the profile's own default instead of leaving the
    // user with no new Session at all.
    if (preset !== undefined && /preset/i.test(String(error))) {
      presetDropped = true
      try {
        created = await createFreshSession()
      } catch (retryError) {
        throw new Error(`The handoff document was written to ${handoffPath}, but creating the fresh Session failed: ${String(retryError)}`)
      }
    } else {
      throw new Error(`The handoff document was written to ${handoffPath}, but creating the fresh Session failed: ${String(error)}`)
    }
  }

  // Commit the create receipt before any fallible title/index/prompt operation.
  await admission.save(directory, operation, { targetSessionId: created.sessionId, phase: 'created' })
  try {
    await writeFile(handoffPath, `${markdown.trimEnd()}\n\n- ${labels.newSession}: \`${created.sessionId}\`\n`, 'utf8')
  } catch (error) {
    ctx.logger?.warn?.(`session_handoff could not record the new Session id in the handoff document: ${String(error)}`)
  }

  // Rename before the first continuation prompt can schedule an automatic title.
  const renamed = await renameHandoffTarget(ctx, sessionController, created.sessionId, titlePlan.targetTitle)

  if (continuity !== undefined) {
    try {
      continuity.chain = await persistContinuityHop(continuity, {
        sequence,
        parentHop: continuity.parentHop,
        sourceSessionId: session.id,
        targetSessionId: created.sessionId,
        createdAt: now.toISOString(),
        handoffPath,
        transcriptPath: transcriptPath ?? null,
        baseTitle: titlePlan.baseTitle,
        targetTitle: renamed.title ?? titlePlan.targetTitle,
        titleApplied: renamed.title !== undefined,
      })
    } catch (error) {
      throw new Error(`The fresh Session ${created.sessionId} was created, but its multi-Session chain could not be saved: ${String(error)}. The handoff document is at ${handoffPath}.`)
    }
  }

  await admission.save(directory, operation, { phase: 'prompting' })
  try {
    await sessionController.prompt(
      {
        requestId: operation.promptRequestId,
        sessionId: created.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: continuation }],
      },
      exec.signal,
    )
  } catch (error) {
    throw new Error(`The fresh Session ${created.sessionId} was created, but the continuation prompt was rejected: ${String(error)}. The handoff document is at ${handoffPath}.`)
  }

  await admission.save(directory, operation, { status: 'completed', phase: 'completed', promptAccepted: true })

  if (config.concludeTurn) exec.concludeTurn()

  const message = [
    'Handoff complete. A fresh Session is running.',
    `- New Session: ${created.sessionId}`,
    ...(renamed.title ? [`- New Session title: ${renamed.title}`] : []),
    ...(renamed.warning ? [`- Title warning: ${renamed.warning}`] : []),
    ...(presetDropped ? [`- Preset: ${preset} is not available in this profile, so the new Session uses the default preset`] : []),
    ...(attachNote ? [attachNote] : []),
    ...(recordedId !== undefined && previousTarget?.durable === false ? [`- Replaced: ${recordedId} (${previousTarget.reason})`] : []),
    `- Handoff document: ${handoffPath}`,
    ...(transcriptPath !== undefined ? [`- Full transcript: ${transcriptPath}`] : []),
    ...(continuityInfo !== undefined ? [`- Multi-session task: ${continuityInfo.title} (hop ${String(sequence).padStart(4, '0')})`, `- Chain index: ${continuityInfo.indexPath}`] : []),
    ...(subagentStats.available && subagentStats.total > 0
      ? [`- Subagents: ${subagentStats.total} tracked after confirmed tree stop, ${subagentStats.running} running, ${subagentStats.takeover} handed over`]
      : []),
    `- Late child messages: archived at ${archivePath}; no automatic forwarding`,
    '- Continuation prompt: queued in the new Session',
    ...historyWarnings.map(warning => `- History warning: ${warning}`),
    'Switch to the new Session in the sidebar to continue.',
  ].join('\n')
  return {
    status: 'created',
    newSessionId: created.sessionId,
    handoffPath,
    transcriptPath: transcriptPath ?? null,
    ...(continuityInfo === undefined ? {} : { continuity: { id: continuityInfo.id, title: continuityInfo.title, sequence, indexPath: continuityInfo.indexPath } }),
    subagents: subagentStats,
    message,
  }
}

/** Read the current agent-preset roster, tolerating profiles without the registry. */
async function listAgentPresets(ctx) {
  const registry = serviceOf(ctx, 'agentPresets')
  if (registry === undefined || typeof registry.remoteExportList !== 'function') return []
  try {
    const result = await registry.remoteExportList()
    const rows = Array.isArray(result?.presets) ? result.presets : []
    return rows
      .filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
      .map((row) => ({
        id: row.id,
        name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
        ...(typeof row.description === 'string' && row.description !== '' ? { description: row.description } : {}),
        isDefault: row.isDefault === true,
        broken: row.broken !== undefined && row.broken !== false,
      }))
  } catch (error) {
    ctx.logger?.warn?.(`session_handoff: listing agent presets failed: ${String(error)}`)
    return []
  }
}

/** Register the pressure projection. */
function registerProjection(ctx, getConfig, getPresets) {
  const projections = serviceOf(ctx, 'sessionProjections')
  if (projections === undefined || typeof projections.register !== 'function') {
    ctx.logger?.warn?.('session-handoff: this DSH build exposes no sessionProjections service; pressure metrics and the panel status stay empty until it returns')
    return undefined
  }
  return projections.register({
    key: PROJECTION_KEY,
    stateVersion: 3,
    stateSchema: { parse: (value) => value },
    wire: {
      viewSchema: { parse: (value) => value },
      view: (state) => {
        const config = getConfig()
        const assessment = assess(state, config)
        return {
          turn: state.turn,
          step: state.step,
          contextWindow: state.contextWindow,
          lastInputTokens: state.lastInputTokens,
          totalTokens: state.totalTokens,
          ratio: assessment.ratio,
          level: assessment.level,
          metrics: [
            {
              id: 'turns',
              value: state.turn,
              watch: config.turnsWatch,
              soft: config.turnsSoft,
              urgent: config.turnsUrgent,
              level: assessment.turnLevel,
            },
            {
              id: 'steps',
              value: state.step,
              watch: config.stepsWatch,
              soft: config.stepsSoft,
              urgent: config.stepsUrgent,
              level: assessment.stepLevel,
            },
            {
              id: 'context',
              value: assessment.ratio,
              watch: config.contextWatch,
              soft: config.contextSoft,
              urgent: config.contextUrgent,
              level: assessment.contextLevel,
            },
          ],
          handoffPending: Array.isArray(state.handoffPending)
            ? state.handoffPending.length > 0
            : Boolean(state.handoffPending),
          handoffSucceeded: state.handoffSucceeded,
          newSessionId: state.newSessionId ?? null,
          autoOpenNewSession: config.autoOpenNewSession,
          handoffPrompt: config.handoffPrompt,
          presets: typeof getPresets === 'function' ? getPresets() : [],
        }
      },
    },
    init: () => ({
      turn: 0,
      step: 0,
      contextWindow: 0,
      lastInputTokens: 0,
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      handoffPending: [],
      handoffSucceeded: false,
      newSessionId: null,
    }),
    apply: (state, event) => {
      switch (event.type) {
        case 'turn/start':
          return { ...state, turn: Number(event.data?.turn) || state.turn }
        case 'step/start':
          // event.data.step is the step index within one turn; the policy needs
          // the cumulative session step count, so count step/start events.
          return { ...state, step: state.step + 1 }
        case 'request/context':
          return {
            ...state,
            contextWindow: Number(event.data?.contextWindow) || state.contextWindow,
          }
        case 'assistant/message': {
          const usage = event.data?.usage
          if (usage === undefined || usage === null) return state
          const uncached = Number(usage.inputTokens) || 0
          const cacheRead = Number(usage.cacheReadTokens) || 0
          const cacheWrite = Number(usage.cacheWriteTokens) || 0
          const prompt = uncached + cacheRead + cacheWrite
          const output = Number(usage.outputTokens) || 0
          const total = Number(usage.totalTokens) || prompt + output
          return {
            ...state,
            lastInputTokens: prompt,
            totalTokens: state.totalTokens + total,
            inputTokens: state.inputTokens + prompt,
            cacheReadTokens: state.cacheReadTokens + cacheRead,
          }
        }
        case 'tool/call': {
          if (event.data?.name !== TOOL_NAME) return state
          const callId = String(event.data.callId)
          const pending = Array.isArray(state.handoffPending) ? state.handoffPending : []
          return {
            ...state,
            handoffPending: [...pending.filter((id) => id !== callId), callId].slice(-8),
          }
        }
        case 'tool/result': {
          const callId = String(event.data?.message?.toolCallId ?? event.data?.callId ?? '')
          const pending = Array.isArray(state.handoffPending) ? state.handoffPending : []
          if (!pending.includes(callId)) return state
          const handoffPending = pending.filter((id) => id !== callId)
          if (event.data?.error !== undefined) return { ...state, handoffPending }
          const newSessionId = event.data?.meta?.newSessionId
          return {
            ...state,
            handoffPending,
            handoffSucceeded: true,
            ...(typeof newSessionId === 'string' && newSessionId !== '' ? { newSessionId } : {}),
          }
        }
        default:
          return state
      }
    },
  })
}

// Only core services are hard requirements. Subagents, sessionController,
// sessionQuery, sessionPersistence, workspaceRegistry and agentPresets are
// resolved through serviceOf(), so a DSH build that renames, moves, or drops
// one of them degrades to a warning instead of blocking activation.
export const inject = ['tools', 'systemPrompt']

/** Activate the bundle. */
export function apply(ctx, rawConfig) {
  const getConfig = () => normalizeConfig(rawConfig)
  const config = getConfig()
  const completed = new Map()
  const inFlight = new Map()
  const admission = createAdmission(getConfig, name => serviceOf(ctx, name), ctx.logger)
  let presets = []

  ctx.effect(() => {
    let stopped = false
    let presetTimer
    // Preset declarations may register just after this plugin activates. Keep
    // retrying briefly until the roster is non-empty, then stop polling.
    const refreshPresets = (attempt = 0) => {
      void listAgentPresets(ctx).then((rows) => {
        if (stopped) return
        if (rows.length > 0) {
          presets = rows
          return
        }
        if (attempt >= 20) return
        presetTimer = setTimeout(() => refreshPresets(attempt + 1), 500)
      })
    }
    refreshPresets()

    const disposers = []
    // Each contribution is installed independently: a DSH build that changes
    // one API shape (systemPrompt.context, tools.register, ...) must not take
    // the rest of the plugin down with it.
    const install = (label, contribution) => {
      try {
        const dispose = contribution()
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        ctx.logger?.warn?.(`session-handoff: ${label} could not be registered on this DSH build (${String(error)}); continuing without it`)
      }
    }

    install('the pressure projection', () => registerProjection(ctx, getConfig, () => presets))
    let preStepInstalled = false
    let guardInstalled = false
    install('the handoff execution gate', () => {
      const dispose = ctx.on('agent/pre-step', (payload, next) => admission.preStep(payload, next))
      preStepInstalled = true
      return dispose
    })
    install('the handoff tool guard', () => {
      const dispose = ctx.tools.guard(execution => admission.guard(execution))
      guardInstalled = true
      return dispose
    })
    admission.setReady(preStepInstalled && guardInstalled)
    install('the handoff admission context', () => ctx.systemPrompt.context({
      name: 'session-handoff-admission', order: 4501,
      text: context => admission.warning(context?.agent ?? context?.scope),
    }))
    install('the Session policy section', () => ctx.systemPrompt.section({
      name: 'session-handoff-policy',
      order: 650,
      text: () => policyText(getConfig()),
    }))
    install('the pressure context block', () => ctx.systemPrompt.context({
      name: 'session-handoff-pressure',
      order: 4500,
      text: (context) => {
        const agent = context?.agent ?? context?.scope
        if (agent?.session === undefined) return ''
        const projections = serviceOf(ctx, 'sessionProjections')
        if (typeof projections?.stateOf !== 'function') return ''
        let state
        try {
          state = projections.stateOf(agent.session, PROJECTION_KEY)
        } catch {
          return ''
        }
        if (state === undefined) return ''
        const currentConfig = getConfig()
        return pressureText(state, assess(state, currentConfig), currentConfig)
      },
    }))
    install('the session_handoff tool', () => ctx.tools.register(createTool(ctx, config, completed, inFlight, admission)))
    return () => {
      stopped = true
      admission.setReady(false)
      if (presetTimer !== undefined) clearTimeout(presetTimer)
      for (const dispose of disposers.reverse()) {
        try {
          dispose?.()
        } catch (error) {
          ctx.logger?.warn?.(`session-handoff: cleanup failed: ${String(error)}`)
        }
      }
    }
  }, 'session-handoff activation')
}

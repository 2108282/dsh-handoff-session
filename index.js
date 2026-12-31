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
import { mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { existingChainHandoff, hopSummary, persistContinuityHop, reserveContinuityHop, resolveContinuity, saveContinuity, transcriptReference, withContinuityLock } from './continuity.js'
import { createAdmission } from './admission.js'

const PROJECTION_KEY = 'sessionHandoffPressure'
const TOOL_NAME = 'session_handoff'
/** Upper bound for a custom handoff instruction, in characters. */
const HANDOFF_PROMPT_MAX = 4000

const DEFAULTS = Object.freeze({
  turnsEnabled: true,
  turnsWatch: 10,
  turnsSoft: 20,
  turnsUrgent: 30,
  stepsEnabled: true,
  stepsWatch: 250,
  stepsSoft: 500,
  stepsUrgent: 900,
  contextEnabled: true,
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

const enabledField = (value, description) => Schema.boolean()
  .default(value)
  .description(description)
  .volatile()

/** The three pressure thresholds for each metric are editable in DSH Settings. */
export const Config = Schema.object({
  turnsEnabled: enabledField(DEFAULTS.turnsEnabled, 'Whether turn-count thresholds participate in automatic pressure checks.'),
  turnsWatch: countField(DEFAULTS.turnsWatch, 'Turn count at which the session first shows a watch status.').volatile(),
  turnsSoft: countField(DEFAULTS.turnsSoft, 'Turn count at which handoff is recommended; keep this at or above turnsWatch.').volatile(),
  turnsUrgent: countField(DEFAULTS.turnsUrgent, 'Turn count at which handoff becomes urgent; keep this at or above turnsSoft.').volatile(),
  stepsEnabled: enabledField(DEFAULTS.stepsEnabled, 'Whether cumulative step-count thresholds participate in automatic pressure checks.'),
  stepsWatch: countField(DEFAULTS.stepsWatch, 'Cumulative step count at which the session first shows a watch status.').volatile(),
  stepsSoft: countField(DEFAULTS.stepsSoft, 'Cumulative step count at which handoff is recommended; keep this at or above stepsWatch.').volatile(),
  stepsUrgent: countField(DEFAULTS.stepsUrgent, 'Cumulative step count at which handoff becomes urgent; keep this at or above stepsSoft.').volatile(),
  contextEnabled: enabledField(DEFAULTS.contextEnabled, 'Whether context-window usage thresholds participate in automatic pressure checks.'),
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
    goal: '任务目标',
    plan: '完整方案',
    state: '当前状态',
    completed: '已完成',
    remaining: '未完成',
    none: '（暂无）',
    decisions: '决策与约束',
    files: '关键文件',
    verification: '验证',
    reason: '交接原因',
    transcript: '完整转录',
    newSession: '新会话',
    transcriptHint: '可按需 grep 对应卷，read 命中片段核对任务要求或细节',
    continuity: '跨 Session 任务',
    continuityOrder: '当前链路序号',
    continuityStatus: '链路状态',
    continuityMainHop: '主要任务要求所在链路',
    continuityIndex: '任务链索引',
    continuityPrevious: '上一跳交接文档',
    continuityPreviousTranscript: '上一跳完整转录',
    next: '衔接位置说明',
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
    goal: 'Task goal',
    plan: 'Full plan',
    state: 'Current state',
    completed: 'Completed',
    remaining: 'Not yet completed',
    none: '(none)',
    decisions: 'Decisions and constraints',
    files: 'Key files',
    verification: 'Verification',
    reason: 'Reason for handoff',
    transcript: 'Full transcript',
    newSession: 'New session',
    transcriptHint: 'Grep relevant volumes and read matching excerpts as needed to check requirements or details',
    continuity: 'Cross-session task',
    continuityOrder: 'Current hop',
    continuityStatus: 'Chain status',
    continuityMainHop: 'Main requirements hop',
    continuityIndex: 'Chain index',
    continuityPrevious: 'Previous handoff',
    continuityPreviousTranscript: 'Previous transcript',
    next: 'Handoff position notes',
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
    turnsEnabled: input.turnsEnabled !== false,
    turnsWatch,
    turnsSoft,
    turnsUrgent,
    stepsEnabled: input.stepsEnabled !== false,
    stepsWatch,
    stepsSoft,
    stepsUrgent,
    contextEnabled: input.contextEnabled !== false,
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
  const turnLevel = config.turnsEnabled ? metricLevel(state.turn, config.turnsWatch, config.turnsSoft, config.turnsUrgent) : 'low'
  const stepLevel = config.stepsEnabled ? metricLevel(state.step, config.stepsWatch, config.stepsSoft, config.stepsUrgent) : 'low'
  const contextLevel = config.contextEnabled ? metricLevel(ratio, config.contextWatch, config.contextSoft, config.contextUrgent) : 'low'
  const level = [turnLevel, stepLevel, contextLevel].reduce(higherLevel, 'low')
  const signals = []
  if (turnLevel !== 'low') signals.push(`turn ${state.turn} (${turnLevel})`)
  if (stepLevel !== 'low') signals.push(`step ${state.step} (${stepLevel})`)
  if (contextLevel !== 'low') signals.push(`context ${Math.round(ratio * 100)}% (${contextLevel})`)
  return { level, ratio, turnLevel, stepLevel, contextLevel, signals }
}

/**
 * Build the model-facing pressure block. Empty string means "say nothing".
 * Keep low/watch and pending/completed texts invariant across ordinary step/token
 * increments so DSH's RuntimeContextProjection deduplicates repeated snapshots.
 */
function pressureText(state, assessment) {
  if (state === undefined) return ''
  if (state.handoffSucceeded) {
    return [
      '<session-pressure status="completed">',
      'handoff: already completed in this session; do not call session_handoff again.',
      '</session-pressure>',
    ].join('\n')
  }
  const hasPending = Array.isArray(state.handoffPending)
    ? state.handoffPending.length > 0
    : Boolean(state.handoffPending)
  if (hasPending) {
    return [
      '<session-pressure status="pending">',
      'handoff: a session_handoff call is already pending; do not start another.',
      '</session-pressure>',
    ].join('\n')
  }
  const step = Math.max(0, Math.floor(Number(state.step) || 0))
  if (assessment.level === 'urgent') {
    return [
      `<session-pressure level="urgent" step="${step}">`,
      'handoff: urgent — finish the current atomic action, then call session_handoff before starting anything new.',
      '</session-pressure>',
    ].join('\n')
  }
  if (assessment.level === 'recommended') {
    const bucketStart = Math.floor(step / 5) * 5
    return [
      `<session-pressure level="recommended" step="${bucketStart}+">`,
      'handoff: recommended — call session_handoff at the next durable checkpoint.',
      '</session-pressure>',
    ].join('\n')
  }
  if (assessment.level === 'watch') {
    return [
      '<session-pressure level="watch">',
      'handoff: watch — keep the next durable checkpoint in mind; do not interrupt atomic work.',
      '</session-pressure>',
    ].join('\n')
  }
  return [
    '<session-pressure level="low">',
    'handoff: not needed yet; keep working.',
    '</session-pressure>',
  ].join('\n')
}

function thresholdList(items) {
  if (items.length <= 1) return items[0] ?? ''
  if (items.length === 2) return `${items[0]} or ${items[1]}`
  return `${items.slice(0, -1).join(', ')}, or ${items.at(-1)}`
}

/** Static policy section shown in every system prompt. */
function policyText(config) {
  const recommended = []
  const urgent = []
  if (config.turnsEnabled) {
    recommended.push(`turn ${config.turnsSoft}`)
    urgent.push(`turn ${config.turnsUrgent}`)
  }
  if (config.stepsEnabled) {
    recommended.push(`step ${config.stepsSoft}`)
    urgent.push(`step ${config.stepsUrgent}`)
  }
  if (config.contextEnabled) {
    recommended.push(`context ${Math.round(config.contextSoft * 100)}%`)
    urgent.push(`context ${Math.round(config.contextUrgent * 100)}%`)
  }
  const thresholdLine = recommended.length === 0
    ? 'Automatic threshold checks are disabled (自动阈值检查已关闭，仅在用户要求时交接).'
    : `Current thresholds: recommended at ${thresholdList(recommended)}; urgent at ${thresholdList(urgent)}.`
  return `## Session longevity and handoff

The host publishes a \`<session-pressure>\` block indicating pressure level (\`low\`, \`watch\`, \`recommended\`, \`urgent\`) or handoff status (\`pending\`, \`completed\`). When \`recommended\` or \`urgent\` (or requested by the user) AND at a durable checkpoint, call \`session_handoff\` once:
- no file edit is half-applied and no long command is still running;
- test/build state is known and recorded;
- the next unit of work can be stated without re-reading the conversation.

Fill completely: \`goal\` (complete task objective), \`plan\` (full plan if one exists), \`summary\` (current state & stop point), \`completed\` / \`remaining\` (use \`[]\` if none), \`mainTaskHop\` (1-based hop holding main task requirements; optional \`mainTaskNote\`), plus \`decisions\`, \`files\`, \`verification\`, \`reason\`. \`nextPrompt\` is optional handoff position notes — do NOT prescribe next-turn do/don't rules. Stop once it returns successfully. Never call mid-step, for a trivial session, or from a subagent Session.

Every handoff auto-chains by exact Session id (\`multiSessionTask: { title }\` only names a new chain). The fresh Session receives chain status and main requirements hop, reads the full goal/plan/completed/remaining, locates where the previous hop stopped, and continues completing the goal. Report history warnings. Pass exact \`agentPreset\` only when changing mode.

Safe handoff requires \`subagents: "interrupt"\` (legacy \`keep\`/\`off\` refuse): it stops the old subagent tree before snapshotting. Timeout starts no successor; native stop failure stays blocked for manual recovery. The cutoff is irreversible: late child messages are archived; the fresh Session re-dispatches unfinished work with new subagents.

${thresholdLine}`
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
  const text = parts.join('\n')
  // Only subagent previews have a character budget. Evidence retains whitespace.
  return maximum === undefined ? text : shorten(text.trim(), maximum)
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
function* transcriptSections({ session, cwd, now, config }) {
  yield [
    '# Session transcript',
    '',
    `- Session: \`${session.id}\``,
    `- Exported: ${now.toISOString()}`,
    `- Working directory: \`${cwd}\``,
    '',
    '> Evidence only. Search the relevant volumes for missing details; do not load the whole transcript.',
    '',
  ].join('\n')
  for (const event of session.snapshotEvents()) {
    const type = event?.type
    const data = event?.data ?? {}
    if (type === 'turn/start') {
      yield `\n## Turn ${data.turn ?? '?'}\n\n`
      continue
    }
    if (type === 'user/message') {
      // Runtime-context / compaction injections are not human turns.
      if (data.source?.kind !== 'user') continue
      const text = contentText(data.content)
      if (text !== '') yield `### User\n\n${text}\n\n`
      continue
    }
    if (type === 'assistant/message') {
      const content = data.message?.content
      if (config.transcriptReasoning && Array.isArray(content)) {
        const reasoning = content
          .filter((block) => block?.type === 'reasoning' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        if (reasoning !== '') yield `#### Reasoning\n\n${reasoning}\n\n`
      }
      const text = contentText(content)
      if (text !== '') yield `### Assistant\n\n${text}\n\n`
      continue
    }
    if (!config.transcriptToolOutput) continue
    if (type === 'tool/call') {
      const raw = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
      const fence = codeFence(raw)
      yield `### Tool call: ${data.name ?? 'unknown'}\n\n${fence}json\n${raw}\n${fence}\n\n`
      continue
    }
    if (type === 'tool/result') {
      const text = contentText(data.message?.content)
      if (text !== '') yield `### Tool result\n\n${text}\n\n`
      if (data.error !== undefined) {
        yield `> Error: ${String(data.error?.message ?? data.error?.name ?? data.error?.code ?? data.error)}\n\n`
      }
    }
  }
}

// Keep normal events together. A single oversized event may span volumes;
// concatenating their contents in order must recover the exact Markdown stream.
function* transcriptVolumes(options) {
  const limit = Math.floor(options.config.transcriptMaxChars)
  let buffer = ''
  for (const section of transcriptSections(options)) {
    if (buffer && buffer.length + section.length > limit && (section.length <= limit || buffer.length >= limit / 2)) {
      yield buffer
      buffer = ''
    }
    let start = 0
    while (buffer.length + section.length - start > limit) {
      const space = limit - buffer.length
      let end = start + space
      const middle = start + Math.floor(space / 2)
      const newline = section.slice(middle, end).lastIndexOf('\n')
      if (newline >= 0) end = middle + newline + 1
      else if (/[\uD800-\uDBFF]/u.test(section[end - 1]) || (section[end - 1] === '\r' && section[end] === '\n')) end--
      yield buffer + section.slice(start, end)
      buffer = ''
      start = end
    }
    buffer += section.slice(start)
  }
  if (buffer) yield buffer
}

/** Only advertise a transcript once every exclusively created volume is closed. */
async function writeTranscript(firstPath, options) {
  const paths = []
  try {
    for (const text of transcriptVolumes(options)) {
      const part = String(paths.length + 1).padStart(3, '0')
      const path = paths.length === 0 ? firstPath : firstPath.replace(/\.md$/u, `-${part}.md`)
      const file = await open(path, 'wx', 0o600)
      paths.push(path)
      try {
        await file.writeFile(text, 'utf8')
      } finally {
        await file.close()
      }
    }
    return paths
  } catch (error) {
    // Never touch a colliding, pre-existing path. Only roll back our own files.
    for (const path of paths) await unlink(path).catch(() => {})
    throw error
  }
}

/** Format factual chain status without guessing task semantics. */
function formatChainStatus(continuity, config) {
  const en = config.language === 'en'
  const number = String(continuity.sequence).padStart(4, '0')
  const prior = continuity.priorHops ?? []
  const imported = prior.filter(hop => hop.imported).length
  const parts = []
  if (prior.length === 0) {
    parts.push(en ? `Hop ${number} (start of a new chain; no prior hops)` : `第 ${number} 跳（新任务链首跳，尚无前置链路）`)
  } else {
    const first = String(prior[0].sequence).padStart(4, '0')
    const last = String(prior.at(-1).sequence).padStart(4, '0')
    const range = prior.length === 1 ? first : `${first}–${last}`
    parts.push(en
      ? `Hop ${number} (${prior.length} prior hop(s) completed: ${range})`
      : `第 ${number} 跳（链内已有 ${prior.length} 跳已完成：${range}）`)
    if (continuity.previousHop !== undefined) {
      const prev = String(continuity.previousHop.sequence).padStart(4, '0')
      parts.push(en ? `previous hop: ${prev}` : `上一跳：第 ${prev} 跳`)
    }
  }
  if (imported > 0) parts.push(en ? `${imported} imported legacy hop(s)` : `含 ${imported} 跳补入的旧交接`)
  if (continuity.historyWarnings?.length) {
    parts.push(en ? `${continuity.historyWarnings.length} history warning(s)` : `历史回溯提示 ${continuity.historyWarnings.length} 条`)
  }
  return parts.join(en ? '; ' : '；')
}

/** Format the explicitly declared chain hop that holds the main task requirements. */
function formatMainTaskHop(continuity, config) {
  const en = config.language === 'en'
  const hopNumber = continuity.mainTaskHop
  if (!Number.isSafeInteger(hopNumber) || hopNumber < 1) {
    return en ? '(not specified)' : '（未标注）'
  }
  const padded = String(hopNumber).padStart(4, '0')
  const record = continuity.mainTaskHopRecord
  const isCurrent = hopNumber === continuity.sequence
  const parts = [en ? `Hop ${padded}${isCurrent ? ' (this handoff document)' : ''}` : `第 ${padded} 跳${isCurrent ? '（本跳交接文档）' : ''}`]
  if (!isCurrent && record?.handoffPath) parts.push(`\`${record.handoffPath}\``)
  if (!isCurrent && record?.transcriptPath) parts.push(`${en ? 'transcript' : '转录'}: ${transcriptReference(record, config.language)}`)
  const base = parts.join(en ? ' — ' : ' — ')
  return continuity.mainTaskNote ? `${base}（${continuity.mainTaskNote}）` : base
}

/** Build the durable handoff document. */
function buildHandoffMarkdown(options) {
  const { args, session, cwd, now, config, state, transcript, preset, subagents, continuity } = options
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
    const number = String(continuity.sequence).padStart(4, '0')
    lines.push(
      `## ${labels.continuity}`,
      '',
      `- ${labels.continuityOrder}: ${config.language === 'en' ? `Hop ${number}` : `第 ${number} 跳`}`,
      `- ${labels.continuityStatus}: ${formatChainStatus(continuity, config)}`,
      `- ${labels.continuityMainHop}: ${formatMainTaskHop(continuity, config)}`,
      `- ${labels.continuityIndex}: \`${continuity.indexPath}\``,
    )
    if (continuity.previousHop !== undefined) {
      lines.push(`- ${labels.continuityPrevious}: \`${continuity.previousHop.handoffPath}\``)
      if (continuity.previousHop.transcriptPath) {
        lines.push(`- ${labels.continuityPreviousTranscript}: ${transcriptReference(continuity.previousHop, config.language)}`)
      }
    }
    lines.push('')
  }

  lines.push(`## ${labels.goal}`, '', args.goal.trim(), '')
  if (typeof args.plan === 'string' && args.plan.trim() !== '') {
    lines.push(`## ${labels.plan}`, '', args.plan.trim(), '')
  }
  lines.push(`## ${labels.state}`, '', args.summary.trim(), '')

  const completedBody = bulletList(args.completed)
  lines.push(`## ${labels.completed}`, '', completedBody || labels.none, '')
  const remainingBody = bulletList(args.remaining)
  lines.push(`## ${labels.remaining}`, '', remainingBody || labels.none, '')

  const optionalSections = [
    [labels.decisions, args.decisions],
    [labels.files, args.files],
    [labels.verification, args.verification],
  ]
  for (const [heading, items] of optionalSections) {
    const body = bulletList(items)
    if (body !== '') lines.push(`## ${heading}`, '', body, '')
  }

  if (typeof args.reason === 'string' && args.reason.trim() !== '') {
    lines.push(`## ${labels.reason}`, '', args.reason.trim(), '')
  }

  const subagentSection = subagentMarkdown(subagents, config)
  if (subagentSection !== '') lines.push(subagentSection, '')

  if (transcript.transcriptPath || transcript.transcriptFailed) {
    lines.push(`## ${labels.transcript}`, '', transcriptReference(transcript, config.language), '')
    if (transcript.transcriptPath) lines.push(labels.transcriptHint, '')
  }

  if (typeof args.nextPrompt === 'string' && args.nextPrompt.trim() !== '') {
    const fence = codeFence(args.nextPrompt)
    lines.push(`## ${labels.next}`, '', `${fence}text`, args.nextPrompt.trim(), fence, '')
  }
  return lines.join('\n')
}

/** Give the fresh Session the full task context, chain status, and where the prior hop stopped. */
function buildContinuationPrompt({ handoffPath, goal, plan, summary, completed, remaining, nextPrompt, config, subagents, continuity }) {
  const en = config.language === 'en'
  const labels = LABELS[config.language]
  const number = String(continuity.sequence).padStart(4, '0')
  // The default chain title is often just the beginning of this same summary.
  const title = summary.startsWith(continuity.title) ? '' : `: ${continuity.title}`
  const statusLine = formatChainStatus(continuity, config)
  const mainHopLine = formatMainTaskHop(continuity, config)
  const lines = en ? [
    `Multi-session task${title} (hop ${number})`,
    `Chain status: ${statusLine}`,
    `Main task requirements hop: ${mainHopLine}`,
    `Handoff document: ${handoffPath}`,
    `Chain index: ${continuity.indexPath}`,
    '',
    'How to pick up:',
    '1. First read the complete Task goal below and in the handoff document (plus Full plan, Completed, and Not yet completed if present), then read the chain index. When original requirement details are needed, inspect the handoff document or transcript excerpts of the main task requirements hop listed above.',
    '2. Using the previous hop handoff and current progress, find where the previous hop left off relative to the task goal.',
    '3. Once you locate that position, continue completing the task goal. Do not treat ad-hoc handoff notes as orders dictating what the next turn must do or must not do. Trust the current workspace for file state and note any discrepancy.',
  ] : [
    `跨 Session 任务${title}（链路第 ${number} 跳）`,
    `链路状态：${statusLine}`,
    `主要任务要求所在链路：${mainHopLine}`,
    `交接文档：${handoffPath}`,
    `任务链索引：${continuity.indexPath}`,
    '',
    '接手方式：',
    '1. 先完整读完下方及交接文档中的「任务目标」（以及如有「完整方案」「已完成」「未完成」），再读任务链索引了解整体链路。如需核对原始任务要求细节，按上方标注的「主要任务要求所在链路」去读对应链路的交接文档或转录片段。',
    '2. 结合上一跳交接文档与当前进度，找到上一轮任务目标停在什么位置。',
    '3. 找到位置后，继续完成任务目标。不要把旧交接写成规定下一轮必须做什么或不能做什么的指令；文件状态如有冲突，以工作区实际为准并指出差异。',
  ]
  if (continuity.historyWarnings?.length) {
    lines.push('', en ? 'Report incomplete history:' : '请报告历史回溯限制：', ...continuity.historyWarnings.map(warning => `- ${warning}`))
  }
  lines.push('', en ? 'Task goal:' : '任务目标：', goal)
  if (typeof plan === 'string' && plan.trim() !== '') {
    lines.push('', en ? 'Full plan:' : '完整方案：', plan.trim())
  }
  lines.push('', en ? 'Current state:' : '当前状态：', summary + subagentTakeoverText(subagents, config))
  lines.push('', en ? 'Completed:' : '已完成：', bulletList(completed) || labels.none)
  lines.push('', en ? 'Not yet completed:' : '未完成：', bulletList(remaining) || labels.none)
  if (typeof nextPrompt === 'string' && nextPrompt.trim() !== '') {
    lines.push('', en ? 'Handoff position notes:' : '衔接位置说明：', nextPrompt.trim())
  }
  return lines.join('\n')
}

/**
 * Resolve a Host service that this plugin can live without.
 *
 * `tools`, `systemPrompt` and `sessionProjections` are hard requirements.
 * Other services are looked up here so that a DSH build which renames, moves,
 * or drops an optional service degrades to a warning instead of failing activation.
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

/** Resolve a workspace's main directory across DSH 0.3.x (`path`) and 0.4.x (`environments.mainDirectory`). */
function workspaceDirectory(ctx, workspace) {
  if (workspace === undefined || workspace === null) return undefined
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  const environmentId = workspace.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId === '') return undefined
  try {
    const directory = serviceOf(ctx, 'workspaceRegistry')?.environments?.mainDirectory?.(environmentId)
    return typeof directory === 'string' && directory !== '' ? directory : undefined
  } catch {
    return undefined
  }
}

/** Find the workspace that owns this session or cwd, if any. */
function workspaceFor(ctx, cwd, sessionId) {
  try {
    const workspaces = serviceOf(ctx, 'workspaceRegistry')?.list?.() ?? []
    if (typeof sessionId === 'string' && sessionId !== '') {
      const owned = workspaces.find((workspace) =>
        Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId),
      )
      if (owned !== undefined) return owned
    }
    const normalize = (value) => String(value).replace(/[\\/]+$/, '').toLowerCase()
    const target = normalize(cwd)
    return workspaces.find((workspace) => {
      const directory = workspaceDirectory(ctx, workspace)
      if (directory === undefined) return false
      const root = normalize(directory)
      return target === root || target.startsWith(`${root}\\`) || target.startsWith(`${root}/`)
    })
  } catch {
    return undefined
  }
}

/** The header predates any preset selection made on the blank Session. */
function handoffPreset(ctx, session) {
  try {
    return serviceOf(ctx, 'agentPresets')?.presetForSession?.(session) ?? session.header.agentPreset
  } catch (error) {
    ctx.logger?.warn?.(`session_handoff could not read the current preset: ${String(error)}`)
    return session.header.agentPreset
  }
}

/** Capture the next step's choice, including a user switch since the last request. */
async function handoffModel(ctx, agent, signal) {
  const current = agent.model?.current?.()
    ?? ctx.sessionProjections.getProjections?.(agent.session, ['modelSelection'])?.values?.modelSelection?.next
  if ((current === undefined || current === null) && !agent.model?.current) return undefined // Legacy Host without model selection.
  const { provider, model, reasoningEffort } = current ?? {}
  const validId = value => typeof value === 'string' && value.trim() !== ''
  if (!validId(provider) || !validId(model) || (reasoningEffort !== undefined && !validId(reasoningEffort))) {
    throw new Error('session_handoff could not determine the current Session model; refusing to use the profile default.')
  }
  const selection = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
  // Validate before the irreversible tree cutoff, but don't pin adapter defaults.
  try {
    await serviceOf(ctx, 'llm')?.resolveCallConfig?.(selection, signal)
  } catch (error) {
    throw new Error(`session_handoff could not validate the current model: ${String(error)}. No continuation prompt was sent.`)
  }
  return selection
}

/** Only the Agent API is Session-local. sessionController.selectModel also saves the profile default. */
async function selectHandoffModel(ctx, controller, sessionId, selection) {
  const resolved = typeof controller.resolveAgent === 'function'
    ? await controller.resolveAgent(sessionId)
    : { agent: serviceOf(ctx, 'agents')?.get?.(sessionId) }
  if (resolved?.error) throw resolved.error
  const target = resolved?.agent
  if (target?.id !== sessionId || typeof target.model?.select !== 'function') {
    throw new Error('The new Session has no local model selection API')
  }
  // Even when the current default matches, record a durable choice before prompt admission.
  await target.model.select(selection)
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
function createTool(ctx, config, completed, inFlight, admission, pressureHandle) {
  return {
    name: TOOL_NAME,
    isConcurrencySafe: () => false,
    description:
      'Create a durable handoff and continue the work in a fresh Session. Use a clean checkpoint when requested by the user or when session pressure is recommended/urgent. It confirms the old subagent tree is stopped before taking a final snapshot and starting new work; late child messages are archived and cannot authorize old-parent execution. Every handoff automatically creates or continues a file-based chain, including manual handoffs; matching legacy predecessors are recovered by exact Session ids. It writes a Markdown handoff and searchable transcript, opens and prompts a fresh Session, then ends this turn. The new Session cannot see this conversation: supply the complete task goal (goal), the full plan if one exists (plan), what is completed (completed) and not yet completed (remaining), and which chain hop holds the main task requirements (mainTaskHop, optional mainTaskNote). Use nextPrompt only for optional handoff position notes — do not prescribe what the next turn must do or must not do. multiSessionTask.title optionally names a new chain; omitting it never disables indexing. Report any history-recovery warnings.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'Required. The complete task objective, preserving full scope, deliverables, and key requirements (do not compress into a vague stub).',
        },
        plan: {
          type: 'string',
          description: 'If a plan, design, or approach already exists, write out the complete plan here without abbreviating or dropping agreed details. Omit only when no plan exists yet.',
        },
        mainTaskHop: {
          type: 'integer',
          minimum: 1,
          description: 'Required. 1-based chain hop number that holds the main task requirements (e.g., 1 for the first link, or the current hop number if requirements were fully restated here).',
        },
        mainTaskNote: {
          type: 'string',
          description: 'Optional note clarifying where in mainTaskHop the main task requirements live (for example which turn, document, or revision).',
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
          description: 'Required. Parts of the task already completed (include verification results). Use [] if nothing is completed yet.',
        },
        remaining: {
          type: 'array',
          items: { type: 'string' },
          description: 'Required. Parts of the task not yet completed. Use [] if everything is finished.',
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
          description: 'Optional handoff position notes describing where this hop stopped relative to the task goal. Do NOT use this field to prescribe what the next turn must do or must not do.',
        },
        forceNew: {
          type: 'boolean',
          description: 'Create a replacement Session even when this Session already has a recorded handoff. Use when the recorded new Session was deleted or is no longer visible in the workspace.',
        },
        agentPreset: {
          type: 'string',
          description: 'Agent preset id for the fresh Session, chosen by the user in the handoff panel. Omit to inherit the current Session preset. The model and reasoning effort are inherited independently.',
        },
      },
      required: ['goal', 'summary', 'completed', 'remaining', 'mainTaskHop'],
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
        try { return await performHandoff({ ctx, config, session, agent, args, exec, admission, pressureHandle }) }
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
  const { ctx, config, session, agent, args, exec, admission, pressureHandle } = options
  const cwd = session.header.cwd ?? process.cwd()
  const labels = LABELS[config.language] ?? LABELS.zh
  const now = new Date()
  const state = pressureHandle.stateOf(session)

  const goal = String(args?.goal ?? '').trim()
  const plan = typeof args?.plan === 'string' ? args.plan.trim() : ''
  const summary = String(args?.summary ?? '').trim()
  const nextPrompt = typeof args?.nextPrompt === 'string' ? args.nextPrompt.trim() : ''
  const rawMainTaskHop = args?.mainTaskHop
  const mainTaskNote = typeof args?.mainTaskNote === 'string' ? args.mainTaskNote.trim() : ''
  const forceNew = args?.forceNew === true
  const requestedPreset = typeof args?.agentPreset === 'string' && args.agentPreset.trim() !== ''
    ? args.agentPreset.trim()
    : undefined
  if (goal === '') throw new Error('session_handoff requires a non-empty goal describing the complete task objective')
  if (summary === '') throw new Error('session_handoff requires a non-empty summary')
  if (!Array.isArray(args?.completed)) throw new Error('session_handoff requires completed (array of strings; use [] if none yet)')
  if (!Array.isArray(args?.remaining)) throw new Error('session_handoff requires remaining (array of strings; use [] if all done)')
  if (!Number.isSafeInteger(rawMainTaskHop) || rawMainTaskHop < 1) throw new Error('session_handoff requires mainTaskHop (integer >= 1 indicating which chain hop holds the main task requirements)')
  const mainTaskHop = rawMainTaskHop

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
    goal,
    plan: plan === '' ? undefined : plan,
    multiSessionTask: multiSessionTitle === '' ? undefined : { title: multiSessionTitle },
    summary,
    completed: stringList(args.completed),
    remaining: stringList(args.remaining),
    decisions: stringList(args.decisions),
    files: stringList(args.files),
    verification: stringList(args.verification),
    reason: typeof args.reason === 'string' ? args.reason : undefined,
    mainTaskHop,
    mainTaskNote: mainTaskNote === '' ? undefined : mainTaskNote,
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
  const reuseTarget = previousTarget?.durable === true
  // Older receipts have no modelPending. Only a confirmed create, never a
  // possibly delivered 'prompting' request, is safe to seed with a model.
  const recoverCreate = reuseTarget && (continuity.recovered || (
    oldAdmission?.targetSessionId === recordedId && oldAdmission.phase === 'created' && oldAdmission.promptAccepted !== true
  ))
  const selection = reuseTarget ? undefined : await handoffModel(ctx, agent, exec.signal)
  const operation = await admission.begin(directory, agent, forceNew)
  const preparePrompt = async (targetSessionId, continuation, choice) => {
    if (choice || operation.modelPending) {
      try {
        if (!choice) throw new Error('The source Session model is unavailable')
        await selectHandoffModel(ctx, sessionController, targetSessionId, choice)
      } catch (error) {
        throw new Error(`Could not inherit the model for Session ${targetSessionId}: ${String(error)}. No prompt was sent. Retry session_handoff without forceNew to reuse this Session. Handoff: ${operation.handoffPath}`)
      }
    }
    // Clear before dispatch: a lost prompt response must not undo a later user switch.
    await admission.save(directory, operation, { targetSessionId, continuation, phase: 'prompting', modelPending: false })
  }
  if (reuseTarget) {
    if (recoverCreate) {
      // Recovery consumes the chain's pending intent and begin() records the
      // stop barrier. Retain the create receipt across validation/write errors.
      await admission.save(directory, operation, {
        targetSessionId: recordedId, handoffPath: previousHandoff.path, phase: 'created', promptAccepted: false,
      })
    }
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
    if (operation.targetSessionId === recordedId && operation.promptAccepted !== true) {
      const continuation = operation.continuation ?? buildContinuationPrompt({
        handoffPath: previousHandoff.path, summary, nextPrompt, config,
        continuity: { indexPath: continuity.indexPath, title: continuity.chain.title, sequence: recordedHop.sequence, historyWarnings },
      })
      const choice = recoverCreate || operation.modelPending ? await handoffModel(ctx, agent, exec.signal) : undefined
      await preparePrompt(recordedId, continuation, choice)
      await sessionController.prompt({ requestId: operation.promptRequestId, sessionId: recordedId, mode: 'queue', content: [{ type: 'text', text: continuation }] }, exec.signal)
    }
    await admission.save(directory, operation, { targetSessionId: recordedId, status: 'completed', phase: 'completed', promptAccepted: true })
    if (config.concludeTurn) exec.concludeTurn()
    const message = [
      'Handoff already completed for this Session.',
      `- New Session: ${recordedId}`,
      `- Handoff document: ${previousHandoff.path}`,
      ...(recordedHop.transcriptPath || recordedHop.transcriptFailed ? [`- Transcript: ${transcriptReference(recordedHop, 'en')}`] : []),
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
    const priorHops = [...continuity.chain.hops].sort((a, b) => a.sequence - b.sequence)
    sequence = Math.max(0, ...priorHops.map(hop => hop.sequence)) + 1
    if (mainTaskHop > sequence) {
      throw new Error(`session_handoff mainTaskHop (${mainTaskHop}) cannot exceed current chain hop (${sequence})`)
    }
    const mainTaskHopRecord = mainTaskHop === sequence
      ? undefined
      : priorHops.find(hop => hop.sequence === mainTaskHop)
    if (mainTaskHop !== sequence && mainTaskHopRecord === undefined) {
      throw new Error(`session_handoff chain ${continuity.chain.id} does not contain mainTaskHop ${mainTaskHop}`)
    }
    previousHop = continuity.parentHop === null
      ? undefined
      : priorHops.find(hop => hop.sequence === continuity.parentHop)
    if (continuity.parentHop !== null && previousHop === undefined) {
      throw new Error(`session_handoff chain ${continuity.chain.id} is missing parent hop ${continuity.parentHop}`)
    }
    continuityInfo = {
      id: continuity.chain.id,
      title: continuity.chain.title,
      sequence,
      priorHops,
      indexPath: continuity.indexPath,
      previousHop,
      mainTaskHop,
      mainTaskNote: normalized.mainTaskNote,
      mainTaskHopRecord,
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
  const reserved = new RegExp(`^${hopPrefix}-(?:handoff|transcript(?:-[0-9]+)?)\\.md$`, 'iu')
  if ((await readdir(handoffDirectory)).some(name => reserved.test(name))) {
    hopPrefix = `${hopPrefix}-${randomUUID()}`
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

  const transcript = { transcriptPath: null }
  if (config.transcript) {
    try {
      const paths = await writeTranscript(join(handoffDirectory, transcriptFilename), { session, cwd, now, config })
      transcript.transcriptPath = paths[0]
      if (paths.length > 1) transcript.transcriptPaths = paths
    } catch (error) {
      transcript.transcriptFailed = true
      ctx.logger?.warn?.(`session_handoff could not write the transcript: ${String(error)}`)
    }
  }

  const titlePlan = handoffTitle(ctx, session, continuity, sequence)
  const preset = requestedPreset ?? handoffPreset(ctx, session)

  const archivePath = admission.paths(directory, session.id).archive
  if (continuityInfo !== undefined && continuityInfo.mainTaskHop === sequence) {
    continuityInfo.mainTaskHopRecord = { sequence, handoffPath, ...transcript }
  }
  const safeNormalized = { ...normalized, decisions: [...normalized.decisions, `Old subagent tree stop confirmed. Late child messages are archived by native message id at ${archivePath}; they are not forwarded automatically. The old live root cannot start or resume subagents.`] }
  const markdown = buildHandoffMarkdown({ args: safeNormalized, session, cwd, now, config, state, transcript, preset, subagents, continuity: continuityInfo })
  await writeFile(handoffPath, markdown, { encoding: 'utf8', flag: 'wx' })
  const continuation = buildContinuationPrompt({
    handoffPath,
    goal: normalized.goal,
    plan: normalized.plan,
    summary: normalized.summary,
    completed: normalized.completed,
    remaining: normalized.remaining,
    nextPrompt: normalized.nextPrompt,
    config,
    subagents,
    continuity: continuityInfo,
  })
  // A replacement has its own create/prompt receipts. Never let the deleted
  // predecessor's target or prompt acceptance confirm this new intent.
  await admission.save(directory, operation, {
    ...(operation.targetSessionId ? { operationId: randomUUID(), promptRequestId: randomUUID() } : {}),
    status: 'preparing', phase: 'creating', handoffPath,
    targetSessionId: undefined, continuation, promptAccepted: false, modelPending: selection !== undefined,
  })
  const hop = {
    sequence, parentHop: continuity.parentHop, sourceSessionId: session.id,
    createdAt: now.toISOString(), handoffPath, summary: hopSummary(summary), ...transcript,
    mainTaskHop,
    ...(normalized.mainTaskNote === undefined ? {} : { mainTaskNote: normalized.mainTaskNote }),
    ...titlePlan,
  }
  await reserveContinuityHop(continuity, hop)

  let created
  let presetDropped = false
  let attachNote
  const workspace = workspaceFor(ctx, cwd, session.id)
  const workspaceRoot = workspaceDirectory(ctx, workspace)
  const normalizeDir = (value) => value.replace(/[\\/]+$/, '').toLowerCase()
  const sameDirectory = workspaceRoot !== undefined && normalizeDir(workspaceRoot) === normalizeDir(cwd)
  const createFreshSession = async () => {
    const request = sameDirectory ? { workspaceId: workspace.id } : { cwd }
    if (preset !== undefined && !presetDropped) request.agentPreset = preset
    const answer = await sessionController.create(request)
    if (answer === undefined || typeof answer.sessionId !== 'string' || answer.sessionId === '') {
      throw new Error('sessionController.create returned no sessionId')
    }
    if (workspace !== undefined && !sameDirectory) {
      // On DSH 0.3.x a workspace only accepts Sessions whose cwd is its own root;
      // on 0.4.x attachSession attaches any unowned Session to the workspace. If
      // attach is refused, the new Session already exists with the right cwd, so
      // keep it and report the grouping mismatch instead of failing the handoff.
      try {
        await workspace.attachSession?.(answer.sessionId)
      } catch (error) {
        const rootLabel = workspaceRoot ?? workspace.id
        attachNote = `- Workspace: the new Session works in ${cwd}, a subdirectory of the workspace rooted at ${rootLabel}, so DSH keeps it out of that workspace (${String(error)})`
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
        ...hop,
        targetSessionId: created.sessionId,
        targetTitle: renamed.title ?? titlePlan.targetTitle,
        titleApplied: renamed.title !== undefined,
      })
    } catch (error) {
      throw new Error(`The fresh Session ${created.sessionId} was created, but its multi-Session chain could not be saved: ${String(error)}. The handoff document is at ${handoffPath}.`)
    }
  }

  await preparePrompt(created.sessionId, continuation, selection)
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
    selection ? '- Model: inherited from the source Session' : '- Model warning: this Host exposes no source model selection; the new Session uses its default.',
    ...(presetDropped ? [`- Preset: ${preset} is not available in this profile, so the new Session uses the default preset`] : []),
    ...(attachNote ? [attachNote] : []),
    ...(recordedId !== undefined && previousTarget?.durable === false ? [`- Replaced: ${recordedId} (${previousTarget.reason})`] : []),
    `- Handoff document: ${handoffPath}`,
    ...(config.transcript ? [`- Transcript: ${transcriptReference(transcript, 'en')}`] : []),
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
    transcriptPath: transcript.transcriptPath,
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
  return ctx.sessionProjections.register({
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
              enabled: config.turnsEnabled,
            },
            {
              id: 'steps',
              value: state.step,
              watch: config.stepsWatch,
              soft: config.stepsSoft,
              urgent: config.stepsUrgent,
              level: assessment.stepLevel,
              enabled: config.stepsEnabled,
            },
            {
              id: 'context',
              value: assessment.ratio,
              watch: config.contextWatch,
              soft: config.contextSoft,
              urgent: config.contextUrgent,
              level: assessment.contextLevel,
              enabled: config.contextEnabled,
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

// Core services and the pressure projection are hard requirements. Subagents, sessionController,
// sessionQuery, sessionPersistence, workspaceRegistry and agentPresets are
// resolved through serviceOf(), so a DSH build that renames, moves, or drops
// one of them degrades to a warning instead of blocking activation.
export const inject = ['tools', 'systemPrompt', 'sessionProjections']

/** Activate the bundle. */
export async function apply(ctx, rawConfig) {
  const getConfig = () => normalizeConfig(rawConfig)
  const config = getConfig()
  const completed = new Map()
  const inFlight = new Map()
  const admission = createAdmission(getConfig, name => serviceOf(ctx, name), ctx.logger)
  let presets = []

  // Await readiness before exposing any consumer. Cordis owns this registration
  // on the plugin fiber and releases it on unload, including failed activation.
  const pressureHandle = await registerProjection(ctx, getConfig, () => presets)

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
        let state
        try {
          state = pressureHandle.stateOf(agent.session)
        } catch {
          return ''
        }
        if (state === undefined) return ''
        const currentConfig = getConfig()
        return pressureText(state, assess(state, currentConfig), currentConfig)
      },
    }))
    install('the session_handoff tool', () => ctx.tools.register(createTool(ctx, config, completed, inFlight, admission, pressureHandle)))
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

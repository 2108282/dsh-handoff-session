import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from './index.js'
import { persistContinuityHop, reserveContinuityHop, resolveContinuity } from './continuity.js'
import { admissionPaths } from './admission.js'

const temp = await mkdtemp(join(tmpdir(), 'session-handoff-test-'))
const cleanup = []

let projection
let tool
let pressureContext
let policySection
let concluded = false
let createdRequest
let promptedRequest
// Two independent facts, exactly like the Host: an Agent can stay attached to
// this process after its stored log directory was deleted.
const liveSessions = new Set()
const persistedSessions = new Set()
let createdCount = 0
let queryAvailable = true
let persistenceAvailable = true
// Preset ids the fixture profile no longer has; requesting one fails like a
// real session.create does after a DSH upgrade or a preset rename.
const stalePresets = new Set()
const sessionTitles = new Map([['old-session-1', '交接插件维护']])
const titleOrder = []
const baseHandoff = (overrides) => ({
  goal: 'Complete the fixture task objective.',
  completed: [],
  remaining: ['Continue fixture task'],
  mainTaskHop: 1,
  ...overrides,
})
let titleRenameFails = false
let titleByteLimit = Infinity
let drainAction
let failPromptAfterAcceptance = false
const acceptedPrompts = new Set()
let promptDeliveries = 0
// Workspaces and environments the fixture registry reports; a handoff into a
// subdirectory of one exercises the refused-attach path.
const workspaces = []
const environments = new Map()

const state = {
  turn: 22,
  step: 677,
  contextWindow: 128000,
  lastInputTokens: 31200,
  totalTokens: 55_500_000,
  inputTokens: 56_000_000,
  cacheReadTokens: 54_880_000,
  handoffPending: [],
  handoffSucceeded: false,
}

assert.equal(Config.dict.turnsSoft.meta.volatile, true, 'threshold settings are exposed as live editable fields')
assert.equal(Config.dict.contextSoft.meta.min, 0)
assert.equal(Config.dict.contextSoft.meta.max, 1, 'context thresholds use a 0..1 ratio')
for (const key of ['turnsEnabled', 'stepsEnabled', 'contextEnabled']) {
  assert.equal(Config.dict[key].meta.volatile, true, `${key} is exposed as a live editable boolean`)
  assert.equal(Config.dict[key].meta.default, true, `${key} defaults to true`)
}

const session = {
  id: 'old-session-1',
  header: { version: 1, createdAt: Date.now(), cwd: temp, isSeeded: false, agentPreset: 'desktop' },
  snapshotEvents() {
    return [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please ship the handoff plugin.' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Installing the bundle now.' }] } } },
      { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"node selftest.mjs"}' } },
      { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'selftest: ok' }] } } },
    ]
  },
}

// Subagent fixtures: one still running, one finished, one that stopped
// unfinished, and a grandchild that must not get its own handoff entry.
const subagentLogs = {
  'child-running': [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'old-session-1' }, content: [{ type: 'text', text: 'Refactor the parser module.\nYour parent agent id is "session-parent". Before you finish, send your result to that agent with send_message({ agent_id: "session-parent", message: "<self-contained result>" }). The parent shares your workspace but does not automatically receive your transcript.' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Parser split is done; one edge case still fails.' }] } } },
    { type: 'tool/call', data: { name: 'read' } },
    { type: 'tool/call', data: { name: 'bash' } },
    { type: 'turn/end', data: { reason: { kind: 'interrupted' } } },
  ],
  'child-done': [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Write the CHANGELOG entry.' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'CHANGELOG updated and verified.' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ],
  'child-failed': [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the benchmark suite.' }] } },
    { type: 'turn/end', data: { reason: { kind: 'error' } } },
  ],
  grandchild: [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'nested work that belongs to its parent' }] } },
  ],
}
const interrupted = []
let subagentAvailable = true
let subagentReadFails = false
const subagents = {
  rootOf(agent) { return agent },
  async drainDescendants([agent]) {
    if (drainAction) await drainAction(agent)
    if (agent.session.id === 'old-session-1') {
      for (const id of ['child-running', 'grandchild']) interrupted.push({ id, authority: { kind: 'ancestor', agent } })
    }
  },
  async listDescendants(rootSessionId) {
    if (rootSessionId !== 'old-session-1' || !subagentAvailable) return []
    return [
      { id: 'child-running', createdAt: 1, mode: 'continuable', label: 'builder', kind: 'child', hasChildren: true, parentId: 'old-session-1', depth: 1, activity: 'inactive' },
      { id: 'child-done', createdAt: 2, mode: 'continuable', label: 'scribe', kind: 'child', hasChildren: false, parentId: 'old-session-1', depth: 1, activity: 'inactive' },
      { id: 'child-failed', createdAt: 3, mode: 'continuable', kind: 'child', hasChildren: false, parentId: 'old-session-1', depth: 1, activity: 'inactive' },
      { id: 'grandchild', createdAt: 4, mode: 'continuable', label: 'nested', kind: 'child', hasChildren: false, parentId: 'child-running', depth: 2, activity: 'inactive' },
    ]
  },
  interrupt(id, authority) {
    interrupted.push({ id, authority })
  },
}

const ctx = {
  on() { return () => {} },
  effect(setup) {
    const disposer = setup()
    cleanup.push(disposer)
    return disposer
  },
  logger: { warn() {} },
  sessionProjections: {
    async register(definition) {
      projection = definition
      return {
        stateOf(subject) {
          assert.ok(subject?.id, 'read the retained projection handle with its Session')
          return state
        },
        async dispose() {},
      }
    },
  },
  systemPrompt: {
    section(section) {
      policySection = section
      return () => {}
    },
    context(context) {
      if (context.name === 'session-handoff-pressure') pressureContext = context
      return () => {}
    },
  },
  tools: {
    guard() { return () => {} },
    register(definition) {
      tool = definition
      return () => {}
    },
  },
  workspaceRegistry: {
    list: () => workspaces,
    environments: {
      mainDirectory(id) {
        if (!environments.has(id)) throw new Error(`no environment has the id '${id}'`)
        return environments.get(id)
      },
    },
  },
  sessionTitle: {
    get(session) {
      const title = sessionTitles.get(session.id)
      return title === undefined ? undefined : { title }
    },
  },
  agents: { currentInitiator: () => undefined },
  // Host services the durability probe reaches through ctx.get: optional, so
  // the fallback chain stays testable by switching them off.
  sessionQuery: {
    async listSessions() {
      const ids = [...new Set([...persistedSessions, ...liveSessions])]
      return ids.map((id) => ({
        header: { id, createdAt: 0, cwd: temp },
        live: liveSessions.has(id),
        persisted: persistedSessions.has(id),
      }))
    },
    async readSession(sessionId) {
      if (subagentReadFails && sessionId === 'child-failed') throw new Error('corrupt subagent log')
      return { session: { id: sessionId }, inheritedEventCount: 0, events: subagentLogs[sessionId] ?? [] }
    },
  },
  sessionPersistence: {
    async stat(sessionId) {
      return persistedSessions.has(sessionId) ? { header: { id: sessionId }, revision: 'r1' } : undefined
    },
  },
  get(name) {
    if (name === 'sessionQuery' && queryAvailable) return ctx.sessionQuery
    if (name === 'sessionPersistence' && persistenceAvailable) return ctx.sessionPersistence
    if (name === 'subagents') return subagents
    // Every other registered service resolves like a real Host would; services
    // switched off above stay absent, which is what the lookup contract means.
    if (name === 'sessionQuery' || name === 'sessionPersistence') return undefined
    return ctx[name]
  },
  sessionController: {
    // The real contract reports domain failures as { error }, never as a throw.
    async resolveAgent(sessionId) {
      if (!liveSessions.has(sessionId)) return { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } }
      return { agent: { id: sessionId } }
    },
    async create(request) {
      createdRequest = request
      if (request.agentPreset !== undefined && stalePresets.has(request.agentPreset)) {
        throw new Error(`session/create-failed: agent preset "${request.agentPreset}" is not in this profile`)
      }
      const sessionId = `new-session-${++createdCount}`
      titleOrder.push(`create:${sessionId}`)
      liveSessions.add(sessionId)
      persistedSessions.add(sessionId)
      return { sessionId, agentPreset: request.agentPreset }
    },
    async rename({ sessionId, title }) {
      titleOrder.push(`rename:${sessionId}`)
      if (titleRenameFails) throw new Error('fixture title write failure')
      let accepted = ''
      for (const character of title) {
        if (Buffer.byteLength(accepted + character) > titleByteLimit) break
        accepted += character
      }
      sessionTitles.set(sessionId, accepted)
      return { title: accepted, seq: 1 }
    },
    async prompt(request, signal) {
      titleOrder.push(`prompt:${request.sessionId}`)
      assert.equal(signal.aborted, false)
      promptedRequest = request
      if (!acceptedPrompts.has(request.requestId)) {
        acceptedPrompts.add(request.requestId)
        promptDeliveries += 1
        if (failPromptAfterAcceptance) throw new Error('fixture transport failed after prompt acceptance')
      }
      return { accepted: true }
    },
  },
}

let configuredTurnsSoft = 20
let configuredTurnsEnabled = true
let configuredStepsEnabled = true
let configuredContextEnabled = true
await apply(ctx, {
  turnsEnabled: { get: () => configuredTurnsEnabled },
  turnsSoft: { get: () => configuredTurnsSoft },
  stepsEnabled: { get: () => configuredStepsEnabled },
  contextEnabled: { get: () => configuredContextEnabled },
})
assert.ok(projection, 'projection registered')
assert.ok(tool, 'tool registered')
assert.ok(policySection, 'policy section registered')
assert.ok(pressureContext, 'pressure context registered')
assert.equal(tool.name, 'session_handoff')
assert.ok(tool.output.schema.properties.transcriptPath, 'output schema declares transcriptPath')
assert.ok(tool.output.schema.required.includes('transcriptPath'), 'output schema requires transcriptPath')
assert.ok(tool.output.schema.properties.subagents, 'output schema declares subagents')
assert.ok(tool.output.schema.required.includes('subagents'), 'output schema requires subagents')
assert.deepEqual(tool.output.presentationMeta({}, { newSessionId: 'new-session-1', handoffPath: 'x', transcriptPath: 'y' }), {
  newSessionId: 'new-session-1',
  handoffPath: 'x',
  transcriptPath: 'y',
})

// Fold a few durable events through the projection.
let folded = projection.init(session.header, 0)
folded = projection.apply(folded, { type: 'turn/start', data: { turn: 1 } })
folded = projection.apply(folded, { type: 'step/start', data: { turn: 1, step: 1 } })
folded = projection.apply(folded, { type: 'step/start', data: { turn: 1, step: 2 } })
folded = projection.apply(folded, { type: 'step/start', data: { turn: 1, step: 3 } })
folded = projection.apply(folded, { type: 'request/context', data: { contextWindow: 128000 } })
folded = projection.apply(folded, {
  type: 'assistant/message',
  data: { usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800 } },
})
assert.equal(folded.turn, 1)
assert.equal(folded.step, 3)
assert.equal(folded.contextWindow, 128000)
assert.equal(folded.lastInputTokens, 1800)
assert.equal(folded.inputTokens, 1800)
assert.equal(folded.totalTokens, 2000)
assert.equal(folded.cacheReadTokens, 800)

// A successful tool result flips the handoff flag; a failed one does not.
folded = projection.apply(folded, { type: 'tool/call', data: { name: 'session_handoff', callId: 'call-1' } })
assert.deepEqual(folded.handoffPending, ['call-1'])
folded = projection.apply(folded, { type: 'tool/result', data: { error: { name: 'x' }, message: { toolCallId: 'call-1' } } })
assert.equal(folded.handoffSucceeded, false)
folded = projection.apply(folded, { type: 'tool/call', data: { name: 'session_handoff', callId: 'call-2' } })
folded = projection.apply(folded, { type: 'tool/result', data: { message: { toolCallId: 'call-2' }, meta: { newSessionId: 'new-session-1' } } })
assert.equal(folded.handoffSucceeded, true)
assert.equal(folded.newSessionId, 'new-session-1')

// The model-facing context reflects "recommended" at 22 turns / 677 steps
// using deterministic 5-step bucketing without per-step token/percentage noise.
const pressure = pressureContext.text({ agent: { session } })
assert.match(pressure, /<session-pressure /)
assert.match(pressure, /level="recommended"/)
assert.match(pressure, /step="675\+"/)
assert.match(pressure, /handoff: recommended — call session_handoff at the next durable checkpoint\./)
assert.doesNotMatch(pressure, /cache_read|cumulative_tokens|context_tokens|signals:|31200|24%/)
assert.equal(pressureContext.text({ agent: { session } }), pressure, 'repeated evaluation in the same step is invariant')

// UI projection continues to expose exact live counters regardless of model text denoising.
const fullView = projection.wire.view(state)
assert.equal(fullView.turn, 22)
assert.equal(fullView.step, 677)
assert.equal(fullView.totalTokens, 55_500_000)
assert.equal(fullView.ratio, 31200 / 128000)
assert.equal(fullView.level, 'recommended')

const policy = policySection.text()
assert.match(policy, /session_handoff/)
assert.match(policy, /recommended at turn 20/)
assert.match(policy, /half-applied.*known and recorded.*next unit of work/s)
assert.match(policy, /Never call mid-step, for a trivial session, or from a subagent Session/)
assert.match(policy, /Stop once it returns successfully/)
assert.match(policy, /multiSessionTask/)
assert.match(policy, /agentPreset/)
assert.match(policy, /subagents: "interrupt"/)
assert.ok(policy.length < 2500, `policyText should stay concise (got ${policy.length} chars)`)

// Volatile threshold edits are read by the prompt context, policy, and Client
// projection without restarting the Host plugin.
configuredTurnsSoft = 23
assert.match(policySection.text(), /recommended at turn 23/)
assert.equal(projection.wire.view(state).metrics[0].level, 'watch')
assert.deepEqual(projection.wire.view(state).metrics.map(m => m.enabled), [true, true, true])

// Disabling individual metric rows excludes them from level/signals and policyText,
// while preserving their configured values for when they are re-enabled.
{
  const prevTurn = state.turn
  const prevStep = state.step
  const prevTokens = state.lastInputTokens
  try {
    state.turn = 35 // would be urgent (turnsUrgent=30)
    state.step = 100 // below stepsWatch=250
    state.lastInputTokens = 10_000 // ~8%, below contextWatch=0.4
    assert.equal(projection.wire.view(state).level, 'urgent')
    configuredTurnsEnabled = false
    const turnsOffView = projection.wire.view(state)
    assert.equal(turnsOffView.metrics[0].enabled, false)
    assert.equal(turnsOffView.metrics[0].level, 'low')
    assert.equal(turnsOffView.metrics[0].soft, 23, 'disabling turns preserves its threshold value')
    assert.equal(turnsOffView.level, 'low', 'disabled urgent turns must not raise overall level')
    assert.match(pressureContext.text({ agent: { session } }), /level="low"/)
    const turnsOffPolicy = policySection.text()
    assert.doesNotMatch(turnsOffPolicy, /turn 23|turn 30/)
    assert.match(turnsOffPolicy, /recommended at step 500 or context 60%/)
    assert.match(turnsOffPolicy, /urgent at step 900 or context 85%/)

    // Disabling steps and context too leaves all checks off (overall level low).
    configuredStepsEnabled = false
    configuredContextEnabled = false
    state.step = 1200
    state.lastInputTokens = 120_000
    const allOffView = projection.wire.view(state)
    assert.equal(allOffView.level, 'low')
    assert.deepEqual(allOffView.metrics.map(m => m.enabled), [false, false, false])
    assert.deepEqual(allOffView.metrics.map(m => m.level), ['low', 'low', 'low'])
    assert.match(pressureContext.text({ agent: { session } }), /level="low"/)
    const allOffPolicy = policySection.text()
    assert.doesNotMatch(allOffPolicy, /Current thresholds:/)
    assert.match(allOffPolicy, /自动阈值检查已关闭，仅在用户要求时交接/)

    // Re-enabling turns restores evaluation against the preserved value.
    configuredTurnsEnabled = true
    const turnsBackView = projection.wire.view(state)
    assert.equal(turnsBackView.metrics[0].enabled, true)
    assert.equal(turnsBackView.metrics[0].level, 'urgent')
    assert.equal(turnsBackView.level, 'urgent')
    assert.match(policySection.text(), /recommended at turn 23; urgent at turn 30\./)
  } finally {
    state.turn = prevTurn
    state.step = prevStep
    state.lastInputTokens = prevTokens
    configuredTurnsEnabled = true
    configuredStepsEnabled = true
    configuredContextEnabled = true
  }
}

// Exercise all denoised pressureText states and transitions on a snapshot of state.
const savedState = { ...state, handoffPending: [...state.handoffPending] }
try {
  // 1. Low level: 20 steps with changing turn/step/tokens/cache produce 1 invariant text.
  const lowOutputs = new Set()
  for (let i = 1; i <= 20; i++) {
    state.turn = i <= 10 ? 1 : 2
    state.step = i
    state.lastInputTokens = 1000 + i * 500
    state.totalTokens = i * 50000
    state.inputTokens = i * 20000
    state.cacheReadTokens = i * 15000
    state.handoffPending = []
    state.handoffSucceeded = false
    const text = pressureContext.text({ agent: { session } })
    assert.match(text, /level="low"/)
    assert.doesNotMatch(text, /cache_read|cumulative_tokens|context_tokens|signals:|%|\bturn=|\bstep=/)
    lowOutputs.add(text)
  }
  assert.equal(lowOutputs.size, 1, 'low level must emit one invariant text across 20 steps')

  // 2. Watch level: entry emits a distinct text, then remains invariant across steps.
  const watchOutputs = new Set()
  for (let s = 250; s < 260; s++) {
    state.turn = 10
    state.step = s
    state.lastInputTokens = 52000 + s * 10
    state.totalTokens += 10000
    const text = pressureContext.text({ agent: { session } })
    assert.match(text, /level="watch"/)
    assert.doesNotMatch(text, /cache_read|cumulative_tokens|context_tokens|signals:|%|\bturn=|\bstep=/)
    watchOutputs.add(text)
  }
  assert.equal(watchOutputs.size, 1, 'watch level must stay invariant within watch')
  assert.notEqual([...watchOutputs][0], [...lowOutputs][0])

  // 3. Downgrade recovery: watch -> low and turn-driven recommended -> watch.
  state.turn = 1
  state.step = 249
  state.lastInputTokens = 1000
  assert.equal(pressureContext.text({ agent: { session } }), [...lowOutputs][0])

  state.turn = 22
  state.step = 10
  configuredTurnsSoft = 20
  assert.match(pressureContext.text({ agent: { session } }), /level="recommended"/)
  configuredTurnsSoft = 23
  assert.match(pressureContext.text({ agent: { session } }), /level="watch"/)
  configuredTurnsSoft = 20

  // 4. Recommended level: deterministic 5-step buckets.
  state.turn = 20
  const bucketA = []
  for (let s = 500; s <= 504; s++) {
    state.step = s
    bucketA.push(pressureContext.text({ agent: { session } }))
  }
  assert.equal(new Set(bucketA).size, 1, 'steps 500..504 share one recommended bucket')
  assert.match(bucketA[0], /step="500\+"/)
  state.step = 505
  const bucketB = pressureContext.text({ agent: { session } })
  assert.notEqual(bucketB, bucketA[0], 'step 505 advances to the next recommended bucket')
  assert.match(bucketB, /step="505\+"/)

  // 5. Urgent level: changes every step to keep reminding.
  const urgentTexts = []
  for (let s = 900; s <= 902; s++) {
    state.step = s
    const text = pressureContext.text({ agent: { session } })
    assert.match(text, /level="urgent"/)
    assert.match(text, new RegExp(`step="${s}"`))
    urgentTexts.push(text)
  }
  assert.equal(new Set(urgentTexts).size, 3, 'urgent level updates every step')

  // 6. Pending & succeeded precedence and failure recovery.
  state.handoffPending = ['call-pending']
  const pendingAt902 = pressureContext.text({ agent: { session } })
  state.step = 903
  const pendingAt903 = pressureContext.text({ agent: { session } })
  assert.equal(pendingAt902, pendingAt903, 'pending status stays stable across steps')
  assert.match(pendingAt902, /status="pending"/)
  assert.match(pendingAt902, /do not start another/)

  // Pending failure restores urgent reminder.
  state.handoffPending = []
  assert.match(pressureContext.text({ agent: { session } }), /level="urgent"/)

  // Succeeded overrides pending and urgent, and stays invariant across threshold changes.
  state.handoffPending = ['call-pending']
  state.handoffSucceeded = true
  const doneText = pressureContext.text({ agent: { session } })
  assert.match(doneText, /status="completed"/)
  assert.match(doneText, /do not call session_handoff again/)
  configuredTurnsSoft = 1
  state.step = 999
  assert.equal(pressureContext.text({ agent: { session } }), doneText)
} finally {
  Object.assign(state, savedState)
  state.handoffPending = [...savedState.handoffPending]
  configuredTurnsSoft = 20
}

// Exercise the full handoff.
const result = await tool.execute(
  {
    goal: 'Ship the session handoff plugin with full task objective, plan, progress, and chain status.',
    plan: 'Step A: implement host handoff. Step B: verify selftests. Step C: install and smoke-test.',
    mainTaskHop: 1,
    mainTaskNote: 'Original user requirements in hop 1.',
    summary: 'Host half is implemented; install and integration verification remain.',
    completed: ['Registered projection, policy section, context block, and tool.'],
    remaining: ['Install the bundle.', 'Run an end-to-end handoff in the desktop app.'],
    decisions: ['Host-only; no Client half in v1.'],
    files: ['index.js` with a backtick inside', 'cordis.patch.yml'],
    verification: ['node --check index.js'],
    nextPrompt: 'Stopped right after finishing the host implementation.\n\n```bash\nnode selftest.mjs\n```',
  },
  {
    agent: { session },
    signal: new AbortController().signal,
    concludeTurn() {
      concluded = true
    },
  },
)

assert.equal(result.status, 'created')
assert.equal(result.continuity.sequence, 1, 'omitting multiSessionTask still creates an indexed chain')
assert.ok(result.continuity.indexPath, 'manual and automatic tool calls use the same automatic chain path')
assert.equal(result.newSessionId, 'new-session-1')
assert.equal(sessionTitles.get(result.newSessionId), '【1】交接插件维护')
assert.deepEqual(titleOrder.slice(0, 3), ['create:new-session-1', 'rename:new-session-1', 'prompt:new-session-1'], 'pin inherited title before admitting the continuation prompt')
assert.ok(result.transcriptPath, 'transcript sidecar path returned')
assert.equal(concluded, true)
assert.equal(createdRequest.cwd, temp)
assert.equal(createdRequest.agentPreset, 'desktop')
assert.equal(promptedRequest.sessionId, 'new-session-1')
assert.equal(promptedRequest.mode, 'queue')
assert.ok(promptedRequest.requestId)
const kickoff = promptedRequest.content[0].text
assert.match(kickoff, /链路状态：第 0001 跳（新任务链首跳，尚无前置链路）/)
assert.match(kickoff, /主要任务要求所在链路：第 0001 跳（本跳交接文档）（Original user requirements in hop 1\.）/)
assert.match(kickoff, /先完整读完下方及交接文档中的「任务目标」/)
assert.match(kickoff, /找到上一轮任务目标停在什么位置/)
assert.match(kickoff, /不要把旧交接写成规定下一轮必须做什么或不能做什么的指令/)
assert.doesNotMatch(kickoff, /已读且未变|从首项待办/)
assert.match(kickoff, /完整方案：/)
assert.match(kickoff, /Step A: implement host handoff\. Step B: verify selftests\. Step C: install and smoke-test\./)
assert.match(kickoff, /已完成：/)
assert.match(kickoff, /未完成：/)
for (const text of [result.handoffPath, result.continuity.indexPath, 'Host half is implemented;', 'Stopped right after finishing the host implementation.']) {
  assert.equal(kickoff.split(text).length, 2, `one occurrence: ${text}`)
}

const markdown = await readFile(result.handoffPath, 'utf8')
assert.match(markdown, /# 会话交接文档/)
assert.match(markdown, /轮次 \/ 步数: 22 \/ 677/)
assert.match(markdown, /## 任务目标/)
assert.match(markdown, /## 完整方案/)
assert.match(markdown, /## 已完成/)
assert.match(markdown, /## 未完成/)
assert.match(markdown, /## 衔接位置说明/)
assert.match(markdown, /## 完整转录/)
assert.match(markdown, /````text/, 'fence grows past inner backticks')

// Subagents: the running direct child and the failed one are handed over; the
// completed one is documented but not respawned; the grandchild is not detailed.
assert.deepEqual(result.subagents, { available: true, total: 3, running: 0, interrupted: 0, takeover: 2, omitted: 0 })
assert.match(markdown, /## 子智能体 \(3\/3\)/)
assert.match(markdown, /Refactor the parser module\./)
assert.doesNotMatch(markdown, /Your parent agent id/, 'old parent delivery boilerplate is stripped')
assert.match(markdown, /Write the CHANGELOG entry\./)
assert.match(markdown, /Parser split is done; one edge case still fails\./)
assert.match(markdown, /交接时已停止/)
assert.match(markdown, /Run the benchmark suite\./)
assert.doesNotMatch(markdown, /nested work that belongs to its parent/)
assert.equal(interrupted.length, 2, 'both running descendants were interrupted')
assert.deepEqual(interrupted.map((entry) => entry.id).sort(), ['child-running', 'grandchild'])
assert.equal(interrupted[0].authority.kind, 'ancestor')

const continuationText = promptedRequest.content[0].text
assert.match(continuationText, /## 子智能体接手/)
assert.match(continuationText, /你接替旧会话里一个尚未完成的子智能体任务/)
assert.match(continuationText, /Refactor the parser module\./)
assert.match(continuationText, /Run the benchmark suite\./)
assert.doesNotMatch(continuationText, /Write the CHANGELOG entry\./, 'completed subagent is not handed over')

const transcript = await readFile(result.transcriptPath, 'utf8')
assert.match(transcript, /Please ship the handoff plugin/)
assert.match(transcript, /Installing the bundle now/)
assert.match(transcript, /selftest: ok/)

// The same old Session is idempotent while the recorded Session is durable.
const again = await tool.execute(
  baseHandoff({ summary: 'again', nextPrompt: 'again' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(again.status, 'reused')
assert.equal(again.newSessionId, 'new-session-1')
assert.deepEqual(again.subagents, { available: false, total: 0, running: 0, interrupted: 0, takeover: 0, omitted: 0 })

// forceNew bypasses reuse even when the recorded Session is still durable.
const forced = await tool.execute(
  baseHandoff({ summary: 'forced', nextPrompt: 'forced', forceNew: true }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(forced.status, 'created')
assert.equal(forced.newSessionId, 'new-session-2')

// The regression this version fixes: the stored log of the recorded Session is
// deleted while its Agent stays attached to the process. Reuse would strand the
// user in a conversation that cannot survive a restart, so a replacement is
// created without asking for forceNew.
persistedSessions.delete('new-session-2')
assert.ok(liveSessions.has('new-session-2'), 'the stale Session is still live in memory')
const recreated = await tool.execute(
  baseHandoff({ summary: 'recreated', nextPrompt: 'recreated' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(recreated.status, 'created')
assert.equal(recreated.newSessionId, 'new-session-3')
assert.match(recreated.message, /Replaced: new-session-2/)
assert.match(recreated.message, /stored log is gone/)

// A recorded Session that is neither live nor stored is replaced as well.
liveSessions.clear()
persistedSessions.delete('new-session-3')
const recovered = await tool.execute(
  baseHandoff({ summary: 'recovered', nextPrompt: 'recovered' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(recovered.status, 'created')
assert.equal(recovered.newSessionId, 'new-session-4')
assert.match(await readFile(recovered.handoffPath, 'utf8'), /recovered/)

// Fallback 1: without sessionQuery the live-Agent probe decides, and its
// { error } answer now counts as a dead Session.
queryAvailable = false
persistenceAvailable = false
liveSessions.delete('new-session-4')
persistedSessions.delete('new-session-4')
const errorProbe = await tool.execute(
  baseHandoff({ summary: 'error probe', nextPrompt: 'error probe' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(errorProbe.status, 'created')
assert.equal(errorProbe.newSessionId, 'new-session-5')
assert.match(errorProbe.message, /Replaced: new-session-4/)
assert.match(errorProbe.message, /resolveAgent reported/)

// Fallback 2: persistence.stat still catches a stored-log deletion even when
// the Agent answers as live.
liveSessions.add('new-session-5')
persistedSessions.delete('new-session-5')
persistenceAvailable = true
const statProbe = await tool.execute(
  baseHandoff({ summary: 'stat probe', nextPrompt: 'stat probe' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(statProbe.status, 'created')
assert.equal(statProbe.newSessionId, 'new-session-6')
assert.match(statProbe.message, /Replaced: new-session-5/)
assert.match(statProbe.message, /no stored log/)

// Last resort: with no durability service and a live Agent, reuse is allowed so
// the tool never punishes a Host that predates these services.
persistedSessions.add('new-session-6')
persistenceAvailable = false
const unverified = await tool.execute(
  baseHandoff({ summary: 'unverified', nextPrompt: 'unverified' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(unverified.status, 'reused')
assert.equal(unverified.newSessionId, 'new-session-6')

// A mode chosen in the handoff panel overrides inheritance and is recorded in
// both the creation request and the handoff document.
const chosenMode = await tool.execute(
  baseHandoff({ summary: 'chosen mode', nextPrompt: 'chosen mode', forceNew: true, agentPreset: 'ptc' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(chosenMode.status, 'created')
assert.equal(chosenMode.newSessionId, 'new-session-7')
assert.equal(createdRequest.agentPreset, 'ptc')
assert.match(await readFile(chosenMode.handoffPath, 'utf8'), /- Agent 预设: `ptc`/)

// A corrupt subagent log is warned about, never fatal: the handoff still lands.
subagentReadFails = true
const unreadable = await tool.execute(
  baseHandoff({ summary: 'unreadable subagent', nextPrompt: 'unreadable subagent', forceNew: true }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(unreadable.status, 'created')
assert.match(await readFile(unreadable.handoffPath, 'utf8'), /## 子智能体/)
subagentReadFails = false

// A preset id this profile no longer has must not cost the user a new Session:
// creation is retried once with the profile default, and the result says so.
stalePresets.add('retired')
const stalePreset = await tool.execute(
  baseHandoff({ summary: 'stale preset', nextPrompt: 'stale preset', forceNew: true, agentPreset: 'retired' }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(stalePreset.status, 'created')
assert.equal(createdRequest.agentPreset, undefined)
assert.match(stalePreset.message, /retired/)
assert.match(stalePreset.message, /default preset/)
stalePresets.clear()

// A Session started in a subdirectory of a workspace still gets a successor: DSH
// refuses to attach it to the parent workspace, but the new Session already
// exists in the right cwd, so the handoff must not be reported as a failure.
workspaces.push({
  id: 'ws-parent',
  path: join(temp, '..'),
  async attachSession(sessionId) {
    throw new Error(`cannot attach session '${sessionId}' to workspace 'ws-parent': its cwd resolves to '${temp}'`)
  },
})
const nestedCwd = await tool.execute(
  baseHandoff({ summary: 'nested cwd', nextPrompt: 'nested cwd', forceNew: true }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(nestedCwd.status, 'created')
assert.match(nestedCwd.message, /subdirectory/)
workspaces.pop()

// DSH 0.4.x workspaces remove `.path` and expose `.defaultEnvironmentId` via
// `workspaceRegistry.environments.mainDirectory`, plus `sessionIds` ownership.
environments.set('env-same', temp)
environments.set('env-other', temp)
workspaces.push(
  { id: 'ws-other', defaultEnvironmentId: 'env-other', sessionIds: [] },
  { id: 'ws-env-owned', defaultEnvironmentId: 'env-same', sessionIds: [session.id] },
)
const envWorkspace = await tool.execute(
  baseHandoff({ summary: 'env workspace', nextPrompt: 'env workspace', forceNew: true }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(envWorkspace.status, 'created')
assert.equal(createdRequest.workspaceId, 'ws-env-owned')
assert.equal(createdRequest.cwd, undefined)
workspaces.length = 0
environments.clear()

// On DSH 0.4.x, a subdirectory Session owned by an environment workspace is
// created with `{ cwd }` and attached via `attachSession`.
let envAttachedId
environments.set('env-parent', join(temp, '..'))
workspaces.push({
  id: 'ws-env-parent',
  defaultEnvironmentId: 'env-parent',
  sessionIds: [session.id],
  async attachSession(sessionId) {
    envAttachedId = sessionId
  },
})
const envSubdir = await tool.execute(
  baseHandoff({ summary: 'env subdir', nextPrompt: 'env subdir', forceNew: true }),
  { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(envSubdir.status, 'created')
assert.equal(createdRequest.cwd, temp)
assert.equal(createdRequest.workspaceId, undefined)
assert.equal(envAttachedId, envSubdir.newSessionId)
workspaces.length = 0
environments.clear()

// Explicitly declared cross-Session work gets its own ordered directory. The
// successor Session is recognized from its persisted session-id link, without
// repeating multiSessionTask or using an @ reference.
subagentAvailable = false
const chainSource = { ...session, id: 'multi-session-start' }
const firstChainHop = await tool.execute(
  baseHandoff({
    summary: 'Phase one is complete.',
    nextPrompt: 'Continue with phase two.',
    multiSessionTask: { title: '跨阶段升级任务' },
  }),
  { agent: { session: chainSource }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(firstChainHop.status, 'created')
assert.equal(firstChainHop.continuity.sequence, 1)
assert.ok(firstChainHop.handoffPath.endsWith(join('chains', firstChainHop.continuity.id, '0001-handoff.md')))
assert.match(promptedRequest.content[0].text, /跨 Session 任务/)
assert.match(promptedRequest.content[0].text, /链路第 0001 跳/)
assert.ok(promptedRequest.content[0].text.includes(firstChainHop.continuity.indexPath))
assert.equal(promptedRequest.content[0].text.includes('@['), false, 'cross-Session continuity uses paths, not @ references')

const secondChainSource = { ...session, id: firstChainHop.newSessionId }
const secondChainHop = await tool.execute(
  baseHandoff({ summary: 'Phase two is in progress.', nextPrompt: 'Continue with phase three.' }),
  { agent: { session: secondChainSource }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(secondChainHop.status, 'created')
assert.equal(secondChainHop.continuity.id, firstChainHop.continuity.id)
assert.equal(secondChainHop.continuity.sequence, 2)
assert.ok(secondChainHop.handoffPath.endsWith('0002-handoff.md'))
const chainIndex = await readFile(secondChainHop.continuity.indexPath, 'utf8')
assert.match(chainIndex, /跨阶段升级任务/)
assert.match(chainIndex, /0001-handoff/)
assert.match(chainIndex, /0001-transcript/)
assert.match(chainIndex, /0002-handoff/)
assert.match(chainIndex, /工作摘要/)
assert.match(chainIndex, /0001 \| Phase one is complete\./)
assert.match(chainIndex, /0002 \| Phase two is in progress\./)
const secondDocument = await readFile(secondChainHop.handoffPath, 'utf8')
for (const path of [firstChainHop.handoffPath, firstChainHop.transcriptPath]) {
  assert.ok(chainIndex.includes(path) && secondDocument.includes(path), 'earlier files remain reachable')
  assert.ok(promptedRequest.content[0].text.includes(path), 'mainTaskHop=1 path and transcript remain directly visible in the kickoff prompt')
}
assert.equal(promptedRequest.content[0].text.includes('@['), false)
const repeatedChainHop = await tool.execute(
  baseHandoff({ summary: 'retry', nextPrompt: 'retry' }),
  { agent: { session: secondChainSource }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(repeatedChainHop.status, 'reused', 'a repeated handoff in one linked Session remains idempotent')
assert.equal(repeatedChainHop.continuity.sequence, 2)

// Exercise the complete tool path for the user's original failure: ordinary
// A -> B followed by an undeclared manual handoff B -> C must yield two hops.
const legacyDirectory = join(temp, '.dsh', 'handoffs')
const legacyPath = join(legacyDirectory, 'handoff-before-automatic-chains.md')
const legacyBody = `# 会话交接文档\n\n- 创建时间: 2026-12-01T00:00:00.000Z\n- 来源会话: \`legacy-A\`\n- 工作目录: \`${temp}\`\n\n## 当前状态\n旧阶段\n\n## 继续指令\n\`\`\`text\n继续\n\`\`\`\n\n- 新会话: \`legacy-B\`\n`
await mkdir(legacyDirectory, { recursive: true })
await writeFile(legacyPath, legacyBody)
const beforeLegacyCreate = createdCount
const migratedCall = await tool.execute(
  baseHandoff({ summary: 'Manual handoff after an ordinary legacy handoff.', nextPrompt: 'Continue indexed work.' }),
  { agent: { session: { ...session, id: 'legacy-B' } }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(createdCount, beforeLegacyCreate + 1)
assert.equal(migratedCall.continuity.sequence, 2)
assert.ok((await readFile(migratedCall.continuity.indexPath, 'utf8')).includes(legacyPath))
assert.ok((await readFile(migratedCall.handoffPath, 'utf8')).includes(legacyPath))
assert.equal(await readFile(legacyPath, 'utf8'), legacyBody)
const migratedManifestPath = join(legacyDirectory, 'chains', migratedCall.continuity.id, 'chain.json')
const migratedManifest = JSON.parse(await readFile(migratedManifestPath, 'utf8'))
assert.deepEqual(migratedManifest.hops.map(hop => hop.sourceSessionId), ['legacy-A', 'legacy-B'])
assert.equal(migratedManifest.hops[0].summary, '旧阶段')

// Numbered files retained by a migration are never overwritten by a new hop.
const collisionPath = join(legacyDirectory, 'chains', migratedCall.continuity.id, '0003-handoff.md')
await writeFile(collisionPath, 'original retained file')
const collisionCall = await tool.execute(
  baseHandoff({ summary: 'Continue the migrated chain.', nextPrompt: 'Next phase.' }),
  { agent: { session: { ...session, id: migratedCall.newSessionId } }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(collisionCall.continuity.sequence, 3)
assert.notEqual(collisionCall.handoffPath, collisionPath)
assert.equal(await readFile(collisionPath, 'utf8'), 'original retained file')

// A durable pending intent and recorded create result survive a failed final
// index save: retry reuses the target and seeds it instead of calling create.
const pendingContinuity = await resolveContinuity(legacyDirectory, 'pending-source', undefined, temp, 'Recover interrupted handoff')
await mkdir(pendingContinuity.chainDirectory, { recursive: true })
const pendingDocument = join(pendingContinuity.chainDirectory, '0001-handoff.md')
await writeFile(pendingDocument, '# 会话交接文档\n\n- 新会话: `pending-target`\n')
await reserveContinuityHop(pendingContinuity, {
  sequence: 1, parentHop: null, sourceSessionId: 'pending-source',
  handoffPath: pendingDocument, transcriptPath: null, createdAt: new Date().toISOString(),
})
persistedSessions.add('pending-target')
liveSessions.add('pending-target')
const beforePendingCreate = createdCount
const pendingCall = await tool.execute(
  baseHandoff({ summary: 'Recover interrupted handoff.', nextPrompt: 'Resume from the durable handoff.' }),
  { agent: { session: { ...session, id: 'pending-source' } }, signal: new AbortController().signal, concludeTurn() {} },
)
assert.equal(pendingCall.status, 'reused')
assert.equal(pendingCall.newSessionId, 'pending-target')
assert.equal(promptedRequest.sessionId, 'pending-target')
assert.equal(createdCount, beforePendingCreate, 'recovery must not create another successor')

// Successors retain the visible task title, increment only our own prefix, and
// preserve meaningful numeric prefixes that were part of the original title.
sessionTitles.set('title-source', '【2026】资料分析复习')
const titledSource = { ...session, id: 'title-source' }
const titleExec = source => ({ agent: { session: source }, signal: new AbortController().signal, concludeTurn() {} })
const titledFirst = await tool.execute(baseHandoff({ summary: 'Different summary must not become the visible title.', nextPrompt: 'Continue.' }), titleExec(titledSource))
assert.equal(sessionTitles.get(titledFirst.newSessionId), '【1】【2026】资料分析复习')
const titledSecond = await tool.execute(baseHandoff({ summary: 'Second phase.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: titledFirst.newSessionId }))
assert.equal(sessionTitles.get(titledSecond.newSessionId), '【2】【2026】资料分析复习')
sessionTitles.set(titledSecond.newSessionId, '用户重新命名的任务')
const beforeRenameRetry = titleOrder.length
const titleRepeated = await tool.execute(baseHandoff({ summary: 'Repeat.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: titledFirst.newSessionId }))
assert.equal(titleRepeated.status, 'reused')
assert.equal(sessionTitles.get(titledSecond.newSessionId), '用户重新命名的任务')
assert.equal(titleOrder.length, beforeRenameRetry, 'ordinary reuse must not overwrite a later manual rename')
const titledThird = await tool.execute(baseHandoff({ summary: 'Third phase.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: titledSecond.newSessionId }))
assert.equal(sessionTitles.get(titledThird.newSessionId), '【3】用户重新命名的任务')
sessionTitles.set(titledThird.newSessionId, '【3】保留序号后编辑的任务名')
const titledFourth = await tool.execute(baseHandoff({ summary: 'Fourth phase.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: titledThird.newSessionId }))
assert.equal(sessionTitles.get(titledFourth.newSessionId), '【4】保留序号后编辑的任务名')

// Use the original untruncated base on later hops, even if the Host caps UTF-8
// title bytes. The source title may be read directly from durable title events.
const longBase = '跨会话标题'.repeat(30)
titleByteLimit = 60
const longFirst = await tool.execute(baseHandoff({ summary: 'Long title.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: 'long-title-source', snapshotEvents: () => [{ type: 'session/title', data: { title: longBase } }] }))
const longSecond = await tool.execute(baseHandoff({ summary: 'Long title phase two.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: longFirst.newSessionId }))
const longChain = JSON.parse(await readFile(join(legacyDirectory, 'chains', longSecond.continuity.id, 'chain.json'), 'utf8'))
assert.equal(longChain.hops[1].baseTitle, longBase)
assert.equal(Buffer.byteLength(sessionTitles.get(longSecond.newSessionId)) <= 60, true)
assert.ok(sessionTitles.get(longSecond.newSessionId).startsWith('【2】跨会话标题'))
titleByteLimit = Infinity

// Title errors are visible and do not lose a successful handoff. A retry can
// repair the title without creating another successor.
titleRenameFails = true
const failedTitleSource = { ...session, id: 'failed-title-source' }
const failedTitle = await tool.execute(baseHandoff({ goal: 'Fallback task title', summary: 'A phase.', nextPrompt: 'Continue.' }), titleExec(failedTitleSource))
assert.equal(failedTitle.status, 'created')
assert.match(failedTitle.message, /Title warning: Could not apply/)
const beforeTitleRepair = createdCount
titleRenameFails = false
const repairedTitle = await tool.execute(baseHandoff({ summary: 'Retry.', nextPrompt: 'Continue.' }), titleExec(failedTitleSource))
assert.equal(repairedTitle.status, 'reused')
assert.equal(createdCount, beforeTitleRepair)
assert.equal(sessionTitles.get(repairedTitle.newSessionId), '【1】Fallback task title')
const renameApi = ctx.sessionController.rename
delete ctx.sessionController.rename
const noRenameApi = await tool.execute(baseHandoff({ summary: 'Compatibility fallback.', nextPrompt: 'Continue.' }), titleExec({ ...session, id: 'no-rename-api' }))
assert.equal(noRenameApi.status, 'created')
assert.match(noRenameApi.message, /Title warning: This DSH build has no Session rename API/)
ctx.sessionController.rename = renameApi
subagentAvailable = true

// A different conversation changed the profile default. Pin this Session's
// actual route before the first prompt, independently of the preset picker.
{
  const controller = ctx.sessionController
  const { resolveAgent, prompt } = controller
  const profileDefault = { provider: 'other', model: 'shared-id', reasoningEffort: 'low' }
  let sourceChoice = { provider: 'original', model: 'shared-id', reasoningEffort: 'high' }
  let failSelect = false
  let globalWrites = 0
  const choices = new Map()
  const deliveries = []
  const source = { session: { ...session, id: 'model-source' }, model: { current: () => sourceChoice } }
  const exec = { ...titleExec(source.session), agent: source }
  const args = baseHandoff({ summary: 'Keep the model.', nextPrompt: 'Continue.' })
  ctx.agentPresets = { presetForSession: () => 'minimal' }
  ctx.llm = { async resolveCallConfig(selection) {
    if (selection.provider === 'removed') throw new Error('provider unavailable')
    return { reasoningEffort: 'adapter-default', ...selection }
  } }
  controller.selectModel = async () => { globalWrites++ }
  controller.resolveAgent = async id => ({ agent: { id, model: {
    current: () => choices.get(id) ?? profileDefault,
    select(selection) {
      if (failSelect) throw new Error('selection write failed')
      choices.set(id, { ...selection })
    },
  } } })
  controller.prompt = async (request, signal) => {
    deliveries.push(choices.get(request.sessionId) ?? profileDefault)
    return prompt(request, signal)
  }
  try {
    const first = await tool.execute(args, exec)
    assert.deepEqual(deliveries[0], sourceChoice, 'do not send the first prompt on the changed default provider')
    assert.equal(createdRequest.agentPreset, 'minimal', 'the recorded preset supersedes the original header')
    assert.match(await readFile(first.handoffPath, 'utf8'), /- Agent 预设: `minimal`/)
    choices.set(first.newSessionId, profileDefault)
    assert.equal((await tool.execute(args, exec)).status, 'reused')
    assert.equal(choices.get(first.newSessionId), profileDefault, 'reuse preserves a later user model change')

    sourceChoice = { provider: 'original', model: 'next' }
    await tool.execute(baseHandoff({ ...args, agentPreset: 'ptc', forceNew: true }), exec)
    assert.equal(createdRequest.agentPreset, 'ptc')
    assert.deepEqual(deliveries[1], sourceChoice, 'never pin an adapter-supplied effort')

    failSelect = true
    await assert.rejects(tool.execute(baseHandoff({ ...args, forceNew: true }), exec), /selection write failed/)
    assert.equal(deliveries.length, 2, 'do not silently continue on the default model')
    const beforeRepair = createdCount
    failSelect = false
    const repaired = await tool.execute(args, exec)
    assert.equal(createdCount, beforeRepair)
    assert.equal(repaired.status, 'reused')
    assert.deepEqual(deliveries[2], sourceChoice)

    failPromptAfterAcceptance = true
    await assert.rejects(tool.execute(baseHandoff({ ...args, forceNew: true }), exec), /continuation prompt was rejected/)
    failPromptAfterAcceptance = false
    choices.set(promptedRequest.sessionId, profileDefault)
    await tool.execute(args, exec)
    assert.equal(choices.get(promptedRequest.sessionId), profileDefault, 'a lost prompt receipt must not reset the model')
    assert.equal(globalWrites, 0, 'sessionController.selectModel would also overwrite the profile default')

    sourceChoice = { provider: 'removed', model: 'unavailable' }
    const beforeInvalid = createdCount
    await assert.rejects(tool.execute(baseHandoff({ ...args, forceNew: true }), exec), /provider unavailable/)
    sourceChoice = { provider: 'original', model: ' ' }
    await assert.rejects(tool.execute(baseHandoff({ ...args, forceNew: true }), exec), /refusing to use the profile default/)
    assert.equal(createdCount, beforeInvalid)

    const fallback = { provider: 'projected', model: 'chosen' }
    ctx.sessionProjections.getProjections = () => ({ values: { modelSelection: { lastUsed: profileDefault, next: fallback } } })
    const projected = titleExec({ ...session, id: 'projected-model-source' })
    const realResolver = controller.resolveAgent
    controller.resolveAgent = async () => ({ error: new Error('session resolution failed') })
    const deliveryCount = deliveries.length
    await assert.rejects(tool.execute(args, projected), /session resolution failed.*No prompt was sent/)
    assert.equal(deliveries.length, deliveryCount)
    controller.resolveAgent = realResolver
    const recovered = await tool.execute(args, projected)
    assert.equal(recovered.status, 'reused')
    assert.deepEqual(deliveries.at(-1), fallback)

    // An upgrade can find a pre-0.9.14 create receipt without modelPending,
    // or only the handoff footer. A failed recovery must remain retryable.
    sourceChoice = { provider: 'original', model: 'upgrade' }
    for (const scenario of ['created', 'pending', 'footer-only', 'prompting']) {
      const id = `legacy-model-${scenario}`
      const target = `${id}-target`
      const call = { ...exec, agent: { ...source, session: { ...session, id } } }
      const chain = await resolveContinuity(legacyDirectory, id, undefined, temp, 'Upgrade')
      await mkdir(chain.chainDirectory, { recursive: true })
      const handoffPath = join(chain.chainDirectory, '0001-handoff.md')
      await writeFile(handoffPath, `# 会话交接文档\n\n- 新会话: \`${target}\`\n`)
      const hop = { sequence: 1, parentHop: null, sourceSessionId: id, handoffPath, createdAt: new Date().toISOString(), transcriptPath: null }
      await reserveContinuityHop(chain, hop)
      if (scenario === 'created' || scenario === 'prompting') await persistContinuityHop(chain, { ...hop, targetSessionId: target })
      if (scenario !== 'footer-only') {
        const paths = admissionPaths(legacyDirectory, id)
        await mkdir(paths.base, { recursive: true })
        await writeFile(paths.state, JSON.stringify({
          version: 1, sourceSessionId: id, operationId: id, status: 'preparing', stopped: true,
          phase: scenario === 'prompting' ? 'prompting' : 'created', targetSessionId: target,
          promptAccepted: false, promptRequestId: id, handoffPath, continuation: 'Resume the original handoff.',
        }))
      }
      persistedSessions.add(target)
      liveSessions.add(target)
      const before = deliveries.length
      if (scenario === 'pending' || scenario === 'footer-only') {
        failSelect = true
        await assert.rejects(tool.execute(args, call), /selection write failed/)
        failSelect = false
        assert.equal(deliveries.length, before)
      }
      if (scenario === 'prompting') choices.set(target, profileDefault)
      const retry = await tool.execute(args, call)
      assert.equal(retry.status, 'reused')
      assert.equal(retry.newSessionId, target)
      assert.equal(deliveries.length, before + 1, `missing continuation: ${scenario}`)
      assert.deepEqual(deliveries.at(-1), scenario === 'prompting' ? profileDefault : sourceChoice, `wrong model: ${scenario}`)
      if (scenario !== 'footer-only') assert.equal(promptedRequest.requestId, id)
    }
  } finally {
    failPromptAfterAcceptance = false
    delete ctx.sessionProjections.getProjections
    delete ctx.agentPresets
    delete ctx.llm
    delete controller.selectModel
    Object.assign(controller, { resolveAgent, prompt })
  }
}

// Stop barrier spans pending startups/descendants: no create until it settles.
let releaseDrain
let drainEntered
const enteredDrain = new Promise(resolve => { drainEntered = resolve })
drainAction = () => new Promise(resolve => { releaseDrain = resolve; drainEntered() })
const beforeBarrier = createdCount
const barrierSource = { ...session, id: 'barrier-source' }
const barrierCall = tool.execute(baseHandoff({ summary: 'Wait for all old work.', nextPrompt: 'Continue safely.' }), titleExec(barrierSource))
await enteredDrain
assert.equal(createdCount, beforeBarrier)
releaseDrain()
await barrierCall
assert.equal(createdCount, beforeBarrier + 1)
drainAction = undefined

// A lost prompt response reuses both the target and stable native request id.
const lostPromptSource = { ...session, id: 'lost-prompt-source' }
failPromptAfterAcceptance = true
const beforeLostPrompt = createdCount
const beforeDelivery = promptDeliveries
await assert.rejects(() => tool.execute(baseHandoff({ summary: 'Lost prompt receipt.', nextPrompt: 'Exactly once continuation.' }), titleExec(lostPromptSource)), /continuation prompt was rejected/)
const firstRequestId = promptedRequest.requestId
failPromptAfterAcceptance = false
const promptRetry = await tool.execute(baseHandoff({ summary: 'Retry receipt.', nextPrompt: 'Do not duplicate the task.' }), titleExec(lostPromptSource))
assert.equal(promptRetry.status, 'reused')
assert.equal(createdCount, beforeLostPrompt + 1)
assert.equal(promptedRequest.requestId, firstRequestId)
assert.equal(promptDeliveries, beforeDelivery + 1)
assert.match(promptedRequest.content[0].text, /Exactly once continuation/)

// Replacing a deleted target must reset the old target's accepted-prompt flag.
persistedSessions.delete(promptRetry.newSessionId)
liveSessions.delete(promptRetry.newSessionId)
failPromptAfterAcceptance = true
const beforeReplacement = createdCount
const beforeReplacementDelivery = promptDeliveries
await assert.rejects(() => tool.execute(baseHandoff({ summary: 'Replace deleted target.', nextPrompt: 'Replacement continuation.' }), titleExec(lostPromptSource)), /continuation prompt was rejected/)
const replacementRequestId = promptedRequest.requestId
assert.notEqual(replacementRequestId, firstRequestId)
failPromptAfterAcceptance = false
const replacedPromptRetry = await tool.execute(baseHandoff({ summary: 'Retry replacement.', nextPrompt: 'Keep original replacement content.' }), titleExec(lostPromptSource))
assert.equal(replacedPromptRetry.status, 'reused')
assert.equal(createdCount, beforeReplacement + 1)
assert.equal(promptedRequest.requestId, replacementRequestId)
assert.equal(promptDeliveries, beforeReplacementDelivery + 1)
assert.match(promptedRequest.content[0].text, /Replacement continuation/)

// A prior target receipt from a different intent cannot repair an unknown create.
const uncertain = await resolveContinuity(legacyDirectory, 'uncertain-replacement', undefined, temp, 'Unknown replacement receipt')
await mkdir(uncertain.chainDirectory, { recursive: true })
const uncertainDocument = join(uncertain.chainDirectory, '0001-handoff.md')
await writeFile(uncertainDocument, '# 会话交接文档\n\nNo create receipt yet.\n')
await reserveContinuityHop(uncertain, { sequence: 1, parentHop: null, sourceSessionId: 'uncertain-replacement', handoffPath: uncertainDocument, transcriptPath: null, createdAt: new Date().toISOString() })
await assert.rejects(() => resolveContinuity(legacyDirectory, 'uncertain-replacement', undefined, temp, 'Retry', false, { handoffPath: 'different-old-intent.md', targetSessionId: 'stale-accepted-target' }), /cannot confirm whether the previous create operation/)

// A committed target without stored continuation text must still be seeded on retry.
const missingContinuationSource = { ...session, id: 'missing-continuation-source' }
const missingContinuation = await tool.execute(baseHandoff({ summary: 'Initial create.', nextPrompt: 'Initial continuation.' }), titleExec(missingContinuationSource))
const missingStatePath = admissionPaths(legacyDirectory, missingContinuationSource.id).state
const missingState = JSON.parse(await readFile(missingStatePath, 'utf8'))
Object.assign(missingState, { status: 'preparing', phase: 'created', promptAccepted: false })
delete missingState.continuation
await writeFile(missingStatePath, JSON.stringify(missingState))
promptedRequest = undefined
const beforeMissingContinuation = createdCount
const missingRetry = await tool.execute(baseHandoff({ summary: 'Committed create recovery.', nextPrompt: 'Recovered continuation from committed create.' }), titleExec(missingContinuationSource))
assert.equal(missingRetry.status, 'reused')
assert.equal(missingRetry.newSessionId, missingContinuation.newSessionId)
assert.equal(createdCount, beforeMissingContinuation)
assert.equal(promptedRequest.requestId, missingState.promptRequestId)
assert.match(promptedRequest.content[0].text, /Recovered continuation from committed create/)

// A failed native teardown never starts a successor, even on an empty retry.
const failedDrainSource = { ...session, id: 'failed-drain-source' }
drainAction = async () => { throw new Error('fixture teardown failure') }
const beforeFailedDrain = createdCount
await assert.rejects(() => tool.execute(baseHandoff({ summary: 'Stop failed.', nextPrompt: 'Must not run.' }), titleExec(failedDrainSource)), /teardown failure/)
drainAction = undefined
await assert.rejects(() => tool.execute(baseHandoff({ summary: 'Retry failed stop.', nextPrompt: 'Must not run.' }), titleExec(failedDrainSource)), /previous native tree teardown failed/)
assert.equal(createdCount, beforeFailedDrain)

// Read final progress after the barrier, including a child that finishes there.
queryAvailable = true
drainAction = async () => {
  subagentLogs['child-running'].push(
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Final parser work finished during drain.' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
}
const finalSnapshot = await tool.execute(baseHandoff({ summary: 'Final progress.', nextPrompt: 'Read final status.', forceNew: true }), titleExec(session))
assert.match(await readFile(finalSnapshot.handoffPath, 'utf8'), /Final parser work finished during drain/)
assert.doesNotMatch(promptedRequest.content[0].text, /Refactor the parser module/, 'a child completing at the barrier must not be re-dispatched')
drainAction = undefined

// A tiny per-volume budget exercises normal messages and oversized single
// events. Reassemble without separators: even the middle and emoji must survive.
{
  const makeTool = async config => {
    let isolated
    await apply({ ...ctx, tools: { ...ctx.tools, register(value) { isolated = value; return () => {} } } }, config)
    return isolated
  }
  const handoff = await makeTool({ language: 'en', transcriptMaxChars: 10000 })
  const payloads = [
    '  ' + '甲'.repeat(9988) + '🧭' + 'u'.repeat(24000) + ' user-end  ',
    'reply:' + 'b'.repeat(46000) + 'middle-evidence' + 'c'.repeat(30000),
    JSON.stringify({ long: 'x'.repeat(41000) + '```end' }),
    'res\r\n'.repeat(7200) + 'output-end',
  ]
  const source = { ...session, id: 'volume-source', snapshotEvents: () => [
    { type: 'turn/start', data: { turn: 7 } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'NOT-RUNTIME' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: payloads[0] }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'NOT-REASONING' }, { type: 'text', text: payloads[1] }] } } },
    { type: 'tool/call', data: { name: 'test-tool', arguments: payloads[2] } },
    { type: 'tool/result', data: { message: { content: [{ type: 'text', text: payloads[3] }] } } },
  ] }
  const args = baseHandoff({ summary: 'Test | preview\n<row> ' + '🧭'.repeat(110), nextPrompt: 'Check the exact evidence.' })
  const exported = await handoff.execute(args, titleExec(source))
  const chainDir = join(legacyDirectory, 'chains', exported.continuity.id)
  const [hop] = JSON.parse(await readFile(join(chainDir, 'chain.json'), 'utf8')).hops
  const paths = hop.transcriptPaths
  assert.ok(paths.length > 12)
  assert.equal(exported.transcriptPath, join(chainDir, '0001-transcript.md'))
  assert.equal(paths[0], exported.transcriptPath)
  assert.equal(paths[1], join(chainDir, '0001-transcript-002.md'))
  const volumes = await Promise.all(paths.map(path => readFile(path, 'utf8')))
  assert.ok(volumes.every(text => text.length > 0 && text.length <= 10000 && !text.endsWith('\r')))
  const body = volumes.join('')
  assert.doesNotMatch(body, /characters omitted|NOT-RUNTIME|NOT-REASONING|�/)
  let position = -1
  for (const part of ['## Turn 7', ...payloads]) {
    const offset = body.indexOf(part)
    assert.ok(offset > position, 'preserve event order and complete text')
    assert.equal(body.lastIndexOf(part), offset, 'no overlap or repeated event text')
    position = offset
  }
  const prompt = promptedRequest.content[0].text
  assert.match(prompt, /First read the complete Task goal/)
  assert.match(prompt, /find where the previous hop left off relative to the task goal/)
  assert.doesNotMatch(prompt, /Reuse unchanged material|first remaining item/)
  assert.ok(prompt.includes(args.goal) && prompt.includes(args.summary) && prompt.includes(args.nextPrompt))
  assert.doesNotMatch(prompt, /middle-evidence|output-end|user-end/)
  assert.equal(Array.from(hop.summary).length, 96)
  const index = await readFile(exported.continuity.indexPath, 'utf8')
  assert.match(index, /Test +preview &lt;row&gt;/)
  assert.doesNotMatch(index, /�/)
  assert.ok(index.includes(`共 ${paths.length} 卷`) && index.includes('0001-transcript*.md'))
  assert.ok((await readFile(exported.handoffPath, 'utf8')).includes(`${paths.length} volumes`))
  const retry = await handoff.execute(args, titleExec(source))
  assert.equal(retry.status, 'reused')
  assert.equal(retry.transcriptPath, paths[0])
  assert.ok(retry.message.includes(`${paths.length} volumes`))

  // Even an orphaned later volume reserves the entire old prefix.
  const orphan = join(chainDir, '0002-transcript-002.md')
  await writeFile(orphan, 'do not overwrite')
  const next = await handoff.execute(args, titleExec({ ...source, id: exported.newSessionId }))
  assert.equal(await readFile(orphan, 'utf8'), 'do not overwrite')
  assert.match(next.transcriptPath, /0002-[a-f0-9-]+-transcript\.md$/u)

  const filtered = await makeTool({ transcriptToolOutput: false })
  const privateCopy = await filtered.execute(args, titleExec({ ...source, id: 'private' }))
  const privateText = await readFile(privateCopy.transcriptPath, 'utf8')
  assert.ok(privateText.includes('middle-evidence'))
  assert.doesNotMatch(privateText, /test-tool|```end|output-end|NOT-REASONING/)
  const disabled = await makeTool({ transcript: false })
  const without = await disabled.execute(args, titleExec({ ...source, id: 'disabled' }))
  assert.equal(without.transcriptPath, null)
  assert.doesNotMatch(await readFile(without.handoffPath, 'utf8'), /## 完整转录/)

  // Fail after at least one volume was written: no falsely complete reference,
  // no partial files left behind and no interruption to the handoff itself.
  const broken = { ...source, id: 'broken-export', snapshotEvents: () => [
    ...source.snapshotEvents(), { type: 'tool/call', data: { arguments: { invalid: 1n } } },
  ] }
  const failed = await handoff.execute(args, titleExec(broken))
  assert.equal(failed.status, 'created')
  assert.equal(failed.transcriptPath, null)
  assert.match(failed.message, /Export failed/)
  assert.match(await readFile(failed.continuity.indexPath, 'utf8'), /转录写入失败/)
  assert.ok(!(await readdir(join(legacyDirectory, 'chains', failed.continuity.id))).some(name => name.includes('transcript')))
}

// Compatibility: a DSH build that exposes only the hard requirements (tools,
// systemPrompt and sessionProjections) must still activate. Missing optional services produce warnings,
// and the tool fails with a clear message instead of crashing the Host.
{
  let compatTool
  const warnings = []
  const bare = {
    sessionProjections: ctx.sessionProjections,
    effect(setup) {
      const disposer = setup()
      cleanup.push(disposer)
      return disposer
    },
    logger: { warn: (message) => warnings.push(String(message)) },
    // A Host that moved every optional service behind a throwing lookup.
    get() {
      throw new Error('unknown service')
    },
    agentPresets: {
      async remoteExportList() {
        return { presets: [{ id: 'ptc', name: 'PTC' }] }
      },
    },
    systemPrompt: {
      section() { return () => {} },
      context() { return () => {} },
    },
    tools: {
      register(definition) {
        compatTool = definition
        return () => {}
      },
    },
  }
  await apply(bare, {})
  assert.equal(typeof compatTool?.execute, 'function')
  assert.ok(warnings.some((line) => /guard/.test(line)), `expected a guard warning, got ${JSON.stringify(warnings)}`)
  await assert.rejects(
    () => compatTool.execute(
      baseHandoff({ summary: 'bare host', nextPrompt: 'bare host' }),
      { agent: { session }, signal: new AbortController().signal, concludeTurn() {} },
    ),
    /sessionController/,
  )
}

// A native Promise registration must settle before tools or prompt consumers
// are exposed. The registry intentionally has no deprecated keyed stateOf API.
{
  let resolveRegistration
  const ready = new Promise(resolve => { resolveRegistration = resolve })
  let consumers = 0
  const delayed = {
    ...ctx,
    sessionProjections: { register: () => ready },
    effect(setup) { return setup() },
    systemPrompt: {
      section() { consumers++; return () => {} },
      context() { consumers++; return () => {} },
    },
    tools: {
      guard() { consumers++; return () => {} },
      register() { consumers++; return () => {} },
    },
    get(name) {
      if (name === 'agentPresets') return { remoteExportList: async () => ({ presets: [{ id: 'standard' }] }) }
      return undefined
    },
  }
  const activation = apply(delayed, {})
  await Promise.resolve()
  assert.equal(consumers, 0, 'consumers must wait for projection readiness')
  resolveRegistration({ stateOf: () => state, async dispose() {} })
  await activation
  assert.ok(consumers > 0)

  consumers = 0
  const failure = new Error('projection registration failed')
  await assert.rejects(apply({ ...delayed, sessionProjections: { register: async () => { throw failure } } }, {}), error => error === failure)
  assert.equal(consumers, 0, 'registration rejection must propagate before consumers are installed')
}

// Verify the 5 handoff contract requirements: complete goal, full plan,
// explicit completed/remaining, goal-first continuation (optional nextPrompt),
// and chain status + mainTaskHop across multiple hops.
{
  const contractSource = { ...session, id: 'contract-hop-1' }
  const run = (src, args) => tool.execute(args, titleExec(src))
  await assert.rejects(() => run(contractSource, { summary: 's', completed: [], remaining: [], mainTaskHop: 1 }), /non-empty goal/)
  await assert.rejects(() => run(contractSource, { goal: 'g', summary: 's', remaining: [], mainTaskHop: 1 }), /requires completed/)
  await assert.rejects(() => run(contractSource, { goal: 'g', summary: 's', completed: [], mainTaskHop: 1 }), /requires remaining/)
  await assert.rejects(() => run(contractSource, { goal: 'g', summary: 's', completed: [], remaining: [] }), /requires mainTaskHop/)
  await assert.rejects(() => run(contractSource, { goal: 'g', summary: 's', completed: [], remaining: [], mainTaskHop: 2 }), /cannot exceed current chain hop/)

  const hop1 = await run(contractSource, {
    goal: 'Complete feature X with strict scope Y and zero unrelated edits.',
    plan: '1. Audit target file. 2. Implement fix. 3. Run regression tests.',
    summary: 'Step 1 complete; ready to implement step 2.',
    completed: ['Audited target file.'],
    remaining: ['Implement fix.', 'Run regression tests.'],
    mainTaskHop: 1,
    mainTaskNote: 'Turn 1 user requirements and confirmed plan.',
  })
  const doc1 = await readFile(hop1.handoffPath, 'utf8')
  const msg1 = promptedRequest.content[0].text
  assert.match(doc1, /## 任务目标\n\nComplete feature X with strict scope Y and zero unrelated edits\./)
  assert.match(doc1, /## 完整方案\n\n1\. Audit target file\. 2\. Implement fix\. 3\. Run regression tests\./)
  assert.doesNotMatch(doc1, /## 衔接位置说明/, 'omitting optional nextPrompt leaves no empty section')
  assert.match(msg1, /Complete feature X with strict scope Y/)
  assert.match(msg1, /完整方案：\n1\. Audit target file\./)
  assert.doesNotMatch(msg1, /衔接位置说明：/)

  const hop2 = await run({ ...session, id: hop1.newSessionId }, {
    goal: 'Complete feature X with strict scope Y and zero unrelated edits.',
    summary: 'Step 2 implemented; tests still pending.',
    completed: ['Audited target file.', 'Implemented fix.'],
    remaining: ['Run regression tests.'],
    mainTaskHop: 1,
    mainTaskNote: 'Confirmed requirements still live in hop 1.',
  })
  const doc2 = await readFile(hop2.handoffPath, 'utf8')
  const msg2 = promptedRequest.content[0].text
  const index2 = await readFile(hop2.continuity.indexPath, 'utf8')
  assert.match(doc2, /链路状态: 第 0002 跳（链内已有 1 跳已完成：0001）；上一跳：第 0001 跳/)
  assert.ok(doc2.includes('主要任务要求所在链路: 第 0001 跳 — `' + hop1.handoffPath + '`'))
  assert.match(msg2, /链路状态：第 0002 跳（链内已有 1 跳已完成：0001）；上一跳：第 0001 跳/)
  assert.match(msg2, /主要任务要求所在链路：第 0001 跳/)
  assert.ok(msg2.includes(hop1.handoffPath), 'kickoff references exact doc path of earlier mainTaskHop')
  assert.match(msg2, /找到上一轮任务目标停在什么位置/)
  assert.match(index2, /主要任务要求所在链路：第 0001 跳/)
  assert.match(index2, /主要任务要求/)
}

for (const dispose of cleanup.reverse()) dispose?.()
await rm(temp, { recursive: true, force: true })
console.log('selftest: ok')

/** Isolated integration against an installed DSH; never touches its profile. */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as handoff from './index.js'

const installDir = process.env.DSH_INSTALL_DIR
if (!installDir) throw new Error('Set DSH_INSTALL_DIR to the DSH installation to test')
const fromRuntime = createRequire(resolve(installDir, 'package.json'))
const load = name => import(pathToFileURL(fromRuntime.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const { SessionDataService, ReadonlyArraySessionData } = await load('@deepseek-ai/dsh-session-data')
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
const { AgentModel, modelSelectionProjectionDefinition: modelFold } = await load('@deepseek-ai/dsh-agent')
const { evaluatePluginCompatibility, getDshRuntimeVersion } = await load('@deepseek-ai/dsh-app-boot')
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))

// Exercise the same prerelease-aware checker as installation and activation.
for (const version of [
  '0.3.0-alpha.1', '0.3.0-alpha.2', '0.3.0-beta.1', '0.3.0-rc.1',
  '0.3.0', '0.3.1-alpha.1', '0.3.1-rc.1', '0.3.1', '0.3.99-alpha.1', '0.3.99',
  '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '0.4.99-alpha.1', '0.4.99',
]) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, `accept ${version}`)
}
for (const version of ['0.2.3-alpha.3', '0.3.0-alpha.0', '0.5.0-0', '0.5.0', '1.0.0']) {
  assert.ok(evaluatePluginCompatibility(manifest, {}, version), `reject ${version}`)
}
assert.equal(evaluatePluginCompatibility(manifest), undefined, 'accept the actual running installation')

// Use the installed driver’s actual current()/select() and replay fold. The
// fixtures stand in for persistence and prompt delivery; no model calls run.
async function checkModelHandoff(ctx, tool) {
  const cwd = await mkdtemp(join(tmpdir(), 'handoff-model-'))
  const defaults = { provider: 'new-default', model: 'b', reasoningEffort: 'low' }
  const expected = { provider: 'original', model: 'a' }
  const prompts = []
  const targets = new Map()
  function makeAgent(id, events = []) {
    const header = { id, cwd, version: 1, createdAt: 0, isSeeded: false }
    const session = {
      id, header, get seq() { return events.length },
      snapshotEvents: () => events.slice(),
      readonlyView: () => new ReadonlyArraySessionData({ header, inheritedEventCount: 0, events }, ctx.get('sessionData')),
      append(type, data) { events.push({ type, data, seq: events.length, time: events.length }) },
    }
    const model = new AgentModel(() => events.reduce((state, event) => modelFold.apply(state, event), modelFold.init()), session, defaults)
    return { id, session, model }
  }
  ctx.provide('subagents', { rootOf: agent => agent, async drainDescendants() {} })
  ctx.provide('sessionController', {
    async create() {
      const sessionId = `model-target-${targets.size}`
      targets.set(sessionId, makeAgent(sessionId))
      return { sessionId }
    },
    async resolveAgent(id) { return { agent: targets.get(id) } },
    async prompt({ sessionId }) { prompts.push(targets.get(sessionId).model.current()); return { accepted: true } },
  })
  const run = agent => tool.execute({ goal: 'Verify model inheritance across handoffs.', summary: 'Model handoff', completed: [], remaining: ['Verify next hop'], mainTaskHop: 1, nextPrompt: 'Stopped after seeding model.' }, {
    agent, signal: new AbortController().signal, concludeTurn() {},
  })
  try {
    const source = makeAgent('model-source')
    source.session.append('request/header', { header: { config: { ...expected, reasoningEffort: 'medium' }, adapterDefaults: { reasoningEffort: true } } })
    const first = await run(source)
    assert.deepEqual(prompts, [expected], 'inherit the last request, not live Agent options or adapter defaults')
    const events = targets.get(first.newSessionId).session.snapshotEvents()
    assert.equal(events[0].type, 'model/selection')
    defaults.model = 'c'
    const resumed = makeAgent(first.newSessionId, events)
    assert.deepEqual(resumed.model.current(), expected, 'the selection survives replay and a new default')
    const pending = { ...expected, model: 'chosen', reasoningEffort: 'high' }
    resumed.model.select(pending)
    Object.assign(defaults, pending)
    const second = await run(resumed)
    assert.deepEqual(prompts[1], pending, 'prefer a pending user switch on the next hop')
    defaults.model = 'changed-again'
    assert.deepEqual(targets.get(second.newSessionId).model.current(), pending, 'pin even when the default happened to match')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

const ctx = new Context()
const fibers = []
const tools = new Map()
const contexts = new Map()
try {
  fibers.push(await ctx.plugin(SessionDataService))
  fibers.push(await ctx.plugin(SessionProjectionRegistry))
  ctx.provide('tools', {
    guard: () => () => {},
    register(value) { tools.set(value.name, value); return () => tools.delete(value.name) },
  })
  ctx.provide('systemPrompt', {
    section: () => () => {},
    context(value) { contexts.set(value.name, value); return () => contexts.delete(value.name) },
  })
  ctx.provide('agentPresets', { remoteExportList: async () => ({ presets: [{ id: 'standard' }] }) })
  const projections = ctx.get('sessionProjections')
  // Make any accidental return to the deprecated registry read fail immediately.
  projections.stateOf = () => { throw new Error('Deprecated registry stateOf was called') }

  const header = { id: 'isolated-projection-test', version: 1, createdAt: 0, isSeeded: false }
  const rows = [
    ['turn/start', { turn: 22 }],
    ['step/start', { turn: 22, step: 1 }],
    ['request/context', { provider: 'test', model: 'test', contextWindow: 100000 }],
    ['assistant/message', { usage: { inputTokens: 65000, outputTokens: 20 } }],
    ['tool/call', { name: 'session_handoff', callId: 'test-call', arguments: '{}' }],
    ['tool/result', { message: { toolCallId: 'test-call' }, meta: { newSessionId: 'test-target' } }],
  ]
  const data = new ReadonlyArraySessionData({
    header, inheritedEventCount: 0,
    events: rows.map(([type, payload], seq) => ({ type, data: payload, seq, time: seq })),
  }, ctx.get('sessionData'))
  const session = { header, id: header.id, readonlyView: () => data, get seq() { return data.seq } }

  // Reuse the same data across unload/reload to cover State Map generations.
  for (let generation = 0; generation < 2; generation++) {
    const plugin = await ctx.plugin({ inject: handoff.inject, apply: handoff.apply }, {})
    fibers.push(plugin)
    const snapshot = projections.getProjections(session)
    const view = snapshot.values.sessionHandoffPressure
    assert.equal(view.turn, 22)
    assert.equal(view.step, 1)
    assert.equal(view.ratio, 0.65)
    assert.equal(view.level, 'recommended')
    assert.equal(view.handoffSucceeded, true)
    assert.equal(view.newSessionId, 'test-target')
    assert.equal(snapshot.meta.sessionHandoffPressure.error, false)
    assert.equal(tools.get('session_handoff')?.name, 'session_handoff')
    const completedPressure = contexts.get('session-handoff-pressure').text({ agent: { session } })
    assert.match(completedPressure, /status="completed"/)
    assert.match(completedPressure, /do not call session_handoff again/)
    assert.doesNotMatch(completedPressure, /65%|cache_read|cumulative_tokens/)

    // Low-pressure replay keeps exact UI projection counts while emitting one invariant prompt text.
    const lowHeader = { id: `isolated-low-test-${generation}`, version: 1, createdAt: 0, isSeeded: false }
    const makeLowSession = (stepCount) => {
      const lowRows = [
        ['turn/start', { turn: 1 }],
        ['request/context', { provider: 'test', model: 'test', contextWindow: 100000 }],
      ]
      for (let s = 1; s <= stepCount; s++) {
        lowRows.push(['step/start', { turn: 1, step: s }])
        lowRows.push(['assistant/message', { usage: { inputTokens: 2000 + s * 300, cacheReadTokens: s * 200, outputTokens: 50 } }])
      }
      const lowData = new ReadonlyArraySessionData({
        header: lowHeader, inheritedEventCount: 0,
        events: lowRows.map(([type, payload], seq) => ({ type, data: payload, seq, time: seq })),
      }, ctx.get('sessionData'))
      return { header: lowHeader, id: lowHeader.id, readonlyView: () => lowData, get seq() { return lowData.seq } }
    }
    const lowStep1 = makeLowSession(1)
    const lowStep5 = makeLowSession(5)
    const lowView1 = projections.getProjections(lowStep1).values.sessionHandoffPressure
    const lowView5 = projections.getProjections(lowStep5).values.sessionHandoffPressure
    assert.equal(lowView1.step, 1)
    assert.equal(lowView5.step, 5)
    assert.equal(lowView5.level, 'low')
    assert.ok(lowView5.totalTokens > lowView1.totalTokens)
    const lowText1 = contexts.get('session-handoff-pressure').text({ agent: { session: lowStep1 } })
    const lowText5 = contexts.get('session-handoff-pressure').text({ agent: { session: lowStep5 } })
    assert.match(lowText1, /level="low"/)
    assert.equal(lowText1, lowText5, 'low-level runtime prompt remains invariant across steps')

    if (generation === 0) await checkModelHandoff(ctx, tools.get('session_handoff'))
    await plugin.dispose()
    assert.equal(projections.getProjections(session).values.sessionHandoffPressure, undefined)
    assert.equal(tools.size, 0)
    assert.equal(contexts.size, 0)
  }
  console.log(`runtime selftest: ok (DSH ${getDshRuntimeVersion()}; 20 version boundaries; model handoff, replay, pressure, completion, unload/reload)`)
} finally {
  for (const fiber of fibers.reverse()) await fiber.dispose()
}

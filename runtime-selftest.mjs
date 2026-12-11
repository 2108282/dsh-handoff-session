/** Isolated integration against an installed DSH; never touches its profile. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as handoff from './index.js'

const installDir = process.env.DSH_INSTALL_DIR
if (!installDir) throw new Error('Set DSH_INSTALL_DIR to the DSH installation to test')
const fromRuntime = createRequire(resolve(installDir, 'package.json'))
const load = name => import(pathToFileURL(fromRuntime.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const { SessionDataService, ReadonlyArraySessionData } = await load('@deepseek-ai/dsh-session-data')
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
const { evaluatePluginCompatibility, getDshRuntimeVersion } = await load('@deepseek-ai/dsh-app-boot')
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))

// Exercise the same prerelease-aware checker as installation and activation.
for (const version of [
  '0.3.0-alpha.1', '0.3.0-alpha.2', '0.3.0-beta.1', '0.3.0-rc.1',
  '0.3.0', '0.3.1-alpha.1', '0.3.1-rc.1', '0.3.1', '0.3.99-alpha.1', '0.3.99',
]) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, `accept ${version}`)
}
for (const version of ['0.2.3-alpha.3', '0.3.0-alpha.0', '0.4.0-0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '1.0.0']) {
  assert.ok(evaluatePluginCompatibility(manifest, {}, version), `reject ${version}`)
}
assert.equal(evaluatePluginCompatibility(manifest), undefined, 'accept the actual running installation')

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
    assert.match(contexts.get('session-handoff-pressure').text({ agent: { session } }), /context="65%"/)
    await plugin.dispose()
    assert.equal(projections.getProjections(session).values.sessionHandoffPressure, undefined)
    assert.equal(tools.size, 0)
    assert.equal(contexts.size, 0)
  }
  console.log(`runtime selftest: ok (DSH ${getDshRuntimeVersion()}; 17 version boundaries; replay, pressure, completion, unload/reload)`)
} finally {
  for (const fiber of fibers.reverse()) await fiber.dispose()
}

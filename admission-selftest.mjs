import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import { admissionPaths, createAdmission, readAdmission } from './admission.js'

// Only fake exact Agent objects and temporary files are used. This suite never
// creates a Session, runs a real subagent, or changes the installed profile.
const human = (id = randomUUID(), text = 'Please inspect this Session.') => ({
  id, source: { kind: 'user' }, content: [{ type: 'text', text }],
})
const notice = (id = randomUUID(), kind = 'agent-message') => ({
  id, source: { kind, agentId: 'old-child' }, content: [{ type: 'text', text: 'Old task completed.' }],
})
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const hash = text => createHash('sha256').update(text).digest('hex')

async function fixture(t, options = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'handoff-admission-test-'))
  // Verify the absolute deletion target rather than accepting an arbitrary path.
  assert.ok(resolve(temp).startsWith(`${resolve(tmpdir())}${sep}handoff-admission-test-`))
  t.after(async () => { await rm(temp, { recursive: true, force: true }) })
  const directory = join(temp, 'handoffs')
  const config = { handoffDir: directory, subagents: 'interrupt', ...options.config }
  const events = options.events ?? []
  const agent = {
    session: {
      id: 'source-session', header: { cwd: temp, ...options.header },
      snapshotEvents: () => events,
    },
  }
  const exactRoots = new Set([agent])
  const restoreAgent = () => {
    const restored = { session: agent.session }
    exactRoots.add(restored)
    return restored
  }
  let calls = 0
  const service = {
    rootOf: candidate => exactRoots.has(candidate) ? candidate : undefined,
    async drainDescendants(roots) {
      calls++
      assert.equal(roots.length, 1)
      assert.ok(exactRoots.has(roots[0]), 'the exact live root must own the barrier')
      await options.drain?.({ roots, calls, directory, agent: roots[0] })
    },
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const make = (overrides = {}, factory = createAdmission) => {
    const admission = factory(() => config, name => name === 'subagents' ? service : undefined, logger, {
      timeoutMs: options.timeoutMs ?? 1000, ...overrides,
    })
    admission.setReady(true)
    return admission
  }
  const admission = make()
  const step = (messages, turn = 1, next = async () => ({ kind: 'enter', messages, startsRequestSeries: true })) =>
    admission.preStep({ agent, messages, turn }, next)
  const closed = async (status = 'completed') => {
    const record = await admission.begin(directory, agent)
    await admission.save(directory, record, { status, phase: status === 'completed' ? 'completed' : 'stopped' })
    admission.finish(agent)
    return record
  }
  return { temp, directory, config, events, agent, restoreAgent, service, admission, make, step, closed, calls: () => calls }
}

test('preparing is durable before the exact descendant barrier; grandchildren and starting work must settle', async t => {
  const entered = deferred()
  const child = deferred()
  const grandchild = deferred()
  const starting = deferred()
  const states = { child: 'running', grandchild: 'running', starting: 'starting' }
  const f = await fixture(t, {
    drain: async ({ directory, agent }) => {
      const disk = await readAdmission(directory, agent.session.id)
      assert.equal(disk.status, 'preparing')
      assert.equal(disk.stopped, false)
      assert.equal(disk.phase, 'draining')
      entered.resolve()
      await Promise.all([
        child.promise.then(() => { states.child = 'stopped' }),
        grandchild.promise.then(() => { states.grandchild = 'stopped' }),
        starting.promise.then(() => { states.starting = 'stopped' }),
      ])
    },
  })
  let returned = false
  const pending = f.admission.begin(f.directory, f.agent).then(record => { returned = true; return record })
  await entered.promise
  assert.deepEqual(await f.step([notice(), human()], 1), { kind: 'reject' }, 'even human input cannot bypass an active handoff')
  assert.match(f.admission.guard({ agent: f.agent, name: 'bash' }), /blocked/)
  child.resolve()
  await tick()
  assert.equal(returned, false, 'a stopped direct child does not confirm its descendants')
  grandchild.resolve()
  await tick()
  assert.equal(returned, false, 'starting work is also part of the native barrier')
  starting.resolve()
  const record = await pending
  assert.deepEqual(Object.values(states), ['stopped', 'stopped', 'stopped'])
  assert.equal(record.stopped, true)
  assert.equal((await readAdmission(f.directory, f.agent.session.id)).phase, 'stopped')
  assert.equal(f.calls(), 1)
  f.admission.finish(f.agent)
})

test('timeout leaves the original native drain pending and a retry joins it exactly once', async t => {
  const barrier = deferred()
  const entered = deferred()
  const f = await fixture(t, { timeoutMs: 25, drain: async () => { entered.resolve(); await barrier.promise } })
  const first = assert.rejects(f.admission.begin(f.directory, f.agent), /not confirmed within 25ms/)
  await entered.promise
  await first
  const timedOut = await readAdmission(f.directory, f.agent.session.id)
  assert.equal(timedOut.status, 'preparing')
  assert.equal(timedOut.stopped, false)
  assert.notEqual(timedOut.stopFailed, true, 'timeout must remain joinable')
  assert.equal(f.calls(), 1)
  const retry = f.admission.begin(f.directory, f.agent)
  barrier.resolve()
  const completedStop = await retry
  assert.equal(completedStop.operationId, timedOut.operationId)
  assert.equal(completedStop.stopped, true)
  assert.equal(f.calls(), 1, 'never issue another native drain after a timeout')
  f.admission.finish(f.agent)
})

test('native drain rejection stays failed across retries and reload; an empty second drain cannot manufacture success', async t => {
  const f = await fixture(t, { drain: async () => { throw new Error('grandchild failed to stop') } })
  await assert.rejects(f.admission.begin(f.directory, f.agent), /grandchild failed to stop/)
  const failed = await readAdmission(f.directory, f.agent.session.id)
  assert.equal(failed.status, 'preparing')
  assert.equal(failed.stopped, false)
  assert.equal(failed.stopFailed, true)
  await assert.rejects(f.admission.begin(f.directory, f.agent), /failed|failure/)
  assert.equal(f.calls(), 1)
  const reloaded = f.make()
  await assert.rejects(reloaded.begin(f.directory, f.agent), /failed|failure/)
  assert.equal(f.calls(), 1, 'durable failure survives an effect reload')
  const response = await f.step([human()], 2)
  assert.equal(response.kind, 'enter', 'the parent may explain the failure on a new user input')
  assert.match(f.admission.guard({ agent: f.agent, name: 'bash' }), /blocked/)
})

test('a late native rejection after timeout becomes a durable failure before reload retry', async t => {
  const barrier = deferred()
  const f = await fixture(t, { timeoutMs: 25, drain: async () => { await barrier.promise } })
  await assert.rejects(f.admission.begin(f.directory, f.agent), /not confirmed within 25ms/)
  barrier.reject(new Error('late teardown rejection'))
  // The retained native promise persists rejection asynchronously after the
  // caller has already timed out. Wait for that observable write, not a sleep.
  const deadline = Date.now() + 1000
  let record
  do {
    await tick()
    record = await readAdmission(f.directory, f.agent.session.id)
  } while (record.stopFailed !== true && Date.now() < deadline)
  assert.equal(record.stopFailed, true)
  assert.equal(record.stopped, false)
  const reloaded = f.make()
  await assert.rejects(reloaded.begin(f.directory, f.agent), /late teardown rejection/)
  assert.equal(f.calls(), 1)
})

test('module reload joins the exact live root pending barrier and cannot hide its late rejection', async t => {
  const barrier = deferred()
  const f = await fixture(t, { timeoutMs: 25, drain: async () => { await barrier.promise } })
  await assert.rejects(f.admission.begin(f.directory, f.agent), /not confirmed within 25ms/)
  const module = await import(`./admission.js?admission-selftest=${randomUUID()}`)
  const reloaded = f.make({ timeoutMs: 1000 }, module.createAdmission)
  const joined = deferred()
  f.service.rootOf = candidate => { assert.equal(candidate, f.agent); joined.resolve(); return candidate }
  const rejection = assert.rejects(reloaded.begin(f.directory, f.agent), /late native failure/)
  await joined.promise
  barrier.reject(new Error('late native failure'))
  await rejection
  assert.equal(f.calls(), 1, 'module reload must not run an empty second native drain')
  assert.equal((await readAdmission(f.directory, f.agent.session.id)).stopped, false)
  assert.match(reloaded.guard({ agent: f.agent, name: 'bash' }), /blocked/)
})

test('an unconfirmed persisted stop attempt on a different Agent cannot retry an empty native drain', async t => {
  const barrier = deferred()
  const f = await fixture(t, { timeoutMs: 25, drain: async () => { await barrier.promise } })
  await assert.rejects(f.admission.begin(f.directory, f.agent), /not confirmed within 25ms/)
  assert.equal((await readAdmission(f.directory, f.agent.session.id)).stopAttempted, true)
  const restoredAgent = f.restoreAgent()
  await assert.rejects(f.make().begin(f.directory, restoredAgent), /barrier is unavailable|empty-drain retry/)
  assert.equal(f.calls(), 1)
  barrier.resolve()
})

for (const status of ['preparing', 'completed']) {
  test(`${status}: automatic notices, empty input, goal and schedule never authorize a turn`, async t => {
    const f = await fixture(t)
    await f.closed(status)
    const samples = [
      [], [notice()], [notice(undefined, 'subagent-settled')],
      [{ id: 'goal-1', source: { kind: 'goal' }, content: [{ type: 'text', text: 'Continue working' }] }],
      [{ id: 'schedule-1', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run scheduled task' }] }],
      [{ id: 'unknown-1', content: [{ type: 'text', text: 'No native source' }] }],
    ]
    let nextCalls = 0
    for (const [index, messages] of samples.entries()) {
      assert.deepEqual(await f.step(messages, index + 1, async () => { nextCalls++; return { kind: 'enter', messages } }), { kind: 'reject' })
    }
    assert.equal(nextCalls, 0)
    assert.match(f.admission.guard({ agent: f.agent, name: 'bash' }), /blocked/)
  })
}

test('a native human request authorizes only its current turn and strips late notices from a mixed next result', async t => {
  const f = await fixture(t)
  await f.closed()
  const user = human('human-current', 'Explain the handoff state')
  const stale = notice('stale-input')
  const later = notice('stale-next', 'subagent-settled')
  const other = { id: 'context-1', source: { kind: 'system' }, content: [{ type: 'text', text: 'Useful unchanged context' }] }
  const opaque = { request: 'preserve middleware decision context' }
  const incoming = [stale, user]
  const downstream = [stale, user, other, later]
  const result = await f.step(incoming, 7, async () => ({
    kind: 'enter', messages: downstream, startsRequestSeries: false, opaque,
  }))
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, false)
  assert.equal(result.opaque, opaque)
  assert.deepEqual(result.messages, [user, other])
  assert.deepEqual(incoming, [stale, user], 'input middleware payload must not be mutated')
  assert.deepEqual(downstream, [stale, user, other, later], 'next decision must not be mutated')
  assert.equal(f.admission.guard({ agent: f.agent, name: 'bash' }), undefined)
  assert.equal((await f.step([], 7)).kind, 'enter', 'later steps inside the same human turn retain permission')
  assert.deepEqual(await f.step([notice()], 8), { kind: 'reject' }, 'a later automatic turn cannot inherit it')
})

test('non-enter middleware decisions keep their identity and fields', async t => {
  const f = await fixture(t)
  await f.closed()
  const decision = { kind: 'reject', reason: 'another middleware declined', detail: { untouched: true } }
  assert.equal(await f.step([human()], 2, async () => decision), decision)
})

test('human authorization requires a native nonempty id and meaningful content', async t => {
  const f = await fixture(t)
  await f.closed()
  const invalid = [
    human(undefined, '  '),
    { id: 'empty-content', source: { kind: 'user' }, content: [] },
    { id: 'no-content', source: { kind: 'user' } },
  ]
  let nextCalls = 0
  const next = async () => { nextCalls++; return { kind: 'enter', messages: [] } }
  for (const [index, message] of invalid.entries()) {
    assert.deepEqual(await f.step([message], index + 1, next), { kind: 'reject' }, `invalid native input ${index}`)
  }
  // Rejected input is archived before consumption. Missing identities cannot
  // be durably archived, so these malformed messages must fail closed too.
  for (const message of [human('', 'Text without a native id'), {
    source: { kind: 'user' }, content: [{ type: 'text', text: 'No id' }],
  }]) {
    await assert.rejects(f.step([message], 50, next), /native message id/)
  }
  assert.equal(nextCalls, 0)
  assert.equal((await f.step([human()], 100)).kind, 'enter')
})

test('cutoff excludes previously committed human ids from both native event forms', async t => {
  const oldUser = human('old-user-message')
  const oldSpliced = human('old-spliced-user')
  const committedNotice = notice('committed-notice')
  const f = await fixture(t, { events: [
    { type: 'user/message', data: oldUser },
    { type: 'agent/inbox/spliced', data: { inserted: [oldSpliced, committedNotice] } },
  ] })
  const record = await f.closed()
  assert.deepEqual(new Set(record.previousUserIds), new Set([oldUser.id, oldSpliced.id]))
  for (const [index, old] of [oldUser, oldSpliced].entries()) {
    assert.deepEqual(await f.step([old, notice()], index + 1), { kind: 'reject' })
  }
  for (const old of [oldUser, oldSpliced]) {
    const path = join(admissionPaths(f.directory, f.agent.session.id).archive, `${hash(old.id)}.json`)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).message, old, 'rejecting a batch must archive its queued user evidence too')
  }
  const path = join(admissionPaths(f.directory, f.agent.session.id).archive, `${hash(committedNotice.id)}.json`)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).message, committedNotice)
  assert.equal((await f.step([human('truly-new')], 3)).kind, 'enter')
})

test('archive deduplicates native ids, preserves evidence and keeps equal-text distinct messages', async t => {
  const f = await fixture(t)
  const record = await f.closed()
  const first = notice('native-first')
  const second = notice('native-second', 'subagent-settled')
  await f.step([first, second], 1)
  const paths = admissionPaths(f.directory, f.agent.session.id)
  const firstPath = join(paths.archive, `${hash(first.id)}.json`)
  const initialBytes = await readFile(firstPath, 'utf8')
  await f.step([{ ...first, content: [{ type: 'text', text: 'Mutated duplicate' }] }, second], 2)
  const names = await readdir(paths.archive)
  assert.equal(names.length, 2)
  assert.equal(await readFile(firstPath, 'utf8'), initialBytes)
  const archived = JSON.parse(initialBytes)
  assert.deepEqual(archived.message, first)
  assert.equal(archived.operationId, record.operationId)
  assert.equal(archived.sourceSessionId, f.agent.session.id)
})

test('an effect reload reads the durable cutoff and rejoins the exact root barrier before allowing a human request', async t => {
  const f = await fixture(t)
  await f.closed()
  const reloaded = f.make()
  const step = (messages, turn) => reloaded.preStep({ agent: f.agent, messages, turn }, async () => ({ kind: 'enter', messages, startsRequestSeries: true }))
  assert.deepEqual(await step([notice()], 1), { kind: 'reject' })
  assert.match(reloaded.warning(f.agent), /durable completed handoff/)
  assert.match(reloaded.guard({ agent: f.agent, name: 'bash' }), /blocked/)
  assert.equal(f.calls(), 1)
  assert.equal((await step([human()], 2)).kind, 'enter')
  assert.equal(f.calls(), 1, 'a restored effect joins the exact root barrier without a second native drain')
  assert.equal(reloaded.guard({ agent: f.agent, name: 'bash' }), undefined)
  assert.deepEqual(await step([], 3), { kind: 'reject' })
})

test('a different live Agent with a confirmed historical stop establishes its own native barrier', async t => {
  const f = await fixture(t)
  await f.closed()
  const restoredAgent = f.restoreAgent()
  const reloaded = f.make()
  const messages = [human()]
  assert.match(reloaded.guard({ agent: restoredAgent, name: 'bash' }), /blocked/)
  const result = await reloaded.preStep({ agent: restoredAgent, messages, turn: 3 }, async () => ({ kind: 'enter', messages }))
  assert.equal(result.kind, 'enter')
  assert.equal(f.calls(), 2, 'a new exact root object needs its own native cutoff')
  assert.equal(reloaded.guard({ agent: restoredAgent, name: 'bash' }), undefined)
})

test('archive failures propagate before next and never silently consume an automatic notice', async t => {
  const f = await fixture(t)
  await f.closed()
  const paths = admissionPaths(f.directory, f.agent.session.id)
  await writeFile(paths.archive, 'not a directory')
  let nextCalled = false
  await assert.rejects(f.step([notice(), human()], 2, async () => { nextCalled = true; return { kind: 'enter', messages: [] } }), /ENOTDIR|EEXIST/)
  assert.equal(nextCalled, false)
})

test('an automatic notice without a native id cannot be discarded', async t => {
  const f = await fixture(t)
  await f.closed()
  const invalid = notice()
  delete invalid.id
  await assert.rejects(f.step([invalid], 2), /native message id/)
  assert.equal(f.calls(), 1)
})

test('archive failure in a downstream enter decision prevents successful admission', async t => {
  const f = await fixture(t)
  await f.closed()
  const invalid = notice('')
  await assert.rejects(f.step([human()], 2, async () => ({ kind: 'enter', messages: [invalid], startsRequestSeries: false })), /native message id/)
})

test('untargeted and child Sessions transparently preserve next and create no admission files', async t => {
  const f = await fixture(t)
  const decision = { kind: 'enter', messages: [notice()], startsRequestSeries: false, custom: 'unchanged' }
  for (const agent of [
    f.agent,
    { session: { id: 'child-origin', header: { cwd: f.temp, origin: 'subagent' } } },
    { session: { id: 'child-parent', header: { cwd: f.temp, parentSession: 'root' } } },
  ]) {
    assert.equal(await f.admission.preStep({ agent, messages: [], turn: 1 }, async () => decision), decision)
    assert.equal(f.admission.guard({ agent, name: 'bash' }), undefined)
  }
  assert.deepEqual(await readdir(f.temp), [])
  assert.equal(f.calls(), 0)
})

test('forceNew starts a new operation only after completion; retries preserve the current operation id', async t => {
  const f = await fixture(t)
  const first = await f.closed()
  const retry = await f.admission.begin(f.directory, f.agent, false)
  assert.equal(retry.operationId, first.operationId)
  f.admission.finish(f.agent)
  const forced = await f.admission.begin(f.directory, f.agent, true)
  assert.notEqual(forced.operationId, first.operationId)
  assert.notEqual(forced.promptRequestId, first.promptRequestId)
  assert.equal(forced.status, 'preparing')
  f.admission.finish(f.agent)
  const incompleteRetry = await f.admission.begin(f.directory, f.agent, true)
  assert.equal(incompleteRetry.operationId, forced.operationId)
  assert.equal(f.calls(), 1, 'the already confirmed live root needs no duplicate native drain')
  f.admission.finish(f.agent)
})

for (const mode of ['keep', 'off']) {
  test(`${mode} mode explicitly refuses before any tree or file mutation`, async t => {
    const f = await fixture(t, { config: { subagents: mode } })
    await assert.rejects(f.admission.begin(f.directory, f.agent), /requires subagents="interrupt"/)
    assert.equal(f.calls(), 0)
    assert.deepEqual(await readdir(f.temp), [])
  })
}

test('missing execution hooks or a nonexact root fail closed before native drain', async t => {
  const f = await fixture(t)
  f.admission.setReady(false)
  await assert.rejects(f.admission.begin(f.directory, f.agent), /hooks are unavailable/)
  assert.equal(f.calls(), 0)
  assert.deepEqual(await readdir(f.temp), [])
  f.admission.setReady(true)
  f.service.rootOf = () => ({ session: { id: f.agent.session.id } })
  await assert.rejects(f.admission.begin(f.directory, f.agent), /exact live tree root/)
  assert.equal(f.calls(), 0)
  assert.equal((await readAdmission(f.directory, f.agent.session.id)).stopped, false)
})

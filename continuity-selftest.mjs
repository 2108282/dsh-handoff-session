import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existingChainHandoff, persistContinuityHop, reserveContinuityHop, resolveContinuity, saveContinuity, withContinuityLock } from './continuity.js'

const temp = await mkdtemp(join(tmpdir(), 'handoff-continuity-test-'))
const cwd = join(temp, 'workspace')
const resolveChain = (directory, sessionId, requested) => resolveContinuity(directory, sessionId, requested, cwd, 'Continue the current task')
let cases = 0
async function fixture() {
  const directory = join(temp, `case-${++cases}`)
  await mkdir(directory, { recursive: true })
  return directory
}
async function legacy(directory, source, target, options = {}) {
  const path = join(directory, `handoff-${randomUUID()}.md`)
  const body = options.en
    ? `# Session Handoff\n\n- Created: 2026-12-01T00:00:00.000Z\n- From session: \`${source}\`\n- Working directory: \`${options.cwd ?? cwd}\`\n\n## Current state\n${options.summary ?? 'Legacy work'}\n\n## Continuation prompt\n\`\`\`text\nContinue\n\`\`\`\n\n- New session: \`${target}\`\n`
    : `# 会话交接文档\n\n- 创建时间: 2026-12-01T00:00:00.000Z\n- 来源会话: \`${source}\`\n- 工作目录: \`${options.cwd ?? cwd}\`\n\n## 当前状态\n${options.summary ?? '旧任务'}\n\n## 继续指令\n\`\`\`text\n继续\n\`\`\`\n\n- 新会话: \`${target}\`\n`
  await writeFile(path, body)
  if (options.transcript !== false) await writeFile(path.replace(/\.md$/u, '.transcript.md'), `original transcript: ${source}`)
  return { path, body }
}
async function append(continuity, source, target, path = join(continuity.chainDirectory, 'record.md')) {
  const sequence = Math.max(0, ...continuity.chain.hops.map(hop => hop.sequence)) + 1
  continuity.chain = await persistContinuityHop(continuity, {
    sequence, parentHop: continuity.parentHop, sourceSessionId: source, targetSessionId: target,
    createdAt: new Date().toISOString(), handoffPath: path, transcriptPath: null,
  })
}
function sessionLink(directory, id) {
  return join(directory, 'chains', 'sessions', `${createHash('sha256').update(id).digest('hex')}.json`)
}

try {
  // Every first handoff is indexed, without a model-supplied task declaration.
  const firstDir = await fixture()
  const first = await resolveChain(firstDir, 'A')
  assert.equal(first.chain.title, 'Continue the current task')
  assert.equal(first.parentHop, null)
  await append(first, 'A', 'B')
  const next = await resolveChain(firstDir, 'B')
  assert.equal(next.chain.id, first.chain.id)
  assert.equal(next.parentHop, 1)
  await append(next, 'B', 'C')
  const resumed = await resolveChain(firstDir, 'B')
  assert.equal(existingChainHandoff(resumed, 'B').newSessionId, 'C')
  assert.equal(resumed.chain.hops.length, 2)

  // Upgrade an existing indexed chain using only its current-state heading.
  const indexedDir = await fixture()
  const indexed = await resolveChain(indexedDir, 'old')
  const indexedDoc = join(indexed.chainDirectory, '0001-handoff.md')
  await append(indexed, 'old', 'new', indexedDoc)
  const originalDoc = '# Session Handoff\r\n\r\n## Current state\r\n\r\nShipped v1\r\nwith tests.\r\n\r\n## Remaining\r\nNot a summary.\r\n'
  await writeFile(indexedDoc, originalDoc)
  const upgraded = await resolveChain(indexedDir, 'new')
  assert.equal(upgraded.chain.hops[0].summary, 'Shipped v1 with tests.')
  await saveContinuity(upgraded)
  assert.equal(await readFile(indexedDoc, 'utf8'), originalDoc)
  assert.match(await readFile(upgraded.indexPath, 'utf8'), /Shipped v1 with tests\./)
  assert.doesNotMatch(await readFile(upgraded.indexPath, 'utf8'), /Not a summary/)

  // A -> B was ordinary; handing B over now automatically recovers both files.
  const backfillDir = await fixture()
  const old = await legacy(backfillDir, 'A', 'B')
  const before = await readFile(old.path.replace(/\.md$/u, '.transcript.md'))
  const backfilled = await resolveChain(backfillDir, 'B')
  assert.deepEqual(backfilled.chain.hops.map(hop => [hop.sourceSessionId, hop.targetSessionId]), [['A', 'B']])
  assert.equal(backfilled.parentHop, 1)
  await append(backfilled, 'B', 'C')
  assert.equal((await resolveChain(backfillDir, 'C')).chain.hops.length, 2)
  assert.equal(await readFile(old.path, 'utf8'), old.body)
  assert.deepEqual(await readFile(old.path.replace(/\.md$/u, '.transcript.md')), before)
  assert.match(await readFile(backfilled.indexPath, 'utf8'), /补入的旧交接/)

  // Multiple predecessors, languages, and a missing sidecar remain navigable.
  const deepDir = await fixture()
  const oldest = await legacy(deepDir, 'A', 'B', { en: true, transcript: false })
  await legacy(deepDir, 'B', 'C')
  const deep = await resolveChain(deepDir, 'C')
  assert.deepEqual(deep.chain.hops.map(hop => hop.sourceSessionId), ['A', 'B'])
  assert.equal(deep.chain.hops[0].transcriptPath, null)
  assert.equal(deep.chain.hops[0].handoffPath, oldest.path)
  assert.deepEqual(deep.chain.hops.map(hop => hop.summary), ['Legacy work', '旧任务'])

  // An old completed outgoing call is imported for reuse, not duplicated.
  const retryDir = await fixture()
  const outgoing = await legacy(retryDir, 'A', 'B')
  const retry = await resolveChain(retryDir, 'A')
  await saveContinuity(retry)
  assert.equal(existingChainHandoff(retry, 'A').path, outgoing.path)
  assert.equal(existingChainHandoff(await resolveChain(retryDir, 'A'), 'A').newSessionId, 'B')

  // Upgrade a 0.9.5 chain that began at B: prepend A -> B, preserve originals,
  // renumber only derived metadata, and rebuild the Session-id associations.
  const upgradeDir = await fixture()
  const early = await legacy(upgradeDir, 'A', 'B')
  const late = await resolveChain(upgradeDir, 'B')
  late.chain.hops = []
  delete late.chain.legacyHistoryChecked
  late.parentHop = null
  const chainDoc = join(late.chainDirectory, '0001-handoff.md')
  await append(late, 'B', 'C', chainDoc)
  await writeFile(chainDoc, 'immutable original sequence 0001')
  const upgrade = await resolveChain(upgradeDir, 'C')
  assert.deepEqual(upgrade.chain.hops.map(hop => [hop.sequence, hop.parentHop]), [[1, null], [2, 1]])
  assert.equal(upgrade.chain.hops[1].originalSequence, 1)
  assert.equal(upgrade.parentHop, 2)
  await saveContinuity(upgrade)
  assert.equal(await readFile(chainDoc, 'utf8'), 'immutable original sequence 0001')
  assert.equal(await readFile(early.path, 'utf8'), early.body)
  assert.match(await readFile(upgrade.indexPath, 'utf8'), /历史文档正文和文件名保留原编号/)
  assert.equal((await resolveChain(upgradeDir, 'C')).parentHop, 2)
  assert.equal(existingChainHandoff(await resolveChain(upgradeDir, 'A'), 'A').newSessionId, 'B')

  // Returning to A when only B and C have links joins their existing late chain.
  const returnDir = await fixture()
  const returnOld = await legacy(returnDir, 'A', 'B')
  const returnChain = await resolveChain(returnDir, 'B')
  returnChain.chain.hops = []
  delete returnChain.chain.legacyHistoryChecked
  returnChain.parentHop = null
  await append(returnChain, 'B', 'C')
  const returnToA = await resolveChain(returnDir, 'A')
  assert.equal(returnToA.chain.id, returnChain.chain.id)
  assert.equal(existingChainHandoff(returnToA, 'A').path, returnOld.path)
  await saveContinuity(returnToA)
  assert.equal((await resolveChain(returnDir, 'B')).chain.id, returnChain.chain.id)

  // Similar text and cross-workspace records are not predecessor relationships.
  const noiseDir = await fixture()
  await legacy(noiseDir, 'unrelated', 'elsewhere', { summary: '- 来源会话: `A`\n- 新会话: `B`' })
  await legacy(noiseDir, 'A', 'B', { cwd: join(temp, 'other-workspace') })
  await writeFile(join(noiseDir, 'handoff-noise.transcript.md'), old.body)
  assert.equal((await resolveChain(noiseDir, 'B')).chain.hops.length, 0)

  // Never pick one of two predecessors using filename or timestamps.
  const ambiguousDir = await fixture()
  await legacy(ambiguousDir, 'A', 'B')
  await legacy(ambiguousDir, 'X', 'B')
  const ambiguous = await resolveChain(ambiguousDir, 'B')
  assert.equal(ambiguous.chain.hops.length, 0)
  assert.match(ambiguous.chain.historyWarnings.join('\n'), /Ambiguous/)
  await append(ambiguous, 'B', 'C')
  assert.match(await readFile(ambiguous.indexPath, 'utf8'), /历史回溯提示/)

  const cycleDir = await fixture()
  await legacy(cycleDir, 'A', 'B')
  await legacy(cycleDir, 'B', 'A')
  await assert.rejects(() => resolveChain(cycleDir, 'B'), /cyclic legacy history/)

  // Never overwrite an association with another chain's id.
  const conflictDir = await fixture()
  const owner = await resolveChain(conflictDir, 'A')
  await append(owner, 'A', 'X')
  await legacy(conflictDir, 'A', 'B')
  const stopped = await resolveChain(conflictDir, 'B')
  assert.equal(stopped.chain.hops.length, 0)
  assert.match(stopped.chain.historyWarnings.join('\n'), /another chain/)
  assert.equal(JSON.parse(await readFile(sessionLink(conflictDir, 'A'), 'utf8')).chainId, owner.chain.id)
  stopped.chain.hops.push({ ...owner.chain.hops[0], sequence: 1 })
  await assert.rejects(() => saveContinuity(stopped), /refuses to reassign/)

  await assert.rejects(() => resolveChain(firstDir, 'A', { title: '' }), /1–160/)
  await assert.rejects(() => resolveChain(firstDir, 'A', { title: 'x'.repeat(161) }), /1–160/)

  // An incomplete search must not conceal a completed outgoing handoff and
  // silently allow another create, whether caused by limits or unreadable data.
  const limitedDir = await fixture()
  const limitedOutgoing = await legacy(limitedDir, 'A', 'B')
  for (let batch = 0; batch < 2000; batch += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, offset) => writeFile(join(limitedDir, `handoff-noise-${batch + offset}.md`), '')))
  }
  await assert.rejects(() => resolveChain(limitedDir, 'A'), /history search was incomplete/)
  const overrideLimit = await resolveContinuity(limitedDir, 'A', undefined, cwd, 'Forced replacement', true)
  assert.match(overrideLimit.chain.historyWarnings.join('\n'), /2000/)
  assert.equal(await readFile(limitedOutgoing.path, 'utf8'), limitedOutgoing.body)

  const unreadableDir = await fixture()
  await legacy(unreadableDir, 'A', 'B')
  await writeFile(join(unreadableDir, 'handoff-oversized.md'), 'x'.repeat(2_000_001))
  await assert.rejects(() => resolveChain(unreadableDir, 'A'), /history search was incomplete/)

  // Persisted intent plus the document footer recovers a successful create even
  // when the final chain save failed. Without a footer an uncertain retry stops.
  const pendingDir = await fixture()
  const pending = await resolveChain(pendingDir, 'A')
  const pendingDoc = join(pending.chainDirectory, '0001-handoff.md')
  await mkdir(pending.chainDirectory, { recursive: true })
  await writeFile(pendingDoc, '# 会话交接文档\n')
  await reserveContinuityHop(pending, {
    sequence: 1, parentHop: null, sourceSessionId: 'A',
    handoffPath: pendingDoc, transcriptPath: 'a.md', transcriptPaths: ['a.md', 'a-002.md'],
    summary: 'Resume after interruption', createdAt: new Date().toISOString(),
  })
  await assert.rejects(() => resolveChain(pendingDir, 'A'), /refusing to create a duplicate/)
  await writeFile(pendingDoc, '# 会话交接文档\n\n- 新会话: `B`\n')
  const restored = await resolveChain(pendingDir, 'A')
  assert.equal(restored.recovered, true)
  assert.match(await readFile(restored.indexPath, 'utf8'), /Resume after interruption.*共 2 卷/)
  assert.equal(existingChainHandoff(restored, 'A').newSessionId, 'B')
  assert.equal((await resolveChain(pendingDir, 'B')).chain.id, pending.chain.id)

  const unknownDir = await fixture()
  const unknown = await resolveChain(unknownDir, 'A')
  const unknownDoc = join(unknown.chainDirectory, '0001-handoff.md')
  await mkdir(unknown.chainDirectory, { recursive: true })
  await writeFile(unknownDoc, '# incomplete intent\n')
  await reserveContinuityHop(unknown, { sequence: 1, parentHop: null, sourceSessionId: 'A', handoffPath: unknownDoc, transcriptPath: null })
  const forcedUnknown = await resolveContinuity(unknownDir, 'A', undefined, cwd, 'Replacement', true)
  assert.equal(forcedUnknown.parentHop, null)
  await append(forcedUnknown, 'A', 'replacement')
  assert.equal((await resolveChain(unknownDir, 'replacement')).chain.hops.length, 1)

  // A failed operation does not poison the directory queue; other directories
  // can run independently while a related handoff is held at a checkpoint.
  const events = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const held = withContinuityLock(firstDir, async () => { events.push('first'); await gate; throw new Error('test failure') })
  const rejected = assert.rejects(held, /test failure/)
  const queued = withContinuityLock(firstDir, async () => { events.push('second') })
  await withContinuityLock(backfillDir, async () => { events.push('independent') })
  assert.deepEqual(events, ['first', 'independent'])
  release()
  await rejected
  await queued
  assert.deepEqual(events, ['first', 'independent', 'second'])
  console.log(`continuity selftest: ok (${cases} isolated history fixtures)`)
} finally {
  const resolvedTemp = await realpath(temp)
  assert.ok(resolvedTemp.startsWith(`${await realpath(tmpdir())}/handoff-continuity-test-`))
  await rm(resolvedTemp, { recursive: true, force: true })
}

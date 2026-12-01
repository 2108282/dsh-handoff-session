import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const digest = value => createHash('sha256').update(value).digest('hex')
const automatic = message => ['agent-message', 'subagent-settled'].includes(message?.source?.kind)
// An exact live root outlives a plugin reload. Keep its teardown barrier by
// object identity across module instances; WeakMap entries disappear with roots.
const BARRIERS = Symbol.for('dsh-handoff-session.stop-barriers.v1')
const sharedDrains = globalThis[BARRIERS] ??= new WeakMap()

export function admissionPaths(directory, sourceSessionId) {
  const base = join(directory, 'admissions', digest(sourceSessionId))
  return { state: join(base, 'state.json'), archive: join(base, 'messages'), base }
}

async function atomic(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, path)
  } catch (error) {
    try { await unlink(temporary) } catch {}
    throw error
  }
}

function validate(state, id) {
  if (state?.version !== 1 || state.sourceSessionId !== id || typeof state.operationId !== 'string'
    || !['preparing', 'completed'].includes(state.status)) throw new Error(`Invalid handoff admission state for ${id}`)
  return state
}

export async function readAdmission(directory, id) {
  try { return validate(JSON.parse(await readFile(admissionPaths(directory, id).state, 'utf8')), id) }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
}

/** Effect-owned execution gate. Files are authoritative across reload/restart. */
export function createAdmission(getConfig, getService, logger, { timeoutMs = 30000 } = {}) {
  const turns = new WeakMap()
  const drains = sharedDrains
  const confirmed = new WeakSet()
  const active = new Set()
  let ready = false
  const directoryOf = session => {
    const configured = getConfig().handoffDir
    return isAbsolute(configured) ? configured : join(session.header.cwd ?? process.cwd(), configured)
  }
  const readSync = agent => {
    try { return validate(JSON.parse(readFileSync(admissionPaths(directoryOf(agent.session), agent.session.id).state, 'utf8')), agent.session.id) }
    catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
  }
  const save = async (directory, record, patch = {}) => {
    Object.assign(record, patch, { updatedAt: new Date().toISOString() })
    await mkdir(admissionPaths(directory, record.sourceSessionId).base, { recursive: true })
    await atomic(admissionPaths(directory, record.sourceSessionId).state, record)
    return record
  }
  const archive = async (directory, record, messages, all = false) => {
    for (const message of all ? messages : messages.filter(automatic)) {
      if (typeof message.id !== 'string' || message.id === '') throw new Error('A late subagent message has no native message id; refusing to discard it')
      const path = join(admissionPaths(directory, record.sourceSessionId).archive, `${digest(message.id)}.json`)
      try {
        const previous = JSON.parse(await readFile(path, 'utf8'))
        if (previous.message?.id !== message.id) throw new Error('Late-message archive identity mismatch')
        continue
      } catch (error) { if (error?.code !== 'ENOENT') throw error }
      await mkdir(admissionPaths(directory, record.sourceSessionId).archive, { recursive: true })
      await atomic(path, { version: 1, operationId: record.operationId, sourceSessionId: record.sourceSessionId, archivedAt: new Date().toISOString(), message })
    }
  }
  const drain = async (agent, directory, record) => {
    if (record.stopFailed === true) throw new Error(`A previous native tree teardown failed: ${record.error}. This failure cannot be cleared by draining an empty catalog. No successor will be started from this source. Inspect and stop the failed work, then continue in a new Session; this old parent still accepts user questions.`)
    const service = getService('subagents')
    if (typeof service?.drainDescendants !== 'function' || typeof service?.rootOf !== 'function'
      || service.rootOf(agent) !== agent) throw new Error('Safe handoff requires subagents.drainDescendants and the exact live tree root; no successor was started')
    let pending = drains.get(agent)
    if (!pending) {
      if (record.stopAttempted === true && record.stopped !== true) {
        throw new Error('The previous stop barrier is unavailable after a runtime/root change and its outcome is unconfirmed. Refusing an empty-drain retry. Inspect and stop the old work, then continue manually in a new Session.')
      }
      await save(directory, record, { stopAttempted: true })
      pending = Promise.resolve().then(() => service.drainDescendants([agent]))
      drains.set(agent, pending)
      // Both pending and rejected barriers are retained: native cleanup removes
      // failed residents, so a second empty drain is not proof of safe teardown.
      void pending.catch(async error => {
        try {
          const current = await readAdmission(directory, record.sourceSessionId)
          if (current?.operationId === record.operationId) await save(directory, current, { stopped: false, stopFailed: true, error: String(error) })
        } catch (failure) { logger?.warn?.(`Could not persist failed handoff teardown: ${String(failure)}`) }
      })
    }
    let timer
    let timedOut = false
    try {
      await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(new Error(`Subagent tree stop was not confirmed within ${timeoutMs}ms`)) }, timeoutMs)
      })])
      confirmed.add(agent)
      await save(directory, record, { stopped: true, phase: 'stopped', error: null })
    } catch (error) {
      await save(directory, record, { stopped: false, stopFailed: !timedOut, error: String(error) })
      throw new Error(`${String(error)}. No successor was started by this attempt. The old tree admission stays closed. ${timedOut ? 'Send a user request here to retry session_handoff and join the same stop barrier.' : 'Inspect and stop the failed work, then continue in a new Session; this failure cannot be reset by retrying an empty drain.'} Its cutoff cannot be undone on this live root.`)
    } finally { clearTimeout(timer) }
  }
  return {
    setReady(value) { ready = value },
    paths: admissionPaths,
    read: readAdmission,
    save,
    async begin(directory, agent, forceNew) {
      if (!ready) throw new Error('Safe handoff execution hooks are unavailable; no successor was started')
      if (getConfig().subagents !== 'interrupt') throw new Error('Safe handoff requires subagents="interrupt". The legacy keep/off modes do not confirm a stopped tree; change this setting before retrying. No subagents were stopped and no successor was created.')
      let record = await readAdmission(directory, agent.session.id)
      if (record?.stopFailed === true) throw new Error(`A previous native tree teardown failed: ${record.error}. Inspect and stop the old work, then continue manually in a new Session; forceNew cannot clear a failed stop.`)
      if (!record || (forceNew && record.status === 'completed')) {
        const events = agent.session.snapshotEvents?.() ?? []
        const previousInputs = events.flatMap(event => event.type === 'agent/inbox/spliced' ? (event.data?.inserted ?? []) : event.type === 'user/message' ? [event.data] : [])
        record = { version: 1, operationId: randomUUID(), sourceSessionId: agent.session.id, status: 'preparing', phase: 'draining', stopped: record?.stopped === true, stopAttempted: record?.stopAttempted === true, createdAt: new Date().toISOString(), promptRequestId: randomUUID(), previousUserIds: previousInputs.filter(message => message.source?.kind === 'user').map(message => message.id).filter(Boolean) }
      }
      // Before touching the tree, make late notices inadmissible after a reload.
      active.add(agent)
      turns.delete(agent)
      try {
        await save(directory, record)
        await drain(agent, directory, record)
        // Already committed inbox evidence is archived too, including notices
        // spliced while the root was in its handoff tool rather than pre-step.
        const events = agent.session.snapshotEvents?.() ?? []
        const messages = events.flatMap(event => event.type === 'agent/inbox/spliced' ? (event.data?.inserted ?? []) : event.type === 'user/message' ? [event.data] : [])
        await archive(directory, record, messages)
        return record
      } catch (error) { active.delete(agent); throw error }
    },
    finish(agent) { active.delete(agent) },
    async preStep(payload, next) {
      const { agent, messages, turn } = payload
      if (!agent?.session) return next()
      const directory = directoryOf(agent.session)
      const record = await readAdmission(directory, agent.session.id)
      if (!record) return next()
      await archive(directory, record, messages)
      // Only a new native user input authorizes this turn. A notice can never
      // inherit a previous turn's permission; replayed model context is no input.
      if (messages.some(message => message?.source?.kind === 'user'
        && typeof message.id === 'string' && message.id !== '' && !(record.previousUserIds ?? []).includes(message.id)
        && message.content?.some(block => block.type !== 'text' || block.text?.trim()))) turns.set(agent, turn)
      if (active.has(agent) || turns.get(agent) !== turn) {
        await archive(directory, record, messages, true)
        return { kind: 'reject' }
      }
      // A reloaded plugin / newly restored root must establish its own native
      // barrier. A historical stopped flag cannot close a new root lifecycle.
      if (record.stopped === true && !confirmed.has(agent)) await drain(agent, directory, record)
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      await archive(directory, record, decision.messages)
      return { ...decision, messages: decision.messages.filter(message => !automatic(message)) }
    },
    guard(execution) {
      const agent = execution.agent
      if (!agent?.session) return undefined
      let record
      try { record = readSync(agent) } catch (error) { return `Handoff admission cannot be verified: ${String(error)}` }
      if (!record || execution.name === 'session_handoff') return undefined
      if (active.has(agent) || record.stopped !== true || !confirmed.has(agent) || turns.get(agent) === undefined) {
        return `This Session is handing off (${record.phase}); tools are blocked until the old tree is confirmed stopped and a new user request is admitted. ${record.stopFailed ? 'Native tree stop failed; inspect and stop the old work, then continue manually in a new Session.' : 'Retry session_handoff on a user request only while the original stop barrier remains available.'} The exact old tree cannot be reopened; use the fresh Session for new subagents.`
      }
      return undefined
    },
    warning(agent) {
      if (!agent?.session) return ''
      const record = readSync(agent)
      if (!record) return ''
      return `<handoff-admission>\nThis Session has a durable ${record.status} handoff (${record.phase}); target: ${record.targetSessionId ?? 'not yet confirmed'}. Late subagent notices are archived at ${admissionPaths(directoryOf(agent.session), agent.session.id).archive} and do not authorize work. Only answer the newest user request; do not automatically resume the old task. ${record.stopped ? 'The old subagent tree is stopped and permanently closed for this live root. Use the fresh Session for new subagents.' : record.stopFailed ? 'Native stop failed. Inspect and stop the old work, then continue manually in a new Session; retry cannot clear this failure.' : 'Tree stop is unconfirmed. Only session_handoff retries joining the original live stop barrier are allowed; do not start other tool work.'}\n</handoff-admission>`
    },
  }
}

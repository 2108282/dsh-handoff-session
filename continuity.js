import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const MAX_TITLE = 160
const MAX_SUMMARY = 96
const queues = new Map()

/** A bounded, single-line search hint, never a replacement for the handoff. */
export function hopSummary(value) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  const preview = Array.from(text.slice(0, 2 * (MAX_SUMMARY + 1)))
  return preview.length > MAX_SUMMARY ? `${preview.slice(0, MAX_SUMMARY - 1).join('')}…` : text
}

function documentSummary(text) {
  const heading = /^## (?:当前状态|Current state)[ \t]*$/mu.exec(text)
  if (!heading) return ''
  const section = text.slice(heading.index + heading[0].length).split(/^## |^- (?:新会话|New session): /mu, 1)[0]
  return hopSummary(section)
}

// Older manifests lack summaries. Read only generated documents in this chain
// (or its legacy root), once. Never open transcripts or follow arbitrary paths.
async function backfillSummaries(continuity, directory) {
  for (const hop of continuity.chain.hops) {
    if (hop.summary !== undefined || typeof hop.handoffPath !== 'string') continue
    const root = hop.imported ? directory : continuity.chainDirectory
    const pattern = hop.imported ? /^handoff-.+\.md$/u : /^\d{4,}(?:-[a-f0-9-]+)?-handoff\.md$/u
    if (resolve(dirname(hop.handoffPath)) !== resolve(root) || !pattern.test(basename(hop.handoffPath)) || hop.handoffPath.endsWith('.transcript.md')) continue
    try {
      const info = await lstat(hop.handoffPath)
      if (info.isFile() && info.size <= 2_000_000) {
        hop.summary = documentSummary(await readFile(hop.handoffPath, 'utf8'))
      }
    } catch {
      // A missing optional preview must not prevent recovery of a valid receipt.
    }
  }
}

const plain = value => String(value ?? '').replace(/[\r\n\t|]+/gu, ' ').replace(/`/gu, '\\`')
const indexText = value => plain(value).replace(/[<>]/gu, c => c === '<' ? '&lt;' : '&gt;')

/** Keep the first path compatible; expose all volumes without a long path list. */
export function transcriptReference(hop, language = 'zh') {
  const en = language === 'en'
  if (hop.transcriptFailed) return en ? 'Export failed; no complete transcript.' : '转录写入失败，无完整副本'
  if (!hop.transcriptPath) return en ? 'Unavailable' : '（未生成或不可用）'
  const first = `\`${plain(hop.transcriptPath)}\``
  const count = hop.transcriptPaths?.length ?? 1
  if (count <= 1) return first
  const glob = plain(basename(hop.transcriptPath).replace(/\.md$/u, '*.md'))
  return en ? `${first} (${count} volumes: \`${glob}\`)` : `${first}（共 ${count} 卷：\`${glob}\`）`
}

// Serialize related handoffs in one directory, including across source Sessions.
export async function withContinuityLock(directory, action) {
  const key = resolve(directory)
  const previous = queues.get(key) ?? Promise.resolve()
  const operation = previous.catch(() => {}).then(action)
  queues.set(key, operation)
  try {
    return await operation
  } finally {
    if (queues.get(key) === operation) queues.delete(key)
  }
}

function linkPath(directory, sessionId) {
  return join(directory, 'sessions', `${createHash('sha256').update(sessionId).digest('hex')}.json`)
}

async function readLink(directory, sessionId) {
  let link
  try {
    link = JSON.parse(await readFile(linkPath(directory, sessionId), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new Error(`session_handoff could not read the chain link for ${sessionId}: ${String(error)}`)
  }
  if (link?.version !== 1 || !/^[0-9a-f-]{36}$/u.test(link.chainId)
    || !Number.isSafeInteger(link.hop) || link.hop < 1) {
    throw new Error(`session_handoff found an invalid chain link for ${sessionId}`)
  }
  return link
}

async function writeAtomic(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, path)
  } catch (error) {
    try { await unlink(temporary) } catch {}
    throw error
  }
}

/** Read generated top-level metadata; summaries and fenced prompts are not ids. */
async function legacyHandoffs(directory, cwd, warnings) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw new Error(`session_handoff could not inspect legacy handoffs: ${String(error)}`)
  }
  const names = entries.filter(entry => entry.isFile() && /^handoff-.+\.md$/u.test(entry.name) && !entry.name.endsWith('.transcript.md'))
  // An incomplete search cannot prove that a Session has a unique predecessor.
  if (names.length > 2000) {
    warnings.push('Legacy history search exceeds 2000 documents; no legacy records were imported.')
    return []
  }
  const records = []
  for (const entry of names) {
    const path = join(directory, entry.name)
    try {
      if ((await stat(path)).size > 2_000_000) throw new Error('document exceeds 2 MB')
      const text = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n')
      const header = text.split(/^## /mu)[0]
      const labels = header.startsWith('# 会话交接文档\n')
        ? { source: '来源会话', cwd: '工作目录', created: '创建时间', target: '新会话' }
        : header.startsWith('# Session Handoff\n')
          ? { source: 'From session', cwd: 'Working directory', created: 'Created', target: 'New session' }
          : undefined
      if (labels === undefined) continue
      const value = label => header.match(new RegExp(`^- ${label}: (.+)$`, 'mu'))?.[1]
      const unquote = input => input?.match(/^`([^`\n]+)`$/u)?.[1]
      const recordedCwd = unquote(value(labels.cwd))
      if (!recordedCwd || resolve(recordedCwd) !== resolve(cwd)) continue
      const sourceSessionId = unquote(value(labels.source))
      // The target footer must be the final line, outside the continuation fence.
      const footer = text.trimEnd().split('\n').at(-1)
      const targetSessionId = unquote(footer?.startsWith(`- ${labels.target}: `) ? footer.slice(`- ${labels.target}: `.length) : undefined)
      const createdAt = value(labels.created)
      if (!sourceSessionId || !targetSessionId || !Number.isFinite(Date.parse(createdAt))) continue
      const sidecar = path.replace(/\.md$/u, '.transcript.md')
      let transcriptPath = null
      try {
        const info = await stat(sidecar)
        if (info.isFile() && info.size > 0) transcriptPath = sidecar
      } catch (error) {
        if (error?.code !== 'ENOENT') warnings.push(`Legacy transcript unavailable at ${sidecar}: ${String(error)}`)
      }
      records.push({ sourceSessionId, targetSessionId, createdAt, handoffPath: path, transcriptPath, imported: true, summary: documentSummary(text) })
    } catch (error) {
      warnings.push(`Legacy history search could not read ${path}: ${String(error)}; no legacy records were imported.`)
      return []
    }
  }
  return records
}

async function ancestorsOf(records, target, chainsDirectory, chainId, occupied, warnings) {
  const newestFirst = []
  const seen = new Set(occupied)
  seen.add(target)
  while (true) {
    const candidates = records.filter(record => record.targetSessionId === target)
    if (candidates.length === 0) break
    if (candidates.length !== 1) {
      warnings.push(`Ambiguous legacy predecessors for Session ${target}; recovery stopped at this boundary.`)
      break
    }
    const record = candidates[0]
    if (seen.has(record.sourceSessionId)) {
      warnings.push(`Cycle in legacy history at Session ${record.sourceSessionId}; recovery stopped at this boundary.`)
      break
    }
    const link = await readLink(chainsDirectory, record.sourceSessionId)
    if (link !== undefined && link.chainId !== chainId) {
      warnings.push(`Legacy predecessor ${record.sourceSessionId} already belongs to another chain; it was not reassigned.`)
      break
    }
    newestFirst.push(record)
    seen.add(record.sourceSessionId)
    target = record.sourceSessionId
  }
  return newestFirst.reverse()
}

function numbered(records) {
  return records.map((record, index) => ({ ...record, sequence: index + 1, parentHop: index === 0 ? null : index }))
}

/** Automatic for all handoffs; explicit multiSessionTask only names a new chain. */
export async function resolveContinuity(directory, sessionId, requested, cwd, fallbackTitle, forceNew = false, knownReceipt) {
  const title = typeof requested?.title === 'string' ? requested.title.trim() : ''
  if (requested !== undefined && (title === '' || title.length > MAX_TITLE)) {
    throw new Error('session_handoff multiSessionTask requires a title of 1–160 characters')
  }
  const chainsDirectory = join(directory, 'chains')
  const link = await readLink(chainsDirectory, sessionId)
  const chainId = link?.chainId ?? randomUUID()
  const chainDirectory = join(chainsDirectory, chainId)
  let chain
  if (link !== undefined) {
    chain = JSON.parse(await readFile(join(chainDirectory, 'chain.json'), 'utf8'))
    if (chain?.version !== 1 || chain.id !== chainId || !Array.isArray(chain.hops)
      || !(chain.hops.some(hop => hop.sequence === link.hop)
        || (chain.pendingHandoff?.sourceSessionId === sessionId && chain.pendingHandoff.sequence === link.hop))) {
      throw new Error(`session_handoff found an invalid chain manifest for ${chainId}`)
    }
  } else {
    const now = new Date().toISOString()
    chain = {
      version: 1, id: chainId,
      title: title || String(fallbackTitle ?? '').replace(/\s+/gu, ' ').trim().slice(0, MAX_TITLE).replace(/[\uD800-\uDBFF]$/u, '') || 'Session handoff',
      createdAt: now, updatedAt: now, hops: [],
    }
  }
  const continuity = { chain, chainDirectory, chainsDirectory, indexPath: join(chainDirectory, 'index.md'), parentHop: link?.hop ?? null }
  if (chain.pendingHandoff !== undefined) {
    const pending = chain.pendingHandoff
    if (pending.sourceSessionId !== sessionId) throw new Error(`session_handoff chain ${chainId} has an unfinished handoff from ${pending.sourceSessionId}; recover that operation first`)
    const document = await readFile(pending.handoffPath, 'utf8')
    const footerTarget = document.trimEnd().split(/\r?\n/u).at(-1)?.match(/^- (?:新会话|New session): `([^`\n]+)`$/u)?.[1]
    const knownTarget = knownReceipt?.handoffPath === pending.handoffPath ? knownReceipt.targetSessionId : undefined
    if (footerTarget && knownTarget && footerTarget !== knownTarget) throw new Error('Conflicting durable handoff create receipts; refusing to guess the successor')
    const target = footerTarget ?? knownTarget
    if (!target && !forceNew) throw new Error(`session_handoff cannot confirm whether the previous create operation for ${sessionId} completed. The durable handoff intent is at ${pending.handoffPath}; refusing to create a duplicate Session. Inspect it before explicitly using forceNew.`)
    delete chain.pendingHandoff
    if (target) {
      chain.hops.push({ ...pending, targetSessionId: target })
      continuity.parentHop = pending.sequence
      continuity.recovered = true
    } else {
      continuity.parentHop = chain.hops.filter(hop => hop.sourceSessionId === sessionId || hop.targetSessionId === sessionId).sort((a, b) => b.sequence - a.sequence)[0]?.sequence ?? null
    }
    await saveContinuity(continuity)
  }
  await backfillSummaries(continuity, directory)
  if (chain.legacyHistoryChecked === true) return continuity

  const warnings = []
  const records = await legacyHandoffs(directory, cwd, warnings)
  if (link === undefined || chain.hops.length === 0) {
    if (!forceNew && warnings.some(warning => warning.startsWith('Legacy history search'))) {
      throw new Error(`session_handoff cannot rule out an existing legacy successor because the history search was incomplete; refusing to create a duplicate Session. ${warnings.join(' ')}`)
    }
    // Include a completed outgoing legacy handoff too: a restart/retry must reuse
    // its durable target, not create another Session just because indexing changed.
    const outgoing = records.filter(record => record.sourceSessionId === sessionId)
    if (outgoing.length > 1) throw new Error(`session_handoff found multiple legacy handoffs from Session ${sessionId}; refusing to guess or create a duplicate successor`)
    if (outgoing.length === 1 && await readLink(chainsDirectory, outgoing[0].targetSessionId) !== undefined) {
      const successor = await resolveContinuity(directory, outgoing[0].targetSessionId, requested, cwd, fallbackTitle, forceNew)
      if (!successor.chain.hops.some(hop => hop.sourceSessionId === sessionId && hop.targetSessionId === outgoing[0].targetSessionId)) {
        throw new Error(`session_handoff could not safely attach legacy Session ${sessionId} to its successor's existing chain`)
      }
      return successor
    }
    const ancestors = await ancestorsOf(records, sessionId, chainsDirectory, chainId, outgoing.map(record => record.targetSessionId), warnings)
    if (outgoing.length > 0 && warnings.some(warning => warning.startsWith('Cycle'))) throw new Error(`session_handoff found cyclic legacy history for ${sessionId}; refusing to reuse or duplicate its successor`)
    chain.hops = numbered([...ancestors, ...outgoing])
    continuity.parentHop = chain.hops.at(-1)?.sequence ?? null
  } else {
    // Upgrade chains that were first declared after one or more ordinary handoffs.
    const roots = chain.hops.filter(hop => hop.parentHop === null)
    if (roots.length !== 1) throw new Error(`session_handoff chain ${chainId} must have exactly one root before recovering legacy history`)
    const ancestors = await ancestorsOf(records, roots[0].sourceSessionId, chainsDirectory, chainId,
      chain.hops.flatMap(hop => [hop.sourceSessionId, hop.targetSessionId]), warnings)
    const offset = ancestors.length
    chain.hops = [...numbered(ancestors), ...chain.hops.map(hop => ({
      ...hop,
      ...(offset === 0 ? {} : { originalSequence: hop.originalSequence ?? hop.sequence }),
      sequence: hop.sequence + offset,
      parentHop: hop.parentHop === null ? (offset || null) : hop.parentHop + offset,
      ...(hop.mainTaskHop === undefined ? {} : { mainTaskHop: hop.mainTaskHop + offset }),
    }))]
    if (chain.mainTaskHop !== undefined) chain.mainTaskHop += offset
    continuity.parentHop += offset
  }
  chain.legacyHistoryChecked = warnings.length === 0
  chain.historyWarnings = warnings
  continuity.dirty = chain.hops.length > 0
  return continuity
}

function chainIndexMarkdown(chain) {
  const sortedHops = [...chain.hops].sort((a, b) => a.sequence - b.sequence)
  const importedCount = sortedHops.filter(hop => hop.imported).length
  const latestHop = sortedHops.at(-1)
  const statusParts = sortedHops.length === 0
    ? ['尚无已完成交接']
    : [`已完成 ${sortedHops.length} 跳（最新为第 ${String(latestHop.sequence).padStart(4, '0')} 跳）`]
  if (importedCount > 0) statusParts.push(`含 ${importedCount} 跳补入的旧交接`)
  if (chain.pendingHandoff) statusParts.push(`有待恢复交接（第 ${String(chain.pendingHandoff.sequence).padStart(4, '0')} 跳）`)
  if (chain.historyWarnings?.length) statusParts.push(`历史回溯存在 ${chain.historyWarnings.length} 条提示`)
  const mainHop = Number.isSafeInteger(chain.mainTaskHop) && chain.mainTaskHop >= 1 ? chain.mainTaskHop : undefined
  const mainHopRecord = mainHop === undefined ? undefined : sortedHops.find(hop => hop.sequence === mainHop)
  const mainHopLabel = mainHop === undefined
    ? '（未标注）'
    : `第 ${String(mainHop).padStart(4, '0')} 跳${mainHopRecord?.handoffPath ? `（\`${plain(mainHopRecord.handoffPath)}\`）` : ''}${chain.mainTaskNote ? ` — ${indexText(chain.mainTaskNote)}` : ''}`
  const lines = [
    `# 跨 Session 任务：${indexText(chain.title)}`, '',
    `- 链 ID：\`${chain.id}\``, `- 创建时间：${chain.createdAt}`, `- 最近更新：${chain.updatedAt}`, '',
    `- 链路状态：${statusParts.join('；')}`,
    `- 主要任务要求所在链路：${mainHopLabel}`, '',
    '| 链路序号（跳） | 工作摘要 | 来源 Session | 新 Session | 上一跳 | 交接文档 | 转录 | 备注 |',
    '|---:|---|---|---|---:|---|---|---|',
  ]
  for (const hop of sortedHops) {
    const parent = hop.parentHop === null ? '—' : String(hop.parentHop).padStart(4, '0')
    const summary = indexText(hopSummary(hop.summary)) || '—'
    const notes = []
    if (mainHop !== undefined && hop.sequence === mainHop) notes.push('主要任务要求')
    if (hop.imported) notes.push('补入的旧交接，原文件保留')
    else if (hop.originalSequence !== undefined) notes.push(`原记录编号 ${String(hop.originalSequence).padStart(4, '0')}`)
    const note = notes.join('；')
    lines.push(`| ${String(hop.sequence).padStart(4, '0')} | ${summary} | \`${plain(hop.sourceSessionId)}\` | \`${plain(hop.targetSessionId)}\` | ${parent} | \`${plain(hop.handoffPath)}\` | ${transcriptReference(hop)} | ${note} |`)
  }
  if (chain.hops.some(hop => hop.originalSequence !== undefined)) lines.push('', '已补入建链之前的交接，顺序以本索引为准。历史文档正文和文件名保留原编号，未改写。')
  if (chain.historyWarnings?.length) lines.push('', '## 历史回溯提示', '', ...chain.historyWarnings.map(warning => `- ${plain(warning)}`))
  lines.push('', '摘要仅用于定位。请先读最新交接文档的完整「任务目标」（以及如有「完整方案」「已完成」「未完成」），必要时回看上方标注的「主要任务要求所在链路」对应的交接文档或转录卷，确认上一跳停点后继续完成目标。', '')
  return lines.join('\n')
}

export function existingChainHandoff(continuity, sourceSessionId) {
  const hop = [...continuity.chain.hops].filter(item => item.sourceSessionId === sourceSessionId).sort((a, b) => b.sequence - a.sequence)[0]
  return hop === undefined ? undefined : { path: hop.handoffPath, newSessionId: hop.targetSessionId, transcriptPath: hop.transcriptPath ?? undefined, sequence: hop.sequence }
}

/** Save imported metadata and links, retaining every original document verbatim. */
export async function saveContinuity(continuity) {
  const { chain } = continuity
  // Check all associations before any writes; never steal a Session from a
  // different chain even when a legacy document or partial migration points at it.
  const associations = [...chain.hops, ...(chain.pendingHandoff ? [chain.pendingHandoff] : [])]
  for (const id of new Set(associations.flatMap(hop => [hop.sourceSessionId, hop.targetSessionId]).filter(Boolean))) {
    const linked = await readLink(continuity.chainsDirectory, id)
    if (linked !== undefined && linked.chainId !== chain.id) {
      throw new Error(`session_handoff refuses to reassign Session ${id} from chain ${linked.chainId} to ${chain.id}`)
    }
  }
  await mkdir(continuity.chainDirectory, { recursive: true })
  await mkdir(join(continuity.chainsDirectory, 'sessions'), { recursive: true })
  await writeAtomic(join(continuity.chainDirectory, 'chain.json'), `${JSON.stringify(chain, null, 2)}\n`)
  await writeAtomic(continuity.indexPath, chainIndexMarkdown(chain))
  for (const hop of associations) {
    const link = JSON.stringify({ version: 1, chainId: chain.id, hop: hop.sequence })
    await writeAtomic(linkPath(continuity.chainsDirectory, hop.sourceSessionId), `${link}\n`)
    if (hop.targetSessionId !== undefined) await writeAtomic(linkPath(continuity.chainsDirectory, hop.targetSessionId), `${link}\n`)
  }
}

/** Record intent before session.create so uncertain outcomes cannot be retried blindly. */
export async function reserveContinuityHop(continuity, hop) {
  continuity.chain = {
    ...continuity.chain,
    ...(hop.mainTaskHop === undefined ? {} : { mainTaskHop: hop.mainTaskHop }),
    ...(hop.mainTaskNote === undefined ? {} : { mainTaskNote: hop.mainTaskNote }),
    pendingHandoff: hop,
  }
  await saveContinuity(continuity)
}

export async function persistContinuityHop(continuity, hop) {
  const chain = {
    ...continuity.chain,
    ...(hop.mainTaskHop === undefined ? {} : { mainTaskHop: hop.mainTaskHop }),
    ...(hop.mainTaskNote === undefined ? {} : { mainTaskNote: hop.mainTaskNote }),
    updatedAt: hop.createdAt,
    hops: [...continuity.chain.hops, hop],
  }
  delete chain.pendingHandoff
  await saveContinuity({ ...continuity, chain })
  return chain
}

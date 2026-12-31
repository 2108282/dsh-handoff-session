/**
 * Client-half smoke test without a browser.
 *
 * It exercises the module contract (window.__ModuleLoader__.load), the slot
 * registration, and a full render of both the compact strip and the expanded
 * popover. React is replaced by an eager, hook-compatible stub, so this is a
 * logic test rather than a pixel test.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, 'client.js'), 'utf8')

let loaded
const stateQueue = []
const stateWrites = []
const store = new Map()
const effectQueue = []
globalThis.localStorage = {
  getItem(key) {
    return store.has(key) ? store.get(key) : null
  },
  setItem(key, value) {
    store.set(key, String(value))
  },
  removeItem(key) {
    store.delete(key)
  },
}
const documentStub = {
  addEventListener() {},
  removeEventListener() {},
}

const React = {
  createElement(type, props, ...children) {
    const merged = { ...(props ?? {}) }
    if (children.length === 1) merged.children = children[0]
    else if (children.length > 1) merged.children = children
    if (typeof type === 'function') return type(merged)
    return { type, props: merged }
  },
  useState(initial) {
    const forced = stateQueue.shift()
    const value = forced === undefined && typeof initial === 'function' ? initial() : initial
    return [forced === undefined ? value : forced, next => { stateWrites.push(next) }]
  },
  useEffect(effect) {
    effectQueue.push(effect)
  },
  useRef(value) {
    return { current: value }
  },
  useCallback(fn) {
    return fn
  },
}

globalThis.document = documentStub
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      loaded = definition
    },
  },
}

// Evaluate the module wrapper exactly as the page loader would.
new Function('window', source)(globalThis.window)

if (loaded === undefined) throw new Error('client module did not call __ModuleLoader__.load')
if (loaded.id !== 'dsh-handoff-session') throw new Error(`unexpected module id: ${loaded.id}`)

const moduleFace = loaded.factory((specifier) => {
  if (specifier === 'react') return React
  throw new Error(`unexpected require: ${specifier}`)
})

if (!Array.isArray(moduleFace.inject) || !moduleFace.inject.includes('slots')) {
  throw new Error('client module must inject slots')
}

let registration
let configRegistration
let uiWorkspaceService
let language = 'zh'
const translations = new Map()
const sessionsService = { async refresh() {} }
const disposed = []
const ctx = {
  logger: { warn() {}, error() {} },
  effect(fn) {
    disposed.push(fn())
    return () => {}
  },
  locale: {
    bind: (namespace) => (key) => translations.get(`${namespace}:${language}`)?.[key],
    register(namespace, locale, dictionary) {
      translations.set(`${namespace}:${locale}`, dictionary)
      return () => translations.delete(`${namespace}:${locale}`)
    },
  },
  slots: {
    inject(name, factory) {
      if (name !== 'conversation.composer.dock' && name !== 'plugins.row.config') throw new Error(`unexpected slot: ${name}`)
      factory()
    },
    register(options, component) {
      const entry = { options, component }
      if (options.name === 'conversation.composer.dock') registration = entry
      else if (options.name === 'plugins.row.config') configRegistration = entry
      return () => {}
    },
  },
  get(name) {
    if (name === 'uiWorkspace') return uiWorkspaceService
    if (name === 'sessions') return sessionsService
    return ctx[name]
  },
}

moduleFace.apply(ctx)

if (registration === undefined) throw new Error('no slot registration')
if (registration.options.id !== 'session-handoff') throw new Error('unexpected slot id')
if (registration.options.name !== 'conversation.composer.dock') throw new Error('unexpected slot name')
if (registration.options.order !== 2) throw new Error('unexpected slot order')
if (typeof registration.component !== 'function') throw new Error('slot component is not a function')
if (configRegistration?.options.key !== 'dsh-handoff-session#session-handoff') throw new Error('threshold form must register for the Host row that owns its form')
if (typeof configRegistration.component !== 'function') throw new Error('threshold form component is not registered')

const view = {
  turn: 21,
  step: 520,
  contextWindow: 262144,
  lastInputTokens: 162000,
  totalTokens: 3000000,
  ratio: 0.62,
  level: 'recommended',
  metrics: [
    { id: 'turns', value: 21, watch: 10, soft: 20, urgent: 30, level: 'recommended' },
    { id: 'steps', value: 520, watch: 250, soft: 500, urgent: 900, level: 'recommended' },
    { id: 'context', value: 0.62, watch: 0.4, soft: 0.6, urgent: 0.85, level: 'recommended' },
  ],
  handoffPending: false,
  handoffSucceeded: false,
  presets: [
    { id: 'standard', name: 'Standard', isDefault: true, broken: false },
    { id: 'ptc', name: 'PTC', isDefault: false, broken: false },
  ],
}

function render(props) {
  return registration.component({
    sessionId: 'session-test',
    useProjection: () => view,
    inputActions: { setDraft() {}, submit() {} },
    ...props,
  })
}

// Collapsed strip: four-character label only, no icon, badge, or meta row.
const collapsed = render({})
if (collapsed === undefined) throw new Error('collapsed render returned nothing')
const collapsedText = JSON.stringify(collapsed)
if (!collapsedText.includes('dsh-handoff-root')) {
  console.error(collapsedText.slice(0, 1200))
  throw new Error('collapsed render missing root class')
}
if (!collapsedText.includes('dsh-handoff-title')) throw new Error('collapsed render missing title')
if (collapsedText.includes('"dsh-handoff-mark"')) throw new Error('collapsed render must not contain an icon')
if (collapsedText.includes('dsh-handoff-badge')) throw new Error('collapsed render must not contain a badge')
if (collapsedText.includes('"dsh-handoff-meta"')) throw new Error('collapsed render must not contain a meta row')

// The collapsed strip carries a small status pip left of the title, coloured by
// the current pressure level (green healthy / blue watch / amber recommended /
// red urgent, plus pending and done).
function findPip(node) {
  if (node === null || typeof node !== 'object') return undefined
  const className = node.props?.className
  if (typeof className === 'string' && className.split(' ').includes('dsh-handoff-pip')) return node
  const children = node.props?.children ?? node.children
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findPip(child)
    if (found !== undefined) return found
  }
  return undefined
}

const collapsedPip = findPip(collapsed)
if (collapsedPip === undefined) throw new Error('collapsed render missing status pip')
if (collapsedPip.props['data-level'] !== 'recommended') {
  throw new Error(`unexpected pip level: ${String(collapsedPip.props['data-level'])}`)
}
if (collapsedPip.props['aria-hidden'] !== 'true') throw new Error('status pip must be aria-hidden')
if (typeof collapsedPip.props.style?.background !== 'string') throw new Error('status pip missing colour')

const lowPip = findPip(render({ useProjection: () => ({ ...view, level: 'low' }) }))
if (lowPip?.props['data-level'] !== 'low') throw new Error('healthy level must use the low pip')
const urgentPip = findPip(render({ useProjection: () => ({ ...view, level: 'urgent' }) }))
if (urgentPip?.props['data-level'] !== 'urgent') throw new Error('urgent level must use the urgent pip')
const pendingPip = findPip(render({ useProjection: () => ({ ...view, handoffPending: true }) }))
if (pendingPip?.props['data-level'] !== 'pending') throw new Error('pending handoff must use the pending pip')
const donePip = findPip(render({ useProjection: () => ({ ...view, handoffSucceeded: true }) }))
if (donePip?.props['data-level'] !== 'done') throw new Error('completed handoff must use the done pip')
// Regression guard: --dsw-alias-brand-primary resolves to neutral-bluish-1000
// (near black) in the DSH light palette, which painted the watch pip black.
const watchPip = findPip(render({ useProjection: () => ({ ...view, level: 'watch' }) }))
if (watchPip?.props['data-level'] !== 'watch') throw new Error('watch level must use the watch pip')
const watchPipColor = String(watchPip?.props.style?.background ?? '')
if (watchPipColor.includes('brand-primary')) {
  throw new Error(`watch pip must not use the near-black brand token: ${watchPipColor}`)
}
if (!watchPipColor.includes('blue')) throw new Error(`watch pip must be blue: ${watchPipColor}`)

// The label itself is always tinted with the level colour, never a neutral
// fallback that can render near-black on the dock.
function findBar(node) {
  if (node === null || typeof node !== 'object') return undefined
  const className = node.props?.className
  if (typeof className === 'string' && className.split(' ').includes('dsh-handoff-bar')) return node
  const children = node.props?.children ?? node.children
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findBar(child)
    if (found !== undefined) return found
  }
  return undefined
}
const collapsedBar = findBar(collapsed)
if (collapsedBar === undefined) throw new Error('collapsed render missing label button')
if (typeof collapsedBar.props.style?.color !== 'string') throw new Error('label must carry a level colour')
if (collapsedBar.props.style.color.includes('label-secondary')) {
  throw new Error('label must not fall back to the neutral secondary colour')
}

// Expanded popover (overview page, sent=false, preset=ptc).
let draft
stateQueue.push('overview', false, 'ptc')
const expanded = render({ inputActions: { setDraft: (value) => { draft = value }, submit() {} } })
const expandedText = JSON.stringify(expanded)
if (!expandedText.includes('dsh-handoff-pop')) throw new Error('expanded render missing popover')
if (!expandedText.includes('dsh-handoff-metric')) throw new Error('expanded render missing metric rows')
if (!expandedText.includes('dsh-handoff-actions')) throw new Error('expanded render missing actions')
if (!expandedText.includes('dsh-handoff-mode-select')) throw new Error('expanded render missing mode picker')
if (!expandedText.includes('切换模式也会沿用当前模型')) throw new Error('mode picker must explain model inheritance')

// The chosen mode must reach the draft prompt as an explicit agentPreset id.
function findPrimary(node) {
  if (node === null || typeof node !== 'object') return undefined
  if (typeof node.props?.className === 'string' && node.props.className.includes('dsh-handoff-button-primary')) return node
  const children = node.props?.children ?? node.children
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findPrimary(child)
    if (found !== undefined) return found
  }
  return undefined
}
const primary = findPrimary(expanded)
if (primary === undefined) throw new Error('missing primary action')
primary.props.onClick()
if (typeof draft !== 'string' || !draft.includes('agentPreset: "ptc"')) {
  throw new Error(`handoff draft did not carry the chosen preset: ${String(draft)}`)
}

// Both built-in languages carry the full checkpoint/continuation contract. The
// chain protocol is shared with the send-time fallback and appears only once.
function assertChainInstruction(prompt, locale) {
  const instruction = translations.get(`session-handoff:${locale}`)?.handoffChainPrompt
  if (typeof instruction !== 'string' || instruction === '') throw new Error(`missing ${locale} chain instruction`)
  if (prompt.split(instruction).length !== 2) throw new Error(`expected one ${locale} chain instruction: ${prompt}`)
}
for (const locale of ['zh', 'en']) {
  const dictionary = translations.get(`session-handoff:${locale}`)
  for (const field of ['reason', 'goal', 'plan', 'summary', 'completed', 'remaining', 'mainTaskHop', 'mainTaskNote', 'decisions', 'files', 'verification', 'nextPrompt']) {
    if (!dictionary.handoffPrompt.includes(field)) throw new Error(`${locale} built-in prompt missing ${field}`)
  }
  const chainRequirements = locale === 'zh'
    ? ['自动建立或沿用交接链', '无需为此传入 multiSessionTask', 'mainTaskHop', '链路状态', '主要任务要求所在链路', '先读完任务目标', '定位上一轮目标停点']
    : ['automatically starts or continues the handoff chain', 'without requiring multiSessionTask', 'mainTaskHop', 'chain status', 'main requirements hop', 'read the full task goal', 'locate where the previous hop stopped']
  if (chainRequirements.some((text) => !dictionary.handoffChainPrompt.includes(text))) {
    throw new Error(`${locale} chain instruction must explain automatic chains, chain status, mainTaskHop, and goal-first continuation`)
  }
  if (locale === 'zh' && (!dictionary.handoffPrompt.includes('安全检查点') || !dictionary.handoffPrompt.includes('半完成') || !dictionary.handoffPrompt.includes('不要用来规定下一轮必须做什么或不能做什么'))) {
    throw new Error('Chinese default must preserve checkpoint safety and non-prescriptive handoff rules')
  }
  if (locale === 'en' && (!dictionary.handoffPrompt.includes('safe checkpoint') || !dictionary.handoffPrompt.includes('half-applied') || !dictionary.handoffPrompt.includes('do not use it to prescribe what the next turn must do or must not do'))) {
    throw new Error('English default must preserve checkpoint safety and non-prescriptive handoff rules')
  }
  language = locale
  let builtinDraft
  stateQueue.push('overview', false, '')
  const builtinExpanded = render({ inputActions: { setDraft: (value) => { builtinDraft = value }, submit() {} } })
  findPrimary(builtinExpanded).props.onClick()
  assertChainInstruction(builtinDraft, locale)
  if (builtinDraft !== dictionary.handoffPrompt
    .replaceAll('{pct}', '62%').replaceAll('{turn}', '21').replaceAll('{step}', '520')
    .replaceAll('{level}', dictionary.recommended)) {
    throw new Error(`${locale} default must be sent without an extra chain paragraph`)
  }
}
language = 'zh'

// The handoff instruction itself is customisable. A saved edit on this device
// wins over the built-in wording and over the Host config.
const PROMPT_KEY = 'dsh-handoff-session.handoffPrompt'
const savedCustomPrompt = '自定义：等级 {level}，上下文 {pct}，第 {turn} 轮第 {step} 步'
store.set(PROMPT_KEY, savedCustomPrompt)
let customDraft
stateQueue.push('overview', false, '')
const customExpanded = render({
  useProjection: () => ({ ...view, handoffPrompt: 'Host wording must not override this device' }),
  inputActions: { setDraft: (value) => { customDraft = value }, submit() {} },
})
findPrimary(customExpanded).props.onClick()
if (typeof customDraft !== 'string' || !customDraft.startsWith('自定义：等级 建议交接，上下文 62%，第 21 轮第 520 步')) {
  throw new Error(`custom prompt was not used: ${String(customDraft)}`)
}
assertChainInstruction(customDraft, 'zh')
if (customDraft.includes('Host wording') || store.get(PROMPT_KEY) !== savedCustomPrompt) throw new Error('sending must preserve the local prompt and its precedence over Host config')
findPrimary(customExpanded).props.onClick()
assertChainInstruction(customDraft, 'zh')
store.delete(PROMPT_KEY)

// Without a saved edit the Host config wording is used, still with placeholders.
let configDraft
const configuredView = { ...view, handoffPrompt: 'CFG {pct} / {turn}' }
stateQueue.push('overview', false, '')
const configExpanded = render({
  useProjection: () => configuredView,
  inputActions: { setDraft: (value) => { configDraft = value }, submit() {} },
})
findPrimary(configExpanded).props.onClick()
if (typeof configDraft !== 'string' || !configDraft.startsWith('CFG 62% / 21')) {
  throw new Error(`configured prompt was not used: ${String(configDraft)}`)
}
assertChainInstruction(configDraft, 'zh')
if (configuredView.handoffPrompt !== 'CFG {pct} / {turn}' || store.has(PROMPT_KEY)) throw new Error('sending must not change Host wording or create a local override')

const oldInstructions = '交接。session_handoff 会自动建立或沿用交接链，无需为此传入 multiSessionTask。请在 nextPrompt 中要求新会话先读本轮交接文档，缺细节时再通过链索引按 Session 关系按需检索历史。'
stateQueue.push('overview', false, '')
const oldExpanded = render({
  useProjection: () => ({ ...view, handoffPrompt: oldInstructions }),
  inputActions: { setDraft: (value) => { configDraft = value }, submit() {} },
})
findPrimary(oldExpanded).props.onClick()
if (configDraft !== oldInstructions) throw new Error('do not duplicate or rewrite a saved older chain instruction')

// The send-time fallback also follows the selected language for overrides.
language = 'en'
for (const source of ['custom', 'config']) {
  const override = 'Keep this override {pct}.'
  if (source === 'custom') store.set(PROMPT_KEY, override)
  stateQueue.push('overview', false, '')
  let englishDraft
  const englishExpanded = render({
    useProjection: () => ({ ...view, handoffPrompt: source === 'config' ? override : '' }),
    inputActions: { setDraft: (value) => { englishDraft = value }, submit() {} },
  })
  findPrimary(englishExpanded).props.onClick()
  if (!englishDraft.startsWith('Keep this override 62%.')) throw new Error(`English ${source} override must be preserved`)
  assertChainInstruction(englishDraft, 'en')
  store.delete(PROMPT_KEY)
}
language = 'zh'

// Existing protocol text, including a different UI language, is not appended
// again when someone saves or configures a previously generated request.
const englishChainPrompt = translations.get('session-handoff:en').handoffChainPrompt
for (const source of ['custom', 'config']) {
  const existingPrompt = `Preserve my instructions.\n\n${englishChainPrompt}`
  if (source === 'custom') store.set(PROMPT_KEY, existingPrompt)
  stateQueue.push('overview', false, '')
  let existingDraft
  const existingExpanded = render({
    useProjection: () => ({ ...view, handoffPrompt: source === 'config' ? existingPrompt : '' }),
    inputActions: { setDraft: (value) => { existingDraft = value }, submit() {} },
  })
  findPrimary(existingExpanded).props.onClick()
  if (existingDraft !== existingPrompt) throw new Error(`sending ${source} must not duplicate an existing chain instruction across UI languages`)
  assertChainInstruction(existingDraft, 'en')
  store.delete(PROMPT_KEY)
}

// Auto-open re-reads the optional Client service for bounded retries. This
// covers the handoff result arriving before uiWorkspace is ready, the race that
// previously caused the one-shot effect to silently give up.
{
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const originalRefresh = sessionsService.refresh
  const timers = []
  const opened = []
  uiWorkspaceService = undefined
  globalThis.setTimeout = (callback, delay) => {
    const timer = { callback, delay, cancelled: false }
    timers.push(timer)
    return timer
  }
  globalThis.clearTimeout = (timer) => { if (timer) timer.cancelled = true }
  try {
    effectQueue.length = 0
    render({ useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'historical-handoff' }) })
    effectQueue[1]()
    if (timers.length !== 0) throw new Error('viewing a historical handoff must not automatically navigate away')

    effectQueue.length = 0
    stateQueue.push(false, true)
    render({
      useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'new-session-auto', autoOpenNewSession: true }),
      getUiWorkspace: () => uiWorkspaceService,
      getSessions: () => ({ async refresh() {} }),
    })
    const autoOpenEffect = effectQueue[1]
    if (typeof autoOpenEffect !== 'function') throw new Error('auto-open effect was not registered')
    autoOpenEffect()
    if (timers[0]?.delay !== 350) throw new Error('auto-open must preserve the initial settle delay')
    await timers[0].callback()
    if (timers[1]?.delay !== 700) throw new Error('auto-open must retry after the navigation service is unavailable')
    uiWorkspaceService = { openSession: (id) => opened.push(id) }
    await timers[1].callback()
    if (opened.length !== 1 || opened[0] !== 'new-session-auto') {
      throw new Error(`auto-open retry did not switch to the new session: ${JSON.stringify(opened)}`)
    }

    effectQueue.length = 0
    render({
      useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'new-session-auto', autoOpenNewSession: true }),
      getUiWorkspace: () => uiWorkspaceService,
      getSessions: () => sessionsService,
    })
    effectQueue[1]()
    if (timers.length !== 2) throw new Error('a completed auto-open must not be scheduled twice')

    // The new session can be missing from the catalogue on the first attempt.
    let attempts = 0
    let refreshed = 0
    sessionsService.refresh = async () => { refreshed += 1 }
    uiWorkspaceService = {
      openSession(id) {
        attempts += 1
        if (attempts === 1) throw new Error('session catalogue is not ready')
        opened.push(id)
      },
    }
    effectQueue.length = 0
    stateQueue.push(false, true)
    render({
      useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'new-session-refresh', autoOpenNewSession: true }),
      getUiWorkspace: () => uiWorkspaceService,
      getSessions: () => ({ async refresh() { refreshed += 1 } }),
    })
    effectQueue[1]()
    await timers[2].callback()
    await timers[3].callback()
    if (attempts !== 2 || refreshed !== 1 || opened[1] !== 'new-session-refresh') {
      throw new Error('refused navigation must refresh the catalogue and retry once it is ready')
    }

    // A permanently unavailable service must stop after the bounded retries.
    uiWorkspaceService = undefined
    effectQueue.length = 0
    stateQueue.push(false, true)
    render({
      useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'new-session-unavailable', autoOpenNewSession: true }),
      getUiWorkspace: () => undefined,
    })
    effectQueue[1]()
    for (let index = 4; index < 8; index += 1) await timers[index].callback()
    if (timers.length !== 8) throw new Error('unavailable navigation must stop after four attempts')

    // Leaving the source conversation supersedes the pending navigation.
    effectQueue.length = 0
    stateQueue.push(false, true)
    render({ useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'cancelled-handoff' }) })
    const cancelOpen = effectQueue[1]()
    cancelOpen()
    await timers[8].callback()
    if (!timers[8].cancelled || timers.length !== 9 || opened.length !== 2) throw new Error('unmount must cancel pending handoff navigation')

    // Cancellation while a catalogue refresh awaits must not schedule a retry.
    let finishRefresh
    uiWorkspaceService = { openSession() { throw new Error('catalogue not ready') } }
    sessionsService.refresh = () => new Promise((resolve) => { finishRefresh = resolve })
    effectQueue.length = 0
    stateQueue.push(false, true)
    render({
      useProjection: () => ({ ...view, handoffSucceeded: true, newSessionId: 'cancel-during-refresh' }),
    })
    const cancelRefresh = effectQueue[1]()
    const refreshing = timers[9].callback()
    cancelRefresh()
    finishRefresh()
    await refreshing
    if (timers.length !== 10) throw new Error('a cancelled refresh must not restart navigation')
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    sessionsService.refresh = originalRefresh
    effectQueue.length = 0
  }
}

// The editor renders a textarea, and Save writes the wording to this device.
stateQueue.push('overview', false, '', true, '保存我 {level}')
const editingRender = render({})
const editingText = JSON.stringify(editingRender)
if (!editingText.includes('dsh-handoff-prompt-input')) throw new Error('prompt editor missing textarea')
function findByText(node, text) {
  if (node === null || typeof node !== 'object') return undefined
  if (node.props?.children === text) return node
  const children = node.props?.children ?? node.children
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findByText(child, text)
    if (found !== undefined) return found
  }
  return undefined
}

// Plugin Manager threshold settings validate level order and save all fields
// with the revision provided by its Host-backed form.
{
  const accepted = {
    status: 'ready', revision: 7, writable: true,
    value: {
      turnsEnabled: true,
      turnsWatch: 10, turnsSoft: 20, turnsUrgent: 30,
      stepsEnabled: true,
      stepsWatch: 250, stepsSoft: 500, stepsUrgent: 900,
      contextEnabled: true,
      contextWatch: 0.4, contextSoft: 0.6, contextUrgent: 0.85,
    },
  }
  let savedOps
  let savedRevision
  const form = {
    state: accepted,
    async mutate(operations, revision) {
      savedOps = operations
      savedRevision = revision
      return true
    },
  }
  const customDraft = {
    ...Object.fromEntries(Object.entries(accepted.value).map(([key, value]) => [
      key,
      typeof value === 'boolean' ? value : String(key.startsWith('context') ? Math.round(value * 100) : value),
    ])),
    turnsSoft: '22',
    contextSoft: '65',
  }
  const edited = (draft) => ({ draft, revision: accepted.revision })
  stateQueue.push(edited(customDraft), false, false)
  effectQueue.length = 0
  const settings = configRegistration.component({ view: 'page', form })
  if (!settings.props.children.some((node) => node?.type === 'style')) throw new Error('threshold settings must carry styles independently of the conversation dock')
  const saveThresholds = findByText(settings, '保存阈值')
  if (saveThresholds === undefined || saveThresholds.props.disabled) throw new Error('valid threshold edits must enable Save')
  await saveThresholds.props.onClick()
  if (savedOps?.length !== 12 || savedRevision !== 7) throw new Error('threshold save must atomically submit all values against its revision')
  if (savedOps.find((operation) => operation.path[0] === 'contextSoft')?.value !== 0.65) {
    throw new Error('context percentage must convert back to the 0..1 ratio')
  }
  if (savedOps.find((operation) => operation.path[0] === 'turnsEnabled')?.value !== true) {
    throw new Error('threshold save must include boolean row switches')
  }

  stateQueue.push(edited({ ...customDraft, turnsWatch: '25', turnsSoft: '22' }), false, false)
  const invalidSettings = configRegistration.component({ view: 'page', form })
  const invalidSave = findByText(invalidSettings, '保存阈值')
  if (invalidSave === undefined || invalidSave.props.disabled !== true) throw new Error('out-of-order thresholds must block save')
  if (!JSON.stringify(invalidSettings).includes('请按“留意 ≤ 建议交接 ≤ 紧急交接”')) throw new Error('threshold order error must be announced')
  const summary = configRegistration.component({ view: 'summary' })
  if (summary !== '自动交接阈值') throw new Error('row summary must be plain text without requiring a form')
  const unchangedSettings = configRegistration.component({ view: 'page', form })
  if (findByText(unchangedSettings, '保存阈值')?.props.disabled !== true) throw new Error('unchanged threshold settings must not be saved')
  const readOnlySettings = configRegistration.component({ view: 'page', form: { ...form, state: { ...accepted, writable: false } } })
  if (findByText(readOnlySettings, '保存阈值')?.props.disabled !== true) throw new Error('read-only configuration must disable Save')
  stateQueue.push(edited({ ...customDraft, contextUrgent: '101' }), false, undefined)
  const invalidPercentage = configRegistration.component({ view: 'page', form })
  if (findByText(invalidPercentage, '保存阈值')?.props.disabled !== true) throw new Error('context over 100% must block save')

  // The gear must connect to the same row as Plugin Manager, only on demand.
  const findControl = (node, label) => {
    if (!node?.props) return undefined
    if (node.props['aria-label'] === label) return node
    for (const child of [node.props.children].flat()) {
      const found = findControl(child, label)
      if (found) return found
    }
  }
  const gear = findControl(expanded, '交接设置')
  assert.equal(gear.props.children.type, 'svg')
  effectQueue.length = 0
  stateQueue.push('overview')
  const keyboardPanel = render({})
  let focused
  findControl(keyboardPanel, '交接设置').props.ref.current = { focus() { focused = 'gear' } }
  findBar(keyboardPanel).props.ref.current = { focus() { focused = 'bar' } }
  effectQueue.at(-1)()
  assert.equal(focused, 'gear')
  findControl(keyboardPanel, '关闭').props.onClick()
  assert.equal(focused, 'bar')
  gear.props.onClick()
  assert.equal(stateWrites.pop(), 'settings')
  let listener
  let row
  let snapshot = { ...accepted, value: { ...accepted.value, stepsSoft: 555 } }
  let writes = 0
  const source = {
    getSnapshot() { return snapshot },
    subscribe(cb) { listener = cb; return () => { listener = undefined } },
    async mutate(ops, revision) {
      assert.equal(this, source)
      writes++
      return form.mutate(ops, revision)
    },
  }
  ctx.configForms = { get(id) { row = id; return source } }
  function panel(controller, edit, busy = false) {
    effectQueue.length = 0
    stateQueue.push(busy ? 'saving' : 'settings', false, 'ptc', true, 'unfinished prompt', '', controller)
    if (controller) stateQueue.push(edit, busy)
    return render({ inputActions: { submit() { assert.fail('settings must not send a handoff') } } })
  }
  const loading = panel()
  assert.ok(findByText(loading, '正在读取阈值…'))
  assert.equal(row, undefined)
  const disconnect = effectQueue.at(-1)()
  assert.equal(row, 'session-handoff')
  const liveForm = stateWrites.pop()
  const grid = panel(liveForm)
  assert.equal(findPrimary(grid), undefined)
  assert.equal(findByText(grid, '保存阈值').props.disabled, true)
  const matrix = findControl(grid, '自动交接阈值').props.children.find(child => child?.type === 'table')
  assert.equal(matrix.props.children.find(child => child?.type === 'tbody').props.children.length, 3)
  assert.equal((JSON.stringify(matrix).match(/"inputMode":"numeric"/g) ?? []).length, 9)
  assert.equal((JSON.stringify(matrix).match(/"role":"switch"/g) ?? []).length, 3)
  const turnsSwitch = findControl(grid, '启用轮数阈值')
  assert.equal(turnsSwitch.props.checked, true)
  turnsSwitch.props.onChange({ target: { checked: false } })
  const disabledTurnsEdit = stateWrites.at(-2)
  assert.equal(disabledTurnsEdit.draft.turnsEnabled, false)
  assert.equal(disabledTurnsEdit.draft.turnsSoft, '20', 'toggling off must preserve existing threshold value')
  const turnsOffPanel = panel(liveForm, disabledTurnsEdit)
  assert.equal(findControl(turnsOffPanel, '轮数阈值 · 建议交接').props.disabled, true)
  assert.equal(findControl(turnsOffPanel, '轮数阈值 · 建议交接').props.value, '20')
  assert.equal(findControl(turnsOffPanel, '累计步数阈值 · 建议交接').props.disabled, false)
  assert.equal(findControl(turnsOffPanel, '启用轮数阈值').props.disabled, false)
  findControl(turnsOffPanel, '启用轮数阈值').props.onChange({ target: { checked: true } })
  assert.equal(stateWrites.at(-2), undefined, 'toggling back to accepted value clears dirty edit')
  const allOffEdit = edited({
    ...disabledTurnsEdit.draft,
    turnsEnabled: false, stepsEnabled: false, contextEnabled: false,
  })
  const allOffPanel = panel(liveForm, allOffEdit)
  assert.ok(findByText(allOffPanel, '自动阈值检查已关闭，仍可手动发起交接。'))
  findByText(allOffPanel, '恢复默认').props.onClick()
  const resetAllOn = stateWrites.at(-2)
  assert.equal(resetAllOn.draft.turnsEnabled, true)
  assert.equal(resetAllOn.draft.stepsEnabled, true)
  assert.equal(resetAllOn.draft.contextEnabled, true)
  // Desktop form also disables inputs when its row switch is off and keeps values.
  stateQueue.push(edited({ ...customDraft, contextEnabled: false }), false, undefined)
  const desktopOff = configRegistration.component({ view: 'page', form })
  assert.equal(findControl(desktopOff, '上下文占用阈值 · 建议交接 (%)').props.disabled, true)
  assert.equal(findControl(desktopOff, '上下文占用阈值 · 建议交接 (%)').props.value, '65')
  assert.equal(findControl(desktopOff, '启用上下文占用阈值').props.checked, false)
  // Disabled switch stays blocked when a revision conflict is active.
  snapshot = { ...accepted, revision: 9 }
  const conflictSwitch = panel({ state: snapshot, mutate: liveForm.mutate }, disabledTurnsEdit)
  assert.equal(findControl(conflictSwitch, '启用轮数阈值').props.disabled, true)
  snapshot = { ...accepted, value: { ...accepted.value, stepsSoft: 555 } }
  // Disabled coarse-pointer CSS rule must not stretch checkbox inputs.
  const styleText = settings.props.children.find(node => node?.type === 'style').props.children
  assert.ok(styleText.includes('input:not([type="checkbox"]) { min-height: 44px; font-size: 16px; }'))
  assert.ok(styleText.includes('.dsh-handoff-switch { min-width: 44px; min-height: 44px; }'))
  // English locale aria-label check.
  language = 'en'
  const enGrid = panel(liveForm)
  assert.ok(findControl(enGrid, 'Enable Turn thresholds'))
  language = 'zh'
  // MetricBar disabled state shows "已关闭" with no progress fill or marker.
  stateQueue.push('overview', false, '')
  const disabledMetricPanel = render({
    useProjection: () => ({
      ...view,
      level: 'low',
      metrics: [
        { ...view.metrics[0], level: 'low', enabled: false },
        { ...view.metrics[1], level: 'low', enabled: false },
        { ...view.metrics[2], level: 'low', enabled: false },
      ],
    }),
  })
  const findByClass = (node, cls) => {
    if (node === null || typeof node !== 'object') return undefined
    if (typeof node.props?.className === 'string' && node.props.className.split(' ').includes(cls)) return node
    for (const child of [node.props?.children].flat()) {
      const found = findByClass(child, cls)
      if (found) return found
    }
  }
  const disabledMetrics = findByClass(disabledMetricPanel, 'dsh-handoff-metrics')
  const disabledMetricsText = JSON.stringify(disabledMetrics)
  assert.ok(disabledMetricsText.includes('dsh-handoff-metric-disabled'))
  assert.ok(disabledMetricsText.includes('已关闭'))
  assert.ok(!disabledMetricsText.includes('dsh-handoff-fill'))
  assert.ok(!disabledMetricsText.includes('dsh-handoff-marker'))
  assert.ok(JSON.stringify(disabledMetricPanel).includes('自动阈值检查已关闭，仍可手动发起交接。'))
  assert.equal(findPrimary(disabledMetricPanel).props.disabled, false, 'manual handoff button stays available when all metrics are disabled')
  // Legacy projection without metric.enabled still renders progress bars.
  stateQueue.push('overview', false, '')
  const legacyPanel = render({})
  assert.ok(JSON.stringify(findByClass(legacyPanel, 'dsh-handoff-metrics')).includes('dsh-handoff-fill'))
  const steps = findControl(panel(liveForm), '累计步数阈值 · 建议交接')
  assert.equal(steps.props.value, '555')
  steps.props.onChange({ target: { value: '600' } })
  const changed = stateWrites.at(-2)
  assert.equal(changed.draft.stepsSoft, '600')
  const pendingSave = panel(liveForm, changed, true)
  assert.ok(findByText(pendingSave, '保存中…'))
  assert.equal(findControl(pendingSave, '返回会话交接').props.disabled, true)
  assert.equal(findControl(pendingSave, '关闭').props.disabled, true)
  assert.equal(findBar(pendingSave).props.disabled, true)
  assert.equal(effectQueue[0](), undefined, 'no outside click or Escape dismissal while saving')
  findByText(grid, '恢复默认').props.onClick()
  const reset = stateWrites.at(-2)
  assert.equal(reset.draft.stepsSoft, '500')
  assert.equal(writes, 0, 'reset only stages changes')
  stateWrites.length = 0
  await findByText(panel(liveForm, reset), '保存阈值').props.onClick()
  assert.equal(writes, 1)
  assert.equal(savedRevision, 7)
  assert.deepEqual(Object.fromEntries(savedOps.map(op => [op.path[0], op.value])), accepted.value)
  assert.deepEqual(stateWrites.filter(value => typeof value === 'string'), ['saving', 'thresholdSaved', 'settings'])
  snapshot = { ...accepted, revision: 8 }
  listener()
  const fresh = stateWrites.pop()
  const conflict = panel(fresh, changed)
  assert.ok(findByText(conflict, '重新载入'))
  await findByText(conflict, '保存阈值').props.onClick()
  assert.equal(writes, 1, 'an edit based on revision 7 cannot overwrite revision 8')
  for (const mutate of [async () => false, async () => { throw new Error('offline') }]) {
    stateWrites.length = 0
    const rejected = panel({ ...liveForm, mutate }, changed)
    await findByText(rejected, '保存阈值').props.onClick()
    assert.deepEqual(stateWrites.filter(value => typeof value === 'string'), ['saving', 'thresholdSaveFailed', 'settings'])
  }
  findControl(grid, '返回会话交接').props.onClick()
  assert.equal(stateWrites.pop(), 'overview')
  disconnect()
  assert.equal(listener, undefined)
  delete ctx.configForms
  panel()
  const disposeMissing = effectQueue.at(-1)()
  assert.equal(stateWrites.pop(), undefined)
  disposeMissing()
  assert.ok(findByText(panel({ state: { status: 'unavailable' } }), '当前无法读取此插件的配置。'))
  effectQueue.length = 0
}

const saveButton = findByText(editingRender, '保存')
if (saveButton === undefined) throw new Error('prompt editor missing save button')
saveButton.props.onClick()
if (store.get(PROMPT_KEY) !== '保存我 {level}') {
  throw new Error(`saved prompt was not stored: ${String(store.get(PROMPT_KEY))}`)
}
store.delete(PROMPT_KEY)

// Handoff already completed.
const succeeded = render({ useProjection: () => ({ ...view, handoffSucceeded: true }) })
if (!JSON.stringify(succeeded).includes('dsh-handoff-root')) throw new Error('succeeded render failed')

// No projection yet.
const waiting = render({ useProjection: () => undefined })
if (!JSON.stringify(waiting).includes('dsh-handoff-bar-muted')) throw new Error('waiting render failed')

console.log('client selftest: ok')

/**
 * Session Handoff — Client half.
 *
 * A compact status strip in the composer dock. It reads the host-owned
 * `sessionHandoffPressure` projection (wired by index.js) and explains, in
 * plain language, whether this conversation is still healthy or should hand
 * off. The primary action puts a handoff request into the composer and sends
 * it, so the model can decide the exact checkpoint itself.
 *
 * Handoff uses the projection and InputActions. The optional threshold editor
 * shares Plugin Manager's configForms controller, not a browser-local copy.
 */

window.__ModuleLoader__.load({
  id: 'dsh-handoff-session',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ROW_ID = 'session-handoff'

    // DSH's Cordis context proxy throws on any service read that was not
    // declared in `inject`; optional chaining cannot catch that. `ctx.get`
    // is the supported side-channel for optional services.
    const serviceOf = (ctx, name) => {
      try {
        if (typeof ctx.get === 'function') return ctx.get(name)
      } catch {}
      try {
        return ctx[name]
      } catch {
        return undefined
      }
    }

    const PROJECTION_KEY = 'sessionHandoffPressure'

    const HANDOFF_CHAIN_PROMPT = {
      zh: 'session_handoff 会自动建立或沿用交接链，无需为此传入 multiSessionTask。请通过 mainTaskHop（可选 mainTaskNote）明确标出主要任务要求在链路第几跳。插件会向新会话说明链路状态与主要任务要求所在链路，并引导它先读完任务目标、定位上一轮目标停点，再继续完成目标。',
      en: 'session_handoff automatically starts or continues the handoff chain without requiring multiSessionTask. Set mainTaskHop (optional mainTaskNote) to identify which chain hop holds the main task requirements. The plugin reports the chain status and main requirements hop, and instructs the fresh Session to read the full task goal, locate where the previous hop stopped, and continue completing the goal.',
    }

    const DICT = {
      zh: {
        title: '会话交接',
        subtitle: '长会话的健康检查',
        health: '健康',
        watch: '留意',
        recommended: '建议交接',
        urgent: '尽快交接',
        healthDesc: '会话还年轻，继续干活就好。',
        watchDesc: '上下文开始变长，留一个干净的检查点。',
        recommendedDesc: '现在适合在下一个检查点交接，避免后半程开始漏细节。',
        urgentDesc: '上下文已经很重，建议尽快收尾当前动作并交接。',
        context: '上下文',
        turns: '轮数',
        steps: '步数',
        thresholdSettingsTitle: '自动交接阈值',
        thresholdSettingsIntro: '适用于所有会话。上下文按百分比填写。',
        thresholdTurns: '轮数阈值',
        thresholdSteps: '累计步数阈值',
        thresholdContext: '上下文占用阈值',
        thresholdWatch: '留意',
        thresholdSoft: '建议交接',
        thresholdUrgent: '紧急交接',
        thresholdOrderHint: '每行需满足：留意 ≤ 建议交接 ≤ 紧急交接。',
        thresholdOrderError: '请按“留意 ≤ 建议交接 ≤ 紧急交接”调整这一组阈值。',
        thresholdValueError: '轮数和步数需为非负整数；上下文需为 0–100 的整数百分比。',
        thresholdSave: '保存阈值',
        thresholdSaving: '保存中…',
        thresholdSaved: '阈值已保存，后续压力评估将使用新值。',
        thresholdSaveFailed: '设置未能保存，请确认当前配置可写后重试。',
        thresholdReadOnly: '当前部署的插件配置为只读。',
        thresholdUnavailable: '当前无法读取此插件的配置。',
        thresholdSettings: '交接设置',
        thresholdBack: '返回会话交接',
        thresholdLoading: '正在读取阈值…',
        thresholdReset: '恢复默认',
        thresholdResetHint: '已填入默认值，保存后生效。',
        thresholdConflict: '配置已在其他位置更改，请重新载入后再编辑。',
        thresholdReload: '重新载入',
        thresholdShortSoft: '建议',
        thresholdShortUrgent: '紧急',
        thresholdEnableRow: '启用{label}',
        thresholdAllDisabledHint: '自动阈值检查已关闭，仍可手动发起交接。',
        metricDisabled: '已关闭',
        mode: '下个会话模式',
        modeInherit: '继承当前模式',
        modeHint: '切换模式也会沿用当前模型。',
        modeBroken: '（不可用）',
        modeDefault: '默认',
        modePrompt: '下个会话模式：{name}（agentPreset: "{id}"）。请在调用 session_handoff 时把 agentPreset 设为 "{id}"。',
        threshold: '建议阈值',
        step1: '写入交接文档',
        step2: '开启新会话',
        step3: '自动继续工作',
        later: '稍后',
        now: '现在交接',
        early: '提前交接',
        handoff: '交接中…',
        done: '已交接',
        doneDesc: '本会话已完成交接，新会话已就绪。',
        openNew: '打开新会话',
        autoOpened: '已自动切换到新会话',
        sent: '已发送交接指令',
        noData: '等待会话数据…',
        open: '查看',
        close: '关闭',
        aria: '会话交接状态',
        note: '点击后会发送一条交接指令；模型会先判断当前是否处于可安全停下的检查点。',
        unavailable: '当前会话不可输入，无法发起交接。',
        handoffPrompt: `当前会话压力等级：{level}（上下文 {pct}，{turn} 轮，{step} 步）。请按会话交接规范现在执行交接（调用一次 session_handoff），并先确认当前是安全检查点：\n- 没有半完成的文件修改，也没有仍在运行的长命令；\n- 测试/构建状态已知且已记录；\n- 能够完整写出任务目标、已有方案、已完成与未完成部分以及停点位置。\n如果不是安全检查点，说明还差哪一步，完成后再交接。如果是，在调用前完整填写这些字段：goal（完整的任务目标，不要压缩成一句空话）、plan（如果已经有方案，把完整方案写清楚，不要省掉细节）、summary（当前状态与确切停点）、completed（已经完成的部分及验证结果；若暂无填 []）、remaining（还没有完成的部分；若全部完成填 []）、mainTaskHop（主要任务要求在链路第几跳，从 1 开始的整数）、mainTaskNote（可选，补充说明主要要求在该跳的哪一轮/哪份文档）、decisions（决策、约束与注意事项）、files（关键文件及用途）、verification（已运行的命令及结果，包括已知失败）、reason（为什么现在交接）。nextPrompt 为可选的衔接位置说明，只说明上一轮目标停在什么位置，不要用来规定下一轮必须做什么或不能做什么。不要在步骤中途交接，不要对琐碎会话交接，也不要在子智能体会话中调用；交接成功后停止，新会话已经启动。\n\n${HANDOFF_CHAIN_PROMPT.zh}`,
        handoffChainPrompt: HANDOFF_CHAIN_PROMPT.zh,
        promptTitle: '交接提示词',
        promptEdit: '编辑',
        promptCollapse: '收起',
        promptHint: '可用占位符：{level} 当前等级、{pct} 上下文占比、{turn} 轮数、{step} 步数。留空则用默认文案。发送时按需补充交接链说明，保存内容不变。',
        promptSourceDefault: '当前使用内置默认文案，点「编辑」可以改。',
        promptSourceCustom: '当前使用你自定义的文案（只保存在这台设备）。',
        promptSourceConfig: '当前使用插件配置里的文案，点「编辑」可在这台设备上覆盖。',
        promptSave: '保存',
        promptReset: '恢复默认',
      },
      en: {
        title: 'Session handoff',
        subtitle: 'A health check for long conversations',
        health: 'Healthy',
        watch: 'Watch',
        recommended: 'Handoff recommended',
        urgent: 'Handoff soon',
        healthDesc: 'This conversation is still young. Keep working.',
        watchDesc: 'Context is growing. Keep the next clean checkpoint in mind.',
        recommendedDesc: 'A good moment to hand off at the next checkpoint, before details start slipping.',
        urgentDesc: 'Context is heavy. Wrap up the current atomic step and hand off soon.',
        context: 'Context',
        turns: 'Turns',
        steps: 'Steps',
        thresholdSettingsTitle: 'Automatic handoff thresholds',
        thresholdSettingsIntro: 'Applies to all sessions. Enter context as a percentage.',
        thresholdTurns: 'Turn thresholds',
        thresholdSteps: 'Cumulative step thresholds',
        thresholdContext: 'Context usage thresholds',
        thresholdWatch: 'Watch',
        thresholdSoft: 'Handoff recommended',
        thresholdUrgent: 'Urgent handoff',
        thresholdOrderHint: 'Each row: Watch ≤ Recommended ≤ Urgent.',
        thresholdOrderError: 'Keep this group ordered: Watch ≤ Handoff recommended ≤ Urgent handoff.',
        thresholdValueError: 'Turns and steps must be non-negative whole numbers; context must be an integer percentage from 0 to 100.',
        thresholdSave: 'Save thresholds',
        thresholdSaving: 'Saving…',
        thresholdSaved: 'Thresholds saved. Later pressure checks will use these values.',
        thresholdSaveFailed: 'Settings were not saved. Check that this deployment allows configuration writes and try again.',
        thresholdReadOnly: 'Plugin configuration is read-only in this deployment.',
        thresholdUnavailable: 'Plugin configuration is not available.',
        thresholdSettings: 'Handoff settings',
        thresholdBack: 'Back to session handoff',
        thresholdLoading: 'Loading thresholds…',
        thresholdReset: 'Restore defaults',
        thresholdResetHint: 'Defaults filled in. Save to apply.',
        thresholdConflict: 'Settings changed elsewhere. Reload before editing.',
        thresholdReload: 'Reload',
        thresholdShortSoft: 'Suggest',
        thresholdShortUrgent: 'Urgent',
        thresholdEnableRow: 'Enable {label}',
        thresholdAllDisabledHint: 'Automatic threshold checks are disabled. You can still hand off manually.',
        metricDisabled: 'Disabled',
        mode: 'Next session mode',
        modeInherit: 'Inherit current mode',
        modeHint: 'Changing modes keeps the current model.',
        modeBroken: ' (unavailable)',
        modeDefault: 'default',
        modePrompt: 'Next session mode: {name} (agentPreset: "{id}"). When calling session_handoff, set agentPreset to "{id}".',
        threshold: 'Suggested at',
        step1: 'Write the handoff',
        step2: 'Open a fresh session',
        step3: 'Continue automatically',
        later: 'Later',
        now: 'Hand off now',
        early: 'Hand off early',
        handoff: 'Handing off…',
        done: 'Handed off',
        doneDesc: 'This conversation handed off and the new session is ready.',
        openNew: 'Open new session',
        autoOpened: 'Switched to the new session',
        sent: 'Handoff request sent',
        noData: 'Waiting for session data…',
        open: 'Details',
        close: 'Close',
        aria: 'Session handoff status',
        note: 'Clicking sends a handoff request. The model first checks whether this is a safe checkpoint.',
        unavailable: 'This session cannot accept input right now.',
        handoffPrompt: `Current session pressure: {level} (context {pct}, {turn} turns, {step} steps). Follow the session handoff policy and perform the handoff now by calling \`session_handoff\` once, after confirming this is a safe checkpoint:\n- no file edit is half-applied and no long command is still running;\n- the test/build state is known and recorded;\n- the complete task goal, any existing plan, completed vs not-yet-completed parts, and stopping position can be written clearly.\nIf the work is not at a safe checkpoint yet, state exactly what remains and finish it first. If it is, fill in these fields completely before calling: goal (the complete task objective, not a shortened stub), plan (if a plan already exists, write the complete plan without omitting details), summary (current state and exact stopping point), completed (parts already completed with verification results; use [] if none yet), remaining (parts not yet completed; use [] if all done), mainTaskHop (1-based chain hop number holding the main task requirements), mainTaskNote (optional note specifying where in that hop), decisions (decisions, constraints, and pitfalls), files (key file paths and their purpose), verification (commands run and their results, including known failures), and reason (why the handoff is happening now). nextPrompt is optional handoff position notes describing where the previous hop stopped relative to the goal — do not use it to prescribe what the next turn must do or must not do. Do not hand off mid-step, do not hand off a trivial session, and never call \`session_handoff\` from a subagent Session. After it returns successfully, stop: the fresh Session has already started.\n\n${HANDOFF_CHAIN_PROMPT.en}`,
        handoffChainPrompt: HANDOFF_CHAIN_PROMPT.en,
        promptTitle: 'Handoff instruction',
        promptEdit: 'Edit',
        promptCollapse: 'Close',
        promptHint: 'Placeholders: {level}, {pct}, {turn}, {step}. Leave it empty to use the built-in wording. Chain guidance is added when sending if needed; saved text stays unchanged.',
        promptSourceDefault: 'Using the built-in wording. Edit it to make the request your own.',
        promptSourceCustom: 'Using your custom wording (saved on this device only).',
        promptSourceConfig: 'Using the wording from the plugin config. Edit it to override on this device.',
        promptSave: 'Save',
        promptReset: 'Reset',
      },
    }

    // Level colors must stay readable on both themes. Do not use
    // --dsw-alias-brand-primary here: in the DSH palette it maps to
    // neutral-bluish-1000 (near black), so the "watch" dot rendered black.
    // --dsw-static-blue-500 is a raw palette color and is re-declared per theme.
    const LEVEL_COLOR = {
      low: 'var(--dsw-alias-state-success-primary, #16a34a)',
      watch: 'var(--dsw-static-blue-500, #3b82f6)',
      recommended: 'var(--dsw-alias-state-warn-primary, #d97706)',
      urgent: 'var(--dsw-alias-state-error-primary, #dc2626)',
    }

    const LEVEL_RANK = { low: 0, watch: 1, recommended: 2, urgent: 3 }

    const DEFAULT_THRESHOLDS = {
      turnsEnabled: true,
      turnsWatch: 10, turnsSoft: 20, turnsUrgent: 30,
      stepsEnabled: true,
      stepsWatch: 250, stepsSoft: 500, stepsUrgent: 900,
      contextEnabled: true,
      contextWatch: 0.4, contextSoft: 0.6, contextUrgent: 0.85,
    }
    const THRESHOLD_GROUPS = [
      { id: 'turns', label: 'thresholdTurns', enabledField: 'turnsEnabled', fields: ['turnsWatch', 'turnsSoft', 'turnsUrgent'], percent: false },
      { id: 'steps', label: 'thresholdSteps', enabledField: 'stepsEnabled', fields: ['stepsWatch', 'stepsSoft', 'stepsUrgent'], percent: false },
      { id: 'context', label: 'thresholdContext', enabledField: 'contextEnabled', fields: ['contextWatch', 'contextSoft', 'contextUrgent'], percent: true },
    ]
    const THRESHOLD_LEVELS = ['thresholdWatch', 'thresholdSoft', 'thresholdUrgent']

    function thresholdDraft(values) {
      return Object.fromEntries(Object.entries(DEFAULT_THRESHOLDS).map(([key, fallback]) => {
        const raw = values?.[key]
        if (typeof fallback === 'boolean') {
          return [key, typeof raw === 'boolean' ? raw : fallback]
        }
        const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
        return [key, String(key.startsWith('context') ? Math.round(value * 100) : value)]
      }))
    }

    function parseThresholdDraft(draft) {
      const parsed = {}
      for (const group of THRESHOLD_GROUPS) {
        parsed[group.enabledField] = draft?.[group.enabledField] !== false
        const values = []
        for (const field of group.fields) {
          const text = String(draft?.[field] ?? '').trim()
          if (!/^\d+$/u.test(text)) return { error: 'thresholdValueError', field }
          const value = Number(text)
          if (!Number.isSafeInteger(value) || group.percent && value > 100) return { error: 'thresholdValueError', field }
          values.push(value)
          parsed[field] = group.percent ? value / 100 : value
        }
        if (values[0] > values[1] || values[1] > values[2]) return { error: 'thresholdOrderError', group: group.id }
      }
      return { values: parsed }
    }

    // The settings transport uses the patch row id, not the qualified Loader id.
    // Subscribe only while this page is open. The provider owns the controller.
    function PanelThresholdSettings({ getConfigForms, t, onSavingChange }) {
      const [form, setForm] = React.useState(null)
      React.useEffect(() => {
        let active = true
        let unsubscribe
        const connect = async () => {
          const forms = getConfigForms()
          const source = forms?.get?.(ROW_ID)
          if (!source) return setForm(undefined)
          const publish = () => {
            const state = source.getSnapshot()
            if (active && state.status !== 'loading') {
              setForm({ state, mutate: (ops, revision) => source.mutate(ops, revision) })
            }
          }
          unsubscribe = source.subscribe(publish)
          publish()
          if (source.getSnapshot().status === 'loading') {
            const mirror = forms.describe?.()
            if (mirror) {
              await mirror.ensure()
              if (active && source.getSnapshot().status === 'loading') setForm(undefined)
            }
          }
        }
        connect().catch(() => { if (active) setForm(undefined) })
        return () => {
          active = false
          unsubscribe?.()
        }
      }, [getConfigForms])
      if (form === null) return h('p', { className: 'dsh-handoff-config-note', role: 'status' }, t('thresholdLoading'))
      return h(ThresholdSettings, { form, t, compact: true, onSavingChange })
    }

    function ThresholdSettings({ form, t, compact = false, onSavingChange }) {
      const accepted = form?.state
      const [edit, setEdit] = React.useState(undefined)
      const [saving, setSaving] = React.useState(false)
      const [saveMessage, setSaveMessage] = React.useState(undefined)

      if (accepted?.status !== 'ready' || form === undefined) {
        return h('div', { className: 'dsh-handoff-config' },
          !compact && h('style', null, styles),
          h('p', { role: 'status' }, t('thresholdUnavailable')))
      }
      const current = thresholdDraft(accepted.value)
      const draft = edit?.draft ?? current
      const parsed = parseThresholdDraft(draft)
      const differs = (a, b) => Object.keys(DEFAULT_THRESHOLDS).some((field) => a[field] !== b[field])
      const dirty = differs(draft, current)
      const conflict = !saving && dirty && edit?.revision !== accepted.revision
      const disabled = !accepted.writable || saving || conflict
      const change = (next, reset = false) => {
        if (disabled) return
        const changed = differs(next, current)
        setEdit(changed ? { draft: next, revision: accepted.revision } : undefined)
        setSaveMessage(reset && changed ? 'thresholdResetHint' : undefined)
      }
      const save = async () => {
        if (parsed.values === undefined || !dirty || disabled) return
        setSaving(true)
        onSavingChange?.(true)
        setSaveMessage(undefined)
        try {
          const operations = Object.entries(parsed.values).map(([field, value]) => ({ op: 'set', path: [field], value }))
          const saved = await form.mutate(operations, edit.revision)
          if (saved) setEdit(undefined)
          setSaveMessage(saved ? 'thresholdSaved' : 'thresholdSaveFailed')
        } catch {
          setSaveMessage('thresholdSaveFailed')
        } finally {
          setSaving(false)
          onSavingChange?.(false)
        }
      }

      const rowSwitch = (group) => {
        const enabled = draft[group.enabledField] !== false
        return h('label', { className: 'dsh-handoff-switch' },
          h('input', {
            type: 'checkbox',
            role: 'switch',
            checked: enabled,
            disabled,
            'aria-label': t('thresholdEnableRow').replace('{label}', t(group.label)),
            onChange: (event) => change({ ...draft, [group.enabledField]: Boolean(event.target.checked) }),
          }),
          h('span', { className: 'dsh-handoff-switch-track', 'aria-hidden': 'true' }),
        )
      }
      const fieldInput = (group, field, index) => h('input', {
        type: compact ? 'text' : 'number',
        inputMode: 'numeric',
        min: 0,
        max: group.percent ? 100 : Number.MAX_SAFE_INTEGER,
        step: 1,
        value: draft[field],
        disabled: disabled || draft[group.enabledField] === false,
        'aria-label': `${t(group.label)} · ${t(THRESHOLD_LEVELS[index])}${group.percent ? ' (%)' : ''}`,
        'aria-invalid': parsed.field === field || parsed.group === group.id || undefined,
        onChange: (event) => change({ ...draft, [field]: event.target.value }),
      })
      const allDisabled = THRESHOLD_GROUPS.every((group) => draft[group.enabledField] === false)
      const defaults = thresholdDraft(DEFAULT_THRESHOLDS)

      return h(
        'section',
        { className: 'dsh-handoff-config', 'aria-label': t('thresholdSettingsTitle') },
        !compact && h('style', null, styles),
        !compact && h('h2', { className: 'dsh-handoff-config-title' }, t('thresholdSettingsTitle')),
        h('p', { className: 'dsh-handoff-config-note' }, t('thresholdSettingsIntro')),
        !accepted.writable && h('p', { className: 'dsh-handoff-config-message', role: 'status' }, t('thresholdReadOnly')),
        compact && h('table', { className: 'dsh-handoff-matrix', 'aria-label': t('thresholdSettingsTitle') },
          h('colgroup', null,
            h('col', { className: 'dsh-handoff-matrix-label-col' }),
            h('col'), h('col'), h('col')),
          h('thead', null, h('tr', null, h('td'),
            ...['thresholdWatch', 'thresholdShortSoft', 'thresholdShortUrgent'].map(key =>
              h('th', { scope: 'col', key }, t(key))))),
          h('tbody', null, ...THRESHOLD_GROUPS.map(group => h('tr', {
            key: group.id,
            'data-enabled': draft[group.enabledField] === false ? 'false' : 'true',
          },
            h('th', { scope: 'row' },
              h('div', { className: 'dsh-handoff-matrix-rowhead' },
                h('span', { className: 'dsh-handoff-row-label' }, t(group.id), group.percent && ' %'),
                rowSwitch(group))),
            ...group.fields.map((field, index) => h('td', { key: field, className: 'dsh-handoff-cell' },
              fieldInput(group, field, index))),
          ))),
        ),
        ...(compact ? [] : THRESHOLD_GROUPS).map((group) => h(
          'fieldset',
          {
            className: 'dsh-handoff-config-group',
            key: group.id,
            'data-enabled': draft[group.enabledField] === false ? 'false' : 'true',
          },
          h('legend', null,
            h('span', { className: 'dsh-handoff-config-legend' },
              rowSwitch(group),
              h('span', { className: 'dsh-handoff-row-label' }, t(group.label)))),
          h('div', { className: 'dsh-handoff-config-grid' }, ...group.fields.map((field, index) => {
            return h(
              'label',
              { className: 'dsh-handoff-config-field', key: field },
              h('span', null, t(THRESHOLD_LEVELS[index])),
              fieldInput(group, field, index),
              group.percent && h('span', { className: 'dsh-handoff-config-unit', 'aria-hidden': 'true' }, '%'),
            )
          })),
        )),
        allDisabled && h('p', { className: 'dsh-handoff-config-note', role: 'status' }, t('thresholdAllDisabledHint')),
        h('p', {
          className: parsed.error === undefined ? 'dsh-handoff-config-note' : 'dsh-handoff-config-message',
          role: parsed.error === undefined ? undefined : 'alert',
        }, parsed.error === undefined ? t('thresholdOrderHint') : t(parsed.error)),
        conflict && h('p', { className: 'dsh-handoff-config-message', role: 'alert' }, t('thresholdConflict')),
        !conflict && saveMessage && h('p', {
          className: saveMessage === 'thresholdSaveFailed' ? 'dsh-handoff-config-message' : 'dsh-handoff-config-note',
          role: saveMessage === 'thresholdSaveFailed' ? 'alert' : 'status',
        }, t(saveMessage)),
        h('div', { className: 'dsh-handoff-config-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-handoff-button dsh-handoff-button-secondary',
            disabled: !conflict && (disabled || !differs(draft, defaults)),
            onClick: conflict ? () => { setEdit(undefined); setSaveMessage(undefined) } : () => change(defaults, true),
          }, t(conflict ? 'thresholdReload' : 'thresholdReset')),
          h('button', {
            type: 'button',
            className: 'dsh-handoff-config-save',
            disabled: disabled || !dirty || parsed.error !== undefined,
            onClick: save,
          }, saving ? t('thresholdSaving') : t('thresholdSave')),
        ),
      )
    }

    // Module-level so returning to the old Session does not bounce the user
    // into the new one again (the component remounts when the view changes).
    const autoOpenedSessions = new Set()
    const pendingAutoOpens = new Map()
    const AUTO_OPEN_RETRY_DELAYS = [350, 700, 1400, 2800]

    function cancelAutoOpen(key) {
      const task = pendingAutoOpens.get(key)
      if (task === undefined) return
      task.cancelled = true
      clearTimeout(task.timer)
      pendingAutoOpens.delete(key)
    }

    function queueAutoOpen(sessionId, key, getUiWorkspace, getSessions) {
      if (autoOpenedSessions.has(key) || pendingAutoOpens.has(key)) return
      const task = { cancelled: false, timer: undefined }
      pendingAutoOpens.set(key, task)
      const schedule = (attempt) => {
        const delay = AUTO_OPEN_RETRY_DELAYS[attempt]
        if (task.cancelled || autoOpenedSessions.has(key) || delay === undefined) {
          if (pendingAutoOpens.get(key) === task) pendingAutoOpens.delete(key)
          return
        }
        task.timer = setTimeout(async () => {
          if (task.cancelled || autoOpenedSessions.has(key)) return

          let api
          try {
            api = getUiWorkspace?.()
          } catch {}
          if (typeof api?.openSession === 'function') {
            try {
              api.openSession(sessionId)
              autoOpenedSessions.add(key)
              if (pendingAutoOpens.get(key) === task) pendingAutoOpens.delete(key)
              return
            } catch {
              // Session creation and Client catalogue publication can race. A
              // fresh list lets the next attempt resolve the new Session id.
              try {
                await getSessions?.()?.refresh?.()
              } catch {}
            }
          }

          schedule(attempt + 1)
        }, delay)
      }
      schedule(0)
    }

    // The customised "hand off now" instruction is a Client-side preference, so
    // it lives in this browser rather than in the Host config. A Host config
    // value (`handoffPrompt`) still acts as the default every device starts
    // from; saving an empty editor clears the local override.
    const PROMPT_STORAGE_KEY = 'dsh-handoff-session.handoffPrompt'
    const PROMPT_MAX_CHARS = 4000

    function readStoredPrompt() {
      try {
        const api = globalThis.localStorage
        if (api === undefined || api === null) return ''
        const value = api.getItem(PROMPT_STORAGE_KEY)
        return typeof value === 'string' ? value : ''
      } catch {
        return ''
      }
    }

    function writeStoredPrompt(value) {
      try {
        const api = globalThis.localStorage
        if (api === undefined || api === null) return
        if (value === '') api.removeItem(PROMPT_STORAGE_KEY)
        else api.setItem(PROMPT_STORAGE_KEY, value)
      } catch {
        // A refused storage write must not break the button; the current
        // React state still carries the wording for this Session.
      }
    }

    function levelOf(value, watch, soft, urgent) {
      if (value >= urgent) return 'urgent'
      if (value >= soft) return 'recommended'
      if (value >= watch) return 'watch'
      return 'low'
    }

    function pct(value) {
      return `${Math.round(value * 100)}%`
    }

    function metricValue(id, metric, view) {
      if (id === 'context') {
        return {
          value: Number(view.ratio) || 0,
          display: pct(Number(view.ratio) || 0),
          soft: Number(metric.soft) || 0,
          urgent: Number(metric.urgent) || 1,
          softDisplay: pct(Number(metric.soft) || 0),
        }
      }
      return {
        value: Number(metric.value) || 0,
        display: String(Math.round(Number(metric.value) || 0)),
        soft: Number(metric.soft) || 0,
        urgent: Number(metric.urgent) || 1,
        softDisplay: String(Math.round(Number(metric.soft) || 0)),
      }
    }

    function levelLabel(t, level) {
      if (level === 'urgent') return t('urgent')
      if (level === 'recommended') return t('recommended')
      if (level === 'watch') return t('watch')
      return t('health')
    }

    function levelDesc(t, level) {
      if (level === 'urgent') return t('urgentDesc')
      if (level === 'recommended') return t('recommendedDesc')
      if (level === 'watch') return t('watchDesc')
      return t('healthDesc')
    }

    function MetricBar({ id, metric, view, t }) {
      const enabled = metric?.enabled !== false
      const info = metricValue(id, metric, view)
      const ratio = Math.max(0, Math.min(1, info.value / (info.urgent || 1)))
      const softRatio = Math.max(0, Math.min(1, info.soft / (info.urgent || 1)))
      const color = LEVEL_COLOR[metric.level] ?? LEVEL_COLOR.low
      const label = id === 'turns' ? t('turns') : id === 'steps' ? t('steps') : t('context')
      if (!enabled) {
        return h(
          'div',
          { className: 'dsh-handoff-metric dsh-handoff-metric-disabled', 'data-enabled': 'false' },
          h(
            'div',
            { className: 'dsh-handoff-metric-head' },
            h('span', { className: 'dsh-handoff-metric-label' }, label),
            h(
              'span',
              { className: 'dsh-handoff-metric-value' },
              h('strong', null, info.display),
              h('span', { className: 'dsh-handoff-metric-soft' }, ` · ${t('metricDisabled')}`),
            ),
          ),
          h('div', { className: 'dsh-handoff-track', 'aria-hidden': 'true' }),
        )
      }
      return h(
        'div',
        { className: 'dsh-handoff-metric' },
        h(
          'div',
          { className: 'dsh-handoff-metric-head' },
          h('span', { className: 'dsh-handoff-metric-label' }, label),
          h(
            'span',
            { className: 'dsh-handoff-metric-value' },
            h('strong', null, info.display),
            h('span', { className: 'dsh-handoff-metric-soft' }, ` / ${info.softDisplay}`),
          ),
        ),
        h(
          'div',
          { className: 'dsh-handoff-track' },
          h('span', {
            className: 'dsh-handoff-fill',
            style: { width: `${Math.round(ratio * 100)}%`, background: color },
          }),
          h('span', {
            className: 'dsh-handoff-marker',
            style: { left: `${Math.round(softRatio * 100)}%` },
            title: `${t('threshold')} ${info.softDisplay}`,
          }),
        ),
      )
    }

    function SettingsIcon({ back }) {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      }, back ? h('path', { d: 'M15 5l-7 7 7 7' }) : h('path', {
        d: 'M10.35 2h3.3l.5 2.32 1.76.73 2-1.3 2.34 2.34-1.3 2 .73 1.76 2.32.5v3.3l-2.32.5-.73 1.76 1.3 2-2.34 2.34-2-1.3-1.76.73-.5 2.32h-3.3l-.5-2.32-1.76-.73-2 1.3-2.34-2.34 1.3-2-.73-1.76L2 13.65v-3.3l2.32-.5.73-1.76-1.3-2 2.34-2.34 2 1.3 1.76-.73Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
      }))
    }

    function HandoffStrip(props) {
      const { useProjection, inputActions, sessionId, t, getUiWorkspace, getSessions, getConfigForms } = props
      const view = useProjection(PROJECTION_KEY)
      const [panel, setPanel] = React.useState(null)
      const open = Boolean(panel)
      const savingThresholds = panel === 'saving'
      const settingsOpen = panel === 'settings' || savingThresholds
      const [sent, setSent] = React.useState(false)
      const [preset, setPreset] = React.useState('')
      const [editing, setEditing] = React.useState(false)
      const [draftPrompt, setDraftPrompt] = React.useState('')
      const [customPrompt, setCustomPrompt] = React.useState(readStoredPrompt())
      const rootRef = React.useRef(null)
      const barRef = React.useRef(null)
      const navRef = React.useRef(null)
      const observedHandoff = React.useRef({ sessionId, active: false })
      const closePanel = React.useCallback(() => {
        setPanel(null)
        barRef.current?.focus({ preventScroll: true })
      }, [])

      React.useEffect(() => {
        // Keep the editor mounted until the shared write reports its outcome.
        if (!open || savingThresholds) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          if (settingsOpen) {
            setPanel('overview')
            return
          }
          // Escape inside the prompt editor cancels the edit only; the panel
          // stays open so a half-typed wording is not lost by accident.
          if (editing === true) {
            setEditing(false)
            return
          }
          closePanel()
        }
        const onDown = (event) => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setPanel(null)
        }
        document.addEventListener('keydown', onKey)
        document.addEventListener('mousedown', onDown)
        return () => {
          document.removeEventListener('keydown', onKey)
          document.removeEventListener('mousedown', onDown)
        }
      }, [closePanel, editing, open, settingsOpen, savingThresholds])

      React.useEffect(() => {
        if (observedHandoff.current.sessionId !== sessionId) {
          observedHandoff.current = { sessionId, active: false }
        }
        if (view?.handoffPending === true || sent) observedHandoff.current.active = true
        const id = view?.newSessionId
        if (typeof id !== 'string' || id === '') return undefined
        if (view?.autoOpenNewSession === false) return undefined
        // Loading a completed historical Session must not trigger navigation.
        if (!observedHandoff.current.active || view?.handoffSucceeded !== true) return undefined
        const key = `${String(sessionId)}:${id}`
        queueAutoOpen(id, key, getUiWorkspace, getSessions)
        // A later navigation supersedes this one, including an in-flight
        // catalogue refresh. Never pull the user back after leaving the strip.
        return () => cancelAutoOpen(key)
      }, [getSessions, getUiWorkspace, sessionId, sent, view?.handoffPending, view?.handoffSucceeded, view?.newSessionId, view?.autoOpenNewSession])

      React.useEffect(() => {
        if (!sent || view?.handoffPending === true || view?.handoffSucceeded === true) return undefined
        const timer = setTimeout(() => setSent(false), 8000)
        return () => clearTimeout(timer)
      }, [sent, view?.handoffPending, view?.handoffSucceeded])

      React.useEffect(() => {
        if (open && !settingsOpen) navRef.current?.focus({ preventScroll: true })
      }, [open, settingsOpen])

      const level = view?.level ?? 'low'
      const ratio = Number(view?.ratio) || 0
      const turn = Number(view?.turn) || 0
      const step = Number(view?.step) || 0
      const presets = Array.isArray(view?.presets)
        ? view.presets.filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
        : []
      const succeeded = view?.handoffSucceeded === true
      const pending = view?.handoffPending === true || sent
      const accent = succeeded ? LEVEL_COLOR.low : LEVEL_COLOR[level] ?? LEVEL_COLOR.low
      const canOpen = succeeded && typeof view?.newSessionId === 'string' && view.newSessionId !== ''
      const statusLabel = succeeded ? t('done') : pending ? t('handoff') : levelLabel(t, level)
      // The pip mirrors the popover dot so the collapsed strip carries the same
      // signal without needing a word: green = healthy, blue = watch,
      // amber = recommended, red = urgent.
      const pipLevel = succeeded ? 'done' : pending ? 'pending' : level
      const pipColor = succeeded
        ? LEVEL_COLOR.low
        : pending
          ? LEVEL_COLOR.recommended
          : LEVEL_COLOR[level] ?? LEVEL_COLOR.low

      // Prompt resolution order: this device's saved edit, then the Host config
      // (`handoffPrompt` on the projection), then the built-in wording.
      const configuredPrompt = typeof view?.handoffPrompt === 'string' ? view.handoffPrompt.trim() : ''
      const builtinPrompt = t('handoffPrompt')
      const defaultPrompt = configuredPrompt !== '' ? configuredPrompt : builtinPrompt
      const activePrompt = customPrompt.trim() !== '' ? customPrompt : defaultPrompt
      const promptSource = customPrompt.trim() !== ''
        ? t('promptSourceCustom')
        : configuredPrompt !== ''
          ? t('promptSourceConfig')
          : t('promptSourceDefault')

      const beginEditPrompt = React.useCallback(() => {
        setDraftPrompt(activePrompt)
        setEditing(true)
      }, [activePrompt])

      const savePrompt = React.useCallback(() => {
        const next = draftPrompt.trim().slice(0, PROMPT_MAX_CHARS)
        setCustomPrompt(next)
        writeStoredPrompt(next)
        setEditing(false)
      }, [draftPrompt])

      const resetPrompt = React.useCallback(() => {
        setCustomPrompt('')
        writeStoredPrompt('')
        setDraftPrompt(defaultPrompt)
      }, [defaultPrompt])

      const requestHandoff = React.useCallback(() => {
        if (inputActions === undefined || succeeded) return
        let prompt = activePrompt
          .replaceAll('{pct}', pct(ratio))
          .replaceAll('{turn}', String(turn))
          .replaceAll('{step}', String(step))
          .replaceAll('{level}', levelLabel(t, level))
        // Custom and Host-configured wording can predate automatic chains. Add
        // the protocol at send time only, leaving those preferences untouched.
        // The built-in wording already includes it; recognise either language
        // as well when a saved prompt is reused after changing the UI language.
        const chainPrompt = t('handoffChainPrompt')
        // The first sentence is also present in saved pre-volume instructions.
        const existingChain = Object.values(HANDOFF_CHAIN_PROMPT).some(text => prompt.includes(text.split(/[。.]/u, 1)[0]))
        if (!existingChain && !prompt.includes(chainPrompt)) {
          prompt += `\n\n${chainPrompt}`
        }
        const chosen = presets.find((row) => row.id === preset)
        if (chosen !== undefined && chosen.broken !== true) {
          prompt += `\n\n${t('modePrompt').replace('{name}', chosen.name ?? chosen.id).replaceAll('{id}', chosen.id)}`
        }
        inputActions.setDraft(prompt)
        inputActions.submit()
        setSent(true)
        setPanel(null)
      }, [activePrompt, inputActions, level, preset, presets, ratio, step, succeeded, t, turn])

      const openNewSession = React.useCallback(() => {
        const id = view?.newSessionId
        if (typeof id !== 'string' || id === '') return
        const api = getUiWorkspace?.()
        if (typeof api?.openSession !== 'function') return
        const key = `${String(sessionId)}:${id}`
        try {
          api.openSession(id)
          autoOpenedSessions.add(key)
          cancelAutoOpen(key)
        } catch {
          queueAutoOpen(id, key, getUiWorkspace, getSessions)
        }
      }, [getSessions, getUiWorkspace, sessionId, view?.newSessionId])

      if (view === undefined || view === null) {
        return h(
          'div',
          { className: 'dsh-handoff-root', 'data-session-id': sessionId },
          h('style', { key: 'dsh-handoff-styles' }, styles),
          h(
            'div',
            { className: 'dsh-handoff-bar dsh-handoff-bar-muted', title: t('noData') },
            h('span', { className: 'dsh-handoff-pip dsh-handoff-pip-muted', 'aria-hidden': 'true' }),
            h('span', { className: 'dsh-handoff-title' }, t('title')),
          ),
        )
      }

      return h(
        'div',
        { className: 'dsh-handoff-root', 'data-session-id': sessionId, ref: rootRef },
        h('style', { key: 'dsh-handoff-styles' }, styles),
        open &&
          h(
            'div',
            {
              className: 'dsh-handoff-pop',
              role: 'dialog',
              'aria-label': t(settingsOpen ? 'thresholdSettings' : 'aria'),
              style: { '--handoff-accent': accent },
            },
            h(
              'div',
              { className: 'dsh-handoff-pop-head' },
              h(
                'div',
                { className: 'dsh-handoff-pop-title' },
                h('strong', null, t(settingsOpen ? 'thresholdSettings' : 'title')),
                h('span', null, t(settingsOpen ? 'thresholdSettingsTitle' : 'subtitle')),
              ),
              h('button', {
                type: 'button',
                className: 'dsh-handoff-icon-button dsh-handoff-nav',
                ref: navRef,
                disabled: savingThresholds,
                'data-back': settingsOpen,
                'aria-label': t(settingsOpen ? 'thresholdBack' : 'thresholdSettings'),
                title: t(settingsOpen ? 'thresholdBack' : 'thresholdSettings'),
                onClick: () => setPanel(settingsOpen ? 'overview' : 'settings'),
              }, h(SettingsIcon, { back: settingsOpen })),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-handoff-icon-button',
                  'aria-label': t('close'),
                  disabled: savingThresholds,
                  onClick: closePanel,
                },
                '×',
              ),
            ),
            settingsOpen ? h(PanelThresholdSettings, {
              getConfigForms, t,
              onSavingChange: busy => setPanel(busy ? 'saving' : 'settings'),
            }) : overview(),
          ),
        stripButton(),
      )

      function overview() {
        const metrics = Array.isArray(view.metrics) ? view.metrics : []
        const allMetricsDisabled = metrics.length > 0 && metrics.every((metric) => metric?.enabled === false)
        return h(
            React.Fragment, null,
            h(
              'div',
              { className: 'dsh-handoff-status', style: { background: `color-mix(in srgb, ${accent} 9%, transparent)`, borderColor: `color-mix(in srgb, ${accent} 22%, transparent)` } },
              h('span', { className: 'dsh-handoff-dot', style: { background: accent } }),
              h(
                'div',
                { className: 'dsh-handoff-status-copy' },
                h('strong', { style: { color: accent } }, statusLabel),
                h('p', null, succeeded ? t('doneDesc') : allMetricsDisabled ? t('thresholdAllDisabledHint') : levelDesc(t, level)),
              ),
            ),
            h(
              'div',
              { className: 'dsh-handoff-metrics' },
              ...metrics.map((metric) =>
                h(MetricBar, { key: metric.id, id: metric.id, metric, view, t }),
              ),
            ),
            presets.length > 0 &&
              h(
                'div',
                { className: 'dsh-handoff-mode' },
                h(
                  'label',
                  { className: 'dsh-handoff-mode-label' },
                  t('mode'),
                  h(
                    'select',
                    {
                      className: 'dsh-handoff-mode-select',
                      value: preset,
                      onChange: (event) => setPreset(event.target.value),
                    },
                    h('option', { value: '' }, t('modeInherit')),
                    ...presets.map((row) =>
                      h(
                        'option',
                        { key: row.id, value: row.id, disabled: row.broken === true },
                        `${row.name ?? row.id}${row.isDefault === true ? ` · ${t('modeDefault')}` : ''}${row.broken === true ? t('modeBroken') : ''}`,
                      ),
                    ),
                  ),
                ),
                h('span', { className: 'dsh-handoff-mode-hint' }, t('modeHint')),
              ),
            h(
              'div',
              { className: 'dsh-handoff-prompt' },
              h(
                'div',
                { className: 'dsh-handoff-prompt-head' },
                h('strong', null, t('promptTitle')),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-handoff-link',
                    onClick: editing ? () => setEditing(false) : beginEditPrompt,
                  },
                  editing ? t('promptCollapse') : t('promptEdit'),
                ),
              ),
              editing
                ? h(
                    'div',
                    { className: 'dsh-handoff-prompt-editor' },
                    h('textarea', {
                      className: 'dsh-handoff-prompt-input',
                      value: draftPrompt,
                      rows: 6,
                      maxLength: PROMPT_MAX_CHARS,
                      placeholder: defaultPrompt,
                      'aria-label': t('promptTitle'),
                      onChange: (event) => setDraftPrompt(event.target.value),
                    }),
                    h('p', { className: 'dsh-handoff-prompt-hint' }, t('promptHint')),
                    h(
                      'div',
                      { className: 'dsh-handoff-prompt-actions' },
                      h(
                        'button',
                        { type: 'button', className: 'dsh-handoff-link', onClick: resetPrompt },
                        t('promptReset'),
                      ),
                      h(
                        'button',
                        { type: 'button', className: 'dsh-handoff-button dsh-handoff-button-secondary', onClick: savePrompt },
                        t('promptSave'),
                      ),
                    ),
                  )
                : h('p', { className: 'dsh-handoff-prompt-current' }, promptSource),
            ),
            h(
              'div',
              { className: 'dsh-handoff-flow' },
              h('span', null, t('step1')),
              h('span', { className: 'dsh-handoff-arrow' }, '→'),
              h('span', null, t('step2')),
              h('span', { className: 'dsh-handoff-arrow' }, '→'),
              h('span', null, t('step3')),
            ),
            h(
              'div',
              { className: 'dsh-handoff-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-handoff-button dsh-handoff-button-secondary',
                  onClick: closePanel,
                },
                t('later'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-handoff-button dsh-handoff-button-primary',
                  style: { background: accent },
                  onClick: canOpen ? openNewSession : requestHandoff,
                  disabled: canOpen ? false : inputActions === undefined || succeeded || pending,
                  title: inputActions === undefined ? t('unavailable') : undefined,
                },
                canOpen ? t('openNew') : succeeded ? t('done') : pending ? t('handoff') : level === 'low' ? t('early') : t('now'),
              ),
            ),
            h('p', { className: 'dsh-handoff-note' }, t('note')),
        )
      }

      function stripButton() {
        return h(
          'button',
          {
            type: 'button',
            className: 'dsh-handoff-bar',
            ref: barRef,
            disabled: savingThresholds,
            'data-level': succeeded ? 'done' : pending ? 'pending' : level,
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': canOpen
              ? t('openNew')
              : `${t('title')} · ${t('context')} ${pct(ratio)} · ${t('turns')} ${turn} · ${t('steps')} ${step}`,
            title: canOpen
              ? `${t('openNew')} · ${view.newSessionId}`
              : `${levelLabel(t, level)} · ${t('context')} ${pct(ratio)} · ${t('turns')} ${turn} · ${t('steps')} ${step}`,
            style: { color: accent },
            onClick: canOpen ? openNewSession : () => setPanel(open ? null : 'overview'),
          },
          h('span', {
            className: 'dsh-handoff-pip',
            'data-level': pipLevel,
            'aria-hidden': 'true',
            style: { background: pipColor },
          }),
          h('span', { className: 'dsh-handoff-title' }, canOpen ? t('openNew') : t('title')),
        )
      }
    }

    const styles = `      .dsh-handoff-root {
        position: relative;
        display: inline-flex;
        align-items: center;
        margin-left: auto;
        width: auto;
        min-height: 0;
        font-family: inherit;
        color: var(--dsw-alias-label-primary, #1a1a1a);
      }
      .dsh-handoff-bar {
        display: inline-flex;
        align-items: center;
        width: auto;
        min-height: 18px;
        margin: 0;
        padding: 0 4px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }
      .dsh-handoff-bar:hover {
        background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.05));
      }
      .dsh-handoff-bar:focus-visible {
        outline: 2px solid var(--dsw-static-blue-500, #2563eb);
        outline-offset: 1px;
      }
      .dsh-handoff-bar-muted { cursor: default; opacity: .55; }
      .dsh-handoff-title {
        font-size: 12px;
        font-weight: 500;
        line-height: 18px;
        white-space: nowrap;
      }
      .dsh-handoff-pip {
        display: inline-block;
        flex: 0 0 auto;
        width: 6px;
        height: 6px;
        margin-right: 6px;
        border-radius: 999px;
        background: var(--dsw-alias-state-success-primary, #16a34a);
      }
      .dsh-handoff-pip[data-level="recommended"],
      .dsh-handoff-pip[data-level="urgent"],
      .dsh-handoff-pip[data-level="pending"] {
        animation: dsh-handoff-pulse 1.8s ease-in-out infinite;
      }
      @keyframes dsh-handoff-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: .55; }
      }
      @media (prefers-reduced-motion: reduce) {
        .dsh-handoff-pip { animation: none !important; }
      }
      .dsh-handoff-pip-muted { background: var(--dsw-alias-label-tertiary, rgba(0,0,0,.28)); }
      .dsh-handoff-pop {
        position: absolute;
        box-sizing: border-box;
        right: 0;
        bottom: calc(100% + 6px);
        left: auto;
        width: min(360px, calc(100vw - 24px));
        z-index: 40;
        max-height: min(62vh, 560px);
        max-height: min(62dvh, 560px);
        overflow: auto;
        overscroll-behavior: contain;
        padding: 14px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12));
        border-radius: 12px;
        background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base, #fff));
        box-shadow: 0 12px 32px rgba(0, 0, 0, .18);
      }
      .dsh-handoff-pop-head {
        display: flex;
        align-items: center;
        gap: 4px;
        margin-bottom: 10px;
      }
      .dsh-handoff-pop-title { flex: 1; display: flex; flex-direction: column; gap: 2px; }
      .dsh-handoff-nav[data-back="true"] { order: -1; }
      .dsh-handoff-pop-title strong { font-size: 13px; }
      .dsh-handoff-pop-title span {
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.55));
        font-size: 11px;
      }
      .dsh-handoff-icon-button {
        display: inline-grid;
        place-items: center;
        width: 32px;
        height: 32px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.55));
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }
      .dsh-handoff-icon-button:disabled { opacity: .5; cursor: default; }
      .dsh-handoff-icon-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .dsh-handoff-status {
        display: flex;
        align-items: flex-start;
        gap: 9px;
        padding: 9px 10px;
        border: 1px solid;
        border-radius: 9px;
        margin-bottom: 12px;
      }
      .dsh-handoff-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        margin-top: 4px;
        flex: 0 0 auto;
      }
      .dsh-handoff-status-copy { display: flex; flex-direction: column; gap: 3px; }
      .dsh-handoff-status-copy strong { font-size: 12px; }
      .dsh-handoff-status-copy p {
        margin: 0;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.65));
        font-size: 11px;
        line-height: 1.5;
      }
      .dsh-handoff-metrics { display: flex; flex-direction: column; gap: 9px; margin-bottom: 12px; }
      .dsh-handoff-mode {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-bottom: 12px;
        font-size: 11px;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.65));
      }
      .dsh-handoff-mode-label { display: inline-flex; align-items: center; gap: 6px; }
      .dsh-handoff-mode-select {
        min-height: 26px;
        max-width: 190px;
        padding: 0 6px;
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.14));
        border-radius: 7px;
        background: var(--dsw-alias-bg-layer-1, #fff);
        color: var(--dsw-alias-label-primary, #1a1a1a);
        font: inherit;
        font-size: 11px;
    }
      .dsh-handoff-mode-hint { font-size: 10px; opacity: .75; }
      .dsh-handoff-metric-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        margin-bottom: 4px;
        font-size: 11px;
      }
      .dsh-handoff-metric-label { color: var(--dsw-alias-label-secondary, rgba(0,0,0,.65)); }
      .dsh-handoff-metric-value strong { font-size: 11px; }
      .dsh-handoff-metric-soft { color: var(--dsw-alias-label-secondary, rgba(0,0,0,.45)); }
      .dsh-handoff-metric-disabled .dsh-handoff-metric-label,
      .dsh-handoff-metric-disabled .dsh-handoff-metric-value { color: var(--dsw-alias-label-tertiary, rgba(0,0,0,.4)); }
      .dsh-handoff-track {
        position: relative;
        height: 5px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.08));
        overflow: hidden;
      }
      .dsh-handoff-fill {
        position: absolute;
        left: 0;
        top: 0;
        bottom: 0;
        border-radius: 999px;
        transition: width .18s ease, background .18s ease;
      }
      .dsh-handoff-marker {
        position: absolute;
        top: -2px;
        bottom: -2px;
        width: 1px;
        background: var(--dsw-alias-label-secondary, rgba(0,0,0,.35));
        opacity: .6;
      }
      .dsh-handoff-prompt {
        margin-bottom: 10px;
        padding: 9px 10px;
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.1));
        border-radius: 9px;
      }
      .dsh-handoff-prompt-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .dsh-handoff-prompt-head strong { font-size: 11px; }
      .dsh-handoff-link {
        padding: 0 2px;
        border: 0;
        background: transparent;
        color: var(--dsw-static-blue-500, #2563eb);
        font: inherit;
        font-size: 11px;
        cursor: pointer;
      }
      .dsh-handoff-link:hover { text-decoration: underline; }
      .dsh-handoff-prompt-current {
        margin: 4px 0 0;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.6));
        font-size: 10px;
        line-height: 1.5;
      }
      .dsh-handoff-prompt-editor { display: flex; flex-direction: column; gap: 6px; margin-top: 7px; }
      .dsh-handoff-prompt-input {
        width: 100%;
        box-sizing: border-box;
        min-height: 84px;
        max-height: 200px;
        padding: 7px 8px;
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.16));
        border-radius: 7px;
        background: var(--dsw-alias-bg-layer-1, #fff);
        color: var(--dsw-alias-label-primary, #1a1a1a);
        font: inherit;
        font-size: 11px;
        line-height: 1.5;
        resize: vertical;
      }
      .dsh-handoff-prompt-input:focus-visible {
        outline: 2px solid var(--dsw-static-blue-500, #2563eb);
        outline-offset: 1px;
      }
      .dsh-handoff-prompt-hint {
        margin: 0;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.55));
        font-size: 10px;
        line-height: 1.5;
      }
      .dsh-handoff-prompt-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .dsh-handoff-flow {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 5px;
        margin-bottom: 12px;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.65));
        font-size: 11px;
      }      .dsh-handoff-arrow { opacity: .5; }
      .dsh-handoff-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .dsh-handoff-button {
        min-height: 30px;
        padding: 0 12px;
        border-radius: 8px;
        font: inherit;
        font-size: 12px;
        cursor: pointer;
      }
      .dsh-handoff-button:disabled { opacity: .5; cursor: default; }
      .dsh-handoff-button-secondary {
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12));
        background: transparent;
        color: var(--dsw-alias-label-primary, #1a1a1a);
      }
      .dsh-handoff-button-secondary:hover { background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04)); }
      .dsh-handoff-button-primary {
        border: 1px solid transparent;
        color: #fff;
      }
      .dsh-handoff-button-primary:hover { filter: brightness(1.05); }
      .dsh-handoff-note {
        margin: 9px 0 0;
        color: var(--dsw-alias-label-secondary, rgba(0,0,0,.5));
        font-size: 10px;
        line-height: 1.5;
      }
      .dsh-handoff-config {
        display: flex;
        flex-direction: column;
        gap: 12px;
        color: var(--dsw-alias-label-primary, #1a1a1a);
      }
      .dsh-handoff-config-title { margin: 0; font-size: 16px; font-weight: 600; }
      .dsh-handoff-config-note,
      .dsh-handoff-config-message { margin: 0; color: var(--dsw-alias-label-secondary, rgba(0,0,0,.65)); font-size: 12px; line-height: 1.5; }
      .dsh-handoff-config-message { color: var(--dsw-alias-state-error-primary, #dc2626); }
      .dsh-handoff-config-group {
        min-width: 0;
        margin: 0;
        padding: 12px;
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12));
        border-radius: 10px;
      }
      .dsh-handoff-config-group legend { padding: 0 4px; font-size: 13px; font-weight: 600; }
      .dsh-handoff-config-legend { display: inline-flex; align-items: center; gap: 8px; }
      .dsh-handoff-config-group[data-enabled="false"] .dsh-handoff-row-label,
      .dsh-handoff-config-group[data-enabled="false"] .dsh-handoff-config-field span,
      .dsh-handoff-matrix tr[data-enabled="false"] .dsh-handoff-row-label { color: var(--dsw-alias-label-tertiary, rgba(0,0,0,.4)); }
      .dsh-handoff-matrix {
        table-layout: fixed;
        width: 100%;
        border-collapse: collapse;
        font-size: 12px;
        font-variant-numeric: tabular-nums;
      }
      .dsh-handoff-matrix-label-col { width: 24%; }
      .dsh-handoff-matrix th { font-weight: 500; overflow-wrap: anywhere; text-align: center; }
      .dsh-handoff-matrix th[scope="row"] { text-align: start; vertical-align: middle; }
      .dsh-handoff-matrix-rowhead { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
      .dsh-handoff-row-label { line-height: 1.25; }
      .dsh-handoff-matrix :is(td, th) { padding: 3px; }
      .dsh-handoff-cell input { text-align: center; }
      .dsh-handoff-switch {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: flex-start;
        flex: 0 0 auto;
        min-width: 32px;
        min-height: 22px;
        cursor: pointer;
      }
      .dsh-handoff-switch input {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        min-height: 0;
        margin: 0;
        padding: 0;
        opacity: 0;
        cursor: pointer;
      }
      .dsh-handoff-switch input:disabled { cursor: default; }
      .dsh-handoff-switch-track {
        position: relative;
        display: inline-block;
        width: 30px;
        height: 18px;
        border-radius: 999px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.2));
        background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.14));
        box-sizing: border-box;
        transition: background .15s ease, border-color .15s ease;
        pointer-events: none;
      }
      .dsh-handoff-switch-track::after {
        content: '';
        position: absolute;
        top: 2px;
        left: 2px;
        width: 12px;
        height: 12px;
        border-radius: 999px;
        background: #fff;
        box-shadow: 0 1px 2px rgba(0,0,0,.22);
        transition: transform .15s ease;
      }
      .dsh-handoff-switch input:checked + .dsh-handoff-switch-track {
        border-color: var(--dsw-static-blue-500, #2563eb);
        background: var(--dsw-static-blue-500, #2563eb);
      }
      .dsh-handoff-switch input:checked + .dsh-handoff-switch-track::after {
        transform: translateX(12px);
      }
      .dsh-handoff-switch input:disabled + .dsh-handoff-switch-track { opacity: .5; }
      .dsh-handoff-switch input:focus-visible + .dsh-handoff-switch-track {
        outline: 2px solid var(--dsw-alias-label-primary);
        outline-offset: 2px;
      }
      .dsh-handoff-config-actions { display: flex; align-items: stretch; flex-wrap: wrap; gap: 8px; }
      .dsh-handoff-pop .dsh-handoff-config-actions { justify-content: space-between; }
      .dsh-handoff-config-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
      .dsh-handoff-config-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; color: var(--dsw-alias-label-secondary, rgba(0,0,0,.65)); font-size: 11px; }
      .dsh-handoff-config-field input,
      .dsh-handoff-cell input {
        box-sizing: border-box;
        width: 100%;
        min-height: 32px;
        padding: 4px 8px;
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.16));
        border-radius: 7px;
        background: var(--dsw-alias-bg-layer-1, #fff);
        color: var(--dsw-alias-label-primary, #1a1a1a);
        font: inherit;
        font-size: 13px;
      }
      .dsh-handoff-config :is(input, button):focus-visible,
      .dsh-handoff-icon-button:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 1px; }
      .dsh-handoff-config input:not([type="checkbox"])[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
      .dsh-handoff-config input:not([type="checkbox"]):disabled { opacity: .6; }
      .dsh-handoff-matrix input { min-width: 0; padding-inline: 2px; }
      .dsh-handoff-config-unit { margin-top: -29px; margin-inline-start: auto; padding-inline-end: 8px; pointer-events: none; }
      .dsh-handoff-config-save {
        align-self: flex-start;
        min-height: 32px;
        padding: 0 14px;
        border: 0;
        border-radius: 8px;
        background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
        color: var(--dsw-alias-label-primary-foreground);
        font: inherit;
        font-size: 12px;
        cursor: pointer;
      }
      .dsh-handoff-config-save:disabled { opacity: .5; cursor: default; }
      @media (pointer: coarse) {
        .dsh-handoff-icon-button { width: 44px; height: 44px; }
        .dsh-handoff-config input:not([type="checkbox"]) { min-height: 44px; font-size: 16px; }
        .dsh-handoff-switch { min-width: 44px; min-height: 44px; }
        .dsh-handoff-config-actions button { min-height: 44px; }
      }
      @media (max-width: 520px) {
        .dsh-handoff-config-grid { grid-template-columns: 1fr; }
      }
    `

    return {
      // Only the slot registry is required. locale, uiWorkspace and sessions are
      // read defensively so a newer Web shell that renames one cannot stop the
      // strip from mounting.
      inject: ['slots'],
      apply(ctx) {
        const locale = serviceOf(ctx, 'locale')
        const getUiWorkspace = () => serviceOf(ctx, 'uiWorkspace')
        const getSessions = () => serviceOf(ctx, 'sessions')
        const getConfigForms = () => serviceOf(ctx, 'configForms')
        const translate = locale?.bind?.('session-handoff')
        const t = (key) => {
          if (typeof translate === 'function') {
            try {
              const value = translate(key)
              if (typeof value === 'string' && value !== '') return value
            } catch {}
          }
          return DICT.zh[key] ?? key
        }

        ctx.effect(() => {
          const disposers = []
          try {
            disposers.push(locale.register('session-handoff', 'zh', DICT.zh))
            disposers.push(locale.register('session-handoff', 'en', DICT.en))
          } catch (error) {
            ctx.logger?.warn?.(`session-handoff ui: locale registration skipped: ${String(error)}`)
          }
          return () => {
            for (const dispose of disposers.reverse()) {
              try {
                dispose?.()
              } catch {}
            }
          }
        }, 'session-handoff ui strings')

        ctx.effect(() => () => {
          for (const key of pendingAutoOpens.keys()) cancelAutoOpen(key)
        }, 'session-handoff pending navigation')

        try {
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.composer.dock',
                id: ROW_ID,
                order: 2,
              },
              (props) =>
                h(HandoffStrip, {
                  ...props,
                  t,
                  getUiWorkspace,
                  getSessions,
                  getConfigForms,
                }),
            ),
          )
        } catch (error) {
          ctx.logger?.warn?.(`session-handoff ui: composer dock unavailable (${String(error)}); the strip stays hidden`)
        }

        try {
          ctx.slots.inject('plugins.row.config', () =>
            ctx.slots.register(
              {
                name: 'plugins.row.config',
                key: `dsh-handoff-session#${ROW_ID}`,
                locale: 'session-handoff',
              },
              (props) => props.view === 'summary'
                ? t('thresholdSettingsTitle')
                : h(ThresholdSettings, { ...props, t }),
            ),
          )
        } catch (error) {
          ctx.logger?.warn?.(`session-handoff ui: plugin configuration page unavailable (${String(error)})`)
        }
      },
    }
  },
})

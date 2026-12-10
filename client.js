// Browser entry for the DSH module loader. React is supplied by the host.
window.__ModuleLoader__.load({
  id: '@muou000/dsh-antigravity',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react')
    const { z } = require('zod')
    const packageName = '@muou000/dsh-antigravity'
    const slot = 'settings.section'
    const locale = 'antigravity.settings'
    const codec = (name, schema) => ({
      mode: 'strict', typeSymbol: `${packageName}#${name}`, create: () => schema,
      get jsonSchema() { return z.toJSONSchema(schema) },
    })
    const parameter = (name, valueCodec) => ({ name, wire: name, source: 'json', codec: valueCodec, strictCodec: valueCodec })
    const authorizationLimit = 16 * 1024
    const attemptId = parameter('id', codec('attemptId', z.uuidv4()))
    const completed = codec('completed', z.literal(true))
    const method = (name, parameters, result) => ({
      id: `${packageName}#antigravity/${name}`, service: 'antigravity', namespace: 'antigravity', method: name,
      invocation: { kind: 'direct' }, parameters, result,
    })
    const contribution = {
      package: packageName,
      descriptors: [
        method('settingsNamespace', [], codec('settingsNamespace', z.string().min(1))),
        method('models', [parameter('refresh', codec('refresh', z.boolean()))], codec('models', z.array(z.strictObject({
          id: z.string(), name: z.string(),
        })))),
        method('status', [parameter('refresh', codec('refresh', z.boolean()))], codec('status', z.strictObject({
          cli: z.enum(['ready', 'missing', 'failed']),
          version: z.string().optional(),
          catalog: z.enum(['acp', 'cli', 'auth', 'unavailable', 'unknown']),
          quota: z.strictObject({
            state: z.enum(['available', 'auth', 'unsupported', 'unavailable']),
            updatedAt: z.int().positive().optional(),
            groups: z.array(z.strictObject({
              name: z.string(),
              windows: z.array(z.strictObject({
                label: z.string(),
                remainingPercent: z.number().min(0).max(100).optional(),
                resetAt: z.int().positive().optional(),
              })),
            })),
          }),
        }))),
        method('beginLogin', [attemptId], codec('login', z.strictObject({
          id: z.uuidv4(), url: z.url({ protocol: /^https$/ }), expiresAt: z.int().positive(),
        }))),
        method('submitLogin', [attemptId, parameter('value', codec('authorization', z.string().max(authorizationLimit)))], completed),
        method('cancelLogin', [attemptId], completed),
      ],
    }
    const dictionaries = {
      en: {
        account: 'Google account', accountHelp: 'Sign in to authorize Antigravity on this host.',
        login: 'Sign in with Google', starting: 'Opening Google sign-in…',
        loginStay: 'Keep this settings page open until sign-in finishes. If you switch sections or close settings before it finishes, start sign-in again when you return.',
        paste: 'Authorization code or full callback URL', open: 'Browser didn’t open? Open Google sign-in',
        submit: 'Finish sign-in', submitting: 'Finishing sign-in…', cancel: 'Cancel', signedIn: 'Signed in to Antigravity.', signInAgain: 'Sign in again',
        beginFailed: 'Could not start sign-in. Try again.', agyUnavailable: 'Could not start agy. Check that agy is on the DSH Host PATH.',
        agyFailed: 'The agy sign-in process stopped. Check agy on the Host, then start a new sign-in.',
        timedOut: 'agy did not return a sign-in link in time. Check agy on the Host and try again.',
        authRejected: 'Authorization did not complete. Start a new sign-in and use its new code or callback URL.',
        submitFailed: 'Could not confirm sign-in. Check your connection before starting again.',
        expiresAt: 'Sign-in expires at', secureContext: 'A secure browser connection is required to start sign-in.',
        cancelFailed: 'Could not confirm cancellation. The sign-in attempt will expire.', cancelling: 'Cancelling sign-in…',
        invalidCode: 'Paste the code or the full callback URL from this sign-in, then try again.',
        busy: 'A Google sign-in is already in progress. Finish or cancel it before starting another.',
        expired: 'This sign-in has expired. Start again to get a new authorization link.',
        models: 'Antigravity models', loading: 'Loading models…', settingsLoading: 'Reading model settings…', refresh: 'Refresh models',
        changes: 'Enabled models appear in the conversation model picker. Switches save automatically. The subagent uses its ACP session default if enabled, or the first enabled model in the list.',
        subagent: 'Antigravity subagent', subagentHelp: 'Allow DSH to delegate separate tasks to Antigravity through antigravity_agent.',
        subagentDisabled: 'The Antigravity subagent is disabled.',
        quota: 'Account quota', quotaRefresh: 'Refresh quota', quotaLoading: 'Checking account quota…',
        quotaAuth: 'Sign in with Google to see account quota.', quotaUnsupported: 'This agy installation does not report account quota.',
        quotaUnavailable: 'Account quota is temporarily unavailable.', quotaEmpty: 'Antigravity did not return any quota windows.',
        statusFailed: 'Could not read Antigravity status. Refresh to try again.', quotaUpdated: 'Last successful update',
        quotaFiveHour: '5-hour quota', quotaWeekly: 'Weekly quota', quotaRemaining: '{percent} remaining',
        quotaRemainingUnknown: 'Remaining quota unknown', quotaReset: 'Resets', quotaResetUnknown: 'Reset time unknown',
        diagnostics: 'Connection diagnostics', diagnosticCli: 'agy CLI', diagnosticCatalog: 'Model catalog',
        cliReady: 'Ready', cliMissing: 'Not found on the Host PATH', cliFailed: 'Could not run on the Host',
        catalogAcp: 'ACP', catalogCli: 'agy models (fallback)', catalogAuth: 'Sign-in required',
        catalogUnavailable: 'Unavailable', statusUnknown: 'Unknown', formatLocale: 'en',
        enabledCount: '{enabled} of {total} enabled',
        allOff: 'Enable at least one Antigravity model.',
        empty: 'Antigravity did not return any models.', unavailable: 'Not in the current catalog',
        loadFailed: 'Could not load the model list. Check your sign-in and refresh.',
        refreshFailed: 'Could not refresh the model list. Showing the last loaded list.',
        readOnly: 'Model settings are read-only in this profile.', settingsFailed: 'Could not read model settings. Refresh to try again.',
        saveFailed: 'Could not save this switch. Refresh and try again.', saving: 'Saving…',
        nav: 'Antigravity', pageTitle: 'Antigravity settings',
        agentTipBefore: 'Select Antigravity in the conversation model picker to chat directly. To delegate a separate task, ask “Use the Antigravity subagent to summarize the attached notes in three bullets.” You can also ask DSH to call ', agentTipAfter: '.',
      },
      zh: {
        account: 'Google 账号', accountHelp: '通过 Google 为此主机上的 Antigravity 授权。',
        login: '使用 Google 登录', starting: '正在打开 Google 登录页面…',
        loginStay: '登录期间请保留此设置页；切换到其他设置项或关闭设置会结束当前登录流程，未完成时需重新开始。',
        paste: '授权码或完整回调地址', open: '浏览器未自动打开？打开 Google 登录页面',
        submit: '完成登录', submitting: '正在完成登录…', cancel: '取消', signedIn: '已登录 Antigravity。', signInAgain: '重新登录',
        beginFailed: '无法启动登录，请重试。', agyUnavailable: '无法启动 agy。请确认 DSH Host 能通过 PATH 找到 agy。',
        agyFailed: 'agy 登录进程已停止。请检查 Host 上的 agy，然后重新登录。',
        timedOut: '等待 agy 返回登录链接超时。请检查 Host 上的 agy，然后重试。',
        authRejected: '授权未完成。请重新登录，并使用新返回的授权码或回调地址。',
        submitFailed: '无法确认登录结果。请检查连接，再尝试重新登录。',
        expiresAt: '登录有效期至', secureContext: '请使用安全的浏览器连接以启动登录。',
        cancelFailed: '无法确认是否已取消，本次登录请求将在超时后失效。', cancelling: '正在取消登录…',
        invalidCode: '请粘贴本次登录返回的授权码或完整回调地址，然后重试。',
        busy: '已有 Google 登录正在进行。请先完成或取消该登录，再重新开始。',
        expired: '本次登录已过期。请重新登录，获取新的授权链接。',
        models: 'Antigravity 模型', loading: '正在加载模型…', settingsLoading: '正在读取模型设置…', refresh: '刷新模型',
        changes: '已启用的模型会出现在对话模型选择器中。开关自动保存。子代理优先使用其 ACP 会话的默认模型，若该模型已关闭，则使用列表中第一个已启用的模型。',
        subagent: 'Antigravity 子代理', subagentHelp: '允许 DSH 通过 antigravity_agent 将独立任务委派给 Antigravity。',
        subagentDisabled: 'Antigravity 子代理已关闭。',
        quota: '账户额度', quotaRefresh: '刷新额度', quotaLoading: '正在查询账户额度…',
        quotaAuth: '使用 Google 登录后可查看账户额度。', quotaUnsupported: '当前安装的 agy 不提供账户额度。',
        quotaUnavailable: '账户额度暂时无法获取。', quotaEmpty: 'Antigravity 未返回任何额度周期。',
        statusFailed: '无法获取 Antigravity 状态，请刷新后重试。', quotaUpdated: '最近成功更新',
        quotaFiveHour: '5 小时额度', quotaWeekly: '每周额度', quotaRemaining: '剩余 {percent}',
        quotaRemainingUnknown: '剩余额度未知', quotaReset: '重置时间', quotaResetUnknown: '重置时间未知',
        diagnostics: '连接诊断', diagnosticCli: 'agy CLI', diagnosticCatalog: '模型目录',
        cliReady: '就绪', cliMissing: 'Host PATH 中未找到', cliFailed: '无法在 Host 上运行',
        catalogAcp: 'ACP', catalogCli: 'agy models（回退）', catalogAuth: '需要登录',
        catalogUnavailable: '不可用', statusUnknown: '未知', formatLocale: 'zh-CN',
        enabledCount: '已启用 {enabled} / {total}',
        allOff: '请至少启用一个 Antigravity 模型。',
        empty: 'Antigravity 未返回任何模型。', unavailable: '当前目录不可用',
        loadFailed: '无法获取模型列表。请确认登录状态后刷新。',
        refreshFailed: '模型列表刷新失败，当前显示上次加载的结果。',
        readOnly: '当前配置中的模型设置为只读。', settingsFailed: '无法读取模型设置，请刷新后重试。',
        saveFailed: '未能保存此开关，请刷新后重试。', saving: '正在保存…',
        nav: 'Antigravity', pageTitle: 'Antigravity 设置',
        agentTipBefore: '在对话模型选择器中选择 Antigravity 即可直接对话。需要单独委派任务时，可以说「用 Antigravity 子代理把附件中的笔记总结成三条要点。」也可以让 DSH 调用 ', agentTipAfter: '。',
      },
    }
    const settingsStyles = `
      .agy-settings {
        display: grid;
        gap: 14px;
        min-width: 0;
        container: agy-settings / inline-size;
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        line-height: 1.5;
      }
      .agy-settings :is(h3, h4, h5, p, ul, dl, dd) { margin: 0; }
      .agy-settings .agy-title { font-size: 20px; line-height: 1.35; font-weight: 650; }
      .agy-settings .agy-card {
        min-width: 0;
        border: 1px solid var(--dsw-alias-border-l3);
        border-radius: 14px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .agy-settings .agy-account, .agy-settings .agy-model-header, .agy-settings .agy-quota { padding: 13px 16px; }
      .agy-settings .agy-account, .agy-settings .agy-login-form, .agy-settings .agy-quota { display: grid; gap: 10px; }
      .agy-settings .agy-model-header { display: grid; gap: 5px; }
      .agy-settings .agy-item-heading { font-size: 15px; line-height: 1.4; font-weight: 600; }
      .agy-settings .agy-toolbar, .agy-settings .agy-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px 12px;
      }
      .agy-settings .agy-toolbar { justify-content: space-between; }
      .agy-settings .agy-account-copy { flex: 1 1 175px; }
      .agy-settings .agy-note { color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .agy-settings .agy-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 34px;
        padding: 5px 11px;
        border: 1px solid var(--dsw-alias-border-l3);
        border-radius: 8px;
        background: transparent;
        color: inherit;
        font: inherit;
        font-weight: 500;
        cursor: pointer;
      }
      .agy-settings .agy-button[data-primary] {
        border-color: transparent;
        background: var(--dsw-alias-button-primary-fill);
        color: var(--dsw-alias-label-primary-foreground);
      }
      .agy-settings .agy-button:enabled:not([aria-disabled='true']):hover { background: var(--dsw-alias-interactive-bg-hover); }
      .agy-settings .agy-button[data-primary]:enabled:hover { background: var(--dsw-alias-button-primary-hover); }
      .agy-settings .agy-button:is(:disabled, [aria-disabled='true']) { opacity: .63; cursor: default; }
      .agy-settings :is(.agy-button, .agy-input, .agy-link):focus-visible,
      .agy-settings .agy-switch-input:focus-visible + .agy-switch-track {
        outline: 2px solid var(--dsw-alias-state-business-primary);
        outline-offset: 2px;
      }
      .agy-settings .agy-link { color: var(--dsw-alias-link); text-decoration: underline; text-underline-offset: 3px; }
      .agy-settings .agy-login-form {
        padding: 12px;
        border-radius: 10px;
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .agy-settings .agy-login-label { display: grid; gap: 5px; font-weight: 500; }
      .agy-settings .agy-input {
        box-sizing: border-box;
        width: 100%;
        min-width: 0;
        min-height: 36px;
        padding: 6px 9px;
        border: 1px solid var(--dsw-alias-border-l4);
        border-radius: 8px;
        background: var(--dsw-alias-bg-layer-1);
        color: inherit;
        font: inherit;
      }
      .agy-settings .agy-count {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 999px;
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-secondary);
        font-size: 11px;
        font-variant-numeric: tabular-nums;
      }
      .agy-settings .agy-models { padding: 0; list-style: none; }
      .agy-settings .agy-model-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 44px;
        align-items: center;
        gap: 4px 14px;
        padding: 7px 16px;
        border-top: 1px solid var(--dsw-alias-border-l2);
      }
      .agy-settings .agy-model-row:last-child { border-radius: 0 0 13px 13px; }
      @media (hover: hover) {
        .agy-settings .agy-model-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
      }
      .agy-settings .agy-model-name { min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
      .agy-settings .agy-model-id {
        display: block;
        color: var(--dsw-alias-label-secondary);
        font: 11px/1.45 ui-monospace, Consolas, monospace;
      }
      .agy-settings .agy-quota-groups { display: grid; gap: 8px; padding: 0; list-style: none; }
      .agy-settings .agy-quota-group {
        min-width: 0;
        padding: 9px 12px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        overflow-wrap: anywhere;
      }
      .agy-settings .agy-status-heading { font-size: 13px; font-weight: 600; }
      .agy-settings .agy-status-details {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 8px 16px;
        padding-top: 6px;
        font-variant-numeric: tabular-nums;
        overflow-wrap: anywhere;
      }
      .agy-settings .agy-status-details dt { font-weight: 500; }
      .agy-settings .agy-quota-progress {
        height: 4px;
        margin: 4px 0;
        overflow: hidden;
        border-radius: 999px;
        background: var(--dsw-alias-bg-overlay);
      }
      .agy-settings .agy-quota-progress > span {
        display: block;
        height: 100%;
        background: var(--dsw-alias-state-business-primary);
      }
      .agy-settings .agy-diagnostics { border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 9px; }
      .agy-settings .agy-switch {
        grid-column: 2;
        grid-row: 1;
        justify-self: end;
        position: relative;
        display: grid;
        place-items: center;
        width: 44px;
        height: 32px;
      }
      .agy-settings .agy-switch-input {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        margin: 0;
        opacity: 0;
        cursor: pointer;
      }
      .agy-settings .agy-switch-track {
        box-sizing: border-box;
        display: flex;
        align-items: center;
        width: 34px;
        height: 20px;
        padding: 2px;
        border: 1px solid var(--dsw-alias-border-l4);
        border-radius: 999px;
        background: var(--dsw-alias-bg-overlay);
        pointer-events: none;
      }
      .agy-settings .agy-switch-track::before {
        width: 14px;
        height: 14px;
        border-radius: 50%;
        background: var(--dsw-alias-label-secondary);
        content: '';
      }
      .agy-settings .agy-switch-input:checked + .agy-switch-track { background: var(--dsw-alias-button-primary-fill); }
      .agy-settings .agy-switch-input:checked + .agy-switch-track::before {
        translate: 14px 0;
        background: var(--dsw-alias-label-primary-foreground);
      }
      .agy-settings .agy-switch-input:is(:disabled, [aria-disabled='true']) { cursor: default; }
      .agy-settings .agy-switch-input:is(:disabled, [aria-disabled='true']) + .agy-switch-track { opacity: .6; }
      .agy-settings .agy-model-status {
        display: grid;
        gap: 5px;
        padding: 9px 16px;
        border-top: 1px solid var(--dsw-alias-border-l2);
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .agy-settings .agy-row-error { grid-column: 1 / -1; }
      .agy-settings .agy-error { color: var(--dsw-alias-state-error-primary); }
      .agy-settings .agy-tip {
        padding: 10px 12px;
        border-radius: 10px;
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .agy-settings .agy-tip code { color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
      .agy-settings .agy-refresh-icon { font-size: 17px; line-height: 1; }
      @container agy-settings (max-width: 470px) {
        .agy-settings .agy-model-row { column-gap: 8px; }
        .agy-settings .agy-status-details { grid-template-columns: minmax(0, 1fr); }
      }
      @media (forced-colors: active) {
        .agy-settings .agy-switch-input { opacity: 1; inset: auto; position: static; width: auto; height: auto; }
        .agy-settings .agy-switch-track { display: none; }
      }
    `
    const button = (label, props, icon) => h('button', { type: 'button', className: 'agy-button', ...props }, icon, label)
    const message = (text, error = false, className = 'agy-note') => h('p', {
      role: error ? 'alert' : 'status', className: error ? `${className} agy-error` : className,
    }, text)

    function unwrap(result) {
      if (!result.ok) throw Object.assign(new Error(result.error.code), { code: result.error.code })
      return result.value
    }

    function bindOperations(ctx) {
      const api = ctx.remote.antigravity
      const settings = ctx.remote.settings
      async function readSettings(ns) {
        ns ??= unwrap(await api.settingsNamespace())
        const { namespaces, writable } = unwrap(await settings.describe())
        const view = namespaces.find(item => item.ns === ns)
        if (!view) throw new Error('settings/missing-namespace')
        return { view, writable }
      }
      function disabledIds(view) {
        return view?.value?.disabledModels ?? []
      }
      function subagentEnabled(view) {
        return view?.value?.subagentEnabled !== false
      }
      async function setSubagentEnabled(snapshot, enabled) {
        const ns = snapshot.view.ns
        for (let attempt = 0; ; attempt++) {
          if (!snapshot.writable) throw new Error('settings/read-only')
          if (subagentEnabled(snapshot.view) === enabled) return snapshot
          const op = { op: 'set', path: ['subagentEnabled'], value: enabled }
          const result = await settings.mutate(ns, [op], snapshot.view.revision)
          if (result.ok) return { writable: true, view: result.value }
          if (result.error.code !== 'settings/conflict' || attempt > 0) throw new Error(result.error.code)
          snapshot = await readSettings(ns)
        }
      }
      async function setEnabled(snapshot, id, enabled) {
        const ns = snapshot.view.ns
        for (let attempt = 0; ; attempt++) {
          if (!snapshot.writable) throw new Error('settings/read-only')
          const disabled = new Set(disabledIds(snapshot.view))
          if (disabled.has(id) === !enabled) return snapshot
          if (enabled) disabled.delete(id)
          else disabled.add(id)
          const op = { op: 'set', path: ['disabledModels'], value: [...disabled] }
          const result = await settings.mutate(ns, [op], snapshot.view.revision)
          if (result.ok) return { writable: true, view: result.value }
          if (result.error.code !== 'settings/conflict' || attempt > 0) throw new Error(result.error.code)
          snapshot = await readSettings(ns)
        }
      }
      return {
        readSettings, disabledIds, subagentEnabled, setEnabled, setSubagentEnabled,
        models: async (refresh = false) => unwrap(await api.models(refresh)),
        status: async (refresh = false) => unwrap(await api.status(refresh)),
        watchSettings: refresh => ctx.remote.$on('settings/document-updated', refresh),
        begin: async id => unwrap(await api.beginLogin(id)),
        submit: async (id, value) => unwrap(await api.submitLogin(id, value)),
        cancel: async id => unwrap(await api.cancelLogin(id)),
      }
    }

    function Subagent({ ops, t }) {
      const heading = useId()
      const [snapshot, setSnapshot] = useState(null)
      const [settingsLoading, setSettingsLoading] = useState(true)
      const [settingsError, setSettingsError] = useState(false)
      const [saveError, setSaveError] = useState(false)
      const [saving, setSaving] = useState(false)
      const saveLock = useRef(false)
      useEffect(() => {
        let live = true
        async function refreshSettings() {
          try {
            const current = await ops.readSettings()
            if (live) {
              setSnapshot(previous => !previous || current.view.revision >= previous.view.revision ? current : previous)
              setSettingsError(false)
            }
          } catch {
            if (live) setSettingsError(true)
          } finally {
            if (live) setSettingsLoading(false)
          }
        }
        setSettingsLoading(true)
        const stop = ops.watchSettings(refreshSettings)
        void refreshSettings()
        return () => { live = false; stop() }
      }, [ops])
      async function persist(enabled) {
        const known = Boolean(snapshot && !settingsError && !settingsLoading)
        if (saveLock.current || !known || !snapshot.writable) return
        saveLock.current = true
        setSaving(true)
        setSaveError(false)
        try {
          const next = await ops.setSubagentEnabled(snapshot, enabled)
          setSnapshot(previous => !previous || next.view.revision >= previous.view.revision ? next : previous)
        } catch {
          setSaveError(true)
        } finally {
          saveLock.current = false
          setSaving(false)
        }
      }
      const known = Boolean(snapshot && !settingsError && !settingsLoading)
      const enabled = snapshot ? ops.subagentEnabled(snapshot.view) : true
      const canToggle = known && snapshot.writable
      return h('section', { className: 'agy-card agy-account', 'aria-labelledby': heading },
        h('div', { className: 'agy-toolbar' },
          h('div', { className: 'agy-account-copy' },
            h('h4', { className: 'agy-item-heading', id: heading }, t('subagent')),
            h('p', { className: 'agy-note', role: 'status' }, t('subagentHelp')),
            !enabled && h('p', { className: 'agy-note' }, t('subagentDisabled')),
            settingsLoading && message(t('settingsLoading')),
            settingsError && message(t('settingsFailed'), true),
            saveError && message(t('saveFailed'), true)),
          snapshot ? h('div', { className: 'agy-switch' },
            h('input', {
              type: 'checkbox', role: 'switch', className: 'agy-switch-input', 'aria-label': t('subagent'),
              checked: enabled, disabled: !snapshot.writable, 'aria-disabled': (saving || !canToggle) || undefined,
              onClick: event => { if (!canToggle || saveLock.current) event.preventDefault() },
              onChange: event => { void persist(event.target.checked) },
            }), h('div', { className: 'agy-switch-track', 'aria-hidden': true })) : null))
      }

    // The browser owns the attempt ID before either begin or cancel reaches the Host.
    function Login({ ops, t, onSuccess, authorized }) {
      const heading = useId()
      const section = useRef(null)
      const signIn = useRef(null)
      const signInLink = useRef(null)
      const cancelAction = useRef(null)
      const carryFocus = useRef(false)
      const active = useRef(null)
      const secret = useRef(null)
      const [phase, changePhase] = useState('idle')
      const [error, setError] = useState(null)
      function setPhase(next) {
        const card = section.current
        if (card) {
          const { activeElement, body } = card.ownerDocument
          carryFocus.current = card.contains(activeElement) || (carryFocus.current && activeElement === body)
        }
        changePhase(next)
      }
      useEffect(() => {
        if (!carryFocus.current || phase === 'cancelling') return
        carryFocus.current = false
        const card = section.current
        if (!card || card.ownerDocument.activeElement !== card.ownerDocument.body) return
        if (phase === 'paste') (error === 'invalidCode' ? secret.current : signInLink.current)?.focus()
        else if (phase === 'starting' || phase === 'submitting') cancelAction.current?.focus()
        else signIn.current?.focus()
      }, [phase, error])
      function clearSecrets(attempt) {
        if (secret.current) secret.current.value = ''
        attempt.url = undefined
      }
      function release(attempt) {
        clearTimeout(attempt.timer)
        clearSecrets(attempt)
        active.current = null
      }
      function cancelQuietly(attempt) {
        void ops.cancel(attempt.id).catch(() => {})
      }
      useEffect(() => () => {
        const attempt = active.current
        if (!attempt) return
        release(attempt)
        if (!attempt.cancelling) cancelQuietly(attempt)
      }, [ops])
      function expire(attempt) {
        if (active.current !== attempt) return
        release(attempt)
        if (!attempt.cancelling) cancelQuietly(attempt)
        setPhase('idle')
        setError('expired')
      }
      function setDeadline(attempt, expiresAt) {
        clearTimeout(attempt.timer)
        attempt.expiresAt = expiresAt
        const remaining = expiresAt - Date.now()
        if (remaining <= 0) { expire(attempt); return false }
        attempt.timer = setTimeout(() => expire(attempt), remaining)
        return true
      }
      function authMessage(error, fallback) {
        switch (error?.code) {
          case 'antigravity/auth-busy': return 'busy'
          case 'antigravity/auth-expired': return 'expired'
          case 'antigravity/auth-timeout': return 'timedOut'
          case 'antigravity/agy-unavailable': return 'agyUnavailable'
          case 'antigravity/login-failed':
          case 'antigravity/login-io-unavailable': return 'agyFailed'
          case 'antigravity/auth-rejected': return 'authRejected'
          case 'antigravity/auth-cancelled': return null
          default: return fallback
        }
      }
      async function begin() {
        if (active.current) return
        if (!globalThis.crypto?.randomUUID) { setError('secureContext'); return }
        const attempt = { id: crypto.randomUUID() }
        active.current = attempt
        setDeadline(attempt, Date.now() + 5 * 60_000)
        setError(null)
        setPhase('starting')
        try {
          const { id, url, expiresAt } = await ops.begin(attempt.id)
          if (active.current !== attempt || attempt.cancelling) return
          const target = new URL(url)
          if (id !== attempt.id || !Number.isSafeInteger(expiresAt) || target.origin !== 'https://accounts.google.com' || !target.search || target.hash || target.username || target.password || !['/o/oauth2/auth', '/o/oauth2/v2/auth'].includes(target.pathname)) throw new Error('auth/invalid-response')
          if (!setDeadline(attempt, expiresAt)) return
          attempt.url = target.href
          setPhase('paste')
        } catch (err) {
          if (active.current !== attempt || attempt.cancelling) return
          release(attempt)
          if (!err?.code) cancelQuietly(attempt)
          setPhase('idle')
          setError(authMessage(err, 'beginFailed'))
        }
      }
      async function submit(event) {
        event.preventDefault()
        const attempt = active.current
        if (!attempt?.url || attempt.submitting || attempt.cancelling) return
        if (Date.now() >= attempt.expiresAt) { expire(attempt); return }
        const value = secret.current?.value.trim()
        if (secret.current) secret.current.value = ''
        if (!value || value.length > authorizationLimit) { setError('invalidCode'); return }
        attempt.submitting = true
        setError(null)
        setPhase('submitting')
        try {
          await ops.submit(attempt.id, value)
          if (active.current !== attempt || attempt.cancelling) return
          release(attempt)
          setPhase('signedIn')
          onSuccess()
        } catch (err) {
          if (active.current !== attempt || attempt.cancelling) return
          if (Date.now() >= attempt.expiresAt) { expire(attempt); return }
          if (err?.code === 'gateway/input-invalid' || err?.code === 'antigravity/auth-code-invalid' || err?.code === 'antigravity/auth-code-required') {
            attempt.submitting = false
            setPhase('paste')
            setError('invalidCode')
            return
          }
          release(attempt)
          if (!err?.code) cancelQuietly(attempt)
          setPhase('idle')
          setError(authMessage(err, 'submitFailed'))
        }
      }
      async function cancel() {
        const attempt = active.current
        if (!attempt || attempt.cancelling) return
        attempt.cancelling = true
        clearSecrets(attempt)
        setError(null)
        setPhase('cancelling')
        try { await ops.cancel(attempt.id) }
        catch (err) { if (active.current === attempt) setError(authMessage(err, 'cancelFailed')) }
        if (active.current === attempt) { release(attempt); setPhase('idle') }
      }
      const idle = phase === 'idle' || phase === 'signedIn'
      const signedIn = idle && (phase === 'signedIn' || authorized)
      const pending = ['starting', 'submitting', 'cancelling'].includes(phase)
      const errorId = `${heading}-error`
      return h('section', { className: 'agy-card agy-account', 'aria-labelledby': heading, ref: section },
        h('div', { className: 'agy-toolbar' },
          h('div', { className: 'agy-account-copy' },
            h('h4', { className: 'agy-item-heading', id: heading }, t('account')),
            h('p', { className: 'agy-note', role: 'status' },
              signedIn ? t('signedIn') : pending ? t(phase) : t('accountHelp'))),
          idle ? button(t(signedIn ? 'signInAgain' : 'login'), { onClick: begin, ref: signIn, 'data-primary': signedIn ? undefined : '' }) : null,
          phase === 'starting' || phase === 'submitting' ? button(t('cancel'), { onClick: cancel, ref: cancelAction }) : null),
        !idle ? h('p', { className: 'agy-note' }, t('loginStay')) : null,
        phase === 'paste' ? h('form', { onSubmit: submit, className: 'agy-login-form' },
          h('div', null, h('a', {
            className: 'agy-link', href: active.current.url, target: '_blank', rel: 'noopener noreferrer', ref: signInLink,
          }, t('open'))),
          h('p', { className: 'agy-note' }, t('expiresAt'), ' ', h('time', { dateTime: new Date(active.current.expiresAt).toISOString() }, new Date(active.current.expiresAt).toLocaleTimeString())),
          h('label', { className: 'agy-login-label' }, t('paste'), h('input', {
            className: 'agy-input', type: 'password', autoComplete: 'off', spellCheck: false, required: true, ref: secret,
            'aria-invalid': error === 'invalidCode' || undefined,
            'aria-describedby': error === 'invalidCode' ? errorId : undefined,
          })),
          h('div', { className: 'agy-actions' }, button(t('submit'), { type: 'submit', 'data-primary': '' }), button(t('cancel'), { onClick: cancel }))) : null,
        error ? h('p', { id: errorId, role: 'alert', className: 'agy-note agy-error' }, t(error)) : null)
    }

    const cliStatus = { ready: 'cliReady', missing: 'cliMissing', failed: 'cliFailed' }
    const catalogStatus = { acp: 'catalogAcp', cli: 'catalogCli', auth: 'catalogAuth', unavailable: 'catalogUnavailable', unknown: 'statusUnknown' }
    const quotaStatus = { auth: 'quotaAuth', unsupported: 'quotaUnsupported', unavailable: 'quotaUnavailable' }
    const quotaWindow = { '5-hour': 'quotaFiveHour', weekly: 'quotaWeekly' }

    function timeOf(timestamp, locale) {
      const date = new Date(timestamp)
      if (!Number.isFinite(date.getTime())) return null
      return h('time', { dateTime: date.toISOString() }, date.toLocaleString(locale, {
        year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
      }))
    }

    function quotaGroups(groups, t) {
      const locale = t('formatLocale')
      const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 })
      return h('ul', { className: 'agy-quota-groups', role: 'list' }, groups.map(({ name, windows }, index) =>
        h('li', { key: index, className: 'agy-quota-group' },
          h('h5', { className: 'agy-status-heading' }, name),
          h('dl', { className: 'agy-status-details' }, windows.map(({ label, remainingPercent, resetAt }, windowIndex) => {
            const known = remainingPercent !== undefined
            const reset = timeOf(resetAt, locale)
            return h('div', { key: windowIndex },
              h('dt', null, Object.hasOwn(quotaWindow, label) ? t(quotaWindow[label]) : label),
              h('dd', null,
                h('span', null, known ? t('quotaRemaining').replace('{percent}', percent.format(remainingPercent / 100)) : t('quotaRemainingUnknown')),
                known ? h('div', { className: 'agy-quota-progress', 'aria-hidden': true },
                  h('span', { style: { width: `${remainingPercent}%` } })) : null,
                h('p', { className: 'agy-note' }, reset ? t('quotaReset') : t('quotaResetUnknown'), reset ? ' ' : null, reset)))
          })))))
    }

    function Quota({ ops, t, refreshKey, catalogRevision, setAuthorized }) {
      const heading = useId()
      const [refreshCount, setRefreshCount] = useState(0)
      const [request, setRequest] = useState({ pending: true })
      const [diagnostics, setDiagnostics] = useState(null)
      const statusSequence = useRef(0)
      function updateDiagnostics({ cli, version, catalog }, sequence) {
        setDiagnostics(previous => !previous || sequence > previous.sequence ? { cli, version, catalog, sequence } : previous)
      }
      useEffect(() => {
        let live = true
        const sequence = ++statusSequence.current
        setRequest(previous => ({ ...previous, pending: true, failed: false }))
        ops.status(refreshKey > 0 || refreshCount > 0).then(data => {
          if (!live) return
          setRequest({ data })
          updateDiagnostics(data, sequence)
        }).catch(() => { if (live) setRequest({ failed: true }) })
        return () => { live = false }
      }, [ops, refreshCount, refreshKey])
      useEffect(() => {
        if (!catalogRevision) return
        let live = true
        const sequence = ++statusSequence.current
        // Catalog completion updates diagnostics without interrupting a quota refresh.
        ops.status(false).then(data => {
          if (live) updateDiagnostics(data, sequence)
        }).catch(() => {})
        return () => { live = false }
      }, [ops, catalogRevision])
      const { data, failed, pending } = request
      const quota = data?.quota
      const authorized = quota?.state === 'available' || diagnostics?.catalog === 'acp'
      useEffect(() => { setAuthorized(authorized) }, [authorized, setAuthorized])
      const updated = timeOf(quota?.updatedAt, t('formatLocale'))
      const groups = quota?.state === 'available' ? quota.groups.filter(group => group.windows.length > 0) : []
      let feedback
      if (pending) feedback = message(t('quotaLoading'))
      else if (failed) feedback = message(t('statusFailed'), true)
      else if (quota?.state !== 'available') feedback = message(t(quotaStatus[quota?.state] ?? 'quotaUnavailable'))
      else if (groups.length === 0) feedback = message(t('quotaEmpty'))
      return h('section', { className: 'agy-card agy-quota', 'aria-labelledby': heading },
        h('header', { className: 'agy-toolbar' },
          h('h4', { className: 'agy-item-heading', id: heading }, t('quota')),
          button(t('quotaRefresh'), {
            'aria-disabled': pending || undefined,
            onClick: () => { if (!pending) setRefreshCount(count => count + 1) },
          }, h('span', { className: 'agy-refresh-icon', 'aria-hidden': true }, '↻'))),
        feedback,
        groups.length > 0 ? quotaGroups(groups, t) : null,
        updated ? h('p', { className: 'agy-note' }, t('quotaUpdated'), ' ', updated) : null,
        h('div', { className: 'agy-diagnostics' },
          h('h5', { className: 'agy-status-heading' }, t('diagnostics')),
          h('dl', { className: 'agy-status-details' },
            h('div', null, h('dt', null, t('diagnosticCli')),
              h('dd', { className: 'agy-note' }, t(cliStatus[diagnostics?.cli] ?? 'statusUnknown'),
                diagnostics?.version ? ` · ${diagnostics.version}` : null)),
            h('div', null, h('dt', null, t('diagnosticCatalog')),
              h('dd', { className: 'agy-note' }, t(catalogStatus[diagnostics?.catalog] ?? 'statusUnknown'))))))
    }

    function Models({ ops, t, refreshKey, setCatalogRevision }) {
      const heading = useId()
      const [catalog, setCatalog] = useState(null)
      const [snapshot, setSnapshot] = useState(null)
      const [loading, setLoading] = useState(true)
      const [settingsLoading, setSettingsLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [catalogError, setCatalogError] = useState(false)
      const [settingsError, setSettingsError] = useState(false)
      const [saveError, setSaveError] = useState(null)
      const [refreshCount, setRefreshCount] = useState(0)
      const saveLock = useRef(false)
      const lastManualRefresh = useRef(0)
      useEffect(() => {
        let live = true
        let read = 0
        async function refreshSettings() {
          const request = ++read
          try {
            const current = await ops.readSettings()
            if (live && read === request) {
              setSnapshot(previous => !previous || current.view.revision >= previous.view.revision ? current : previous)
              setSettingsError(false)
            }
          } catch { if (live && read === request) setSettingsError(true) }
          finally { if (live && read === request) setSettingsLoading(false) }
        }
        setSettingsLoading(true)
        const stop = ops.watchSettings(refreshSettings)
        void refreshSettings()
        return () => { live = false; stop() }
      }, [ops, refreshCount])
      useEffect(() => {
        let live = true
        setLoading(true)
        setCatalogError(false)
        const force = refreshCount !== lastManualRefresh.current
        lastManualRefresh.current = refreshCount
        ops.models(force).then(models => { if (live) setCatalog(models) })
          .catch(() => { if (live) setCatalogError(true) })
          .finally(() => {
            if (!live) return
            setLoading(false)
            setCatalogRevision(revision => revision + 1)
          })
        return () => { live = false }
      }, [ops, refreshCount, refreshKey, setCatalogRevision])
      async function persist(id, enabled) {
        if (saveLock.current || !snapshot?.writable || settingsError || settingsLoading) return
        saveLock.current = true
        setSaving(true)
        setSaveError(null)
        try {
          const next = await ops.setEnabled(snapshot, id, enabled)
          setSnapshot(previous => !previous || next.view.revision >= previous.view.revision ? next : previous)
        } catch { setSaveError(id) }
        finally { saveLock.current = false; setSaving(false) }
      }
      const disabled = new Set(ops.disabledIds(snapshot?.view))
      const switchesKnown = Boolean(snapshot && !settingsError && !settingsLoading)
      const canToggle = switchesKnown && snapshot.writable
      const catalogLoaded = !loading && !catalogError && catalog !== null
      const rows = new Map(catalog?.map(model => [model.id, model]))
      for (const id of disabled) if (!rows.has(id)) rows.set(id, { id, name: id, unavailable: true })
      const enabledCount = catalog?.filter(model => !disabled.has(model.id)).length
      const showCount = switchesKnown && catalogLoaded && catalog.length > 0
      const modelStatus = [
        loading && message(t('loading')),
        settingsLoading && !loading && message(t('settingsLoading')),
        catalogLoaded && catalog.length === 0 && message(t('empty')),
        catalogError && message(t(catalog === null ? 'loadFailed' : 'refreshFailed'), true),
        settingsError && message(t('settingsFailed'), true),
        snapshot && !snapshot.writable && message(t('readOnly')),
        canToggle && showCount && enabledCount === 0 && message(t('allOff')),
        saveError !== null && !rows.has(saveError) && message(t('saveFailed'), true),
      ].filter(Boolean)
      const refreshBlocked = loading || saving || settingsLoading
      function refresh() {
        if (refreshBlocked || saveLock.current) return
        setSaveError(null)
        setRefreshCount(n => n + 1)
      }
      let summary
      if (saving) summary = t('saving')
      else if (showCount) {
        summary = t('enabledCount').replace('{enabled}', enabledCount.toLocaleString()).replace('{total}', catalog.length.toLocaleString())
      }
      return h('section', { className: 'agy-card', 'aria-labelledby': heading },
        h('header', { className: 'agy-model-header' },
          h('div', { className: 'agy-toolbar' },
            h('div', { className: 'agy-actions' },
              h('h4', { className: 'agy-item-heading', id: heading }, t('models')),
              h('span', { role: 'status', className: summary ? 'agy-count' : undefined }, summary)),
            button(t('refresh'), { 'aria-disabled': refreshBlocked || undefined, onClick: refresh },
              h('span', { className: 'agy-refresh-icon', 'aria-hidden': true }, '↻'))),
          catalog?.length > 0 && canToggle ? h('p', { className: 'agy-note' }, t('changes')) : null),
        modelStatus.length > 0 ? h('div', { className: 'agy-model-status' }, ...modelStatus) : null,
        rows.size > 0 ? h('ul', { className: 'agy-models', role: 'list' },
          Array.from(rows.values(), ({ id, name, unavailable }) => h('li', { key: id, className: 'agy-model-row' },
            h('div', { className: 'agy-model-name' }, name,
              name !== id ? h('code', { className: 'agy-model-id' }, id) : null,
              unavailable && catalogLoaded ? h('p', { className: 'agy-note' }, t('unavailable')) : null),
            snapshot ? h('div', { className: 'agy-switch' },
              h('input', {
                type: 'checkbox', role: 'switch', className: 'agy-switch-input', 'aria-label': name,
                checked: !disabled.has(id), disabled: !snapshot.writable, 'aria-disabled': (saving || !switchesKnown) || undefined,
                onClick: event => { if (!canToggle || saveLock.current) event.preventDefault() },
                onChange: event => { void persist(id, event.target.checked) },
              }), h('div', { className: 'agy-switch-track', 'aria-hidden': true })) : null,
            saveError === id ? message(t('saveFailed'), true, 'agy-note agy-row-error') : null))) : null)
    }

    function SettingsPage({ ops, t }) {
      const [refreshKey, setRefreshKey] = useState(0)
      const [catalogRevision, setCatalogRevision] = useState(0)
      const [authorized, setAuthorized] = useState(false)
      return h('section', { className: 'agy-settings' },
        h('style', null, settingsStyles),
        h('h3', { className: 'agy-title' }, t('pageTitle')),
        h('p', { className: 'agy-tip agy-note' }, t('agentTipBefore'), h('code', null, 'antigravity_agent'), t('agentTipAfter')),
        h(Subagent, { ops, t }),
        h(Login, { ops, t, authorized, onSuccess: () => setRefreshKey(n => n + 1) }),
        h(Quota, { ops, t, refreshKey, catalogRevision, setAuthorized }),
        h(Models, { ops, t, refreshKey, setCatalogRevision }))
    }
    return {
      inject: ['slots', 'locale', 'remote', 'remote.settings'],
      async apply(ctx) {
        ctx.effect(() => ctx.locale.register(locale, dictionaries), 'Antigravity settings translations')
        // Both the mount and the child fiber are owned by this plugin. Requiring
        // the namespace on the parent would prevent the mount from ever running.
        await ctx.remote.$mount(contribution)
        await ctx.inject(['remote.antigravity'], namespaceCtx => {
          const t = namespaceCtx.locale.bind(locale)
          const ops = bindOperations(namespaceCtx)
          namespaceCtx.slots.inject(slot, () => namespaceCtx.slots.register({
            name: slot, id: 'antigravity', order: 20, label: () => t('nav'), locale,
            inject: () => ({ ops }),
          }, SettingsPage))
        }).await()
      },
    }
  },
})

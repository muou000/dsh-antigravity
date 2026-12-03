// Browser entry for the DSH module loader. React is supplied by the host.
window.__ModuleLoader__.load({
  id: '@muou000/dsh-antigravity',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react')
    const { z } = require('zod')
    const packageName = '@muou000/dsh-antigravity'
    const slot = 'settings.plugins.tab'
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
        method('models', [parameter('refresh', codec('refresh', z.boolean()))], codec('models', z.array(z.strictObject({ id: z.string(), name: z.string() })))),
        method('beginLogin', [attemptId], codec('login', z.strictObject({
          id: z.uuidv4(), url: z.url({ protocol: /^https$/ }), expiresAt: z.int().positive(),
        }))),
        method('submitLogin', [attemptId, parameter('value', codec('authorization', z.string().max(authorizationLimit)))], completed),
        method('cancelLogin', [attemptId], completed),
      ],
    }
    const telemetryLocale = 'antigravity.telemetry'
    const telemetrySlot = 'conversation.composer.dock'
    const telemetryDictionaries = {
      en: { scope: 'Antigravity requests in this session', usage: 'Usage reported', requests: 'requests', cache: 'Cache hit',
        cacheHelp: 'Cached input tokens as a share of all input tokens for Antigravity requests in this session. A percentage requires cache details for every settled request, including retries.',
        details: 'with cache details', unknown: 'unknown', estimate: 'Estimated context', snapshot: 'ACP context at turn/step', capacityUnknown: 'limit unknown', tokens: 'tokens' },
      zh: { scope: '本会话 Antigravity 请求', usage: '用量已上报', requests: '次请求', cache: '缓存命中率',
        cacheHelp: '本会话 Antigravity 请求中，读取缓存的输入 token 占全部输入 token 的比例。每次已结算请求（含重试）都上报缓存明细时才显示百分比。',
        details: '次有缓存明细', unknown: '未知', estimate: '预计上下文', snapshot: 'ACP 上下文采样轮/步', capacityUnknown: '上限未知', tokens: 'token' },
    }
    function formatHitRate(hits, prompt) {
      if (hits === 0) return '0%'
      if (hits === prompt) return '100%'
      const percent = hits / prompt * 100
      if (percent < 0.1) return '<0.1%'
      if (percent > 99.9) return '>99.9%'
      return `${Number(percent.toFixed(1))}%`
    }
    function Telemetry({ useProjection, t }) {
      const stats = useProjection('antigravityTelemetry')
      const pressure = useProjection('contextPressure')
      if (!stats) return null
      const usage = `${t('usage')} ${stats.reported}/${stats.attempts} ${t('requests')}`
      const hasRate = stats.detailed === stats.attempts && stats.prompt > 0
      const ratio = hasRate ? formatHitRate(stats.hits, stats.prompt) : t('unknown')
      const coverage = stats.detailed === stats.attempts ? '' : ` (${stats.detailed}/${stats.attempts} ${t('details')})`
      const cache = `${t('cache')} ${ratio}${coverage}`
      // contextPressure's latest sample can predate a route switch. Only use
      // it after an attributed settlement establishes the current route anchor.
      const used = stats.pressureAnchor !== null && pressure?.pressureTokens === stats.pressureAnchor
        ? pressure.projectedTokens ?? pressure.pressureTokens : null
      const capacity = stats.capacity
      const fallback = (used === null || capacity === null) && stats.snapshot
      const showEstimate = used !== null || capacity !== null || !fallback
      const context = `${t('estimate')} ${used?.toLocaleString() ?? t('unknown')} / ${capacity?.toLocaleString() ?? t('capacityUnknown')} ${t('tokens')}`
      const sample = fallback && `${t('snapshot')} ${fallback.turn}/${fallback.step} · ${fallback.used.toLocaleString()} / ${fallback.size.toLocaleString()} ${t('tokens')}`
      return h('div', { style: { display: 'flex', gap: '2px 10px', flexWrap: 'wrap', fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
        h('span', null, `${t('scope')} · ${usage}`), h('span', { title: t('cacheHelp'), 'aria-description': t('cacheHelp') }, cache),
        showEstimate && h('span', null, context), sample && h('span', null, sample))
    }
    const dictionaries = {
      en: {
        login: 'Sign in with Google', starting: 'Opening Google sign-in…',
        paste: 'Paste the authorization code or callback URL from Google.', open: 'If the browser did not open, open Google sign-in',
        submit: 'Finish sign-in', submitting: 'Finishing sign-in…', cancel: 'Cancel', signedIn: 'Signed in to Antigravity.',
        beginFailed: 'Could not start sign-in. Try again.', agyUnavailable: 'Could not start agy. Check that agy is on the DSH Host PATH and the working directory exists.',
        agyFailed: 'The agy sign-in process stopped. Check agy on the Host, then start a new sign-in.',
        timedOut: 'agy did not return a sign-in link in time. Check agy on the Host and try again.',
        authRejected: 'Authorization did not complete. Start a new sign-in and use its new code or callback URL.',
        submitFailed: 'Could not confirm sign-in. Check your connection before starting again.',
        expiresAt: 'Sign-in expires at', secureContext: 'A secure browser connection is required to start sign-in.',
        cancelFailed: 'Could not confirm cancellation. The sign-in attempt will expire.', cancelling: 'Cancelling sign-in…',
        invalidCode: 'Paste the code or the full callback URL from this sign-in, then try again.',
        busy: 'A Google sign-in is already in progress. Finish or cancel it before starting another.',
        expired: 'This sign-in has expired. Start again to get a new authorization link.',
        models: 'Available models', loading: 'Loading models…', refresh: 'Refresh models',
        changes: 'Model switches save automatically. If you turn off your current model, choose another in the model picker. To create an image, try “Generate an image of a cat” or “/image a cat”.',
        contextWindow: 'Context window (tokens)', windowHelp: 'Enter the model’s total input and output capacity in tokens. Clear the field and save to remove an override.',
        saveWindow: 'Save limit', windowSaved: 'Window setting saved. It takes effect on the next request to this model.',
        windowInvalid: 'Enter a positive whole number of tokens, or leave the field blank.',
        allOff: 'All Antigravity models are off. Turn one on to use it in the model picker.',
        empty: 'Antigravity did not return any models.', loadFailed: 'Could not load the model list. Check your sign-in and refresh.',
        readOnly: 'Model settings are read-only in this profile.', settingsFailed: 'Could not read model settings. Refresh to try again.',
        saveFailed: 'Could not save the change. Refresh and try again.', saving: 'Saving…',
        configTitle: 'Antigravity runtime', configDescription: 'Controls agy startup and ACP requests on the Host.',
        tab: 'Antigravity', pageTitle: 'Antigravity settings', configLoading: 'Loading runtime settings…',
        cwd: 'Working directory', model: 'Default model (fallback)', authMethod: 'ACP authentication method ID (optional)',
        modelHelp: 'Used only when a request has no model. Enter a model ID supported by agy.',
        authMethodHelp: "Leave blank for agy's default. Set only a method advertised by agy; Google sign-in is separate.",
        requestTimeoutMs: 'Request timeout (ms)', shutdownGraceMs: 'Shutdown grace period (ms)',
        saveConfig: 'Save runtime settings', configSaving: 'Saving runtime settings…', configSaved: 'Runtime settings saved.',
        configLoadFailed: 'Could not read runtime settings. Check the connection and try again.', configRetry: 'Retry',
        configSaveFailed: 'Could not save runtime settings. Check the connection and try again; your draft is preserved.',
        configConflict: 'A runtime setting changed elsewhere. Save again to overwrite it with your draft.',
        configReadOnly: 'Runtime settings are read-only in this profile.',
        configInvalidModel: 'Default model must not be empty.',
        configInvalidTimeout: 'Request timeout must be a whole number from 1,000 to 2,147,483,647 ms.',
        configInvalidGrace: 'Shutdown grace period must be a whole number from 100 to 2,147,483,647 ms.',
      },
      zh: {
        login: '使用 Google 登录', starting: '正在打开 Google 登录页面…',
        paste: '粘贴 Google 返回的授权码或完整回调地址。', open: '浏览器未自动打开？打开 Google 登录页面',
        submit: '完成登录', submitting: '正在完成登录…', cancel: '取消', signedIn: '已登录 Antigravity。',
        beginFailed: '无法启动登录，请重试。', agyUnavailable: '无法启动 agy。请确认 DSH Host 能通过 PATH 找到 agy，且工作目录存在。',
        agyFailed: 'agy 登录进程已停止。请检查 Host 上的 agy，然后重新登录。',
        timedOut: '等待 agy 返回登录链接超时。请检查 Host 上的 agy，然后重试。',
        authRejected: '授权未完成。请重新登录，并使用新返回的授权码或回调地址。',
        submitFailed: '无法确认登录结果。请检查连接，再尝试重新登录。',
        expiresAt: '登录有效期至', secureContext: '请使用安全的浏览器连接以启动登录。',
        cancelFailed: '无法确认是否已取消，本次登录请求将在超时后失效。', cancelling: '正在取消登录…',
        invalidCode: '请粘贴本次登录返回的授权码或完整回调地址，然后重试。',
        busy: '已有 Google 登录正在进行。请先完成或取消该登录，再重新开始。',
        expired: '本次登录已过期。请重新登录，获取新的授权链接。',
        models: '可用模型', loading: '正在加载模型…', refresh: '刷新模型',
        changes: '模型开关会自动保存。关闭当前模型后，请在模型选择器中改选其他模型。要生成图片，可以说「帮我生成一张猫咪图片」或输入「生图：一只猫咪」。',
        contextWindow: '上下文窗口（token）', windowHelp: '填写模型支持的输入与输出 token 总容量。清空并保存可移除该模型的手动设置。',
        saveWindow: '保存上限', windowSaved: '窗口设置已保存，将从该模型的下一次请求生效。',
        windowInvalid: '请填写正整数 token 数，或将输入框留空。',
        allOff: '所有 Antigravity 模型均已关闭。开启一个模型后，即可在模型选择器中使用。',
        empty: 'Antigravity 未返回任何模型。', loadFailed: '无法获取模型列表。请确认登录状态后刷新。',
        readOnly: '当前配置中的模型设置为只读。', settingsFailed: '无法读取模型设置，请刷新后重试。',
        saveFailed: '未能保存更改，请刷新后重试。', saving: '正在保存…',
        configTitle: 'Antigravity 运行配置', configDescription: '用于控制 Host 上 agy 的启动和 ACP 请求。',
        tab: 'Antigravity', pageTitle: 'Antigravity 设置', configLoading: '正在加载运行配置…',
        cwd: '工作目录', model: '默认模型（备用）', authMethod: 'ACP 认证方法 ID（可选）',
        modelHelp: '仅在请求未指定模型时使用。请填写 agy 支持的模型 ID。',
        authMethodHelp: '留空则使用 agy 默认方式。仅填写 agy 公布的方法；Google 登录使用单独的登录按钮。',
        requestTimeoutMs: '请求超时（毫秒）', shutdownGraceMs: '退出宽限期（毫秒）',
        saveConfig: '保存运行配置', configSaving: '正在保存运行配置…', configSaved: '运行配置已保存。',
        configLoadFailed: '无法读取运行配置，请检查连接后重试。', configRetry: '重试',
        configSaveFailed: '无法保存运行配置，请检查连接后重试；草稿已保留。',
        configConflict: '运行设置已被其他操作修改。再次保存将用当前草稿覆盖。',
        configReadOnly: '当前配置中的运行设置为只读。',
        configInvalidModel: '默认模型不能为空。',
        configInvalidTimeout: '请求超时必须为 1,000 至 2,147,483,647 之间的整数毫秒。',
        configInvalidGrace: '退出宽限期必须为 100 至 2,147,483,647 之间的整数毫秒。',
      },
    }
    const stack = { display: 'grid', gap: 8, minWidth: 0 }
    const actions = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }
    const control = { font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-settings-card-fill)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6, padding: '4px 10px' }
    const note = { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 }
    const alert = { ...note, color: 'var(--dsw-alias-state-error-primary)' }
    const button = (label, props) => h('button', { type: 'button', style: control, ...props }, label)
    const message = (text, error = false) => h('p', { role: error ? 'alert' : 'status', style: error ? alert : note }, text)

    function unwrap(result) {
      if (!result.ok) throw Object.assign(new Error(result.error.code), { code: result.error.code })
      return result.value
    }

    function bindOperations(ctx) {
      const api = ctx.remote.antigravity
      const settings = ctx.remote.settings
      const llm = ctx.remote.llm
      async function readSettings(provider) {
        if (!provider) {
          const directory = unwrap(await llm.listConfigurableProviders())
          provider = directory.find(item => item.provider === 'antigravity')
          if (!provider) throw new Error('settings/missing-provider')
        }
        const { namespaces, writable } = unwrap(await settings.describe())
        const view = namespaces.find(item => item.ns === provider.settingsNs)
        if (!view) throw new Error('settings/missing-namespace')
        return { provider, view, writable }
      }
      function disabledIds(provider, view) {
        const profile = provider.settingsPath.reduce((value, key) => value?.[key], view.value)
        return profile?.disabledModels ?? []
      }
      async function updateSetting(snapshot, makeOperation) {
        const { provider } = snapshot
        for (let attempt = 0; ; attempt++) {
          if (!snapshot.writable) throw new Error('settings/read-only')
          const op = makeOperation(snapshot.view)
          if (!op) return snapshot
          const result = await settings.mutate(provider.settingsNs, [op], snapshot.view.revision)
          if (result.ok) return { provider, writable: true, view: result.value }
          if (result.error.code !== 'settings/conflict' || attempt > 0) throw new Error(result.error.code)
          snapshot = await readSettings(provider)
        }
      }
      function setEnabled(snapshot, id, enabled) {
        const { provider } = snapshot
        return updateSetting(snapshot, view => {
          const disabled = new Set(disabledIds(provider, view))
          if (disabled.has(id) === !enabled) return
          if (enabled) disabled.delete(id)
          else disabled.add(id)
          return { op: 'set', path: [...provider.settingsPath, 'disabledModels'], value: [...disabled] }
        })
      }
      function setWindow(snapshot, id, tokens) {
        const { settingsPath } = snapshot.provider
        return updateSetting(snapshot, view => {
          const windows = new Map(Object.entries(profileAt(view, settingsPath).contextWindows ?? {}))
          if (windows.get(id) === tokens) return
          if (tokens === undefined) windows.delete(id)
          else windows.set(id, tokens)
          return { op: 'set', path: [...settingsPath, 'contextWindows'], value: Object.fromEntries(windows) }
        })
      }
      return {
        readSettings, disabledIds, setEnabled, setWindow,
        models: async (refresh = false) => unwrap(await api.models(refresh)),
        mutate: (namespace, operations, revision) => settings.mutate(namespace, operations, revision),
        watchSettings: refresh => ctx.remote.$on('settings/document-updated', refresh),
        begin: async id => unwrap(await api.beginLogin(id)),
        submit: async (id, value) => unwrap(await api.submitLogin(id, value)),
        cancel: async id => unwrap(await api.cancelLogin(id)),
      }
    }

    // The browser owns the attempt ID before either begin or cancel reaches the Host.
    function Login({ ops, t, onSuccess }) {
      const active = useRef(null)
      const secret = useRef(null)
      const [phase, setPhase] = useState('idle')
      const [error, setError] = useState(null)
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
      return h('div', { style: stack },
        phase === 'idle' || phase === 'signedIn' ? h('div', { style: actions }, button(t('login'), { onClick: begin })) : null,
        ['starting', 'submitting', 'cancelling'].includes(phase) ? message(t(phase)) : null,
        phase === 'signedIn' ? message(t('signedIn')) : null,
        phase === 'paste' ? h('form', { onSubmit: submit, style: stack },
          h('div', null, h('a', { href: active.current.url, target: '_blank', rel: 'noopener noreferrer' }, t('open'))),
          h('p', { style: note }, t('expiresAt'), ' ', h('time', { dateTime: new Date(active.current.expiresAt).toISOString() }, new Date(active.current.expiresAt).toLocaleTimeString())),
          h('label', { style: stack }, t('paste'), h('input', { type: 'password', autoComplete: 'off', spellCheck: false, required: true, ref: secret, style: control })),
          h('div', { style: actions }, button(t('submit'), { type: 'submit' }), button(t('cancel'), { onClick: cancel }))) : null,
        phase === 'starting' || phase === 'submitting' ? h('div', { style: actions }, button(t('cancel'), { onClick: cancel })) : null,
        error ? message(t(error), true) : null)
    }

    function configDraft(snapshot) {
      const profile = profileAt(snapshot.view, snapshot.provider.settingsPath)
      return {
        cwd: typeof profile.cwd === 'string' ? profile.cwd : '',
        model: typeof profile.model === 'string' && profile.model.length > 0 ? profile.model : 'gemini-4-neon-high',
        authMethod: typeof profile.authMethod === 'string' ? profile.authMethod : '',
        requestTimeoutMs: String(Number.isFinite(profile.requestTimeoutMs) ? profile.requestTimeoutMs : 180000),
        shutdownGraceMs: String(Number.isFinite(profile.shutdownGraceMs) ? profile.shutdownGraceMs : 5000),
      }
    }

    function ConfigEditor({ ops, t }) {
      const [snapshot, setSnapshot] = useState(null)
      const [draft, setDraft] = useState(null)
      const [loading, setLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [status, setStatus] = useState(null)
      const [loadAttempt, setLoadAttempt] = useState(0)
      useEffect(() => {
        let live = true
        async function refresh() {
          setLoading(true)
          try {
            const current = await ops.readSettings()
            if (!live) return
            setSnapshot(current)
            setDraft(configDraft(current))
            setStatus(null)
          } catch {
            // With no draft, the settled view offers a retry.
          } finally {
            if (live) setLoading(false)
          }
        }
        void refresh()
        return () => { live = false }
      }, [ops, loadAttempt])
      if (!draft) {
        return h('fieldset', { style: { ...stack, margin: 0, padding: '6px 10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } },
          h('legend', null, t('configTitle')),
          loading ? message(t('configLoading')) : message(t('configLoadFailed'), true),
          !loading && h('div', { style: actions }, button(t('configRetry'), { onClick: () => setLoadAttempt(n => n + 1) })))
      }
      const disabled = loading || saving || !snapshot?.writable
      const fieldHelp = { model: 'modelHelp', authMethod: 'authMethodHelp' }
      const field = (name, type = 'text', extra = {}) => {
        const helpKey = fieldHelp[name]
        const helpId = helpKey ? `antigravity-config-${name}-help` : undefined
        return h('label', { key: name, style: stack },
          t(name), h('input', {
            ...extra, id: `antigravity-config-${name}`, name, type, value: draft[name], disabled, style: control,
            'aria-describedby': helpId,
            onChange: event => { setDraft(current => ({ ...current, [name]: event.target.value })); setStatus(null) },
          }),
          helpKey ? h('span', { id: helpId, style: note }, t(helpKey)) : null)
      }
      async function save() {
        if (disabled) return
        const model = draft.model.trim()
        const timeout = Number(draft.requestTimeoutMs)
        const grace = Number(draft.shutdownGraceMs)
        if (!model) { setStatus('configInvalidModel'); return }
        if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 2147483647) { setStatus('configInvalidTimeout'); return }
        if (!Number.isInteger(grace) || grace < 100 || grace > 2147483647) { setStatus('configInvalidGrace'); return }
        const values = {
          cwd: draft.cwd.trim(), model,
          authMethod: draft.authMethod.trim(), requestTimeoutMs: timeout, shutdownGraceMs: grace,
        }
        const { provider } = snapshot
        const original = profileAt(snapshot.view, provider.settingsPath)
        const defaults = { cwd: '', model: 'gemini-4-neon-high', authMethod: '', requestTimeoutMs: 180000, shutdownGraceMs: 5000 }
        const numeric = new Set(['requestTimeoutMs', 'shutdownGraceMs'])
        const comparable = (name, value) => numeric.has(name) ? Number(value ?? defaults[name]) : value ?? defaults[name]
        const changed = Object.fromEntries(Object.entries(values).filter(([name, value]) =>
          comparable(name, value) !== comparable(name, original[name])))
        const operations = Object.entries(changed).map(([name, value]) => ({ op: 'set', path: [...provider.settingsPath, name], value }))
        if (operations.length === 0) { setStatus('configSaved'); return }
        setSaving(true)
        setStatus(null)
        try {
          let current = snapshot
          for (let attempt = 0; attempt < 2; attempt++) {
            if (!current.writable) throw new Error('settings/read-only')
            const result = await ops.mutate(provider.settingsNs, operations, current.view.revision)
            if (result.ok) {
              const saved = { ...current, view: result.value }
              setSnapshot(saved)
              setDraft(configDraft(saved))
              setStatus('configSaved')
              return
            }
            if (result.error?.code !== 'settings/conflict' || attempt > 0) throw new Error(result.error?.code ?? 'settings/write-failed')
            current = await ops.readSettings(provider)
            const rebased = configDraft(current)
            for (const name of Object.keys(changed)) rebased[name] = draft[name]
            setSnapshot(current)
            setDraft(rebased)
            const latest = profileAt(current.view, current.provider.settingsPath)
            const overlaps = Object.keys(changed).some(name => {
              const actual = comparable(name, latest[name])
              return actual !== comparable(name, original[name]) && actual !== comparable(name, changed[name])
            })
            if (overlaps) { setStatus('configConflict'); return }
          }
        } catch (error) {
          setStatus(error?.message === 'settings/read-only' ? 'configReadOnly'
            : error?.message === 'settings/conflict' ? 'configConflict' : 'configSaveFailed')
        } finally { setSaving(false) }
      }
      return h('fieldset', { style: { ...stack, margin: 0, padding: '6px 10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } },
        h('legend', null, t('configTitle')),
        h('p', { style: note }, t('configDescription')),
        field('cwd'), field('model'), field('authMethod'),
        field('requestTimeoutMs', 'number', { min: 1000, max: 2147483647, step: 1 }),
        field('shutdownGraceMs', 'number', { min: 100, max: 2147483647, step: 1 }),
        status ? message(t(status), status !== 'configSaved') : null,
        h('div', { style: actions }, button(saving ? t('configSaving') : t('saveConfig'), { disabled, onClick: save })),
        !snapshot.writable ? message(t('configReadOnly')) : null)
    }

    function profileAt(view, path) {
      let value = view?.value
      for (const key of path) value = value?.[key]
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    }

    function Models({ ops, t, refreshKey }) {
      const [catalog, setCatalog] = useState([])
      const [snapshot, setSnapshot] = useState(null)
      const [loading, setLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [catalogError, setCatalogError] = useState(false)
      const [settingsError, setSettingsError] = useState(false)
      const [saveError, setSaveError] = useState(false)
      const [windowDrafts, setWindowDrafts] = useState(() => new Map())
      const [savedWindowId, setSavedWindowId] = useState(null)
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
        }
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
          .finally(() => { if (live) setLoading(false) })
        return () => { live = false }
      }, [ops, refreshCount, refreshKey])
      async function persist(change) {
        if (saveLock.current || !snapshot?.writable || settingsError) return false
        saveLock.current = true
        setSaving(true)
        setSaveError(false)
        try {
          const next = await change(snapshot)
          setSnapshot(previous => !previous || next.view.revision >= previous.view.revision ? next : previous)
          return true
        } catch { setSaveError(true); return false }
        finally { saveLock.current = false; setSaving(false) }
      }
      const disabled = new Set(snapshot ? ops.disabledIds(snapshot.provider, snapshot.view) : [])
      const windows = new Map(Object.entries(snapshot ? profileAt(snapshot.view, snapshot.provider.settingsPath).contextWindows ?? {} : {}))
      const switchesKnown = Boolean(snapshot && !settingsError)
      const rows = new Map(catalog.map(model => [model.id, model.name]))
      for (const id of [...disabled, ...windows.keys()]) if (!rows.has(id)) rows.set(id, id)
      function windowField(id) {
        const saved = String(windows.get(id) ?? '')
        const value = windowDrafts.get(id) ?? saved
        const tokens = value === '' ? undefined : Number(value)
        const valid = value === '' || (/^\d+$/.test(value) && Number.isSafeInteger(tokens) && tokens > 0)
        const locked = saving || !snapshot.writable
        async function submit(event) {
          event.preventDefault()
          if (!valid || value === saved) return
          if (await persist(current => ops.setWindow(current, id, tokens))) {
            setSavedWindowId(id)
            setWindowDrafts(previous => { const next = new Map(previous); next.delete(id); return next })
          }
        }
        return h('form', { style: actions, onSubmit: submit },
          h('label', { style: actions }, t('contextWindow'), h('input', {
            type: 'text', inputMode: 'numeric', value, disabled: locked, style: { ...control, width: '12ch' },
            'aria-label': `${t('contextWindow')} (${id})`, 'aria-invalid': !valid,
            onChange: event => {
              const text = event.target.value.trim()
              setSavedWindowId(null)
              setWindowDrafts(previous => {
                const next = new Map(previous)
                if (text === saved) next.delete(id)
                else next.set(id, text)
                return next
              })
              setSaveError(false)
            },
          })),
          value !== saved && button(t('saveWindow'), { type: 'submit', disabled: locked || !valid }),
          !valid && message(t('windowInvalid'), true))
      }
      return h('fieldset', { style: { ...stack, margin: 0, padding: '6px 10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } },
        h('legend', null, t('models')),
        rows.size ? h('p', { style: note }, t('changes')) : null,
        snapshot && !settingsError && !catalogError && !loading && catalog.length > 0 && catalog.every(model => disabled.has(model.id)) ? message(t('allOff')) : null,
        rows.size && switchesKnown ? h('p', { style: note }, t('windowHelp')) : null,
        ...Array.from(rows, ([id, name]) => h('div', { key: id, style: actions },
          h('label', { title: id, style: actions }, switchesKnown ? h('input', {
            type: 'checkbox', role: 'switch', checked: !disabled.has(id), disabled: saving || !snapshot.writable,
            onChange: event => { const enabled = event.target.checked; void persist(current => ops.setEnabled(current, id, enabled)) },
          }) : null, name, name !== id && h('code', { style: { ...note, overflowWrap: 'anywhere' } }, id)),
          switchesKnown ? windowField(id) : null)),
        savedWindowId && message(`${savedWindowId} · ${t('windowSaved')}`),
        loading ? message(t('loading')) : null,
        !loading && !catalogError && rows.size === 0 ? message(t('empty')) : null,
        catalogError ? message(t('loadFailed'), true) : null,
        settingsError ? message(t('settingsFailed'), true) : null,
        snapshot && !snapshot.writable ? message(t('readOnly')) : null,
        saveError ? message(t('saveFailed'), true) : null,
        saving ? message(t('saving')) : null,
        h('div', { style: actions }, button(t('refresh'), { disabled: saving || loading, onClick: () => { setSaveError(false); setRefreshCount(n => n + 1) } })))
    }

    function SettingsPage({ ops, t }) {
      const [refreshKey, setRefreshKey] = useState(0)
      return h('section', { style: stack },
        h('h3', { style: { margin: 0 } }, t('pageTitle')),
        h(Login, { ops, t, onSuccess: () => setRefreshKey(n => n + 1) }),
        h(Models, { ops, t, refreshKey }),
        h(ConfigEditor, { ops, t }))
    }
    return {
      inject: ['slots', 'locale', 'remote', 'remote.settings', 'remote.llm'],
      async apply(ctx) {
        ctx.effect(() => ctx.locale.register(telemetryLocale, telemetryDictionaries), 'Antigravity telemetry translations')
        ctx.slots.inject(telemetrySlot, () => ctx.slots.register({
          name: telemetrySlot, id: 'antigravity-telemetry', locale: telemetryLocale, order: 30,
        }, Telemetry))
        ctx.effect(() => ctx.locale.register(locale, dictionaries), 'Antigravity settings translations')
        // Both the mount and the child fiber are owned by this plugin. Requiring
        // the namespace on the parent would prevent the mount from ever running.
        await ctx.remote.$mount(contribution)
        await ctx.inject(['remote.antigravity'], namespaceCtx => {
          const t = namespaceCtx.locale.bind(locale)
          const ops = bindOperations(namespaceCtx)
          namespaceCtx.slots.inject(slot, () => namespaceCtx.slots.register({
            name: slot, id: 'antigravity', order: 20, label: () => t('tab'), locale,
            inject: () => ({ ops }),
          }, SettingsPage))
        }).await()
      },
    }
  },
})

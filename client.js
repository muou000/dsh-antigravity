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
        method('models', [parameter('refresh', codec('refresh', z.boolean()))], codec('models', z.array(z.strictObject({
          id: z.string(), name: z.string(),
          contextWindow: z.int().positive().optional(), maxOutputTokens: z.int().positive().optional(),
        })))),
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
        models: 'Available models', loading: 'Loading models…', refresh: 'Refresh models',
        changes: 'Model switches save automatically. If you turn off your current model, choose another in the model picker. To create an image, try “Generate an image of a cat” or “/image a cat”.',
        contextWindow: 'Context window (tokens)', maxOutputTokens: 'Reference max output (tokens)',
        allOff: 'All Antigravity models are off. Turn one on to use it in the model picker.',
        empty: 'Antigravity did not return any models.', unavailable: 'Not in the current catalog',
        loadFailed: 'Could not load the model list. Check your sign-in and refresh.',
        readOnly: 'Model settings are read-only in this profile.', settingsFailed: 'Could not read model settings. Refresh to try again.',
        saveFailed: 'Could not save the change. Refresh and try again.', saving: 'Saving…',
        tab: 'Antigravity', pageTitle: 'Antigravity settings',
      },
      zh: {
        login: '使用 Google 登录', starting: '正在打开 Google 登录页面…',
        paste: '粘贴 Google 返回的授权码或完整回调地址。', open: '浏览器未自动打开？打开 Google 登录页面',
        submit: '完成登录', submitting: '正在完成登录…', cancel: '取消', signedIn: '已登录 Antigravity。',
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
        models: '可用模型', loading: '正在加载模型…', refresh: '刷新模型',
        changes: '模型开关会自动保存。关闭当前模型后，请在模型选择器中改选其他模型。要生成图片，可以说「帮我生成一张猫咪图片」或输入「生图：一只猫咪」。',
        contextWindow: '上下文窗口（token）', maxOutputTokens: '参考最大输出（token）',
        allOff: '所有 Antigravity 模型均已关闭。开启一个模型后，即可在模型选择器中使用。',
        empty: 'Antigravity 未返回任何模型。', unavailable: '当前目录不可用',
        loadFailed: '无法获取模型列表。请确认登录状态后刷新。',
        readOnly: '当前配置中的模型设置为只读。', settingsFailed: '无法读取模型设置，请刷新后重试。',
        saveFailed: '未能保存更改，请刷新后重试。', saving: '正在保存…',
        tab: 'Antigravity', pageTitle: 'Antigravity 设置',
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
      async function setEnabled(snapshot, id, enabled) {
        const { provider } = snapshot
        for (let attempt = 0; ; attempt++) {
          if (!snapshot.writable) throw new Error('settings/read-only')
          const disabled = new Set(disabledIds(provider, snapshot.view))
          if (disabled.has(id) === !enabled) return snapshot
          if (enabled) disabled.delete(id)
          else disabled.add(id)
          const op = { op: 'set', path: [...provider.settingsPath, 'disabledModels'], value: [...disabled] }
          const result = await settings.mutate(provider.settingsNs, [op], snapshot.view.revision)
          if (result.ok) return { provider, writable: true, view: result.value }
          if (result.error.code !== 'settings/conflict' || attempt > 0) throw new Error(result.error.code)
          snapshot = await readSettings(provider)
        }
      }
      return {
        readSettings, disabledIds, setEnabled,
        models: async (refresh = false) => unwrap(await api.models(refresh)),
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

    function Models({ ops, t, refreshKey }) {
      const [catalog, setCatalog] = useState([])
      const [snapshot, setSnapshot] = useState(null)
      const [loading, setLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [catalogError, setCatalogError] = useState(false)
      const [settingsError, setSettingsError] = useState(false)
      const [saveError, setSaveError] = useState(false)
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
      async function persist(id, enabled) {
        if (saveLock.current || !snapshot?.writable || settingsError) return
        saveLock.current = true
        setSaving(true)
        setSaveError(false)
        try {
          const next = await ops.setEnabled(snapshot, id, enabled)
          setSnapshot(previous => !previous || next.view.revision >= previous.view.revision ? next : previous)
        } catch { setSaveError(true) }
        finally { saveLock.current = false; setSaving(false) }
      }
      const disabled = new Set(snapshot ? ops.disabledIds(snapshot.provider, snapshot.view) : [])
      const switchesKnown = Boolean(snapshot && !settingsError)
      const canToggle = switchesKnown && snapshot.writable
      const catalogLoaded = !loading && !catalogError
      const rows = new Map(catalog.map(model => [model.id, model]))
      for (const id of disabled) if (!rows.has(id)) rows.set(id, { id, name: id, unavailable: true })
      const limit = (key, tokens) => tokens === undefined ? null : h('span', { style: note }, `${t(key)}: ${tokens.toLocaleString()}`)
      return h('fieldset', { style: { ...stack, margin: 0, padding: '6px 10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } },
        h('legend', null, t('models')),
        catalog.length > 0 && canToggle ? h('p', { style: note }, t('changes')) : null,
        canToggle && catalogLoaded && catalog.length > 0 && catalog.every(model => disabled.has(model.id)) ? message(t('allOff')) : null,
        ...Array.from(rows.values(), ({ id, name, contextWindow, maxOutputTokens, unavailable }) => h('div', { key: id, style: actions },
          h('label', { title: id, style: actions }, switchesKnown ? h('input', {
            type: 'checkbox', role: 'switch', checked: !disabled.has(id), disabled: saving || !canToggle,
            onChange: event => { void persist(id, event.target.checked) },
          }) : null, name, name !== id && h('code', { style: { ...note, overflowWrap: 'anywhere' } }, id)),
          unavailable && catalogLoaded ? h('small', { style: note }, t('unavailable')) : null,
          limit('contextWindow', contextWindow), limit('maxOutputTokens', maxOutputTokens))),
        loading ? message(t('loading')) : null,
        catalogLoaded && catalog.length === 0 ? message(t('empty')) : null,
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
        h(Models, { ops, t, refreshKey }))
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

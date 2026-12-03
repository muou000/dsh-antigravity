import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import { z } from 'zod'
import { AgyLoginError } from './auth.js'

const packageName = '@muou000/dsh-antigravity'
const service = 'antigravity'
const codec = (name, schema) => ({
  mode: 'strict', typeSymbol: `${packageName}#${name}`, create: () => schema,
  get jsonSchema() { return z.toJSONSchema(schema) },
})
const parameter = (name, codec) => ({ name, source: 'json', codec, strictCodec: codec })
const id = parameter('id', codec('attemptId', z.uuidv4()))
const result = codec('completed', z.literal(true))
const method = (parameters, result) => ({ service, invocation: { kind: 'direct' }, parameters, result })
const status = codec('status', z.strictObject({
  cli: z.enum(['ready', 'missing', 'failed']),
  version: z.string().optional(),
  catalog: z.enum(['acp', 'cli', 'auth', 'unavailable', 'unknown']),
  quota: z.strictObject({
    state: z.enum(['available', 'auth', 'unsupported', 'unavailable']),
    updatedAt: z.int().positive().optional(),
    groups: z.array(z.strictObject({
      name: z.string(),
      windows: z.array(z.strictObject({
        label: z.string(), remainingPercent: z.number().min(0).max(100).optional(), resetAt: z.int().positive().optional(),
      })),
    })),
  }),
}))
const refresh = parameter('refresh', codec('refresh', z.boolean()))
const remote = createTypertRemoteInfo({ package: packageName, methods: {
  'antigravity/settingsNamespace': method([], codec('settingsNamespace', z.string().min(1))),
  'antigravity/models': method([refresh], codec('models', z.array(z.strictObject({ id: z.string(), name: z.string() })))),
  'antigravity/status': method([refresh], status),
  'antigravity/beginLogin': method([id], codec('login', z.strictObject({
    id: z.uuidv4(), url: z.url({ protocol: /^https$/ }), expiresAt: z.int().positive(),
  }))),
  'antigravity/submitLogin': method([id, parameter('value', codec('authorization', z.string().max(16 * 1024)))], result),
  'antigravity/cancelLogin': method([id], result),
} }, z)

// The Host loader registers ./typert and disposes it with the package entry.
export const TYPERT = {
  package: packageName, face: 'host', schemas: [], model: { services: [], events: [], objects: [] },
  invocations: remote.descriptors,
}

const loginErrors = new Map(Object.entries({
  AUTH_ATTEMPT_INVALID: 'Invalid sign-in attempt.', AUTH_EXPIRED: 'Sign-in has expired.',
  AUTH_CANCELLED: 'Sign-in was cancelled.', AUTH_TIMEOUT: 'Timed out waiting for agy.',
  AGY_UNAVAILABLE: 'Could not start agy.', LOGIN_FAILED: 'agy sign-in failed.',
  AUTH_REJECTED: 'agy did not accept the authorization.', BROWSER_FAILED: 'Could not open the system browser.',
  AUTH_CODE_INVALID: 'Invalid authorization code or callback URL.',
  AUTH_CODE_REQUIRED: 'An authorization code or callback URL is required.', AUTH_CODE_ALREADY_SUBMITTED: 'Authorization was already submitted.',
  AUTH_BUSY: 'Another sign-in is in progress.', LOGIN_IO_UNAVAILABLE: 'Could not communicate with agy.',
  AUTH_URL_INVALID: 'Invalid authorization URL.',
}))

async function call(ctx, operation, fallback) {
  const peer = ctx.invocation?.peer
  if (peer?.principal?.kind !== 'owner' || !peer.id) {
    throw new RemoteError('antigravity/forbidden', 'Only the Host owner can manage Antigravity.', {})
  }
  try { return await operation(peer) } catch (error) {
    // Do not forward a submitted code, callback URL, or subprocess diagnostic.
    if (error instanceof AgyLoginError && loginErrors.has(error.code)) {
      throw new RemoteError(`antigravity/${error.code.toLowerCase().replaceAll('_', '-')}`, loginErrors.get(error.code), {})
    }
    const messages = {
      'models-failed': 'Could not load the model catalog.',
      'status-failed': 'Could not load Antigravity status.',
      'settings-unavailable': 'Could not locate Antigravity settings.',
    }
    const message = messages[fallback] ?? 'Sign-in failed.'
    throw new RemoteError(`antigravity/${fallback}`, message, {})
  }
}

export function registerAntigravityRemote(ctx, operations) {
  return ctx.plugin(class AntigravityRemote extends TypertRemoteService {
    constructor(ctx) { super(ctx, service) }
    settingsNamespace() {
      return call(this.ctx, () => {
        if (!operations.settingsNamespace) throw new Error('No settings namespace')
        return operations.settingsNamespace
      }, 'settings-unavailable')
    }
    models(refresh) { return call(this.ctx, () => operations.models(refresh), 'models-failed') }
    status(refresh) { return call(this.ctx, () => operations.status(refresh), 'status-failed') }
    beginLogin(id) { return call(this.ctx, peer => operations.beginLogin(peer.id, id, peer.signal), 'login-failed') }
    submitLogin(id, value) { return call(this.ctx, peer => operations.submitLogin(peer.id, id, value), 'login-failed') }
    cancelLogin(id) { return call(this.ctx, peer => operations.cancelLogin(peer.id, id), 'login-failed') }
  })
}

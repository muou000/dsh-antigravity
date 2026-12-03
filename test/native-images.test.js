import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, link, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createNativeImages } from '../native-images.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6pze8AAAAASUVORK5CYII=', 'base64')
const input = { Prompt: 'A blue circle', ImageName: 'blue_circle' }
const once = { optionId: 'one', kind: 'allow_once' }
const always = { optionId: 'always', kind: 'allow_always' }
async function setup(t) {
  const brainRoot = await mkdtemp(join(tmpdir(), 'native-images-test-'))
  t.after(() => rm(brainRoot, { recursive: true, force: true }))
  const sessionId = randomUUID()
  const dir = join(brainRoot, sessionId)
  await mkdir(dir)
  return { brainRoot, sessionId, dir }
}
function request(sessionId, rawInput = input) {
  return { sessionId, toolCall: { name: 'generate_image', toolCallId: 'img-1', rawInput }, options: [always, once] }
}
function observeGenerator(subject) {
  const tool = { toolCallId: 'img-1', name: 'invoke_subagent', rawInput: { Prompt: 'Generate a circle', Role: 'Cat Image Generator', TypeName: 'image-generator' } }
  subject.observe({ ...tool, sessionUpdate: 'tool_call', status: 'in_progress' })
  subject.observe({ sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId, status: 'completed' })
}
test('grants one safe generation request for this session', async t => {
  const ctx = await setup(t)
  const subject = await createNativeImages(ctx)
  const valid = request(ctx.sessionId)
  for (const params of [
    request(randomUUID()), request(ctx.sessionId, { ...input, ImageName: '../outside' }),
    request(ctx.sessionId, { ...input, ImagePaths: ['/private/input.png'] }), request(ctx.sessionId, { ...input, unknown: true }),
    { ...valid, toolCall: { ...valid.toolCall, name: 'read_file' } }, { ...valid, options: [always] },
    { ...valid, options: [once, { ...always, optionId: once.optionId }] },
  ]) assert.equal(subject.permission(params), undefined)
  assert.deepEqual(subject.permission(valid), { outcome: 'selected', optionId: once.optionId })
  assert.equal(subject.permission(valid), undefined)
})
test('grants the built-in image delegate once with a caller-selected display label', async t => {
  const ctx = await setup(t)
  const subject = await createNativeImages(ctx)
  const args = { TypeName: 'image-generator', Role: 'Cat Image Generator', Prompt: '一张猫咪图片' }
  const delegate = (rawInput, sessionId = ctx.sessionId) => ({ sessionId, toolCall: { name: 'invoke_subagent', rawInput }, options: [always, once] })
  for (const params of [delegate({ ...args, TypeName: 'other' }), delegate({ ...args, ImagePaths: ['some.png'] }),
    delegate(args, randomUUID()), { ...delegate(args), options: [always] },
    { ...delegate(args), toolCall: { ...delegate(args).toolCall, args: { ...args, TypeName: 'other' } } }]) {
    assert.equal(subject.permission(params), undefined)
  }
  assert.deepEqual(subject.permission(delegate(args)), { outcome: 'selected', optionId: once.optionId })
  assert.equal(subject.permission(request(ctx.sessionId)), undefined)
  assert.equal(subject.permission(delegate(args)), undefined)
})
test('imports only a new regular file in this image session', async t => {
  const ctx = await setup(t)
  const old = join(ctx.dir, 'old.png')
  await writeFile(old, png)
  const subject = await createNativeImages(ctx)
  observeGenerator(subject)
  await writeFile(old, png)
  await mkdir(join(ctx.dir, 'nested'))
  await writeFile(join(ctx.dir, 'nested', 'nested.png'), png)
  const outside = join(ctx.brainRoot, 'outside.png')
  await writeFile(outside, png)
  await link(outside, join(ctx.dir, 'linked.png'))
  subject.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: outside } })
  assert.deepEqual(await subject.collect(), [])
  const next = await createNativeImages(ctx)
  observeGenerator(next)
  await writeFile(join(ctx.dir, 'blue_circle_1796288899929.png'), png)
  const result = await next.collect()
  assert.equal(result.length, 1)
  assert.equal(result[0].mimeType, 'image/png')
  assert.deepEqual(Buffer.from(result[0].bytes), png)
  assert.deepEqual(await next.collect(), [])
})
test('assistant path alone never enables import', async t => {
  const ctx = await setup(t)
  const subject = await createNativeImages(ctx)
  const path = join(ctx.dir, 'blue_circle.png')
  await writeFile(path, png)
  subject.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: path } })
  assert.deepEqual(await subject.collect(), [])
})

test('accepts a parent path alias and rejects an aliased session directory', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'native-image-alias-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const original = join(fixture, 'original')
  const alias = join(fixture, 'alias')
  const brain = join(original, 'brain')
  const sessionId = randomUUID()
  const dir = join(brain, sessionId)
  await mkdir(dir, { recursive: true })
  await symlink(original, alias, 'junction')
  const brainRoot = join(alias, 'brain')
  const subject = await createNativeImages({ sessionId, brainRoot })
  observeGenerator(subject)
  await writeFile(join(dir, 'blue.png'), png)
  assert.equal((await subject.collect()).length, 1)

  const linkedSessionId = randomUUID()
  await symlink(dir, join(brain, linkedSessionId), 'junction')
  await assert.rejects(createNativeImages({ sessionId: linkedSessionId, brainRoot }), /Unexpected Antigravity image artifact directory/)
})

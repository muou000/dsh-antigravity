import test from 'node:test'
import assert from 'node:assert/strict'
import { imageRequest } from '../image-request.js'

const text = value => ({ type: 'text', text: value })
const user = (value, ...rest) => ({ role: 'user', source: { kind: 'user' }, content: [text(value), ...rest] })
const route = (...messages) => imageRequest({ messages })

test('standalone visual requests use the full human description', () => {
  for (const s of ['帮我生成一张猫咪图片', '帮我画一张夕阳下的山景', '请画一只戴帽子的小猫', '生成一张图片：白底红圆', 'Please draw a cat and a dog', 'Create an image of a cat by the lake']) assert.equal(route(user(s)), s)
})

test('questions, compound tasks, references, software and multiple images stay in chat', () => {
  for (const s of ['如何生成一张猫咪图片？', '「画一只猫」是什么意思', '画一张猫咪插画，然后写个故事', '照着上图画一只猫', '生成一张猫咪图片的提示词', '画两张猫咪插画', 'Draw a picture of the attached dog', 'Create an image of a cat and explain the process', 'Generate two images of cats', 'Create an image processing library', 'Please draw a flowchart', 'Draw a random number', '画一只和上次一样的猫', '> Draw a cat']) assert.equal(route(user(s)), undefined, s)
  assert.equal(route(user('画一只猫', { type: 'image' })), undefined)
})

test('natural image routing ignores reminders, auxiliary purposes and replay', () => {
  const request = user('请画一只猫')
  const reminder = { ...user('Draw a dog'), source: { kind: 'time-context' } }
  assert.equal(route(request, reminder), '请画一只猫')
  assert.equal(route(reminder), undefined)
  for (const role of ['assistant', 'tool']) assert.equal(route(request, { role, content: [] }, reminder), undefined)
  assert.equal(route(request, user('hello')), undefined)
  assert.equal(imageRequest({ purpose: 'title', messages: [request] }), undefined)
})

test('explicit commands retain multiline descriptions and validation', () => {
  for (const prefix of ['生图：', '/image ', '/生图 ']) assert.equal(route(user(prefix + 'cat', text('blue sky'))), 'cat\nblue sky')
  assert.throws(() => route(user('/image')), { code: 'INVALID_IMAGE_PROMPT' })
  assert.throws(() => route(user('/image cat', { type: 'image' })), { code: 'INVALID_IMAGE_PROMPT' })
})

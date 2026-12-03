import test from 'node:test'
import assert from 'node:assert/strict'
import { AssistantStreamAccumulator, BlockAssembler, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import { createImageOutput } from '../image-output.js'

const image = { type: 'image', data: 'AQI=', mimeType: 'image/png' }
const ref = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/webp', bytes: 18, width: 3, height: 4 }

function storage(imageLimits = {}, saveImage = async () => ref) {
  const calls = []
  const attachments = {
    imageLimits: { maxImageBytes: 16, maxImagesPerMessage: 4, maxMessageImageBytes: 32, ...imageLimits },
    async saveImage(input) {
      calls.push(input)
      return saveImage(input)
    },
  }
  return { calls, attachments }
}

test('saves ACP images, embedded blobs and raw bytes through the DSH attachment store', async () => {
  const { attachments, calls } = storage()
  const output = createImageOutput(attachments)
  assert.equal(await output.saveInline({ ...image, uri: 'file:///ignored' }), ref)
  assert.equal(await output.saveInline({ type: 'resource', resource: { blob: 'Aw==', mimeType: 'image/jpeg', uri: 'https://ignored' } }), ref)
  const bytes = new Uint8Array([4, 5, 6]).subarray(1)
  assert.equal(await output.saveBytes(bytes, 'image/webp'), ref)
  assert.deepEqual(calls.map(({ data, mediaType }) => [Array.from(data), mediaType]), [
    [[1, 2], 'image/png'], [[3], 'image/jpeg'], [[5, 6], 'image/webp'],
  ])
  assert.equal(calls[2].data, bytes)
})

test('round-trips an image-only assistant block through DSH durable stream replay', async () => {
  const { attachments } = storage()
  const attachment = await createImageOutput(attachments).saveInline(image)
  const stream = new AssistantStreamAccumulator()
  stream.push({ time: 100, chunk: { type: 'block-end', index: 0, block: { type: 'image', attachment } } })
  const persisted = JSON.stringify(stream.snapshot())
  assert.equal(persisted.includes(image.data), false)
  const replay = new BlockAssembler()
  for (const { chunk } of expandAssistantStream(JSON.parse(persisted))) replay.push(chunk)
  assert.deepEqual(replay.message({ provider: 'antigravity', model: 'test' }).content, [{ type: 'image', attachment: ref }])
})

test('requires nonempty canonical base64, a supported media type and embedded bytes', async () => {
  const { attachments, calls } = storage({ mediaTypes: ['image/png'] })
  const output = createImageOutput(attachments)
  for (const data of ['', null, 'AQI', 'A!!=', 'AR==', 'AQI=\n', '-_==']) {
    await assert.rejects(output.saveInline({ ...image, data }), /canonical base64/)
  }
  await assert.rejects(output.saveInline({ ...image, mimeType: 'image/svg+xml' }), /media type/)
  await assert.rejects(output.saveInline({ type: 'resource_link', uri: 'https://example.invalid/image' }), /inline ACP/)
  await assert.rejects(output.saveBytes(Buffer.alloc(1), 'image/gif'), /media type/)
  await assert.rejects(output.saveBytes(Buffer.alloc(0), 'image/png'), /empty/)
  await assert.rejects(output.saveBytes('data', 'image/png'), /byte array/)
  assert.equal(calls.length, 0)
})

test('enforces exact source bytes even across base64 padding boundaries', async () => {
  const { attachments, calls } = storage({ maxImageBytes: 2, maxMessageImageBytes: 3 })
  const output = createImageOutput(attachments)
  for (const data of ['AQIDBA==', 'AQID']) await assert.rejects(output.saveInline({ ...image, data }), /byte limit/)
  assert.equal(await output.saveInline(image), ref)
  await assert.rejects(output.saveBytes(Buffer.alloc(2), 'image/png'), /byte limit/)
  assert.equal(await output.saveBytes(Buffer.alloc(1), 'image/png'), ref)
  assert.equal(calls.length, 2)
})

test('reserves count and bytes during concurrent saves, releases both after storage failure', async () => {
  let fail
  const { attachments, calls } = storage({ maxImagesPerMessage: 1, maxMessageImageBytes: 2 }, () => {
    if (calls.length === 1) return new Promise((resolve, reject) => { fail = reject })
    return ref
  })
  const output = createImageOutput(attachments)
  const first = output.saveInline(image)
  await assert.rejects(output.saveBytes(Buffer.alloc(2), 'image/png'), /count limit/)
  const error = new Error('storage refused raster')
  fail(error)
  await assert.rejects(first, error)
  assert.equal(await output.saveInline(image), ref)
  await assert.rejects(output.saveInline(image), /count limit/)
  assert.equal(calls.length, 2)
})

test('propagates cancellation before and during a noncancellable DSH save', async () => {
  let finish
  const { attachments, calls } = storage({}, () => new Promise(resolve => { finish = resolve }))
  const ctrl = new AbortController()
  const output = createImageOutput(attachments, ctrl.signal)
  const saving = output.saveInline(image)
  const reason = new Error('turn stopped')
  ctrl.abort(reason)
  finish(ref)
  await assert.rejects(saving, reason)
  await assert.rejects(output.saveBytes(Buffer.alloc(1), 'image/png'), reason)
  assert.equal(calls.length, 1)
})

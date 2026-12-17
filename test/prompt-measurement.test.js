import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { measurePrompt } from '../main-provider.js'
import { promptBytes } from '../prompt-budget.js'

test('measures encoded text, image, tool, and attachment prompt blocks exactly', () => {
  const filePath = process.platform === 'win32' ? 'C:\\tmp\\readme.md' : '/tmp/readme.md'
  const attachments = {
    imageHostPath: ref => ref.name === 'offloaded.png' ? filePath : undefined,
    fileHostPath: ref => ref.name === 'readme.md' ? filePath : undefined,
  }
  const messages = [
    { role: 'user', content: [
      null,
      { type: 'text', text: '你好' },
      { type: 'reasoning', text: 'é' },
      { type: 'image', attachment: { name: 'inline.png' } },
      { type: 'image', offloaded: true, attachment: { name: 'offloaded.png' } },
      { type: 'file', attachment: { name: 'readme.md', bytes: 12 } },
      { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
      { type: 'tool-addition', toolName: 'search' },
      { type: 'tool-removal', toolName: 'legacy' },
      { type: 'custom', value: 'fallback' },
    ] },
    { role: 'tool', toolCallId: 'call-1', isError: true, content: [] },
    { role: 'user', content: [] },
    { role: 'assistant', content: [{ type: 'file', attachment: { name: 'missing.txt' } }] },
  ]
  const text = value => ({ type: 'text', text: value })
  const expected = [
    text('<user>'),
    text('你好'),
    text('é'),
    { type: 'image' },
    text('[image attachment offloaded.png: ' + filePath + ' was offloaded]'),
    { type: 'resource_link', uri: pathToFileURL(filePath).href, name: 'readme.md' },
    text('[tool call ' + JSON.stringify('call-1') + ' ' + JSON.stringify('read') + '] {}'),
    text('[tool added search]'),
    text('[tool removed legacy]'),
    text(JSON.stringify({ type: 'custom', value: 'fallback' })),
    text('</user>'),
    text('<tool callId=' + JSON.stringify('call-1') + ' isError=true>'),
    text('</tool>'),
    text('<assistant>'),
    text('[File missing.txt is unavailable to the Antigravity execution environment.]'),
    text('</assistant>'),
    text('Respond to the latest user message. The surrounding role sections are conversation history.'),
  ]

  assert.equal(measurePrompt(messages, attachments), promptBytes(expected))
})

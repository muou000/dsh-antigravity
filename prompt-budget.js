import { Buffer } from 'node:buffer'
import { LlmError } from '@deepseek-ai/dsh-llm'

// agy 1.5.x keeps the first 192,000 UTF-8 bytes of its flattened user request.
// Reserve space for its framing. Inline images travel separately from this text.
export const TEXT_BUDGET = 180_000
export const REPLAY_TOO_LARGE = 'ANTIGRAVITY_REPLAY_TOO_LARGE'

export function promptBytes(blocks) {
  let bytes = 0
  for (const block of blocks) bytes += promptBlockBytes(block)
  return bytes
}

export function promptTextBytes(text) {
  return Buffer.byteLength(String(text ?? '')) + 1
}

export function promptBlockBytes(block) {
  if (block.type === 'image') return 512
  if (block.type === 'resource_link') return 512 + Buffer.byteLength(block.uri) + Buffer.byteLength(block.name)
  return Buffer.byteLength(block.text) + 1
}

export function checkPromptSize(blocks, options) {
  const bytes = promptBytes(blocks)
  if (bytes <= TEXT_BUDGET) return
  // A direct auxiliary call (including a summary) cannot run agent-loop
  // recovery. Its caller must shorten the selected range or surface the error.
  const recoverable = options.sessionId && options.purpose == null && options.messages?.some(
    message => message.role === 'assistant' || message.role === 'tool',
  )
  throw new LlmError(
    `Antigravity request exceeds its safe replay budget (${bytes} / ${TEXT_BUDGET} UTF-8 bytes). ` +
      'Shorten large inputs or compact older history before retrying.',
    recoverable ? REPLAY_TOO_LARGE : 'PROMPT_TOO_LARGE',
  )
}

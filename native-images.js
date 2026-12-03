import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, relative, resolve } from 'node:path'

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const types = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'], ['.gif', 'image/gif']])

function safeImageArgs(args) {
  if (!args || typeof args.Prompt !== 'string' || !args.Prompt.trim()) return false
  if (typeof args.ImageName !== 'string' || !/^[a-z0-9_-]{1,100}$/i.test(args.ImageName)) return false
  return Object.keys(args).every(key => ['Prompt', 'ImageName', 'ImagePaths'].includes(key)) &&
    (args.ImagePaths === undefined || (Array.isArray(args.ImagePaths) && !args.ImagePaths.length))
}

function isImageCall(name, args) {
  if (name === 'generate_image') return safeImageArgs(args)
  // Role is a display label chosen by the caller. TypeName selects the agent.
  return name === 'invoke_subagent' && args?.TypeName === 'image-generator' &&
    typeof args.Prompt === 'string' && Boolean(args.Prompt.trim()) &&
    typeof args.Role === 'string' && Boolean(args.Role.trim()) &&
    Object.keys(args).every(key => ['TypeName', 'Role', 'Prompt'].includes(key))
}

// agy 1.5.22 copies the image-generator subagent's output into the parent
// session's brain directory. Neither assistant prose nor tool output selects
// any path we open. Only new immediate children of this exact session qualify.
export async function createNativeImages({ sessionId, signal, brainRoot = join(homedir(), '.gemini', 'antigravity-cli', 'brain'), maxBytes = 50 * 1024 * 1024 }) {
  if (typeof sessionId !== 'string' || !uuid.test(sessionId)) throw new Error('Invalid Antigravity image session ID.')
  signal?.throwIfAborted()
  let canonicalRoot
  async function snapshot() {
    try {
      if (!(await lstat(brainRoot)).isDirectory()) throw new Error('Unexpected Antigravity image artifact root.')
      const root = await realpath(brainRoot)
      if (canonicalRoot !== undefined && relative(canonicalRoot, root) !== '') {
        throw new Error('Antigravity image artifact root changed.')
      }
      canonicalRoot = root
      const dir = resolve(root, sessionId)
      const actual = await realpath(dir)
      if (relative(dir, actual) !== '' || !(await lstat(dir)).isDirectory()) throw new Error('Unexpected Antigravity image artifact directory.')
      return { dir, entries: await readdir(dir, { withFileTypes: true }) }
    } catch (error) {
      if (error.code === 'ENOENT') return { entries: [] }
      throw error
    }
  }
  const existing = new Set((await snapshot()).entries.map(entry => entry.name.toLowerCase()))
  const calls = new Set()
  let completed = false
  let granted = false
  let collected = false
  return {
    permission(params) {
      if (signal?.aborted || granted || params?.sessionId !== sessionId) return
      const tool = params.toolCall
      if (!tool || !isImageCall(tool.name, tool.rawInput ?? tool.args)) return
      if (tool.args !== undefined && !isImageCall(tool.name, tool.args)) return
      const once = Array.isArray(params.options) && params.options.find(o => o?.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId)
      if (!once || params.options.filter(o => o?.optionId === once.optionId).length !== 1) return
      granted = true
      return { outcome: 'selected', optionId: once.optionId }
    },
    observe(update) {
      if (signal?.aborted || !['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) return
      const id = update.toolCallId
      if (typeof id !== 'string' || !id) return
      const args = update.args ?? update.rawInput
      if (isImageCall(update.name, args)) calls.add(id)
      if (calls.has(id) && update.status === 'completed') completed = true
    },
    async collect() {
      signal?.throwIfAborted()
      if (!completed || collected) return []
      collected = true
      const { dir, entries } = await snapshot()
      for (const entry of entries) {
        signal?.throwIfAborted()
        const mimeType = types.get(extname(entry.name).toLowerCase())
        if (!mimeType || existing.has(entry.name.toLowerCase()) || !entry.isFile()) continue
        const path = join(dir, entry.name)
        if (relative(path, await realpath(path)) !== '') continue
        const before = await lstat(path)
        if (!before.isFile() || before.nlink !== 1 || before.size === 0) continue
        if (before.size > maxBytes) throw new Error('Antigravity image artifact exceeds the image-byte limit.')
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        try {
          const matches = stat => stat.isFile() && stat.nlink === 1 && stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size && stat.mtimeMs === before.mtimeMs
          if (!matches(await handle.stat())) continue
          const bytes = Buffer.alloc(before.size)
          let offset = 0
          while (offset < bytes.length) {
            signal?.throwIfAborted()
            const read = await handle.read(bytes, offset, bytes.length - offset, offset)
            if (!read.bytesRead) break
            offset += read.bytesRead
          }
          if (offset === bytes.length && matches(await handle.stat()) && matches(await lstat(path)) && relative(path, await realpath(path)) === '') {
            return [{ bytes, mimeType }]
          }
        } finally { await handle.close() }
      }
      return []
    },
  }
}

import { Buffer } from 'node:buffer'

// Defaults from dsh-attachment-local. The mounted store's limits take precedence.
const DEFAULT_IMAGE_BYTES = 50 * 1024 * 1024
const DEFAULT_MESSAGE_BYTES = 200 * 1024 * 1024
const DEFAULT_IMAGE_COUNT = 20
const RASTER_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Create one writer per assistant message. Only the store's durable ref leaves the writer. */
export function createImageOutput(attachments, signal) {
  const limits = attachments?.imageLimits
  const maxImageBytes = limits?.maxImageBytes ?? DEFAULT_IMAGE_BYTES
  const maxMessageBytes = limits?.maxMessageImageBytes ?? DEFAULT_MESSAGE_BYTES
  const maxImages = limits?.maxImagesPerMessage ?? DEFAULT_IMAGE_COUNT
  let count = 0
  let totalBytes = 0

  function prepare(mimeType) {
    signal?.throwIfAborted()
    if (typeof attachments?.saveImage !== 'function') throw new Error('Antigravity image output requires DSH attachment storage.')
    const mediaType = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : ''
    if (!RASTER_TYPES.includes(mediaType) || (limits?.mediaTypes && !limits.mediaTypes.includes(mediaType))) {
      throw new Error('Unsupported Antigravity image output media type.')
    }
    if (count >= maxImages) throw new Error('Antigravity image output exceeds the image-count limit.')
    return mediaType
  }

  function remainingBytes() {
    return Math.min(maxImageBytes, maxMessageBytes - totalBytes)
  }

  async function store(data, mediaType) {
    const size = data.byteLength
    if (size === 0) throw new Error('Antigravity returned an empty image.')
    if (size > remainingBytes()) throw new Error('Antigravity image output exceeds the image-byte limit.')
    // Reserve before the asynchronous save so overlapping ACP updates share the same budget.
    count++
    totalBytes += size
    try {
      const ref = await attachments.saveImage({ data, mediaType })
      // DSH's saveImage takes no signal. Suppress the reference if the caller cancels during normalization.
      signal?.throwIfAborted()
      return ref
    } catch (error) {
      count--
      totalBytes -= size
      throw error
    }
  }

  return {
    async saveInline(content) {
      let data, mimeType
      if (content?.type === 'image') {
        data = content.data
        mimeType = content.mimeType
      } else if (content?.type === 'resource' && content.resource) {
        data = content.resource.blob
        mimeType = content.resource.mimeType
      } else {
        throw new Error('Expected an inline ACP image or image resource.')
      }
      const mediaType = prepare(mimeType)
      if (typeof data !== 'string' || !data.length || data.length % 4 !== 0) {
        throw new Error('Antigravity image output requires canonical base64.')
      }
      // Bound allocation before decoding. Equal-length encodings can differ by two
      // source bytes, so store() also checks the exact decoded length.
      if (data.length > Math.ceil(remainingBytes() / 3) * 4) {
        throw new Error('Antigravity image output exceeds the image-byte limit.')
      }
      const decoded = Buffer.from(data, 'base64')
      if (decoded.toString('base64') !== data) throw new Error('Antigravity image output requires canonical base64.')
      return store(decoded, mediaType)
    },
    async saveBytes(bytes, mimeType) {
      const mediaType = prepare(mimeType)
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Antigravity image output requires a byte array.')
      return store(bytes, mediaType)
    },
  }
}

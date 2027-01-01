/**
 * Legacy Meta media proxy support — COMPAT WINDOW ONLY.
 *
 * Historical Cloud API rows store `messages.media_url =
 * /api/whatsapp/media/<mediaId>`. The Cloud API transport has been
 * removed; this module keeps the read-only proxy working for accounts
 * that still hold a Meta access token while the data migration
 * backfills `chat-media` (see docs/whatsapp-web-baileys-cloud-api-removal.md).
 * Delete together with the route in the schema-drop wave, once the
 * Meta credential columns are dropped.
 */

const GRAPH_BASE = 'https://graph.facebook.com/v21.0'

const META_MEDIA_ID = /^\d{1,32}$/
const META_MEDIA_HOST_SUFFIXES = ['.fbsbx.com', '.fbcdn.net', '.whatsapp.net']
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export const LEGACY_META_MEDIA_MAX_BYTES = 100 * 1024 * 1024
const HEADERS_TIMEOUT_MS = 60_000
const STREAM_TIMEOUT_MS = 10 * 60_000
const MAX_REDIRECTS = 3

export function isMetaMediaId(value: string): boolean {
  return META_MEDIA_ID.test(value)
}

function isMetaMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return META_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function parseMetaMediaUrl(raw: string, base?: string): URL {
  let url: URL
  try {
    url = new URL(raw, base)
  } catch {
    throw new Error('Media URL is not a valid URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Media URL must be plain https')
  }
  if (!isMetaMediaHost(url.hostname)) {
    throw new Error(`Media URL host is not a Meta media host: ${url.hostname}`)
  }
  return url
}

export async function getLegacyMetaMediaUrl(args: {
  mediaId: string
  accessToken: string
}): Promise<{ url: string; mimeType: string; fileSize: number | null }> {
  const { mediaId, accessToken } = args
  if (!isMetaMediaId(mediaId)) throw new Error('Invalid Meta media id')
  const response = await fetch(`${GRAPH_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Media fetch failed: ${response.status}`)
  }
  const data = (await response.json()) as {
    url?: string
    mime_type?: string
    file_size?: unknown
  }
  if (!data.url) throw new Error('Media URL not found in Meta response')
  const size = Number(data.file_size)
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  }
}

function declaredContentLength(response: Response): number | null {
  const header = response.headers.get('content-length')
  if (header === null || header.trim() === '') return null
  const length = Number(header)
  return Number.isSafeInteger(length) && length >= 0 ? length : null
}

function capStreamBytes(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxBytes) {
        controller.error(new Error(`Media exceeds ${maxBytes} bytes`))
        return
      }
      controller.enqueue(chunk)
    },
  })
}

async function fetchLegacyMedia(
  downloadUrl: string,
  accessToken: string,
  signal: AbortSignal,
): Promise<Response> {
  let url = parseMetaMediaUrl(downloadUrl)
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'manual',
      signal,
    })
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location || redirects >= MAX_REDIRECTS) {
        throw new Error('Media download redirect could not be followed')
      }
      url = parseMetaMediaUrl(location, url.toString())
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Media download failed: ${response.status}`)
    }
    return response
  }
}

export interface LegacyMediaStream {
  stream: ReadableStream<Uint8Array>
  contentType: string
  contentLength: number | null
}

export async function openLegacyMetaMediaStream(args: {
  downloadUrl: string
  accessToken: string
  maxBytes?: number
}): Promise<LegacyMediaStream> {
  const { accessToken, maxBytes = LEGACY_META_MEDIA_MAX_BYTES } = args
  const headersDeadline = new AbortController()
  const signal = AbortSignal.any([
    AbortSignal.timeout(STREAM_TIMEOUT_MS),
    headersDeadline.signal,
  ])
  const headersTimer = setTimeout(
    () => headersDeadline.abort(new DOMException('Media download timed out', 'TimeoutError')),
    HEADERS_TIMEOUT_MS,
  )

  let response: Response
  try {
    response = await fetchLegacyMedia(args.downloadUrl, accessToken, signal)
  } finally {
    clearTimeout(headersTimer)
  }

  const declared = declaredContentLength(response)
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel()
    throw new Error(`Media exceeds ${maxBytes} bytes`)
  }

  const body =
    response.body ??
    new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })

  return {
    stream: body.pipeThrough(capStreamBytes(maxBytes)),
    contentType: response.headers.get('content-type') || 'application/octet-stream',
    contentLength: response.headers.has('content-encoding') ? null : declared,
  }
}

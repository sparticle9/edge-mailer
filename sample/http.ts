import { resolveMailSizeLimits, type MailSizeLimits } from '../src/limits.ts'

/** Optional sample env values must be decimal positive safe integers. */
export function samplePositiveInteger(
  value: string | undefined,
  name: string,
): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive safe integer`)
  }
  return parsed
}

/** Omit limits entirely when no overrides are configured. */
export function sampleMailLimits(env: (name: string) => string | undefined): {
  limits?: MailSizeLimits
} {
  const keys = {
    maxAttachmentBytes: 'SMTP_MAX_ATTACHMENT_BYTES',
    maxTotalAttachmentBytes: 'SMTP_MAX_TOTAL_ATTACHMENT_BYTES',
    maxMessageBytes: 'SMTP_MAX_MESSAGE_BYTES',
    maxAttachments: 'SMTP_MAX_ATTACHMENTS',
  } as const
  const limits: MailSizeLimits = {}
  for (const key of Object.keys(keys) as Array<keyof MailSizeLimits>) {
    const value = samplePositiveInteger(env(keys[key]), keys[key])
    if (value !== undefined) limits[key] = value
  }
  if (!Object.keys(limits).length) return {}
  resolveMailSizeLimits(limits)
  return { limits }
}

/** Missing sample tokens never authorize a request. */
export function isSampleAuthorized(
  request: Request,
  token: string | undefined,
): boolean {
  if (!token) return false
  const bearer = request.headers
    .get('authorization')
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
  return (
    bearer === token || request.headers.get('x-sample-send-token') === token
  )
}

/** Samples accept small transactional messages, with a bounded JSON body. */
export async function readSampleBody(
  request: Request,
  maxBytes = 1_048_576,
): Promise<Record<string, unknown>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('SAMPLE_MAX_BODY_BYTES must be a positive safe integer')
  }
  const reader = request.body?.getReader()
  if (!reader) return {}
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new Error(
          `Request body exceeds SAMPLE_MAX_BODY_BYTES (${maxBytes} bytes)`,
        )
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    reader.releaseLock()
  }
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    throw new Error('Expected a JSON object')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Expected a JSON object')
  }
  return body
}

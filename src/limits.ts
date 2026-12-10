/** Developer-configurable hard byte and count limits for composed messages and attachments. */
export type MailSizeLimits = {
  /** Maximum byte size for a single attachment (decoded/raw bytes). Default: 10 MiB. */
  maxAttachmentBytes?: number
  /** Maximum combined attachment bytes across all attachments in one message. Default: 20 MiB. */
  maxTotalAttachmentBytes?: number
  /** Maximum composed MIME message size in bytes (pre-dot-stuffing). Default: 25 MiB. */
  maxMessageBytes?: number
  /** Maximum number of attachments per message. Default: 50. */
  maxAttachments?: number
}

/** Fully resolved, positive finite size limits enforced during composition and streaming. */
export type ResolvedMailSizeLimits = {
  maxAttachmentBytes: number
  maxTotalAttachmentBytes: number
  maxMessageBytes: number
  maxAttachments: number
}

/** Default bounded size limits applied when callers omit `limits`. */
export const DEFAULT_MAIL_SIZE_LIMITS: Readonly<ResolvedMailSizeLimits> = {
  maxAttachmentBytes: 10 * 1024 * 1024,
  maxTotalAttachmentBytes: 20 * 1024 * 1024,
  maxMessageBytes: 25 * 1024 * 1024,
  maxAttachments: 50,
}

/** Name of the limit exceeded by a {@link MailSizeLimitError}. */
export type MailSizeLimitKind =
  | 'maxAttachmentBytes'
  | 'maxTotalAttachmentBytes'
  | 'maxMessageBytes'
  | 'maxAttachments'

/** Error thrown when an attachment or composed MIME message exceeds configured {@link MailSizeLimits}. */
export class MailSizeLimitError extends Error {
  /** Which configured size or count limit was exceeded. */
  public readonly limit: MailSizeLimitKind
  /** Configured maximum allowed value. */
  public readonly max: number
  /** Observed byte or attachment count when known. */
  public readonly actual?: number
  /** Attachment filename associated with the limit violation, when applicable. */
  public readonly attachmentFilename?: string

  /** Creates a structured size-limit error. */
  constructor(
    message: string,
    details: {
      limit: MailSizeLimitKind
      max: number
      actual?: number
      attachmentFilename?: string
    },
  ) {
    super(message)
    this.name = 'MailSizeLimitError'
    this.limit = details.limit
    this.max = details.max
    this.actual = details.actual
    this.attachmentFilename = details.attachmentFilename
  }
}

function assertPositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive safe integer`)
  }
}

/**
 * Validates and resolves partial developer-supplied {@link MailSizeLimits} into
 * bounded defaults. Explicit contradictions fail fast; omitted tighter defaults
 * clamp to lower caller-specified caps so lowering `maxMessageBytes` alone works.
 */
export function resolveMailSizeLimits(
  limits?: MailSizeLimits,
): ResolvedMailSizeLimits {
  if (!limits) {
    return { ...DEFAULT_MAIL_SIZE_LIMITS }
  }

  for (const key of [
    'maxAttachmentBytes',
    'maxTotalAttachmentBytes',
    'maxMessageBytes',
    'maxAttachments',
  ] as const) {
    const value = limits[key]
    if (value !== undefined) {
      assertPositiveSafeInteger(value, key)
    }
  }

  const maxMessageBytes =
    limits.maxMessageBytes ?? DEFAULT_MAIL_SIZE_LIMITS.maxMessageBytes
  const maxTotalAttachmentBytes =
    limits.maxTotalAttachmentBytes ??
    Math.min(DEFAULT_MAIL_SIZE_LIMITS.maxTotalAttachmentBytes, maxMessageBytes)
  const maxAttachmentBytes =
    limits.maxAttachmentBytes ??
    Math.min(
      DEFAULT_MAIL_SIZE_LIMITS.maxAttachmentBytes,
      maxTotalAttachmentBytes,
      maxMessageBytes,
    )
  const maxAttachments =
    limits.maxAttachments ?? DEFAULT_MAIL_SIZE_LIMITS.maxAttachments

  if (maxTotalAttachmentBytes > maxMessageBytes) {
    throw new Error('maxTotalAttachmentBytes must not exceed maxMessageBytes')
  }
  if (maxAttachmentBytes > maxTotalAttachmentBytes) {
    throw new Error(
      'maxAttachmentBytes must not exceed maxTotalAttachmentBytes',
    )
  }

  return {
    maxAttachmentBytes,
    maxTotalAttachmentBytes,
    maxMessageBytes,
    maxAttachments,
  }
}

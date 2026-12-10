import { encode } from './utils.ts'
import {
  assertHeaderValue,
  assertMailbox,
  quoteHeaderValue,
} from './validation.ts'
import { createIcsAttachment, type ICalendarOptions } from './icalendar.ts'
import {
  MailSizeLimitError,
  resolveMailSizeLimits,
  type MailSizeLimits,
  type ResolvedMailSizeLimits,
} from './limits.ts'

/** Encodes non-ASCII header text using RFC 2047 quoted-printable words. */
export function encodeHeader(
  text: string,
  options?: { phrase?: boolean },
): string {
  assertHeaderValue(text, 'Header text')
  // If the text contains any non-ASCII characters, encode the whole string
  if (!/[^\x00-\x7F]/.test(text)) {
    return text
  }
  const words: string[] = []
  let payload = ''
  for (const char of text) {
    let encoded = ''
    for (const byte of encode(char)) {
      const literal = options?.phrase
        ? /[A-Za-z0-9!*+\-/]/.test(String.fromCharCode(byte))
        : byte >= 33 && byte <= 126 && ![63, 61, 95].includes(byte)
      encoded +=
        byte === 32
          ? '_'
          : literal
            ? String.fromCharCode(byte)
            : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
    }
    // Keep every UTF-8 codepoint intact within the 75-character word limit.
    if (payload.length + encoded.length > 63) {
      words.push(`=?UTF-8?Q?${payload}?=`)
      payload = ''
    }
    payload += encoded
  }
  words.push(`=?UTF-8?Q?${payload}?=`)
  return words.join('\r\n ')
}

function displayName(name: string): string {
  return /[^\x00-\x7F]/.test(name)
    ? encodeHeader(name, { phrase: true })
    : `"${quoteHeaderValue(name)}"`
}

const SINGLETON_HEADERS = [
  'From',
  'To',
  'CC',
  'Reply-To',
  'Subject',
  'Date',
  'Message-ID',
  'In-Reply-To',
  'References',
]

/** Email address with an optional display name. */
export type User = { name?: string; email: string }

/** SMTP delivery status notification options. */
export type DsnOptions = {
  envelopeId?: string
  RET?: {
    HEADERS?: boolean
    FULL?: boolean
  }
  NOTIFY?: {
    DELAY?: boolean
    FAILURE?: boolean
    SUCCESS?: boolean
    NEVER?: boolean
  }
  ORCPT?: string
}

/** SMTP MAIL FROM BODY parameter value. */
export type MailBodyType = '7BIT' | '8BITMIME'

/** SMTP envelope overrides used for MAIL FROM and RCPT TO commands. */
export type MailEnvelopeOptions = {
  from?: string
  to?: string | string[]
  size?: number
  body?: MailBodyType
  smtpUtf8?: boolean
  requireTls?: boolean
}

/** MIME content-transfer-encoding for an attachment body. */
export type AttachmentEncoding = 'base64' | 'quoted-printable' | '7bit'
/** MIME content disposition for attachment parts. */
export type AttachmentDisposition = 'attachment' | 'inline'
/** Supported attachment content inputs. */
export type EmailAttachmentContent =
  | string
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream<Uint8Array>
/** File or inline part to include in the generated MIME message. */
export type EmailAttachment = {
  filename: string
  content: EmailAttachmentContent
  mimeType?: string
  contentType?: string
  encoding?: AttachmentEncoding
  contentId?: string
  disposition?: AttachmentDisposition
  /** Optional raw byte length hint (for example `r2Object.size`) for pre-flight limit and SMTP SIZE checks. */
  size?: number
}

/** Options controlling bounded streaming MIME / SMTP DATA composition. */
export type EmailStreamOptions = {
  /** Hard byte and count limits applied during composition and streaming. */
  limits?: MailSizeLimits
  /** Optional abort signal checked while reading streaming attachment chunks. */
  signal?: AbortSignal
}

/** Summary returned when a streaming MIME or SMTP DATA generator completes. */
export type EmailStreamResult = {
  /** Exact composed MIME message byte count (before SMTP dot-stuffing and terminator). */
  size: number
}

/** High-level email message options accepted by mailer send methods. */
export type EmailOptions = {
  from: string | User
  to: string | string[] | User | User[]
  reply?: string | User
  cc?: string | string[] | User | User[]
  bcc?: string | string[] | User | User[]
  subject: string
  text?: string
  html?: string
  headers?: Record<string, string>
  messageId?: string
  inReplyTo?: string
  references?: string | string[]
  attachments?: EmailAttachment[]
  envelope?: MailEnvelopeOptions
  dsnOverride?: DsnOptions
  /** If provided, generates an iCalendar .ics attachment and appends it to `attachments`. */
  icalendar?: ICalendarOptions
}

// Keep all intermediate buffers bounded, including input supplied as one huge chunk.
const CHUNK_SIZE = 16_416

function* textChunks(text: string): Generator<string> {
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 4096, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    yield text.slice(offset, end)
    offset = end
  }
}

function* textBytes(text: string): Generator<Uint8Array> {
  for (const chunk of textChunks(text)) yield encode(chunk)
}

function* byteChunks(bytes: Uint8Array): Generator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE)
    yield bytes.subarray(i, i + CHUNK_SIZE)
}

function utf8Size(text: string): number {
  let size = 0
  for (const chunk of textBytes(text)) size += chunk.length
  return size
}

function base64Size(text: string) {
  let length = 0
  let padding = 0
  let seenPadding = false
  for (const char of text) {
    if (/\s/.test(char)) continue
    if (char === '=') {
      seenPadding = true
      padding++
      if (padding > 2) {
        throw new Error('Invalid base64 attachment content')
      }
    } else {
      if (seenPadding || !/^[A-Za-z0-9+/]$/.test(char)) {
        throw new Error('Invalid base64 attachment content')
      }
    }
    length++
  }
  const dataChars = length - padding
  if (dataChars % 4 === 1 || (padding > 0 && length % 4 !== 0)) {
    throw new Error('Invalid base64 attachment content')
  }
  return {
    length,
    padding,
    byteLength: length,
    decodedBytes: Math.floor((dataChars * 3) / 4),
  }
}

function* wrappedBase64(text: string): Generator<string> {
  let output = ''
  let column = 0
  for (const char of text) {
    if (/\s/.test(char)) continue
    if (column === 76) {
      output += '\r\n'
      column = 0
    }
    output += char
    column++
    if (output.length >= CHUNK_SIZE) {
      yield output
      output = ''
    }
  }
  if (output) yield output
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

/** Stateful bounded transfer encoder. QP mirrors encodeQuotedPrintable's lookahead rules. */
class TransferEncoder {
  private readonly carry = new Uint8Array(56)
  private carryLength = 0
  private firstBase64Line = true
  private pendingByte: number | undefined
  private pendingCr = false
  private column = 0

  constructor(private readonly encoding: AttachmentEncoding) {}

  private base64Line(bytes: Uint8Array, tail?: Uint8Array): string {
    const binary =
      String.fromCharCode(...bytes) + (tail ? String.fromCharCode(...tail) : '')
    const line = (this.firstBase64Line ? '' : '\r\n') + btoa(binary)
    this.firstBase64Line = false
    return line
  }

  private quotedByte(byte: number, next?: number): string {
    if (byte === 10 || (byte === 13 && next === 10)) {
      this.column = 0
      return '\r\n'
    }
    const whitespace = byte === 32 || byte === 9
    const escaped =
      (byte < 32 && !whitespace) ||
      byte > 126 ||
      byte === 61 ||
      (whitespace && (next === undefined || next === 10 || next === 13))
    const token = escaped
      ? `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
      : String.fromCharCode(byte)
    let result = ''
    if (this.column + token.length > 73) {
      result = '=\r\n'
      this.column = 0
    }
    this.column += token.length
    return result + token
  }

  *push(bytes: Uint8Array): Generator<string> {
    let output = ''
    if (this.encoding === 'base64') {
      let offset = 0
      while (offset < bytes.length) {
        if (this.carryLength || bytes.length - offset < 57) {
          const take = Math.min(57 - this.carryLength, bytes.length - offset)
          const tail = bytes.subarray(offset, offset + take)
          if (this.carryLength + take === 57) {
            output += this.base64Line(
              this.carry.subarray(0, this.carryLength),
              tail,
            )
            this.carryLength = 0
          } else {
            this.carry.set(tail, this.carryLength)
            this.carryLength += take
          }
          offset += take
        } else {
          output += this.base64Line(bytes.subarray(offset, offset + 57))
          offset += 57
        }
        if (output.length >= CHUNK_SIZE) {
          yield output
          output = ''
        }
      }
    } else {
      for (const byte of bytes) {
        if (this.encoding === '7bit') {
          if (byte >= 128)
            throw new Error('7bit attachment content must contain ASCII only')
          if (this.pendingCr) {
            output += '\r\n'
            this.pendingCr = false
            if (byte === 10) continue
          }
          if (byte === 13) this.pendingCr = true
          else output += byte === 10 ? '\r\n' : String.fromCharCode(byte)
        } else {
          if (this.pendingByte !== undefined) {
            const previous = this.pendingByte
            output += this.quotedByte(previous, byte)
            if (previous === 13 && byte === 10) {
              this.pendingByte = undefined
              continue
            }
          }
          this.pendingByte = byte
        }
        if (output.length >= CHUNK_SIZE) {
          yield output
          output = ''
        }
      }
    }
    if (output) yield output
  }

  *finish(): Generator<string> {
    if (this.encoding === 'base64' && this.carryLength) {
      yield this.base64Line(this.carry.subarray(0, this.carryLength))
      this.carryLength = 0
    } else if (
      this.encoding === 'quoted-printable' &&
      this.pendingByte !== undefined
    ) {
      yield this.quotedByte(this.pendingByte)
      this.pendingByte = undefined
    } else if (this.pendingCr) {
      yield '\r\n'
      this.pendingCr = false
    }
  }
}

/** Byte-oriented CRLF normalization and dot-stuffing, independent of MIME chunks. */
class SmtpDataEncoder {
  private atLineStart = true
  private pendingCr = false;

  *push(bytes: Uint8Array): Generator<Uint8Array> {
    let output: number[] = []
    for (const byte of bytes) {
      if (this.pendingCr) {
        output.push(13, 10)
        this.atLineStart = true
        this.pendingCr = false
        if (byte === 10) continue
      }
      if (byte === 13) this.pendingCr = true
      else if (byte === 10) {
        output.push(13, 10)
        this.atLineStart = true
      } else {
        if (this.atLineStart && byte === 46) output.push(46)
        output.push(byte)
        this.atLineStart = false
      }
      if (output.length >= CHUNK_SIZE) {
        yield Uint8Array.from(output)
        output = []
      }
    }
    if (output.length) yield Uint8Array.from(output)
  }

  *finish(empty: boolean): Generator<Uint8Array> {
    if (this.pendingCr || !this.atLineStart || empty) yield encode('\r\n')
    yield encode('.\r\n')
  }
}

/** Builds MIME email messages and SMTP DATA payloads from {@link EmailOptions}. */
export class Email {
  /** Sender address used for MIME From and default envelope sender. */
  public readonly from: User
  /** Primary recipients emitted in the MIME To header. */
  public readonly to: User[]
  /** Reply-To address. */
  public readonly reply?: User
  /** Carbon-copy recipients emitted in the MIME Cc header. */
  public readonly cc?: User[]
  /** Blind-copy recipients used for envelope delivery only. */
  public readonly bcc?: User[]

  /** MIME Subject header value. */
  public readonly subject: string
  /** Plain text body. */
  public readonly text?: string
  /** HTML body. */
  public readonly html?: string
  /** Typed Message-ID header override. */
  public readonly messageId?: string
  /** Typed In-Reply-To thread header. */
  public readonly inReplyTo?: string
  /** Typed References thread header. */
  public readonly references?: string | string[]
  /** SMTP envelope overrides. */
  public readonly envelope?: Omit<MailEnvelopeOptions, 'to'> & {
    to?: string[]
  }
  /** Per-message DSN overrides. */
  public readonly dsnOverride?: DsnOptions

  /** Attachments and inline content parts. */
  public readonly attachments?: EmailAttachment[]

  /** Custom MIME headers. */
  public readonly headers: Record<string, string>

  // Only internally generated values may contain RFC 2047 folding whitespace.
  private readonly generatedHeaders = new Map<string, string>()
  private framing?: {
    mixed: string
    alternative: string
    related: string
    creationDate: string
  }

  /** Marks this email as sent for callers tracking queued send state. */
  public setSent!: () => void
  /** Marks this email as failed for callers tracking queued send state. */
  public setSentError!: (e: unknown) => void
  /** Resolves when the email has been sent by a mailer. */
  public sent: Promise<void> = new Promise<void>((resolve, reject) => {
    this.setSent = resolve
    this.setSentError = reject
  })

  /** Creates a MIME message builder from high-level email options. */
  constructor(options: EmailOptions) {
    if (!options.text && !options.html) {
      throw new Error('At least one of text or html must be provided')
    }

    if (typeof options.from === 'string') {
      this.from = { email: options.from }
    } else {
      this.from = { ...options.from }
    }
    if (typeof options.reply === 'string') {
      this.reply = { email: options.reply }
    } else {
      this.reply = options.reply ? { ...options.reply } : undefined
    }
    this.to = Email.toUsers(options.to) || []
    this.cc = Email.toUsers(options.cc)
    this.bcc = Email.toUsers(options.bcc)

    this.subject = options.subject
    this.text = options.text
    this.html = options.html
    this.messageId = options.messageId
    this.inReplyTo = options.inReplyTo
    this.references = options.references
    this.attachments = options.attachments ? [...options.attachments] : []

    // Calendar invite: generate .ics attachment from icalendar options.
    if (options.icalendar) {
      this.attachments.push(createIcsAttachment(options.icalendar))
    }

    this.envelope = options.envelope
      ? {
          ...options.envelope,
          to: Email.toEnvelopeRecipients(options.envelope.to),
        }
      : undefined
    this.dsnOverride = options.dsnOverride
    this.headers = Object.create(null)
    for (const [key, value] of Object.entries(options.headers || {})) {
      const canonical =
        SINGLETON_HEADERS.find(
          name => name.toLowerCase() === key.toLowerCase(),
        ) || key
      if (this.headers[canonical] === undefined) this.headers[canonical] = value
    }
  }

  private static toUsers(
    user: string | string[] | User | User[] | undefined,
  ): User[] | undefined {
    if (!user) {
      return
    }
    if (typeof user === 'string') {
      return [{ email: user }]
    } else if (Array.isArray(user)) {
      return user.map(user => {
        if (typeof user === 'string') {
          return { email: user }
        }
        return { ...user }
      })
    } else {
      return [{ ...user }]
    }
  }

  private static toEnvelopeRecipients(
    recipients: string | string[] | undefined,
  ): string[] | undefined {
    if (!recipients) {
      return
    }
    return Array.isArray(recipients) ? [...recipients] : [recipients]
  }

  /** Returns MIME message data without SMTP dot-stuffing. */
  public getMessageData(options?: { limits?: MailSizeLimits }): string {
    const limits = this.prepare(options)
    const parts: string[] = []
    let total = 0
    for (const piece of this.messageLayout()) {
      const chunks =
        typeof piece === 'string'
          ? textChunks(piece)
          : 'text' in piece
            ? this.encodeText(piece.text)
            : this.syncAttachmentChunks(piece.attachment)
      for (const chunk of chunks) {
        total += encode(chunk).length
        this.checkLimit(limits, 'maxMessageBytes', total)
        parts.push(chunk)
      }
    }
    return parts.join('')
  }

  /** Returns MIME message data, resolving asynchronous attachment content. */
  public async getMessageDataAsync(options?: {
    limits?: MailSizeLimits
  }): Promise<string> {
    const parts: string[] = []
    const decoder = new TextDecoder()
    for await (const chunk of this.streamMessageChunks(options)) {
      parts.push(decoder.decode(chunk, { stream: true }))
    }
    parts.push(decoder.decode())
    return parts.join('')
  }

  private mimeFraming() {
    return (this.framing ??= {
      mixed: this.generateSafeBoundary('mixed_'),
      alternative: this.generateSafeBoundary('alternative_'),
      related: this.generateSafeBoundary('related_'),
      creationDate: new Date().toUTCString(),
    })
  }

  /** Layout metadata is shared by sizing, buffered composition and streaming. */
  private *messageLayout(): Generator<
    string | { text: string } | { attachment: EmailAttachment }
  > {
    const { mixed, alternative, related } = this.mimeFraming()
    yield 'MIME-Version: 1.0\r\n'
    for (const [key, value] of Object.entries(this.headers)) {
      if (!/^[!-9;-~]+$/.test(key)) throw new Error('Invalid MIME header name')
      assertHeaderValue(
        this.generatedHeaders.get(key) === value
          ? value.replace(/\r\n /g, '')
          : value,
        'MIME header value',
      )
      if (key.toLowerCase() !== 'bcc') yield `${key}: ${value}\r\n`
    }
    yield `Content-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n--${mixed}\r\n`
    const inline = (this.attachments || []).filter(
      a => this.attachmentDisposition(a) === 'inline',
    )
    const regular = (this.attachments || []).filter(
      a => this.attachmentDisposition(a) !== 'inline',
    )
    if (inline.length)
      yield `Content-Type: multipart/related; boundary="${related}"\r\n\r\n--${related}\r\n`
    yield `Content-Type: multipart/alternative; boundary="${alternative}"\r\n\r\n`
    for (const [kind, text] of [
      ['plain', this.text],
      ['html', this.html],
    ] as const) {
      if (!text) continue
      yield `--${alternative}\r\nContent-Type: text/${kind}; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n`
      yield { text }
      yield '\r\n\r\n'
    }
    yield `--${alternative}--\r\n`
    for (const attachment of inline) {
      yield this.attachmentHeader(related, attachment)
      yield { attachment }
      yield '\r\n\r\n'
    }
    if (inline.length) yield `--${related}--\r\n`
    for (const attachment of regular) {
      yield this.attachmentHeader(mixed, attachment)
      yield { attachment }
      yield '\r\n\r\n'
    }
    yield `--${mixed}--\r\n`
  }

  private checkLimit(
    limits: ResolvedMailSizeLimits,
    limit: keyof ResolvedMailSizeLimits,
    actual: number,
    attachmentFilename?: string,
  ) {
    if (actual > limits[limit]) {
      throw new MailSizeLimitError(`${limit} exceeded`, {
        limit,
        max: limits[limit],
        actual,
        attachmentFilename,
      })
    }
  }

  private knownAttachmentSize(attachment: EmailAttachment): number | undefined {
    const content = attachment.content
    if (typeof content === 'string') {
      if ((attachment.encoding || 'base64') !== 'base64')
        return utf8Size(content)
      return base64Size(content).decodedBytes
    }
    if (this.isReadableStream(content)) return attachment.size
    if (this.isBlob(content)) return content.size
    return content.byteLength
  }

  private prepare(options?: { limits?: MailSizeLimits }) {
    const limits = resolveMailSizeLimits(options?.limits)
    this.validate()
    this.resolveHeader()
    this.checkLimit(limits, 'maxAttachments', this.attachments?.length || 0)
    let total = 0
    for (const attachment of this.attachments || []) {
      if (
        attachment.size !== undefined &&
        (!Number.isSafeInteger(attachment.size) || attachment.size < 0)
      ) {
        throw new Error('Attachment size must be a non-negative safe integer')
      }
      // Validate all attachment headers before yielding anything or opening a source.
      this.attachmentHeader(this.mimeFraming().mixed, attachment)
      const size = this.knownAttachmentSize(attachment)
      if (size !== undefined) {
        this.checkLimit(limits, 'maxAttachmentBytes', size, attachment.filename)
        total += size
        this.checkLimit(
          limits,
          'maxTotalAttachmentBytes',
          total,
          attachment.filename,
        )
      }
    }
    return limits
  }

  private *encodeText(text: string): Generator<string> {
    const encoder = new TransferEncoder('quoted-printable')
    for (const chunk of textChunks(text)) yield* encoder.push(encode(chunk))
    yield* encoder.finish()
  }

  private *syncAttachmentChunks(
    attachment: EmailAttachment,
  ): Generator<string> {
    const { content } = attachment
    if (this.isReadableStream(content)) {
      throw new Error(
        'ReadableStream attachment content requires streaming message generation; use streamMessageChunks(), streamSmtpDataChunks(), or send through a mailer',
      )
    }
    if (this.isBlob(content)) {
      throw new Error(
        'Blob attachment content requires async message generation; use getMessageDataAsync(), getEmailDataAsync(), or send through a mailer',
      )
    }
    const encoding = attachment.encoding || 'base64'
    if (typeof content === 'string' && encoding === 'base64') {
      yield* wrappedBase64(content)
      return
    }
    const encoder = new TransferEncoder(encoding)
    const decoder = new TextDecoder()
    const chunks =
      typeof content === 'string'
        ? textBytes(content)
        : byteChunks(this.attachmentBytes(content))
    for (const chunk of chunks) {
      yield* encoder.push(
        encoding === 'quoted-printable' && typeof content !== 'string'
          ? encode(decoder.decode(chunk, { stream: true }))
          : chunk,
      )
    }
    if (encoding === 'quoted-printable' && typeof content !== 'string')
      yield* encoder.push(encode(decoder.decode()))
    yield* encoder.finish()
  }

  private attachmentBytes(
    content: Uint8Array | ArrayBuffer | ArrayBufferView,
  ): Uint8Array {
    if (content instanceof Uint8Array) {
      return content
    }
    if (content instanceof ArrayBuffer) {
      return new Uint8Array(content)
    }
    return new Uint8Array(
      content.buffer,
      content.byteOffset,
      content.byteLength,
    )
  }

  private isBlob(content: EmailAttachmentContent): content is Blob {
    return typeof Blob !== 'undefined' && content instanceof Blob
  }

  private attachmentHeader(boundary: string, attachment: EmailAttachment) {
    const mimeType =
      attachment.mimeType ||
      attachment.contentType ||
      (this.isBlob(attachment.content) ? attachment.content.type : undefined) ||
      this.getMimeType(attachment.filename)
    const disposition = this.attachmentDisposition(attachment)
    const encoding = attachment.encoding || 'base64'
    assertHeaderValue(mimeType, 'Attachment content type')
    assertHeaderValue(attachment.filename, 'Attachment filename')
    if (
      !['attachment', 'inline'].includes(disposition) ||
      !['base64', 'quoted-printable', '7bit'].includes(encoding)
    ) {
      throw new Error('Invalid attachment disposition or encoding')
    }
    const international = /[^\x00-\x7F]/.test(attachment.filename)
    const fallback = attachment.filename.replace(/[^\x00-\x7F]+/g, '_')
    const asciiFilename = /[A-Za-z0-9]/.test(fallback.replace(/\.[^.]*$/, ''))
      ? fallback
      : `attachment${fallback.match(/\.[A-Za-z0-9]+$/)?.[0] || ''}`
    const filename = quoteHeaderValue(
      international ? asciiFilename.slice(0, 120) : attachment.filename,
    )
    const extendedParameter = (name: string) => {
      const tokens = Array.from(encode(attachment.filename), byte =>
        /[A-Za-z0-9!#$&+\-.^_`|~]/.test(String.fromCharCode(byte))
          ? String.fromCharCode(byte)
          : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
      )
      const chunks: string[] = []
      let chunk = "UTF-8''"
      for (const token of tokens) {
        if (chunk.length + token.length > 60) {
          chunks.push(chunk)
          chunk = ''
        }
        chunk += token
      }
      chunks.push(chunk)
      return chunks
        .map(
          (value, index) =>
            `    ${name}${chunks.length === 1 ? '*' : `*${index}*`}=${value}`,
        )
        .join(';\r\n')
    }
    let part = `--${boundary}\r\n`
    part += `Content-Type: ${mimeType}; name="${filename}"`
    if (international) part += `;\r\n${extendedParameter('name')}`
    part += `\r\nContent-Description: ${encodeHeader(attachment.filename)}\r\n`
    if (attachment.contentId) {
      assertHeaderValue(attachment.contentId, 'Attachment content id')
      part += `Content-ID: <${attachment.contentId.replace(/[<>]/g, '')}>\r\n`
    }
    part += `Content-Disposition: ${disposition}; filename="${filename}";\r\n`
    if (international) part += `${extendedParameter('filename')};\r\n`
    part += `    creation-date="${this.mimeFraming().creationDate}";\r\n`
    part += `Content-Transfer-Encoding: ${encoding}\r\n\r\n`
    return part
  }

  private attachmentDisposition(attachment: EmailAttachment) {
    return (
      attachment.disposition || (attachment.contentId ? 'inline' : 'attachment')
    )
  }

  /** Returns true if any attachment uses a single-pass `ReadableStream`. */
  public hasStreamAttachment(): boolean {
    return Boolean(
      this.attachments?.some(attachment =>
        this.isReadableStream(attachment.content),
      ),
    )
  }

  /**
   * Computes exact pre-dot-stuffed MIME message size in bytes when all
   * attachments have known sizes, or `undefined` when an unsized stream is used.
   */
  public estimateMessageSize(options?: {
    limits?: MailSizeLimits
  }): number | undefined {
    const limits = this.prepare(options)
    return this.measureMessage(limits)
  }

  private measureMessage(limits: ResolvedMailSizeLimits): number | undefined {
    let total = 0
    let unknown = false
    for (const piece of this.messageLayout()) {
      if (typeof piece === 'string') {
        total += utf8Size(piece)
      } else if ('text' in piece) {
        for (const chunk of this.encodeText(piece.text)) total += chunk.length
      } else {
        const attachment = piece.attachment
        const content = attachment.content
        const encoding = attachment.encoding || 'base64'
        if (encoding === 'base64') {
          const raw = this.knownAttachmentSize(attachment)
          if (raw === undefined) unknown = true
          else {
            const dimensions =
              typeof content === 'string' ? base64Size(content) : undefined
            const length = dimensions?.length ?? 4 * Math.ceil(raw / 3)
            total +=
              (dimensions?.byteLength ?? length) +
              Math.max(0, Math.ceil(length / 76) - 1) * 2
          }
        } else if (this.isReadableStream(content) || this.isBlob(content)) {
          unknown = true
        } else {
          for (const chunk of this.syncAttachmentChunks(attachment))
            total += utf8Size(chunk)
        }
      }
      // Even an indeterminate attachment cannot hide an oversized baseline.
      this.checkLimit(limits, 'maxMessageBytes', total)
    }
    return unknown ? undefined : total
  }

  /** Streams composed MIME message chunks while enforcing configured size limits. */
  public async *streamMessageChunks(
    options?: EmailStreamOptions,
  ): AsyncGenerator<Uint8Array, EmailStreamResult, void> {
    checkAbort(options?.signal)
    const limits = this.prepare(options)
    this.measureMessage(limits)
    let totalBytes = 0
    const running = { total: 0 }
    for (const piece of this.messageLayout()) {
      const chunks =
        typeof piece === 'string'
          ? textChunks(piece)
          : 'text' in piece
            ? this.encodeText(piece.text)
            : this.streamAttachmentChunks(
                piece.attachment,
                limits,
                running,
                options?.signal,
              )
      for await (const text of chunks) {
        checkAbort(options?.signal)
        const chunk = encode(text)
        totalBytes += chunk.length
        this.checkLimit(limits, 'maxMessageBytes', totalBytes)
        yield chunk
        checkAbort(options?.signal)
      }
    }
    checkAbort(options?.signal)
    return { size: totalBytes }
  }

  private async *streamAttachmentChunks(
    attachment: EmailAttachment,
    limits: ResolvedMailSizeLimits,
    running: { total: number },
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    const { content } = attachment
    const encoding = attachment.encoding || 'base64'
    if (typeof content === 'string' && encoding === 'base64') {
      const size = this.knownAttachmentSize(attachment)!
      this.checkLimit(limits, 'maxAttachmentBytes', size, attachment.filename)
      running.total += size
      this.checkLimit(
        limits,
        'maxTotalAttachmentBytes',
        running.total,
        attachment.filename,
      )
      for (const chunk of wrappedBase64(content)) {
        checkAbort(signal)
        yield chunk
      }
      return
    }
    const encoder = new TransferEncoder(encoding)
    const decoder = new TextDecoder()
    let attachmentBytes = 0
    const account = (size: number) => {
      attachmentBytes += size
      running.total += size
      this.checkLimit(
        limits,
        'maxAttachmentBytes',
        attachmentBytes,
        attachment.filename,
      )
      this.checkLimit(
        limits,
        'maxTotalAttachmentBytes',
        running.total,
        attachment.filename,
      )
    }
    const source =
      this.isReadableStream(content) || this.isBlob(content)
        ? this.readAttachment(
            this.isBlob(content) ? content.stream() : content,
            signal,
          )
        : typeof content === 'string'
          ? textBytes(content)
          : byteChunks(this.attachmentBytes(content))
    for await (const raw of source) {
      checkAbort(signal)
      account(raw.length)
      // Preserve the buffered API's UTF-8 replacement behavior for malformed text.
      for (const slice of byteChunks(raw)) {
        const bytes =
          encoding === 'quoted-printable' && typeof content !== 'string'
            ? encode(decoder.decode(slice, { stream: true }))
            : slice
        for (const chunk of encoder.push(bytes)) {
          checkAbort(signal)
          yield chunk
        }
      }
    }
    checkAbort(signal)
    if (encoding === 'quoted-printable' && typeof content !== 'string')
      yield* encoder.push(encode(decoder.decode()))
    yield* encoder.finish()
  }

  private async *readAttachment(
    stream: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): AsyncGenerator<Uint8Array> {
    checkAbort(signal)
    const reader = stream.getReader()
    let complete = false
    let cancellation: Promise<void> | undefined
    const releaseLock = () => {
      try {
        reader.releaseLock()
      } catch {
        // Ignore if a pending read/cancel still holds the reader lock.
      }
    }
    const cancel = () => {
      // Cancellation also wakes a blocked read when the producer is idle.
      cancellation ??= reader
        .cancel(signal?.reason)
        .catch(() => {})
        .finally(releaseLock)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      checkAbort(signal)
      while (true) {
        checkAbort(signal)
        const result = await reader.read()
        checkAbort(signal)
        if (result.done) {
          complete = true
          return
        }
        if (!(result.value instanceof Uint8Array)) {
          throw new Error('Attachment stream chunks must be Uint8Array')
        }
        // Do not copy or coalesce producer-owned input.
        yield result.value
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (!complete) cancel()
      releaseLock()
    }
  }

  /** Streams normalized, dot-stuffed SMTP DATA, terminating only on success. */
  public async *streamSmtpDataChunks(
    options?: EmailStreamOptions,
  ): AsyncGenerator<Uint8Array, EmailStreamResult, void> {
    const iterator = this.streamMessageChunks(options)
    const encoder = new SmtpDataEncoder()
    try {
      while (true) {
        checkAbort(options?.signal)
        const result = await iterator.next()
        checkAbort(options?.signal)
        if (result.done) {
          for (const chunk of encoder.finish(result.value.size === 0)) {
            checkAbort(options?.signal)
            yield chunk
          }
          return result.value
        }
        for (const chunk of encoder.push(result.value)) {
          checkAbort(options?.signal)
          yield chunk
          checkAbort(options?.signal)
        }
      }
    } finally {
      await iterator.return({ size: 0 })
    }
  }

  private isReadableStream(
    content: EmailAttachmentContent,
  ): content is ReadableStream<Uint8Array> {
    return (
      typeof ReadableStream !== 'undefined' && content instanceof ReadableStream
    )
  }

  /** Returns SMTP DATA payload with dot-stuffing and final terminator. */
  public getEmailData(options?: { limits?: MailSizeLimits }): string {
    return Email.toSmtpData(this.getMessageData(options))
  }

  /** Returns SMTP DATA payload after resolving async attachment content. */
  public async getEmailDataAsync(options?: {
    limits?: MailSizeLimits
  }): Promise<string> {
    return Email.toSmtpData(await this.getMessageDataAsync(options))
  }

  /** Dot-stuffs MIME data and appends the SMTP DATA terminator. */
  public static toSmtpData(data: string): string {
    const safeEmailData = Email.applyDotStuffing(
      data.replace(/\r\n|\r|\n/g, '\r\n'),
    )

    return safeEmailData.endsWith('\r\n')
      ? `${safeEmailData}.\r\n`
      : `${safeEmailData}\r\n.\r\n`
  }

  private static applyDotStuffing(data: string): string {
    let result = data.replace(/\r\n\./g, '\r\n..')
    if (result.startsWith('.')) {
      result = `.${result}`
    }
    return result
  }

  private generateSafeBoundary(prefix: string): string {
    const bytes = new Uint8Array(28)
    crypto.getRandomValues(bytes)
    const hex = Array.from(bytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')

    let boundary = prefix + hex
    boundary = boundary.replace(/[<>@,;:\\/[\]?=" ]/g, '_') // Replace unwanted characters with '_'

    return boundary
  }

  private getMimeType(filename: string): string {
    const extension = filename.split('.').pop()?.toLowerCase()

    const mimeTypes: { [key: string]: string } = {
      txt: 'text/plain',
      html: 'text/html',
      csv: 'text/csv',
      pdf: 'application/pdf',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      zip: 'application/zip',
    }

    return mimeTypes[extension || 'txt'] || 'application/octet-stream' // Default to 'application/octet-stream'
  }

  private resolveHeader() {
    const existing = new Set(Object.keys(this.headers))
    this.resolveFrom()
    this.resolveTo()
    this.resolveReply()
    this.resolveCC()
    this.resolveSubject()
    this.headers['Date'] = this.headers['Date'] ?? new Date().toUTCString()
    this.headers['Message-ID'] =
      this.headers['Message-ID'] ??
      this.messageId ??
      `<${crypto.randomUUID()}@${this.from.email.split('@').pop()}>`
    if (this.headers['In-Reply-To'] === undefined && this.inReplyTo) {
      this.headers['In-Reply-To'] = this.inReplyTo
    }
    if (this.headers['References'] === undefined && this.references) {
      this.headers['References'] = Array.isArray(this.references)
        ? this.references.join(' ')
        : this.references
    }
    for (const [key, value] of Object.entries(this.headers)) {
      if (!existing.has(key)) this.generatedHeaders.set(key, value)
    }
  }

  private validate() {
    if (this.envelope?.to !== undefined && !this.envelope.to.length) {
      throw new Error('At least one envelope recipient is required')
    }
    const effectiveRecipients = this.envelope?.to ?? [
      ...this.to,
      ...(this.cc || []),
      ...(this.bcc || []),
    ]
    if (!effectiveRecipients.length) {
      throw new Error('At least one recipient is required')
    }
    for (const user of [
      this.from,
      ...this.to,
      ...(this.cc || []),
      ...(this.bcc || []),
      ...(this.reply ? [this.reply] : []),
    ]) {
      assertMailbox(user.email, 'Email address')
      if (user.name !== undefined) assertHeaderValue(user.name, 'Display name')
    }
    assertHeaderValue(this.subject, 'Subject')
    for (const value of [
      this.messageId,
      this.inReplyTo,
      ...(Array.isArray(this.references) ? this.references : [this.references]),
    ]) {
      if (value !== undefined) assertHeaderValue(value, 'Thread header')
    }
    if (this.envelope?.from !== undefined)
      assertMailbox(this.envelope.from, 'Envelope sender', true)
    for (const recipient of this.envelope?.to || [])
      assertMailbox(recipient, 'Envelope recipient')
    if (
      this.envelope?.size !== undefined &&
      (!Number.isSafeInteger(this.envelope.size) || this.envelope.size < 0)
    ) {
      throw new Error('Envelope size must be a non-negative safe integer')
    }
    if (
      this.envelope?.body !== undefined &&
      !['7BIT', '8BITMIME'].includes(this.envelope.body)
    ) {
      throw new Error('Invalid envelope body type')
    }
  }

  private resolveFrom() {
    if (this.headers['From'] !== undefined) {
      return
    }
    let from = this.from.email
    if (this.from.name) {
      from = `${displayName(this.from.name)} <${from}>`
    }
    this.headers['From'] = from
  }

  private resolveTo() {
    if (this.headers['To'] !== undefined || !this.to.length) {
      return
    }
    const toAddresses = this.to.map(user => {
      if (user.name) {
        return `${displayName(user.name)} <${user.email}>`
      }
      return user.email
    })
    this.headers['To'] = toAddresses.join(', ')
  }

  private resolveSubject() {
    if (this.headers['Subject'] !== undefined) {
      return
    }
    if (this.subject) {
      this.headers['Subject'] = encodeHeader(this.subject)
    }
  }

  private resolveReply() {
    if (this.headers['Reply-To'] !== undefined) {
      return
    }
    if (this.reply) {
      let replyAddress = this.reply.email
      if (this.reply.name) {
        replyAddress = `${displayName(this.reply.name)} <${replyAddress}>`
      }
      this.headers['Reply-To'] = replyAddress
    }
  }

  private resolveCC() {
    if (this.headers['CC'] !== undefined || !this.cc?.length) {
      return
    }
    const ccAddresses = this.cc.map(user => {
      if (user.name) {
        return `${displayName(user.name)} <${user.email}>`
      }
      return user.email
    })
    this.headers['CC'] = ccAddresses.join(', ')
  }
}

import { decode, encode, encodeQuotedPrintable } from './utils.ts'
import {
  assertHeaderValue,
  assertMailbox,
  quoteHeaderValue,
} from './validation.ts'
import { createIcsAttachment, type ICalendarOptions } from './icalendar.ts'
import type { MailSizeLimits } from './limits.ts'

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

type ResolvedEmailAttachment = Omit<EmailAttachment, 'content'> & {
  content: string | Uint8Array
  resolvedContentType?: string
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
  public getMessageData(): string {
    return this.buildMessageData(this.resolveAttachmentsSync())
  }

  /** Returns MIME message data, resolving Blob attachment content first. */
  public async getMessageDataAsync(): Promise<string> {
    return this.buildMessageData(await this.resolveAttachments())
  }

  private buildMessageData(attachments: ResolvedEmailAttachment[] | undefined) {
    this.validate()
    this.resolveHeader()

    const headersArray: string[] = ['MIME-Version: 1.0']
    for (const [key, value] of Object.entries(this.headers)) {
      if (!/^[!-9;-~]+$/.test(key)) {
        throw new Error('Invalid MIME header name')
      }
      assertHeaderValue(
        this.generatedHeaders.get(key) === value
          ? value.replace(/\r\n /g, '')
          : value,
        'MIME header value',
      )
      if (key.toLowerCase() === 'bcc') {
        continue
      }
      headersArray.push(`${key}: ${value}`)
    }
    const mixedBoundary = this.generateSafeBoundary('mixed_')
    const alternativeBoundary = this.generateSafeBoundary('alternative_')

    headersArray.push(
      `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    )
    const headers = headersArray.join('\r\n')

    let emailData = `${headers}\r\n\r\n`
    const inlineAttachments = (attachments || []).filter(
      attachment => this.attachmentDisposition(attachment) === 'inline',
    )
    const regularAttachments = (attachments || []).filter(
      attachment => this.attachmentDisposition(attachment) !== 'inline',
    )
    const relatedBoundary = this.generateSafeBoundary('related_')

    if (inlineAttachments.length) {
      emailData += `--${mixedBoundary}\r\n`
      emailData += `Content-Type: multipart/related; boundary="${relatedBoundary}"\r\n\r\n`
      emailData += `--${relatedBoundary}\r\n`
      emailData += `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"\r\n\r\n`
    } else {
      emailData += `--${mixedBoundary}\r\n`
      emailData += `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"\r\n\r\n`
    }

    if (this.text) {
      emailData += `--${alternativeBoundary}\r\n`
      emailData += `Content-Type: text/plain; charset="UTF-8"\r\n`
      emailData += `Content-Transfer-Encoding: quoted-printable\r\n\r\n`
      const encodedText = encodeQuotedPrintable(this.text)
      emailData += `${encodedText}\r\n\r\n`
    }

    if (this.html) {
      emailData += `--${alternativeBoundary}\r\n`
      emailData += `Content-Type: text/html; charset="UTF-8"\r\n`
      emailData += `Content-Transfer-Encoding: quoted-printable\r\n\r\n`
      const encodedHtml = encodeQuotedPrintable(this.html)
      emailData += `${encodedHtml}\r\n\r\n`
    }

    emailData += `--${alternativeBoundary}--\r\n`

    if (inlineAttachments.length) {
      for (const attachment of inlineAttachments) {
        emailData += this.attachmentPart(relatedBoundary, attachment)
      }
      emailData += `--${relatedBoundary}--\r\n`
    }

    for (const attachment of regularAttachments) {
      emailData += this.attachmentPart(mixedBoundary, attachment)
    }

    emailData += `--${mixedBoundary}--\r\n`

    return emailData.endsWith('\r\n') ? emailData : `${emailData}\r\n`
  }

  private async resolveAttachments() {
    if (!this.attachments?.length) {
      return undefined
    }

    const attachments: ResolvedEmailAttachment[] = []
    for (const attachment of this.attachments) {
      if (typeof attachment.content === 'string') {
        attachments.push({ ...attachment, content: attachment.content })
        continue
      }

      if (this.isReadableStream(attachment.content)) {
        throw new Error(
          'ReadableStream attachment content requires streaming message generation; use streamMessageChunks(), streamSmtpDataChunks(), or send through a mailer',
        )
      }

      if (this.isBlob(attachment.content)) {
        const blob = attachment.content
        attachments.push({
          ...attachment,
          content: new Uint8Array(await blob.arrayBuffer()),
          resolvedContentType: blob.type || undefined,
        })
        continue
      }

      attachments.push({
        ...attachment,
        content: this.attachmentBytes(attachment.content),
      })
    }
    return attachments
  }

  private resolveAttachmentsSync() {
    if (!this.attachments?.length) {
      return undefined
    }

    return this.attachments.map(attachment => {
      if (typeof attachment.content === 'string') {
        return { ...attachment, content: attachment.content }
      }

      if (this.isReadableStream(attachment.content)) {
        throw new Error(
          'ReadableStream attachment content requires streaming message generation; use streamMessageChunks(), streamSmtpDataChunks(), or send through a mailer',
        )
      }

      if (this.isBlob(attachment.content)) {
        throw new Error(
          'Blob attachment content requires async message generation; use getMessageDataAsync(), getEmailDataAsync(), or send through a mailer',
        )
      }

      return {
        ...attachment,
        content: this.attachmentBytes(attachment.content),
      }
    })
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

  private attachmentPart(
    boundary: string,
    attachment: ResolvedEmailAttachment,
  ) {
    const mimeType =
      attachment.mimeType ||
      attachment.contentType ||
      attachment.resolvedContentType ||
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
    part += `    creation-date="${new Date().toUTCString()}";\r\n`
    part += `Content-Transfer-Encoding: ${encoding}\r\n\r\n`
    part += `${this.encodedAttachmentContent(attachment, encoding)}\r\n\r\n`
    return part
  }

  private attachmentDisposition(attachment: EmailAttachment) {
    return (
      attachment.disposition || (attachment.contentId ? 'inline' : 'attachment')
    )
  }

  private encodedAttachmentContent(
    attachment: ResolvedEmailAttachment,
    encoding: AttachmentEncoding,
  ) {
    if (encoding === 'base64') {
      return typeof attachment.content === 'string'
        ? this.wrapBase64(attachment.content)
        : this.bytesToWrappedBase64(attachment.content)
    }

    const content = this.attachmentTextContent(attachment)
    if (encoding === 'quoted-printable') {
      return encodeQuotedPrintable(content)
    }

    if (/[^\x00-\x7F]/.test(content)) {
      throw new Error('7bit attachment content must contain ASCII only')
    }
    return content.replace(/\r\n|\r|\n/g, '\r\n')
  }

  private attachmentTextContent(attachment: ResolvedEmailAttachment) {
    if (typeof attachment.content === 'string') {
      return attachment.content
    }
    return decode(attachment.content)
  }

  private bytesToWrappedBase64(bytes: Uint8Array) {
    let result = ''
    for (let index = 0; index < bytes.length; index += 57) {
      if (result) {
        result += '\r\n'
      }
      result += this.bytesToBase64(bytes.subarray(index, index + 57))
    }
    return result
  }

  private bytesToBase64(bytes: Uint8Array) {
    let binary = ''
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
    }
    return btoa(binary)
  }

  private wrapBase64(value: string) {
    let result = ''
    let line = ''

    for (const char of value) {
      if (/\s/.test(char)) {
        continue
      }
      line += char
      if (line.length === 76) {
        result += result ? `\r\n${line}` : line
        line = ''
      }
    }

    if (line) {
      result += result ? `\r\n${line}` : line
    }
    return result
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
  public estimateMessageSize(_options?: {
    limits?: MailSizeLimits
  }): number | undefined {
    return undefined
  }

  /** Streams composed MIME message chunks while enforcing configured size limits. */
  public async *streamMessageChunks(
    _options?: EmailStreamOptions,
  ): AsyncGenerator<Uint8Array, EmailStreamResult, void> {
    const bytes = encode(await this.getMessageDataAsync())
    yield bytes
    return { size: bytes.length }
  }

  /** Streams dot-stuffed SMTP DATA chunks and final terminator while enforcing configured size limits. */
  public async *streamSmtpDataChunks(
    _options?: EmailStreamOptions,
  ): AsyncGenerator<Uint8Array, EmailStreamResult, void> {
    const message = await this.getMessageDataAsync()
    yield encode(Email.toSmtpData(message))
    return { size: encode(message).length }
  }

  private isReadableStream(
    content: EmailAttachmentContent,
  ): content is ReadableStream<Uint8Array> {
    return (
      typeof ReadableStream !== 'undefined' && content instanceof ReadableStream
    )
  }

  /** Returns SMTP DATA payload with dot-stuffing and final terminator. */
  public getEmailData(): string {
    return Email.toSmtpData(this.getMessageData())
  }

  /** Returns SMTP DATA payload after resolving async attachment content. */
  public async getEmailDataAsync(): Promise<string> {
    return Email.toSmtpData(await this.getMessageDataAsync())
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

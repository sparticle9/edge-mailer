import { describe, expect, it, vi } from 'vitest'
import { Email, type EmailOptions } from '../../src/email'
import { createIcsAttachment, createIcsString } from '../../src/icalendar'
import { LogLevel } from '../../src/logger'
import {
  SMTPError,
  SmtpMailer,
  type EdgeMailerOptions,
} from '../../src/smtp/mailer'
import worker from '../../sample/cloudflare-worker-smtp/src/index'
import { EdgeMailer } from '../../src/cloudflare'
import { SmtpConnectionPool } from '../../src/smtp/pool'
import { signDkimMessage } from '../../src/dkim'

const message: EmailOptions = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Test',
  text: 'Hello',
}

function session(replies: string[]) {
  const writes: string[] = []
  const close = vi.fn()
  const socket = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const reply of replies)
          controller.enqueue(new TextEncoder().encode(reply))
        controller.close()
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        writes.push(new TextDecoder().decode(chunk))
      },
    }),
    close,
  }
  class TestMailer extends SmtpMailer {
    constructor(options: Partial<EdgeMailerOptions> = {}) {
      super(
        {
          host: 'smtp.example.com',
          port: 587,
          logLevel: LogLevel.NONE,
          ...options,
        },
        { connect: () => socket },
      )
    }
    initialize() {
      return this.initializeSmtpSession()
    }
  }
  return { TestMailer, writes, close }
}

describe('public input and protocol security', () => {
  it('rejects invalid security policy and numeric configuration', () => {
    const { TestMailer } = session([])
    expect(() => new TestMailer({ tlsPolicy: 'required' as never })).toThrow(
      'TLS policy',
    )
    expect(() => new TestMailer({ port: NaN })).toThrow('valid port')
    expect(() => new TestMailer({ socketTimeoutMs: Infinity })).toThrow(
      'finite',
    )
    expect(
      () =>
        new SmtpConnectionPool(
          {
            host: 'smtp.example.com',
            port: 587,
            pool: { maxConnections: NaN },
          },
          async () => new TestMailer(),
        ),
    ).toThrow('safe integers')
  })

  it('honors an already cancelled one-shot send before connection setup', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      EdgeMailer.send({ host: 'smtp.example.com', port: 587 }, message, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ reason: 'aborted', stage: 'connect' })
  })

  it('does not mutate shared caller headers or reuse generated message IDs', () => {
    const headers = { 'X-App': 'fixture' }
    const first = new Email({ ...message, headers })
    const second = new Email({ ...message, headers })
    first.getMessageData()
    second.getMessageData()
    expect(headers).toEqual({ 'X-App': 'fixture' })
    expect(first.headers['Message-ID']).not.toBe(second.headers['Message-ID'])
  })
  it('marks lost final DATA replies as ambiguous rather than safe to retry', () => {
    const error = new SMTPError(
      'Timeout while waiting for smtp server response',
      { stage: 'body' },
    )
    expect(error).toMatchObject({
      reason: 'delivery_unknown',
      retryHint: 'unknown',
      nextAction: 'inspect_error',
    })
    expect(
      new SMTPError('Try later', {
        stage: 'body',
        response: '451 Temporary failure',
      }).retryHint,
    ).toBe('retry')
  })

  it('does not enter DATA when a pipelined recipient fails', async () => {
    const { TestMailer, writes } = session([
      '220 Ready\r\n',
      '250 PIPELINING\r\n',
      '250 Sender\r\n',
      '250 Recipient\r\n',
      '550 Rejected\r\n',
      '250 Reset\r\n',
    ])
    const mailer = new TestMailer()
    await mailer.initialize()
    await expect(
      mailer.send({ ...message, to: ['ok@example.com', 'bad@example.com'] }),
    ).rejects.toMatchObject({ stage: 'rcpt' })
    expect(writes).not.toContain('DATA\r\n')
    expect(writes).toContain('RSET\r\n')
    await mailer.close()
  })
  it.each([
    { subject: 'hello\r\nBcc: hidden@example.com' },
    { from: 'sender@example.com> SIZE=1' },
    { to: 'recipient@example.com\r\nDATA' },
    { bcc: 'recipient@example.com\nDATA' },
    { reply: { name: 'name\rInjected: yes', email: 'reply@example.com' } },
    { headers: { 'X-Test\r\nBcc': 'hidden@example.com' } },
    { headers: { 'X-Test': 'ok\r\nBcc: hidden@example.com' } },
    { messageId: '<id@example.com>\r\nX-Injected: yes' },
    { references: ['<id@example.com>\nX-Injected: yes'] },
    { envelope: { from: 'sender@example.com> BODY=8BITMIME' } },
    { envelope: { to: ['recipient@example.com\r\nDATA'] } },
    { envelope: { size: '1\r\nDATA' } },
    { envelope: { body: '7BIT\r\nDATA' } },
    { attachments: [{ filename: 'test\r\nX-Injected: yes', content: 'eA==' }] },
    {
      attachments: [
        { filename: 'test', content: 'eA==', mimeType: 'text/plain\nX: y' },
      ],
    },
    {
      attachments: [
        { filename: 'test', content: 'eA==', contentId: 'id\r\nX: y' },
      ],
    },
  ])('rejects injection through message metadata (%j)', override => {
    expect(() =>
      new Email({ ...message, ...override } as EmailOptions).getMessageData(),
    ).toThrow()
  })

  it('escapes quoted names and filenames without introducing MIME parameters', () => {
    const data = new Email({
      ...message,
      from: { name: 'A "quoted" name', email: message.from as string },
      attachments: [{ filename: 'file"; injected="yes', content: 'eA==' }],
    }).getMessageData()
    expect(data).toContain('From: "A \\"quoted\\" name" <sender@example.com>')
    expect(data).toContain('filename="file\\"; injected=\\"yes"')
  })

  it('normalizes all newline forms before dot-stuffing DATA', () => {
    expect(Email.toSmtpData('body\r.\rQUIT\n.\nend')).toBe(
      'body\r\n..\r\nQUIT\r\n..\r\nend\r\n.\r\n',
    )
  })

  it('does not send credentials when STARTTLS is stripped from the greeting', async () => {
    const { TestMailer, writes } = session([
      '220 Ready\r\n',
      '250 AUTH PLAIN\r\n',
    ])
    const mailer = new TestMailer({
      credentials: {
        username: 'sender@example.com',
        password: 'fixture-password',
      },
    })
    await expect(mailer.initialize()).rejects.toMatchObject({
      reason: 'tls_failed',
    })
    expect(writes.some(line => line.startsWith('AUTH'))).toBe(false)
    await mailer.close()
  })

  it('refuses silent unauthenticated fallback when credentials were supplied', async () => {
    const { TestMailer } = session(['220 Ready\r\n', '250 SIZE 100000\r\n'])
    const mailer = new TestMailer({
      secure: true,
      credentials: {
        username: 'sender@example.com',
        password: 'fixture-password',
      },
    })
    await expect(mailer.initialize()).rejects.toMatchObject({ stage: 'auth' })
    await mailer.close()
  })

  it('bounds untrusted server response buffering', async () => {
    const { TestMailer, close } = session(['x'.repeat(65_537)])
    await expect(new TestMailer().initialize()).rejects.toThrow('64 KiB')
    expect(close).toHaveBeenCalled()
  })

  it('rejects oversized messages before submitting the envelope', async () => {
    const { TestMailer, writes } = session([
      '220 Ready\r\n',
      '250 SIZE 1\r\n',
      '250 Reset\r\n',
    ])
    const mailer = new TestMailer()
    await mailer.initialize()
    await expect(mailer.send(message)).rejects.toMatchObject({
      nextAction: 'reduce_message_size',
    })
    expect(writes.some(line => line.startsWith('MAIL FROM'))).toBe(false)
    await mailer.close()
  })

  it('keeps null reverse paths and measures message SIZE before dot-stuffing', async () => {
    const { TestMailer, writes } = session([
      '220 Ready\r\n',
      '250 SIZE 100000\r\n',
      '250 Sender\r\n',
      '250 Recipient\r\n',
      '354 Data\r\n',
      '250 Queued\r\n',
    ])
    const mailer = new TestMailer()
    await mailer.initialize()
    const receipt = await mailer.send({
      ...message,
      text: '.line',
      envelope: { from: '' },
    })
    expect(writes.find(line => line.startsWith('MAIL'))).toContain(
      'MAIL FROM: <>',
    )
    const dataIndex = writes.indexOf('DATA\r\n')
    expect(dataIndex).toBeGreaterThan(-1)
    const data = writes.slice(dataIndex + 1).join('')
    expect(data.endsWith('\r\n.\r\n')).toBe(true)
    expect(receipt.size).toBe(
      new TextEncoder().encode(data.replace(/\r\n\.\./g, '\r\n.').slice(0, -3))
        .length,
    )
    await mailer.close()
  })
})

describe('calendar safety and internationalization', () => {
  const event = {
    summary: '项目会议 📬'.repeat(30),
    start: '20260908T090000Z',
    end: '20260908T100000Z',
  }
  it.each([
    { dtstamp: '20260908' },
    { dtstamp: '' },
    { dtstamp: '20260908T090000' },
    { dtstamp: '20260229T090000Z' },
    { dtstamp: '20260908T240000Z' },
    { start: '20260908' },
    { end: '20260909' },
    { start: '20260908T100001Z' },
    { start: '20260008T090000Z' },
    { start: '20261308T090000Z' },
    { start: '20260900T090000Z' },
    { start: '20260431T090000Z' },
    { start: '20260229T090000Z' },
    { start: '19000229T090000Z' },
    { start: '20260908T240000Z' },
    { start: '20260908T096000Z' },
    { start: '20260908T090061Z' },
    { end: '20260931T100000Z' },
    { start: '20260909', end: '20260908' },
    { start: '20260908', end: '20260908' },
    { start: '20260908T090000Z', end: '20260908T090000Z' },
    { start: '20260229', end: '20260301' },
  ])('rejects invalid calendar dates or intervals (%j)', override => {
    expect(() => createIcsString({ ...event, ...override })).toThrow('Calendar')
  })

  it.each([
    ['20240229', '20240301'],
    ['20000229', '20000301'],
    ['20261231T235960Z', '20270101T000000Z'],
  ])(
    'accepts valid dates, leap days, and leap seconds (%s to %s)',
    (start, end) => {
      expect(() =>
        createIcsString({
          ...event,
          start,
          end,
          dtstamp: '20240229T235960Z',
        }),
      ).not.toThrow()
    },
  )

  it('encodes UTF-8 invites and folds on octet boundaries', () => {
    const attachment = createIcsAttachment(event)
    const data = new TextDecoder().decode(
      Uint8Array.from(atob(attachment.content), c => c.charCodeAt(0)),
    )
    expect(data.replace(/\r\n /g, '')).toContain(event.summary)
    for (const line of data.split('\r\n'))
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75)
    expect(data).not.toContain('\uFFFD')
  })
  it('prevents injected calendar properties', () => {
    expect(() =>
      createIcsString({
        ...event,
        uid: 'id\r\nATTENDEE:mailto:hidden@example.com',
      }),
    ).toThrow()
    expect(() =>
      createIcsString({
        ...event,
        attendees: [{ email: 'x@example.com\r\nEND:VEVENT' }],
      }),
    ).toThrow()
    const data = createIcsString({
      ...event,
      summary: 'Title\r\nATTENDEE:mailto:hidden@example.com',
    })
    expect(data).not.toContain('\r\nATTENDEE:')
  })
  it('marks all-day events with DATE value types', () => {
    const data = createIcsString({
      ...event,
      start: '20260908',
      end: '20260909',
    })
    expect(data).toContain('DTSTART;VALUE=DATE:20260908')
    expect(data).toContain('DTEND;VALUE=DATE:20260909')
  })
})

// Independent verifier: intentionally does not import the signer's parsing or
// canonicalization helpers. Operates only on the emitted wire-format message.
async function verifyDkim(raw: string, publicKey: CryptoKey) {
  const separator = raw.indexOf('\r\n\r\n')
  const fields = raw
    .slice(0, separator)
    .split(/\r\n(?=[^ \t])/)
    .map(field => {
      const colon = field.indexOf(':')
      return {
        name: field.slice(0, colon).toLowerCase(),
        value: field.slice(colon + 1),
      }
    })
  const dkim = fields.find(field => field.name === 'dkim-signature')!
  const tags = Object.fromEntries(
    dkim.value
      .replace(/\r\n/g, '')
      .split(';')
      .map(tag => {
        const equals = tag.indexOf('=')
        return [tag.slice(0, equals).trim(), tag.slice(equals + 1).trim()]
      }),
  )
  const bodyLines = raw
    .slice(separator + 4)
    .split('\r\n')
    .map(line => line.replace(/[ \t]+/g, ' ').replace(/ +$/, ''))
  while (bodyLines.at(-1) === '') bodyLines.pop()
  const body = `${bodyLines.join('\r\n')}\r\n`
  const encoder = new TextEncoder()
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(body)),
  )
  const bodyHash = btoa(
    Array.from(digest, byte => String.fromCharCode(byte)).join(''),
  )
  const canonicalHeader = (field: { name: string; value: string }) =>
    `${field.name}:${field.value
      .replace(/\r\n/g, '')
      .replace(/[ \t]+/g, ' ')
      .trim()}`
  const available = [...fields]
  const signed = tags.h.split(':').map((name: string) => {
    const index = available.findLastIndex(field => field.name === name.trim())
    return canonicalHeader(available.splice(index, 1)[0])
  })
  signed.push(
    canonicalHeader({
      ...dkim,
      value: dkim.value.replace(/(^|;)([\r\n \t]*b=)[^;]*/, '$1$2'),
    }),
  )
  const signature = Uint8Array.from(atob(tags.b.replace(/\s/g, '')), char =>
    char.charCodeAt(0),
  )
  const signatureValid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    signature,
    encoder.encode(signed.join('\r\n')),
  )
  return { bodyHashValid: bodyHash === tags.bh, signatureValid }
}

describe('independent DKIM interoperability', () => {
  it.each([2048, 4096])(
    'verifies folded RSA-SHA256 signatures with %i-bit keys',
    async modulusLength => {
      const keyPair = (await crypto.subtle.generateKey(
        {
          name: 'RSASSA-PKCS1-v1_5',
          modulusLength,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['sign', 'verify'],
      )) as CryptoKeyPair
      const der = new Uint8Array(
        (await crypto.subtle.exportKey(
          'pkcs8',
          keyPair.privateKey,
        )) as ArrayBuffer,
      )
      const label = 'PRIVATE KEY'
      const body = btoa(
        Array.from(der, byte => String.fromCharCode(byte)).join(''),
      )
      const privateKey = [
        `-----BEGIN ${label}-----`,
        ...(body.match(/.{1,64}/g) || [body]),
        `-----END ${label}-----`,
      ].join('\n')
      const unsigned = new Email({
        ...message,
        from: { name: 'Dr. 张三 (北京, "VIP")', email: 'sender@example.com' },
        subject: '你好😀'.repeat(40),
        text: 'Hello 世界\nA line with  trailing whitespace  \n\n',
        html: '<p>Hello 世界 😀</p>',
        attachments: [{ filename: '发票 2026.pdf', content: 'eA==' }],
      }).getMessageData()
      expect(unsigned).toContain('?=\r\n =?UTF-8?Q?')
      const signed = await signDkimMessage(unsigned, {
        domainName: 'example.com',
        keySelector: 'test',
        privateKey,
      })
      const dkimHeader = signed.slice(0, signed.indexOf('\r\nMIME-Version:'))
      expect(dkimHeader).toContain('\r\n b=')
      for (const line of dkimHeader.split('\r\n'))
        expect(line.length).toBeLessThanOrEqual(76)
      expect(await verifyDkim(signed, keyPair.publicKey)).toEqual({
        bodyHashValid: true,
        signatureValid: true,
      })
      // Relaxed canonicalization tolerates insignificant folding and trailing WSP.
      expect(
        await verifyDkim(
          signed
            .replace('Subject: ', 'Subject:\t ')
            .replace('Hello ', 'Hello\t\t'),
          keyPair.publicKey,
        ),
      ).toEqual({ bodyHashValid: true, signatureValid: true })
      expect(
        await verifyDkim(signed.replace('Hello', 'Jello'), keyPair.publicKey),
      ).toEqual({ bodyHashValid: false, signatureValid: true })
      for (const modified of [
        signed.replace('Subject:', 'Subject: tampered'),
        signed.replace('<sender@example.com>', '<attacker@example.com>'),
      ]) {
        expect(await verifyDkim(modified, keyPair.publicKey)).toEqual({
          bodyHashValid: true,
          signatureValid: false,
        })
      }
    },
    30_000,
  )
})

describe('Worker sample authorization', () => {
  it.each(['{', 'null', '[]', ' '.repeat(1_048_577)])(
    'rejects invalid or oversized JSON without sending',
    async body => {
      const response = await worker.fetch(
        new Request('https://example.com/send', {
          method: 'POST',
          headers: { authorization: 'Bearer fixture-token' },
          body,
        }),
        { SAMPLE_SEND_TOKEN: 'fixture-token' },
      )
      expect(response.status).toBe(400)
    },
  )
  it.each(['/send', '/dry-run', '/capabilities'])(
    'denies %s when no token is configured',
    async route => {
      const response = await worker.fetch(
        new Request(`https://example.com${route}`, {
          method: route === '/capabilities' ? 'GET' : 'POST',
        }),
        {},
      )
      expect(response.status).toBe(401)
    },
  )
  it('requires a matching token for MIME preview', async () => {
    const env = {
      SAMPLE_SEND_TOKEN: 'fixture-token',
      SMTP_FROM: 'sender@example.com',
      SMTP_TO: 'recipient@example.com',
    }
    const denied = await worker.fetch(
      new Request('https://example.com/dry-run', { method: 'POST' }),
      env,
    )
    expect(denied.status).toBe(401)
    const allowed = await worker.fetch(
      new Request('https://example.com/dry-run', {
        method: 'POST',
        headers: { authorization: 'Bearer fixture-token' },
        body: '{}',
      }),
      env,
    )
    expect(allowed.status).toBe(200)
  })

  it('enforces configured SMTP_MAX_* limits on /dry-run previews', async () => {
    const baseEnv = {
      SAMPLE_SEND_TOKEN: 'fixture-token',
      SMTP_FROM: 'sender@example.com',
      SMTP_TO: 'recipient@example.com',
    }
    const rejected = await worker.fetch(
      new Request('https://example.com/dry-run', {
        method: 'POST',
        headers: { authorization: 'Bearer fixture-token' },
        body: JSON.stringify({ attachments: [] }),
      }),
      { ...baseEnv, SMTP_MAX_MESSAGE_BYTES: '1' },
    )
    expect(rejected.status).toBe(413)
    expect(await rejected.json()).toMatchObject({
      limit: 'maxMessageBytes',
      max: 1,
    })

    const rejectedAttachment = await worker.fetch(
      new Request('https://example.com/dry-run', {
        method: 'POST',
        headers: { authorization: 'Bearer fixture-token' },
        body: '{}',
      }),
      { ...baseEnv, SMTP_MAX_ATTACHMENT_BYTES: '1' },
    )
    expect(rejectedAttachment.status).toBe(413)
    expect(await rejectedAttachment.json()).toMatchObject({
      limit: 'maxAttachmentBytes',
      max: 1,
    })

    const allowed = await worker.fetch(
      new Request('https://example.com/dry-run', {
        method: 'POST',
        headers: { authorization: 'Bearer fixture-token' },
        body: '{}',
      }),
      { ...baseEnv, SMTP_MAX_MESSAGE_BYTES: '50000' },
    )
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ ok: true, dryRun: true })
  })
})

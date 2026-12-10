import { describe, it, expect, vi } from 'vitest'
import {
  Email,
  type EmailOptions,
  type EmailAttachment,
  type EmailStreamResult,
  encodeHeader,
} from '../../src/email'
import { MailSizeLimitError, type MailSizeLimits } from '../../src/limits'
import { encodeQuotedPrintable } from '../../src/utils'
import { extract, parse } from 'letterparser'

describe('MIME interoperability', () => {
  const message: EmailOptions = {
    from: 'sender@example.com',
    to: 'recipient@example.com',
    subject: 'Default subject',
    text: 'Hello',
  }

  it.each([[], undefined, ''])(
    'rejects messages with no recipients in to, cc, bcc, or envelope (%j)',
    to => {
      const email = new Email({ ...message, to } as EmailOptions)
      expect(() => email.getMessageData()).toThrow(
        'At least one recipient is required',
      )
    },
  )

  it('allows Bcc-only, Cc-only, and envelope-only messages without an empty To header', () => {
    const bccOnly = new Email({
      ...message,
      to: [],
      bcc: 'hidden@example.com',
    }).getMessageData()
    expect(bccOnly).not.toMatch(/^To:/m)
    expect(bccOnly).not.toContain('hidden@example.com')

    const ccOnly = new Email({
      ...message,
      to: [],
      cc: 'copy@example.com',
    }).getMessageData()
    expect(ccOnly).not.toMatch(/^To:/m)
    expect(ccOnly).toContain('CC: copy@example.com')

    const envelopeOnly = new Email({
      ...message,
      to: [],
      envelope: { to: ['delivery@example.com'] },
    }).getMessageData()
    expect(envelopeOnly).not.toMatch(/^To:/m)
  })

  it('rejects an explicitly empty envelope recipient list, but allows omitted overrides', () => {
    expect(() =>
      new Email({ ...message, envelope: { to: [] } }).getMessageData(),
    ).toThrow('At least one envelope recipient is required')
    expect(() =>
      new Email({ ...message, envelope: {} }).getMessageData(),
    ).not.toThrow()
  })

  it.each(['lower', 'upper', 'mixed'])(
    'normalizes singleton header keys (%s) without mutating caller input',
    casing => {
      const values: Record<string, string> = {
        From: 'custom@example.com',
        To: 'target@example.com',
        CC: 'copy@example.com',
        'Reply-To': 'reply@example.com',
        Subject: 'Custom subject',
        Date: 'Tue, 08 Sep 2026 09:00:00 GMT',
        'Message-ID': '<custom@example.com>',
        'In-Reply-To': '<parent@example.com>',
        References: '<root@example.com>',
      }
      const headers = Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          casing === 'lower'
            ? key.toLowerCase()
            : casing === 'upper'
              ? key.toUpperCase()
              : key
                  .split('')
                  .map((char, index) =>
                    index % 2 ? char.toUpperCase() : char.toLowerCase(),
                  )
                  .join(''),
          value,
        ]),
      )
      const original = { ...headers }
      const email = new Email({
        ...message,
        headers,
        cc: 'ignored@example.com',
        reply: 'ignored@example.com',
        messageId: '<ignored@example.com>',
        inReplyTo: '<ignored@example.com>',
        references: '<ignored@example.com>',
      })
      for (let attempt = 0; attempt < 2; attempt++) {
        const data = email.getMessageData().split('\r\n\r\n')[0]
        for (const [key, value] of Object.entries(values)) {
          expect(data.match(new RegExp(`^${key}:`, 'gmi'))).toHaveLength(1)
          expect(email.headers[key]).toBe(value)
        }
      }
      expect(headers).toEqual(original)
    },
  )

  it('resolves conflicting singleton spellings to the first caller value', () => {
    const email = new Email({
      ...message,
      headers: {
        subject: 'first',
        Subject: 'second',
        'message-id': '<first@example.com>',
        'Message-ID': '<second@example.com>',
      },
    })
    const data = email.getMessageData()
    expect(data.match(/^Subject:/gm)).toHaveLength(1)
    expect(email.headers.Subject).toBe('first')
    expect(email.headers['Message-ID']).toBe('<first@example.com>')
  })

  it.each(['张三', 'Dr. 张三 (北京, "VIP")', '😀你好'.repeat(30)])(
    'round-trips unquoted encoded display names (%s)',
    name => {
      const user = { name, email: 'person@example.com' }
      const email = new Email({
        ...message,
        from: user,
        to: user,
        cc: user,
        reply: user,
      })
      const data = email.getMessageData()
      expect(data).not.toContain('"=?UTF-8?Q?')
      const node = parse(data)
      // letterparser 0.1.8's raw-message parser prematurely decodes commas
      // before mailbox tokenization. Preserve encoded address headers at the
      // parse/extract boundary to exercise its RFC 2047 mailbox decoder.
      for (const key of ['From', 'To', 'CC', 'Reply-To']) {
        const parserKey = key === 'CC' ? 'Cc' : key
        node.headers[parserKey] = email.headers[key].replace(/\r\n /g, ' ')
      }
      const parsed = extract(node)
      expect(extract(data).from).toMatchObject({ name, address: user.email })
      for (const mailbox of [
        parsed.from,
        parsed.to?.[0],
        parsed.cc?.[0],
        parsed.replyTo?.[0],
      ]) {
        expect(mailbox).toMatchObject({ name, address: user.email })
      }
      expect(email.getMessageData()).toContain(email.headers.From)
    },
  )

  it('uses phrase-safe Q bytes without changing the default unstructured rule', () => {
    const punctuation = '().<>@,;:\\"[]?=_'
    const encoded = encodeHeader(`张 ${punctuation}!*+-/AZaz09`, {
      phrase: true,
    })
    const payload = encoded.replace(/=\?UTF-8\?Q\?|\?=|\r\n /g, '')
    for (const char of punctuation) {
      expect(payload).toContain(
        `=${char.charCodeAt(0).toString(16).toUpperCase()}`,
      )
    }
    expect(payload).toContain('_')
    expect(payload).toContain('!*+-/AZaz09')
    expect(encodeHeader('张 Dr. (VIP)')).toContain('Dr._(VIP)')
    expect(encodeHeader('ASCII (unchanged)', { phrase: true })).toBe(
      'ASCII (unchanged)',
    )
    expect(() =>
      encodeHeader('张\r\nInjected: yes', { phrase: true }),
    ).toThrow()
  })

  it('never splits UTF-8 codepoints between encoded-words', () => {
    const input = '😀你éabc'.repeat(30)
    const words = encodeHeader(input).split('\r\n ')
    const decoded = words
      .map(word => {
        expect(word.length).toBeLessThanOrEqual(75)
        const payload = word.slice(10, -2).replace(/_/g, ' ')
        const bytes = payload
          .match(/=[0-9A-F]{2}|[^=]/g)!
          .map(token =>
            token.startsWith('=')
              ? parseInt(token.slice(1), 16)
              : token.charCodeAt(0),
          )
        return new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: false,
        }).decode(new Uint8Array(bytes))
      })
      .join('')
    expect(decoded).toBe(input)
  })

  it.each([
    '发票 2026.pdf',
    '发票.pdf',
    '发票 "Q1"; 100%?.pdf',
    '发票😀'.repeat(120) + '.pdf',
  ])('emits ASCII-only RFC 2231 attachment headers (%s)', filename => {
    const data = new Email({
      ...message,
      attachments: [{ filename, content: 'eA==' }],
    }).getMessageData()
    const part = data.slice(data.indexOf('Content-Type: application/pdf;'))
    const partHeaders = part.split('\r\n\r\n')[0]
    expect(partHeaders).toMatch(/^Content-Type: application\/pdf;/)
    expect(partHeaders).not.toMatch(/[^\x00-\x7F]/)
    expect(partHeaders).toContain(
      `Content-Description: ${encodeHeader(filename)}`,
    )
    for (const line of data.split('\r\n'))
      expect(line.length).toBeLessThanOrEqual(998)
    const params = (name: string) =>
      [
        ...data.matchAll(
          new RegExp(`^    ${name}\\*(?:\\d+\\*)?=([^;\\r\\n]+)`, 'gm'),
        ),
      ]
        .map(match => match[1])
        .join('')
    for (const name of ['name', 'filename']) {
      const value = params(name)
      expect(value).toMatch(
        /^UTF-8''(?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-F]{2})+$/,
      )
      expect(decodeURIComponent(value.slice(7))).toBe(filename)
    }
    if (filename === '发票 2026.pdf') {
      expect(data).toContain(
        'name="_ 2026.pdf";\r\n    name*=UTF-8\'\'%E5%8F%91%E7%A5%A8%202026.pdf',
      )
      expect(data).toContain('filename="_ 2026.pdf";\r\n    filename*=')
    }
    if (filename === '发票.pdf')
      expect(data).toContain('filename="attachment.pdf"')
    // Pinned letterparser 0.1.8 ignores RFC 2231 extended parameters; the
    // independent percent-decoding above checks the actual Unicode filename.
    expect(extract(data).attachments).toHaveLength(1)
  })

  it('continues rejecting caller-supplied folded headers and mutations of generated headers', () => {
    expect(() =>
      new Email({
        ...message,
        headers: { Subject: 'ok\r\n injected' },
      }).getMessageData(),
    ).toThrow()
    const email = new Email({ ...message, subject: '你好'.repeat(50) })
    email.getMessageData()
    email.headers.Subject += '\r\nInjected: yes'
    expect(() => email.getMessageData()).toThrow()
  })
})

describe('Email', () => {
  describe('constructor', () => {
    it('should create an email with minimal options', () => {
      const options: EmailOptions = {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test content',
      }
      const email = new Email(options)
      expect(email.from).toEqual({ email: 'sender@example.com' })
      expect(email.to).toEqual([{ email: 'recipient@example.com' }])
      expect(email.subject).toBe('Test Subject')
      expect(email.text).toBe('Test content')
    })

    it('should handle complex user objects', () => {
      const options: EmailOptions = {
        from: { name: 'Sender Name', email: 'sender@example.com' },
        to: [
          { name: 'Recipient1', email: 'recipient1@example.com' },
          { name: 'Recipient2', email: 'recipient2@example.com' },
        ],
        subject: 'Test Subject',
        html: '<p>Test content</p>',
      }
      const email = new Email(options)
      expect(email.from).toEqual({
        name: 'Sender Name',
        email: 'sender@example.com',
      })
      expect(email.to).toEqual([
        { name: 'Recipient1', email: 'recipient1@example.com' },
        { name: 'Recipient2', email: 'recipient2@example.com' },
      ])
    })

    it('should throw error if neither text nor html is provided', () => {
      const options: EmailOptions = {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
      }
      expect(() => new Email(options)).toThrow()
    })
  })

  describe('getEmailData', () => {
    it('should generate correct email data with text content', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
      })
      const data = email.getEmailData()
      const msg = extract(data)
      expect(msg.text).toBe('Hello World')
      expect(msg.subject).toBe('Test Subject')
      expect(msg.from).toEqual({
        address: 'sender@example.com',
        raw: 'sender@example.com',
      })
      expect(msg.to).toEqual([
        { address: 'recipient@example.com', raw: 'recipient@example.com' },
      ])
    })

    it('should generate correct email data with HTML and Text content', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        html: '<p>Hello World</p>',
      })
      const data = email.getEmailData()
      const msg = extract(data)
      expect(msg.text).toBe('Hello World')
      expect(msg.html).toBe('<p>Hello World</p>')
      expect(msg.subject).toBe('Test Subject')
      expect(msg.from).toEqual({
        address: 'sender@example.com',
        raw: 'sender@example.com',
      })
      expect(msg.to).toEqual([
        { address: 'recipient@example.com', raw: 'recipient@example.com' },
      ])
    })

    it('should not include lines longer than 998 characters', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello, this is a test email with a long text. '.repeat(50),
        html: `<p>${'Hello, this is a test email with a long text. '.repeat(50)}</p>`,
      })
      const data = email.getEmailData()

      // Note: letterparser doesn't perform SMTP dot-unstuffing (that's done by SMTP servers)
      // So we need to manually remove dot-stuffing before parsing to simulate what an SMTP server would do
      const unstuffedData = data.replace(/\r\n\.\./g, '\r\n.')
      const msg = extract(unstuffedData)

      // expect the text to be the same if linebreaks are removed (we are adding a space and removing all double spaces due to the way the text is wrapped)
      expect(msg.text!.replace(/\n/g, ' ').replaceAll('  ', ' ')).toBe(
        'Hello, this is a test email with a long text. '.repeat(50).trim(),
      )
      expect(msg.html!.replace(/\n/g, ' ').replaceAll('  ', ' ')).toBe(
        '<p>' +
          'Hello, this is a test email with a long text. '.repeat(50) +
          '</p>',
      )
      const lines = data.split('\r\n')

      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(998)
      }
    })

    it('should include CC headers and keep BCC envelope-only', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        // @ts-expect-error it works
        cc: ['cc1@example.com', { name: 'CC2', email: 'cc2@example.com' }],
        bcc: 'bcc@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
      })
      const data = email.getEmailData()
      const msg = extract(data)
      expect(msg.cc).toEqual([
        { address: 'cc1@example.com', raw: 'cc1@example.com' },
        {
          address: 'cc2@example.com',
          name: 'CC2',
          raw: '"CC2" <cc2@example.com>',
        },
      ])
      expect(email.bcc).toEqual([{ email: 'bcc@example.com' }])
      expect(msg.bcc).toBeUndefined()
      expect(data).not.toContain('BCC:')
      expect(data).not.toContain('bcc@example.com')
    })

    it('should include Reply-To when provided', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        reply: { name: 'Reply Name', email: 'reply@example.com' },
        subject: 'Test Subject',
        text: 'Hello World',
      })
      const data = email.getEmailData()
      const msg = extract(data)
      expect(msg.replyTo).toEqual([
        {
          address: 'reply@example.com',
          name: 'Reply Name',
          raw: '"Reply Name" <reply@example.com>',
        },
      ])
    })

    it('should include custom headers when provided', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        headers: {
          'X-Custom-Header': 'Custom Value',
        },
      })
      const data = email.getEmailData()
      // letterparser does not support headers yet
      expect(data).toContain('X-Custom-Header: Custom Value')
    })

    it('should use typed messageId instead of generating Message-ID', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        messageId: '<typed-message@example.com>',
      })
      const data = email.getEmailData()

      expect(data).toContain('Message-ID: <typed-message@example.com>')
    })

    it('should keep raw thread headers ahead of typed fields', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        messageId: '<typed-message@example.com>',
        inReplyTo: '<typed-parent@example.com>',
        references: ['<typed-root@example.com>', '<typed-parent@example.com>'],
        headers: {
          'Message-ID': '<raw-message@example.com>',
          'In-Reply-To': '<raw-parent@example.com>',
          References: '<raw-root@example.com> <raw-parent@example.com>',
        },
      })
      const data = email.getEmailData()

      expect(data).toContain('Message-ID: <raw-message@example.com>')
      expect(data).toContain('In-Reply-To: <raw-parent@example.com>')
      expect(data).toContain(
        'References: <raw-root@example.com> <raw-parent@example.com>',
      )
      expect(data).not.toContain('Message-ID: <typed-message@example.com>')
      expect(data).not.toContain('In-Reply-To: <typed-parent@example.com>')
      expect(data).not.toContain('<typed-root@example.com>')
    })

    it('should emit typed In-Reply-To header', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        inReplyTo: '<parent-message@example.com>',
      })
      const data = email.getEmailData()

      expect(data).toContain('In-Reply-To: <parent-message@example.com>')
    })

    it('should emit typed References header from a string', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        references: '<root-message@example.com> <parent-message@example.com>',
      })
      const data = email.getEmailData()

      expect(data).toContain(
        'References: <root-message@example.com> <parent-message@example.com>',
      )
    })

    it('should emit typed References header from a space-joined array', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        references: [
          '<root-message@example.com>',
          '<parent-message@example.com>',
        ],
      })
      const data = email.getEmailData()

      expect(data).toContain(
        'References: <root-message@example.com> <parent-message@example.com>',
      )
    })

    it('should not override custom standard headers', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        cc: 'cc@example.com',
        bcc: 'bcc@example.com',
        reply: 'reply@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
        headers: {
          From: 'custom-from@example.com',
          To: 'custom-to@example.com',
          CC: 'custom-cc@example.com',
          BCC: 'custom-bcc@example.com',
          'Reply-To': 'custom-reply@example.com',
          Subject: 'Custom Subject',
          'X-Custom-Header': 'Custom Value',
        },
      })
      const data = email.getEmailData()

      // Verify custom headers are preserved
      expect(data).toContain('From: custom-from@example.com')
      expect(data).toContain('To: custom-to@example.com')
      expect(data).toContain('CC: custom-cc@example.com')
      expect(data).not.toContain('BCC: custom-bcc@example.com')
      expect(data).toContain('Reply-To: custom-reply@example.com')
      expect(data).toContain('Subject: Custom Subject')
      expect(data).toContain('X-Custom-Header: Custom Value')
    })

    it('should dot-stuff body lines starting with periods', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Dot Stuffing',
        text: '.\r\nLine two\r\n.Line three\r\n..Line four',
      })

      const data = email.getEmailData()
      const terminatorIndex = data.lastIndexOf('\r\n.\r\n')
      expect(terminatorIndex).toBeGreaterThan(0)

      const body = data.slice(0, terminatorIndex)
      expect(body).not.toContain('\r\n.\r\n')
      expect(body).toContain('\r\n..\r\n')
      expect(body).toContain('\r\n..Line three')
      expect(body).toContain('\r\n...Line four')
    })
  })

  describe('encodeHeader', () => {
    it('should return ASCII text as-is', () => {
      expect(encodeHeader('Hello World')).toBe('Hello World')
      expect(encodeHeader('test@example.com')).toBe('test@example.com')
    })

    it('should encode non-ASCII characters', () => {
      // German umlaut - UTF-8 encoding: ü = C3 BC
      expect(encodeHeader('Müller')).toBe('=?UTF-8?Q?M=C3=BCller?=')

      // For non-ASCII characters, we'll test that the output is a valid RFC 2047 encoded word
      expect(encodeHeader('测试')).toMatch(/^=\?UTF-8\?Q\?[0-9A-F=]+\?=$/i)
      expect(encodeHeader('テスト')).toMatch(/^=\?UTF-8\?Q\?[0-9A-F=]+\?=$/i)
    })

    it('should handle spaces and special characters', () => {
      expect(encodeHeader('Hello World!')).toBe('Hello World!') // Space remains as space
      expect(encodeHeader('Test & Test')).toBe('Test & Test') // Space remains as space
      expect(encodeHeader('100%')).toBe('100%') // % is not encoded
    })
  })

  describe('Email Headers with Non-ASCII', () => {
    it('should encode sender name with non-ASCII characters', () => {
      const email = new Email({
        from: { name: 'Müller', email: 'muller@example.com' },
        to: 'recipient@example.com',
        subject: 'Test',
        text: 'Test content',
      })

      const emailData = email.getEmailData()
      // Extract the From header from the raw email data
      const fromHeader = emailData
        .split('\r\n')
        .find(line => line.toLowerCase().startsWith('from:'))
      expect(fromHeader).toBeDefined()
      expect(fromHeader).toContain('=?UTF-8?Q?M=C3=BCller?=')
    })

    it('should encode recipient name with non-ASCII characters', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: { name: 'Jörg Schmidt', email: 'jorg@example.com' },
        subject: 'Test',
        text: 'Test content',
      })

      const emailData = email.getEmailData()
      // Extract the To header from the raw email data
      const toHeader = emailData
        .split('\r\n')
        .find(line => line.toLowerCase().startsWith('to:'))
      expect(toHeader).toBeDefined()
      expect(toHeader).toContain('=?UTF-8?Q?J=C3=B6rg_Schmidt?=')
    })

    it('should encode subject with non-ASCII characters', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test with ümläüts',
        text: 'Test content',
      })

      const emailData = email.getEmailData()
      // Extract the Subject header from the raw email data
      const subjectHeader = emailData
        .split('\r\n')
        .find(line => line.toLowerCase().startsWith('subject:'))
      expect(subjectHeader).toBeDefined()
      expect(subjectHeader).toContain(
        '=?UTF-8?Q?Test_with_=C3=BCml=C3=A4=C3=BCts?=',
      )
    })

    it('should handle multiple recipients with non-ASCII names', () => {
      const email = new Email({
        from: 'sender@example.com',
        to: [
          { name: 'Jörg Schmidt', email: 'jorg@example.com' },
          { name: 'François Dupont', email: 'francois@example.com' },
        ],
        subject: 'Test',
        text: 'Test content',
      })

      const emailData = email.getEmailData()
      // Extract the To header from the raw email data
      const toHeader = emailData
        .split('\r\n')
        .find(line => line.toLowerCase().startsWith('to:'))
      expect(toHeader).toBeDefined()
      expect(toHeader).toContain('=?UTF-8?Q?J=C3=B6rg_Schmidt?=')
      expect(toHeader).toContain('=?UTF-8?Q?Fran=C3=A7ois_Dupont?=')
    })
  })

  it('should include attachments when provided', () => {
    const email = new Email({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Test Subject',
      text: 'Hello World',
      attachments: [
        {
          filename: 'test.txt',
          content: Buffer.from('Test content').toString('base64'),
        },
        {
          filename: 'test2.txt',
          content: Buffer.from('Test content 2').toString('base64'),
        },
      ],
    })
    const data = email.getEmailData()
    const msg = extract(data)
    expect(msg.attachments).toEqual([
      {
        filename: 'test.txt',
        body: 'Test content',
        contentId: undefined,
        contentType: {
          encoding: 'utf-8',
          parameters: { name: 'test.txt' },
          type: 'text/plain',
        },
      },
      {
        filename: 'test2.txt',
        body: 'Test content 2',
        contentId: undefined,
        contentType: {
          encoding: 'utf-8',
          parameters: { name: 'test2.txt' },
          type: 'text/plain',
        },
      },
    ])
  })

  it('should include raw byte attachments from Uint8Array, ArrayBuffer, and views', () => {
    const encoder = new TextEncoder()
    const arrayBufferBody = encoder.encode('ArrayBuffer raw body')
    const viewSource = encoder.encode('xxDataView bodyyy')
    const email = new Email({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Raw Bytes',
      text: 'Hello World',
      attachments: [
        {
          filename: 'uint8.txt',
          content: encoder.encode('Uint8Array raw body'),
        },
        {
          filename: 'array-buffer.txt',
          content: new Uint8Array(arrayBufferBody).buffer,
        },
        {
          filename: 'view.txt',
          content: new DataView(viewSource.buffer, 2, 13),
        },
      ],
    })

    const msg = extract(email.getEmailData())
    expect(msg.attachments?.map(attachment => attachment.body)).toEqual([
      'Uint8Array raw body',
      'ArrayBuffer raw body',
      'DataView body',
    ])
  })

  it('should read Blob attachment content asynchronously and infer its MIME type', async () => {
    const email = new Email({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Blob attachment',
      text: 'Hello World',
      attachments: [
        {
          filename: 'blob.dat',
          content: new Blob(['Blob body'], { type: 'text/plain' }),
        },
      ],
    })

    expect(() => email.getEmailData()).toThrow(
      'Blob attachment content requires async message generation',
    )

    const data = await email.getEmailDataAsync()
    expect(data).toContain('Content-Type: text/plain; name="blob.dat"')
    const msg = extract(data)
    expect(msg.attachments?.[0].body).toBe('Blob body')
  })

  it('should support inline attachments and richer transfer encodings', () => {
    const email = new Email({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Rich MIME',
      text: 'Plain fallback',
      html: '<p>Inline <img src="cid:logo"></p>',
      attachments: [
        {
          filename: 'logo.txt',
          content: Buffer.from('inline logo').toString('base64'),
          mimeType: 'text/plain',
          contentId: 'logo',
          disposition: 'inline',
        },
        {
          filename: 'plain.txt',
          content: 'plain ascii attachment',
          mimeType: 'text/plain',
          encoding: '7bit',
        },
        {
          filename: 'utf8.txt',
          content: 'ümlaut attachment',
          mimeType: 'text/plain',
          encoding: 'quoted-printable',
        },
      ],
    })

    const data = email.getEmailData()
    expect(data).toContain('Content-Type: multipart/related;')
    expect(data).toContain('Content-ID: <logo>')
    expect(data).toContain('Content-Disposition: inline; filename="logo.txt";')
    expect(data).toContain('Content-Transfer-Encoding: 7bit')
    expect(data).toContain('plain ascii attachment')
    expect(data).toContain('Content-Transfer-Encoding: quoted-printable')
    expect(data).toContain('=C3=BCmlaut attachment')
  })

  it('should reject non-ASCII 7bit attachment content', () => {
    const email = new Email({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Invalid 7bit',
      text: 'Hello',
      attachments: [
        {
          filename: 'utf8.txt',
          content: 'ümlaut',
          encoding: '7bit',
        },
      ],
    })

    expect(() => email.getEmailData()).toThrow(
      '7bit attachment content must contain ASCII only',
    )
  })

  describe('sent promise', () => {
    it('should resolve when setSent is called', async () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
      })

      setTimeout(() => email.setSent(), 0)
      await expect(email.sent).resolves.toBeUndefined()
    })

    it('should reject when setSentError is called', async () => {
      const email = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Hello World',
      })

      const error = new Error('Test error')
      setTimeout(() => email.setSentError(error), 0)
      await expect(email.sent).rejects.toBe(error)
    })
  })
})

describe('encodeHeader', () => {
  describe('ASCII text', () => {
    it('should not encode pure ASCII text', () => {
      const input = 'Hello World'
      const result = encodeHeader(input)
      expect(result).toBe('Hello World')
    })

    it('should not encode ASCII with special characters', () => {
      const input = 'Test: Email Subject!'
      const result = encodeHeader(input)
      expect(result).toBe('Test: Email Subject!')
    })
  })

  describe('Non-ASCII text', () => {
    it('should encode Chinese characters', () => {
      const input = '你好'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('=E4=BD=A0=E5=A5=BD')
    })

    it('should encode emoji', () => {
      const input = '😀'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('=F0=9F=98=80')
    })

    it('should encode mixed ASCII and non-ASCII', () => {
      const input = 'Hello 世界'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('Hello')
      expect(result).toContain('=E4=B8=96=E7=95=8C')
    })
  })

  describe('RFC 2047 specific rules', () => {
    it('should convert spaces to underscores', () => {
      const input = '你好 世界'
      const result = encodeHeader(input)
      // Space (0x20) should become underscore
      expect(result).toContain('_')
      expect(result).not.toContain(' ')
    })

    it('should encode question marks', () => {
      const input = '测试?'
      const result = encodeHeader(input)
      // Question mark should be encoded to avoid conflict with delimiter
      expect(result).toContain('=3F')
    })

    it('should encode equals signs', () => {
      const input = '测试='
      const result = encodeHeader(input)
      // Equals sign should be encoded
      expect(result).toContain('=3D')
    })

    it('should encode underscores', () => {
      const input = '测试_'
      const result = encodeHeader(input)
      // Underscore should be encoded to avoid confusion with encoded space
      expect(result).toContain('=5F')
    })

    it('should wrap result in =?UTF-8?Q?...?= format', () => {
      const input = '你好世界'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?[^?]+\?=$/)
    })
  })

  describe('Real-world scenarios', () => {
    it('should handle typical subject line', () => {
      const input = '订单确认 - Order #12345'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('_-_Order_')
    })

    it('should handle sender name', () => {
      const input = '张三'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should handle mixed language subject', () => {
      const input = 'Re: 关于您的订单'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('Re:')
    })
  })

  describe('Edge cases', () => {
    it('should handle empty string', () => {
      const input = ''
      const result = encodeHeader(input)
      expect(result).toBe('')
    })

    it('should handle only spaces', () => {
      const input = '   '
      const result = encodeHeader(input)
      expect(result).toBe('   ')
    })

    it('should handle very long non-ASCII text', () => {
      const input = '你好'.repeat(50)
      const result = encodeHeader(input)
      const words = result.split('\r\n ')
      expect(words.length).toBeGreaterThan(1)
      for (const word of words) {
        expect(word).toMatch(/^=\?UTF-8\?Q\?[^?]+\?=$/)
        expect(word.length).toBeLessThanOrEqual(75)
      }
      const data = new Email({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: input,
        text: 'Hello',
      }).getMessageData()
      expect(extract(data).subject).toBe(input)
    })

    it('should handle single character', () => {
      expect(encodeHeader('A')).toBe('A')
      expect(encodeHeader('世')).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should handle numbers only', () => {
      expect(encodeHeader('12345')).toBe('12345')
    })

    it('should handle special characters in ASCII range', () => {
      expect(encodeHeader('Test-123')).toBe('Test-123')
      expect(encodeHeader('user@example.com')).toBe('user@example.com')
    })
  })

  describe('Multilingual headers', () => {
    it('should encode Japanese names', () => {
      const input = '山田太郎'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode Korean names', () => {
      const input = '김철수'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode Arabic text', () => {
      const input = 'محمد'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode Cyrillic text', () => {
      const input = 'Иван Петров'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('_') // Space should become underscore
    })

    it('should encode Greek text', () => {
      const input = 'Γιώργος'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode Hebrew text', () => {
      const input = 'שלום'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })
  })

  describe('Mixed content headers', () => {
    it('should encode name with title', () => {
      const input = 'Dr. 张三'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('Dr.')
    })

    it('should encode company name with non-ASCII', () => {
      const input = 'ABC株式会社'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode email subject with emoji', () => {
      const input = '🎉 Special Offer!'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode mixed punctuation', () => {
      const input = 'Re: 关于订单 #12345'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })
  })

  describe('Boundary conditions for headers', () => {
    it('rejects the DEL control character in headers', () => {
      expect(() => encodeHeader('Test\x7F')).toThrow('control characters')
    })

    it('should handle text at ASCII boundary (char 128)', () => {
      const input = 'Test\x80'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should handle consecutive non-ASCII characters', () => {
      const input = '你好世界测试'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should handle alternating ASCII and non-ASCII', () => {
      const input = 'a世b界c测'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })
  })

  describe('Special character handling', () => {
    it('should encode question marks in non-ASCII context', () => {
      const input = '测试?'
      const result = encodeHeader(input)
      expect(result).toContain('=3F') // ? should be encoded
    })

    it('should encode equals signs in non-ASCII context', () => {
      const input = '测试='
      const result = encodeHeader(input)
      expect(result).toContain('=3D') // = should be encoded
    })

    it('should encode underscores in non-ASCII context', () => {
      const input = '测试_test'
      const result = encodeHeader(input)
      expect(result).toContain('=5F') // _ should be encoded
    })

    it('should handle multiple special characters', () => {
      const input = '测试?=_'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
      expect(result).toContain('=3F')
      expect(result).toContain('=3D')
      expect(result).toContain('=5F')
    })
  })

  describe('Real-world header scenarios', () => {
    it('should encode forwarded subject', () => {
      const input = 'Fwd: 关于会议安排'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode reply subject', () => {
      const input = 'Re: 订单确认'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode sender with organization', () => {
      const input = '张三 (北京公司)'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })

    it('should encode subject with date', () => {
      const input = '会议通知 - 2024年1月1日'
      const result = encodeHeader(input)
      for (const word of result.split('\r\n ')) {
        expect(word).toMatch(/^=\?UTF-8\?Q\?[^?]+\?=$/)
        expect(word.length).toBeLessThanOrEqual(75)
      }
    })

    it('should encode subject with numbers and symbols', () => {
      const input = '订单 #12345 已发货！'
      const result = encodeHeader(input)
      expect(result).toMatch(/^=\?UTF-8\?Q\?.*\?=$/)
    })
  })
})

describe('bounded streaming MIME and SMTP DATA', () => {
  const bytes = (text: string) => new TextEncoder().encode(text)
  const basic = (attachments: EmailAttachment[] = []) =>
    new Email({
      from: { name: '发送者', email: 'sender@example.com' },
      to: 'recipient@example.com',
      subject: 'Streaming 世界',
      text: '.hello\n世界\r\n.trailing space \n' + 'x'.repeat(80),
      html: '<p>世界 <img src="cid:logo"></p>',
      attachments,
    })

  function source(data: Uint8Array, split = 1) {
    let offset = 0
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset === data.length) return controller.close()
          controller.enqueue(data.subarray(offset, offset + split))
          offset = Math.min(offset + split, data.length)
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    return { stream, cancel }
  }

  async function collect(
    iterator: AsyncGenerator<Uint8Array, EmailStreamResult, void>,
  ) {
    const chunks: Uint8Array[] = []
    let maximumChunk = 0
    while (true) {
      const result = await iterator.next()
      if (result.done) {
        return {
          text: Buffer.concat(chunks).toString('utf8'),
          size: result.value.size,
          maximumChunk,
        }
      }
      maximumChunk = Math.max(maximumChunk, result.value.length)
      chunks.push(result.value)
    }
  }

  it.each([0, 1, 2, 3, 56, 57, 58, 114, 115, 16416, 16417])(
    'matches canonical base64 wrapping for %i raw bytes under adversarial splits',
    async length => {
      const raw = Uint8Array.from({ length }, (_, i) => i % 256)
      const encoded =
        Buffer.from(raw)
          .toString('base64')
          .match(/.{1,76}/g)
          ?.join('\r\n') || ''
      for (const split of [1, 3, 58, 65536]) {
        const attachment: EmailAttachment = {
          filename: 'test.bin',
          content: raw,
        }
        const email = basic([attachment])
        const expected = email.getMessageData()
        expect(expected).toContain(
          'Content-Transfer-Encoding: base64\r\n\r\n' + encoded + '\r\n\r\n',
        )
        attachment.content = source(raw, split).stream
        expect(email.estimateMessageSize()).toBeUndefined()
        const result = await collect(email.streamMessageChunks())
        expect(result.text).toBe(expected)
        expect(result.size).toBe(bytes(expected).length)
      }
    },
  )

  it.each(['base64', '7bit', 'quoted-printable'] as const)(
    'preserves buffered parity for %s, CID, Unicode headers and arbitrary input splits',
    async encoding => {
      const raw = bytes(
        encoding === '7bit'
          ? '.start\r\n.line\r.next\nend \t\n' + 'x'.repeat(200)
          : '.start\r\n世界😀\r.next\nend \t\n' + 'é'.repeat(90),
      )
      for (const split of [1, 3, 7, 65536]) {
        const attachment: EmailAttachment = {
          filename: '世界.txt',
          content: raw,
          encoding,
          contentId: 'logo',
        }
        const email = basic([attachment])
        const expected = email.getMessageData()
        if (encoding === 'quoted-printable')
          expect(expected).toContain(
            encodeQuotedPrintable(new TextDecoder().decode(raw)),
          )
        attachment.content = source(raw, split).stream
        expect((await collect(email.streamMessageChunks())).text).toBe(expected)
        attachment.content = source(raw, split).stream
        const smtp = await collect(email.streamSmtpDataChunks())
        expect(smtp.text).toBe(Email.toSmtpData(expected))
        expect(smtp.size).toBe(bytes(expected).length)
      }
    },
  )

  it('matches the reference QP algorithm for controls, invalid UTF-8 and trailing whitespace', async () => {
    const raw = Uint8Array.from({ length: 512 }, (_, i) => i % 256)
    const attachment: EmailAttachment = {
      filename: 'all.txt',
      encoding: 'quoted-printable',
      content: raw,
    }
    const email = basic([attachment])
    const expected = encodeQuotedPrintable(new TextDecoder().decode(raw))
    expect(email.getMessageData()).toContain(expected)
    attachment.content = source(raw, 1).stream
    expect((await collect(email.streamMessageChunks())).text).toContain(
      expected,
    )
  })

  it.each(['base64', '7bit', 'quoted-printable'] as const)(
    'streams Blob and string %s content consistently',
    async encoding => {
      const text = '.ASCII\r\n.\ntrailing \t\r' + 'z'.repeat(80)
      const attachment: EmailAttachment = {
        filename: 'test.txt',
        encoding,
        content:
          encoding === 'base64'
            ? '  ' + Buffer.from(text).toString('base64').split('').join(' \n')
            : text,
      }
      const email = basic([attachment])
      const expected = email.getMessageData()
      expect((await collect(email.streamMessageChunks())).text).toBe(expected)
      attachment.content = new Blob([text], { type: 'text/plain' })
      expect((await collect(email.streamMessageChunks())).text).toBe(expected)
      expect(await email.getMessageDataAsync()).toBe(expected)
      expect(await email.getEmailDataAsync()).toBe(Email.toSmtpData(expected))
    },
  )

  it('preserves BOMs in string QP and split surrogate pairs in large text', async () => {
    const text = '\uFEFF' + 'x'.repeat(4094) + '😀\uD800\r\ntrailing '
    const attachment: EmailAttachment = {
      filename: 'bom.txt',
      encoding: 'quoted-printable',
      content: text,
    }
    const email = new Email({
      from: 'a@example.com',
      to: 'b@example.com',
      subject: 'BOM',
      text,
      attachments: [attachment],
    })
    const expected = encodeQuotedPrintable(text)
    const result = await collect(email.streamMessageChunks())
    expect(result.text.split(expected)).toHaveLength(3)
    expect(result.text).toBe(email.getMessageData())
    expect(result.size).toBe(email.estimateMessageSize())
  })

  it('never materializes Blob content and enforces actual Blob stream bytes', async () => {
    for (const encoding of ['base64', '7bit', 'quoted-printable'] as const) {
      const blob = new Blob(['known data'])
      const arrayBuffer = vi
        .spyOn(blob, 'arrayBuffer')
        .mockRejectedValue(new Error('must not materialize'))
      const email = basic([{ filename: 'blob.txt', content: blob, encoding }])
      await collect(email.streamMessageChunks())
      expect(arrayBuffer).not.toHaveBeenCalled()
      const input = source(new Uint8Array(1000), 31)
      vi.spyOn(blob, 'stream').mockReturnValue(input.stream)
      await expect(
        collect(
          email.streamMessageChunks({ limits: { maxAttachmentBytes: 100 } }),
        ),
      ).rejects.toMatchObject({
        limit: 'maxAttachmentBytes',
        attachmentFilename: 'blob.txt',
      })
      expect(input.cancel).toHaveBeenCalledTimes(1)
      expect(input.stream.locked).toBe(false)
    }
  })

  it('preserves raw ArrayBuffer and offset view parity', async () => {
    const backing = bytes('xxhello worldyy')
    const email = basic([
      {
        filename: 'buffer.bin',
        content: new Uint8Array(backing.slice(2, -2)).buffer,
      },
      { filename: 'view.bin', content: new DataView(backing.buffer, 2, 11) },
    ])
    expect((await collect(email.streamMessageChunks())).text).toBe(
      email.getMessageData(),
    )
  })

  it('matches exact sizing for bytes, strings, Blob, and sized base64 streams', async () => {
    for (const content of [
      new Uint8Array(115),
      new ArrayBuffer(58),
      new DataView(new ArrayBuffer(60), 1, 57),
      new Blob([new Uint8Array(115)]),
      ' YQ== \n',
      '',
      source(new Uint8Array(115), 1).stream,
    ]) {
      const email = basic([{ filename: 'sized.bin', content, size: 115 }])
      const estimate = email.estimateMessageSize()
      expect(estimate).toBeTypeOf('number')
      expect((await collect(email.streamMessageChunks())).size).toBe(estimate)
    }
    for (const encoding of ['7bit', 'quoted-printable'] as const) {
      for (const content of ['.\r\n.\nend ', bytes('.\r\n.\nend ')]) {
        const email = basic([{ filename: 'known.txt', encoding, content }])
        expect((await collect(email.streamMessageChunks())).size).toBe(
          email.estimateMessageSize(),
        )
      }
      for (const content of [
        new Blob(['test']),
        source(bytes('test')).stream,
      ]) {
        expect(
          basic([
            { filename: 'unknown.txt', encoding, content, size: 4 },
          ]).estimateMessageSize(),
        ).toBeUndefined()
      }
    }
  })

  it('retains framing and creation dates across repeated sizing/composition calls', async () => {
    vi.useFakeTimers()
    try {
      const email = basic([
        { filename: 'file.bin', content: new Uint8Array(58) },
      ])
      const estimate = email.estimateMessageSize()
      const original = email.getMessageData()
      vi.advanceTimersByTime(5000)
      expect(email.getMessageData()).toBe(original)
      const result = await collect(email.streamMessageChunks())
      expect(result.text).toBe(original)
      expect(result.size).toBe(estimate)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['', '.', '.\r', '.\n', '.\r\n.', 'a\rb\nc\r\n.d', '世界\n..x\r.\n'])(
    'dot-stuffs and normalizes arbitrary MIME chunk boundaries: %j',
    async message => {
      const raw = bytes(message)
      for (const split of [1, 2, 3, 100]) {
        const email = basic()
        vi.spyOn(email, 'streamMessageChunks').mockImplementation(
          async function* () {
            for (let offset = 0; offset < raw.length; offset += split)
              yield raw.subarray(offset, offset + split)
            return { size: raw.length }
          },
        )
        const result = await collect(email.streamSmtpDataChunks())
        expect(result.text).toBe(Email.toSmtpData(message))
        expect(result.size).toBe(raw.length)
      }
    },
  )

  it.each([0, -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'validates raw stream size hints (%s)',
    async size => {
      const email = basic([
        {
          filename: 'invalid.bin',
          content: source(bytes('test')).stream,
          size,
        },
      ])
      if (size === 0) {
        expect(email.estimateMessageSize()).toBeTypeOf('number')
        expect(
          (await collect(email.streamMessageChunks())).size,
        ).toBeGreaterThan(0)
      } else {
        expect(() => email.estimateMessageSize()).toThrow(
          'non-negative safe integer',
        )
        expect(() => email.getMessageData()).toThrow(
          'non-negative safe integer',
        )
        await expect(collect(email.streamMessageChunks())).rejects.toThrow(
          'non-negative safe integer',
        )
      }
    },
  )

  it('applies preflight limits to all buffered, estimated and streaming entry points', async () => {
    const attachment = { filename: 'test.bin', content: new Uint8Array(101) }
    const email = basic([attachment])
    const options = { limits: { maxAttachmentBytes: 100 } }
    for (const run of [
      () => email.getMessageData(options),
      () => email.getEmailData(options),
      () => email.getMessageDataAsync(options),
      () => email.getEmailDataAsync(options),
      () => email.estimateMessageSize(options),
      () => collect(email.streamMessageChunks(options)),
      () => collect(email.streamSmtpDataChunks(options)),
    ]) {
      await expect(
        Promise.resolve().then(async () => {
          await run()
        }),
      ).rejects.toMatchObject({
        limit: 'maxAttachmentBytes',
        max: 100,
        actual: 101,
        attachmentFilename: 'test.bin',
      })
    }
  })

  it('prechecks known sizes without reading Blob or consuming streams', async () => {
    for (const content of [
      new Uint8Array(101),
      new ArrayBuffer(101),
      new DataView(new ArrayBuffer(105), 2, 101),
      new Blob([new Uint8Array(101)]),
      Buffer.from(new Uint8Array(101)).toString('base64').split('').join(' \n'),
      source(new Uint8Array(101)).stream,
    ]) {
      const email = basic([{ filename: 'large.bin', content, size: 101 }])
      const iterator = email.streamMessageChunks({
        limits: { maxAttachmentBytes: 100 },
      })
      await expect(iterator.next()).rejects.toMatchObject({
        limit: 'maxAttachmentBytes',
        actual: 101,
      })
      expect(() =>
        email.estimateMessageSize({ limits: { maxAttachmentBytes: 100 } }),
      ).toThrow(MailSizeLimitError)
      if (content instanceof ReadableStream) expect(content.locked).toBe(false)
    }
    for (const encoding of ['7bit', 'quoted-printable'] as const) {
      expect(() =>
        basic([
          { filename: 'utf8.txt', content: '世界', encoding },
        ]).estimateMessageSize({ limits: { maxAttachmentBytes: 5 } }),
      ).toThrow(MailSizeLimitError)
    }
  })

  it('checks counts, known totals, base64 padding, and the body baseline', async () => {
    const counted = basic([
      { filename: 'a', content: '' },
      { filename: 'b', content: '' },
    ])
    expect(() =>
      counted.getMessageData({ limits: { maxAttachments: 1 } }),
    ).toThrow(expect.objectContaining({ limit: 'maxAttachments', actual: 2 }))
    const total = basic([
      { filename: 'a', content: new Uint8Array(60) },
      { filename: 'b', content: source(new Uint8Array(60)).stream, size: 60 },
    ])
    expect(() =>
      total.estimateMessageSize({ limits: { maxTotalAttachmentBytes: 100 } }),
    ).toThrow(
      expect.objectContaining({
        limit: 'maxTotalAttachmentBytes',
        actual: 120,
      }),
    )
    expect(() =>
      basic([
        { filename: 'padding', content: ' Y Q = = \n' },
      ]).estimateMessageSize({ limits: { maxAttachmentBytes: 1 } }),
    ).not.toThrow()
    const unknown = basic([
      { filename: 'unknown', content: source(bytes('test')).stream },
    ])
    expect(() =>
      unknown.estimateMessageSize({ limits: { maxMessageBytes: 10 } }),
    ).toThrow(expect.objectContaining({ limit: 'maxMessageBytes' }))
    expect(() =>
      basic().getMessageData({ limits: { maxMessageBytes: 10 } }),
    ).toThrow(MailSizeLimitError)
    const exact = basic([{ filename: 'exact', content: new Uint8Array(1000) }])
    const size = exact.estimateMessageSize()!
    expect(
      exact.getMessageData({ limits: { maxMessageBytes: size } }).length,
    ).toBeGreaterThan(0)
    await expect(
      collect(
        exact.streamMessageChunks({ limits: { maxMessageBytes: size - 1 } }),
      ),
    ).rejects.toMatchObject({ limit: 'maxMessageBytes', actual: size })
  })

  it('streams 3 MiB in bounded output chunks without materializing a Blob or stream', async () => {
    const raw = new Uint8Array(3 * 1024 * 1024).fill(87)
    const { stream, cancel } = source(raw, 65536)
    const email = basic([{ filename: 'large.bin', content: stream }])
    const result = await collect(
      email.streamSmtpDataChunks({
        limits: {
          maxAttachmentBytes: 4 * 1024 * 1024,
          maxTotalAttachmentBytes: 4 * 1024 * 1024,
          maxMessageBytes: 5 * 1024 * 1024,
        },
      }),
    )
    expect(result.size).toBeGreaterThan(4 * 1024 * 1024)
    expect(result.maximumChunk).toBeLessThanOrEqual(22464)
    expect(result.text.endsWith('\r\n.\r\n')).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
    expect(stream.locked).toBe(false)
  })

  it.each([
    'maxAttachmentBytes',
    'maxTotalAttachmentBytes',
    'maxMessageBytes',
  ] as const)(
    'cancels on running %s overflow and never emits a terminator',
    async limit => {
      const a = source(
        new Uint8Array(3 * 1024 * 1024),
        limit === 'maxMessageBytes' ? 4096 : 65536,
      )
      const b = source(new Uint8Array(3 * 1024 * 1024), 65536)
      const limits: MailSizeLimits =
        limit === 'maxAttachmentBytes'
          ? {
              maxAttachmentBytes: 100000,
              maxTotalAttachmentBytes: 200000,
              maxMessageBytes: 400000,
            }
          : limit === 'maxTotalAttachmentBytes'
            ? {
                maxAttachmentBytes: 4 * 1024 * 1024,
                maxTotalAttachmentBytes: 5 * 1024 * 1024,
                maxMessageBytes: 10 * 1024 * 1024,
              }
            : {
                maxAttachmentBytes: 100000,
                maxTotalAttachmentBytes: 100000,
                maxMessageBytes: 110000,
              }
      const email = basic([
        { filename: 'a.bin', content: a.stream },
        { filename: 'b.bin', content: b.stream },
      ])
      let output = ''
      let failure: unknown
      try {
        for await (const chunk of email.streamSmtpDataChunks({ limits })) {
          output = (output + new TextDecoder().decode(chunk)).slice(-100)
        }
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(MailSizeLimitError)
      expect(failure).toMatchObject({ limit })
      expect(output.endsWith('\r\n.\r\n')).toBe(false)
      expect(output.endsWith('.\r\n')).toBe(false)
      expect(
        limit === 'maxTotalAttachmentBytes' ? b.cancel : a.cancel,
      ).toHaveBeenCalledTimes(1)
      expect(a.stream.locked).toBe(false)
      expect(b.stream.locked).toBe(false)
    },
  )

  it('preserves limit failures when the source cancellation itself rejects', async () => {
    const input = source(new Uint8Array(1000), 31)
    input.cancel.mockRejectedValue(new Error('cancel failed'))
    await expect(
      collect(
        basic([
          { filename: 'cancel.bin', content: input.stream },
        ]).streamSmtpDataChunks({ limits: { maxAttachmentBytes: 100 } }),
      ),
    ).rejects.toMatchObject({ limit: 'maxAttachmentBytes' })
    expect(input.stream.locked).toBe(false)
  })

  it('rejects a lying stream size hint using actual raw bytes and cancels', async () => {
    const input = source(new Uint8Array(1000), 31)
    const email = basic([
      { filename: 'liar.bin', content: input.stream, size: 10 },
    ])
    await expect(
      collect(
        email.streamMessageChunks({ limits: { maxAttachmentBytes: 100 } }),
      ),
    ).rejects.toMatchObject({
      limit: 'maxAttachmentBytes',
      actual: 124,
      attachmentFilename: 'liar.bin',
    })
    expect(input.cancel).toHaveBeenCalledTimes(1)
    expect(input.stream.locked).toBe(false)
  })

  it('cancels on mid-stream abort without an SMTP terminator', async () => {
    const controller = new AbortController()
    const input = source(new Uint8Array(10000), 57)
    const iterator = basic([
      { filename: 'abort.bin', content: input.stream },
    ]).streamSmtpDataChunks({ signal: controller.signal })
    const output: Uint8Array[] = []
    while (input.stream.locked === false) {
      const result = await iterator.next()
      if (!result.done) output.push(result.value)
    }
    controller.abort()
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(input.cancel).toHaveBeenCalledTimes(1)
    expect(input.stream.locked).toBe(false)
    expect(Buffer.concat(output).toString().endsWith('.\r\n')).toBe(false)
  })

  it('cancels idle reads on abort and releases the lock', async () => {
    const cancel = vi.fn()
    const controller = new AbortController()
    let started!: () => void
    const reading = new Promise<void>(resolve => {
      started = resolve
    })
    const input = new ReadableStream<Uint8Array>(
      {
        pull() {
          started()
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    const pending = collect(
      basic([{ filename: 'idle.bin', content: input }]).streamMessageChunks({
        signal: controller.signal,
      }),
    )
    await reading
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(input.locked).toBe(false)
  })

  it('cancels on consumer return, invalid stream chunks and non-ASCII 7bit', async () => {
    for (const smtp of [false, true]) {
      const input = source(new Uint8Array(10000), 57)
      const email = basic([{ filename: 'early.bin', content: input.stream }])
      const iterator = smtp
        ? email.streamSmtpDataChunks()
        : email.streamMessageChunks()
      while (!input.stream.locked) await iterator.next()
      await iterator.return({ size: 0 })
      expect(input.cancel).toHaveBeenCalledTimes(1)
      expect(input.stream.locked).toBe(false)
    }
    const bad = source(bytes('é'), 1)
    await expect(
      collect(
        basic([
          { filename: 'bad.txt', encoding: '7bit', content: bad.stream },
        ]).streamMessageChunks(),
      ),
    ).rejects.toThrow('ASCII only')
    expect(bad.cancel).toHaveBeenCalledTimes(1)
    const cancel = vi.fn()
    const invalid = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          c.enqueue('not bytes' as unknown as Uint8Array)
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    await expect(
      collect(
        basic([
          { filename: 'invalid.bin', content: invalid },
        ]).streamMessageChunks(),
      ),
    ).rejects.toThrow('Uint8Array')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('propagates source errors and honors a signal aborted before composition', async () => {
    const failure = new Error('producer failed')
    const input = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(failure)
      },
    })
    await expect(
      collect(
        basic([{ filename: 'broken', content: input }]).streamSmtpDataChunks(),
      ),
    ).rejects.toBe(failure)
    expect(input.locked).toBe(false)
    const controller = new AbortController()
    controller.abort(failure)
    await expect(
      collect(basic().streamSmtpDataChunks({ signal: controller.signal })),
    ).rejects.toBe(failure)
  })

  it('rejects overflow without waiting on a never-settling ReadableStream cancel()', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const input = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2]))
      },
      cancel,
    })
    await expect(
      collect(
        basic([{ filename: 'stuck.bin', content: input }]).streamSmtpDataChunks(
          {
            limits: {
              maxAttachmentBytes: 1,
              maxTotalAttachmentBytes: 1,
              maxMessageBytes: 10_000,
            },
          },
        ),
      ),
    ).rejects.toMatchObject({
      name: 'MailSizeLimitError',
      limit: 'maxAttachmentBytes',
    })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it.each(['YWJj==', 'YWJj=', 'YW=j', '====', 'A', 'not base64!'])(
    'rejects malformed base64 attachment padding or alphabet (%s)',
    content => {
      const email = basic([{ filename: 'bad.bin', content }])
      expect(() =>
        email.getMessageData({
          limits: {
            maxAttachmentBytes: 2,
            maxTotalAttachmentBytes: 2,
            maxMessageBytes: 10_000,
          },
        }),
      ).toThrow('Invalid base64 attachment content')
      expect(() =>
        email.estimateMessageSize({
          limits: {
            maxAttachmentBytes: 2,
            maxTotalAttachmentBytes: 2,
            maxMessageBytes: 10_000,
          },
        }),
      ).toThrow('Invalid base64 attachment content')
    },
  )

  it('counts exact decoded bytes for valid unpadded and padded base64 strings', () => {
    // 'YWJj' decodes to 'abc' (3 bytes): allowed at limit 3, rejected at limit 2.
    const email = basic([{ filename: 'ok.bin', content: 'YWJj' }])
    expect(() =>
      email.getMessageData({
        limits: {
          maxAttachmentBytes: 2,
          maxTotalAttachmentBytes: 2,
          maxMessageBytes: 10_000,
        },
      }),
    ).toThrow(MailSizeLimitError)
    expect(() =>
      email.getMessageData({
        limits: {
          maxAttachmentBytes: 3,
          maxTotalAttachmentBytes: 3,
          maxMessageBytes: 10_000,
        },
      }),
    ).not.toThrow()
  })
})

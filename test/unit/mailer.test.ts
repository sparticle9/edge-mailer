import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SMTPError, EdgeMailer } from '../../src/mailer'
import { connect } from 'cloudflare:sockets'
import { LogLevel } from '../../src/logger'
import type { MailObservationEvent } from '../../src/observation'
import { Email } from '../../src/email'
import { MailSizeLimitError, resolveMailSizeLimits } from '../../src/limits'

vi.mock('cloudflare:sockets', () => ({
  connect: vi.fn(),
}))

describe('EdgeMailer', () => {
  let mockSocket: any
  let mockReader: any
  let mockWriter: any

  const decodeWrite = (value: Uint8Array) => Buffer.from(value).toString()
  const base64 = (value: string) =>
    Buffer.from(value, 'utf8').toString('base64')
  const writtenLines = (): string[] =>
    mockWriter.write.mock.calls.map(([arg]: any[]) => decodeWrite(arg))
  const pem = (label: string, data: ArrayBuffer) => {
    const base64 = Buffer.from(data).toString('base64')
    const lines = base64.match(/.{1,64}/g)?.join('\n') || base64
    return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`
  }
  const generateDkimPrivateKey = async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
    return pem(
      'PRIVATE KEY',
      (await crypto.subtle.exportKey(
        'pkcs8',
        keyPair.privateKey,
      )) as ArrayBuffer,
    )
  }

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks()

    // Setup mock socket and reader/writer
    mockReader = {
      read: vi.fn(),
      releaseLock: vi.fn(),
    }
    mockWriter = {
      write: vi.fn(),
      releaseLock: vi.fn(),
    }
    mockSocket = {
      readable: { getReader: () => mockReader },
      writable: { getWriter: () => mockWriter },
      opened: Promise.resolve(),
      close: vi.fn(),
      startTls: vi.fn().mockReturnValue({
        readable: { getReader: () => mockReader },
        writable: { getWriter: () => mockWriter },
      }),
    }

    // Setup connect mock
    ;(connect as any).mockReturnValue(mockSocket)
  })

  describe('bounded streaming DATA', () => {
    const config = {
      host: 'smtp.example.com',
      port: 587,
      startTls: false,
      logLevel: LogLevel.NONE,
      socketTimeoutMs: 50,
      responseTimeoutMs: 50,
    }
    const message = {
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'bounded',
      text: 'hello',
    }
    const reply = (value: string) => ({
      value: new TextEncoder().encode(value + '\r\n'),
    })
    const greet = (size = 4096) => {
      mockReader.read
        .mockResolvedValueOnce(reply('220 ready'))
        .mockResolvedValueOnce(reply(`250-localhost\r\n250 SIZE ${size}`))
    }
    const acceptData = () => {
      for (const line of [
        '250 sender',
        '250 recipient',
        '354 data',
        '250 queued',
        '221 bye',
      ]) {
        mockReader.read.mockResolvedValueOnce(reply(line))
      }
    }
    afterEach(() => vi.restoreAllMocks())

    it.each([
      { maxMessageBytes: 0 },
      { maxAttachmentBytes: -1 },
      { maxTotalAttachmentBytes: Infinity },
      { maxAttachments: 0 },
      { maxAttachmentBytes: 20, maxTotalAttachmentBytes: 10 },
      { maxTotalAttachmentBytes: 20, maxMessageBytes: 10 },
    ])('rejects invalid limits before opening a socket: %j', async limits => {
      await expect(EdgeMailer.connect({ ...config, limits })).rejects.toThrow()
      expect(connect).not.toHaveBeenCalled()
    })

    it.each([128, undefined])(
      'writes ordered DATA chunks and records the final size (estimate %s)',
      async estimate => {
        greet()
        acceptData()
        vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(
          estimate,
        )
        const chunks = ['Subject: bounded\r\n\r\n', 'hello\r\n', '.\r\n']
        const compose = vi.spyOn(Email.prototype, 'getMessageDataAsync')
        const stream = vi
          .spyOn(Email.prototype, 'streamSmtpDataChunks')
          .mockImplementation(async function* () {
            for (const chunk of chunks) yield new TextEncoder().encode(chunk)
            return { size: 123 }
          })
        const events: MailObservationEvent[] = []
        const mailer = await EdgeMailer.connect({
          ...config,
          observation: { onEvent: event => events.push(event) },
        })
        const receipt = await mailer.send(message)
        await mailer.close()
        expect(receipt.size).toBe(123)
        expect(compose).not.toHaveBeenCalled()
        const lines = writtenLines()
        expect(lines.slice(lines.indexOf('DATA\r\n') + 1, -1)).toEqual(chunks)
        const mail = lines.find(line => line.startsWith('MAIL FROM'))!
        if (estimate === undefined) expect(mail).not.toContain('SIZE=')
        else expect(mail).toContain(`SIZE=${estimate}`)
        expect(stream).toHaveBeenCalledWith({
          limits: {
            ...resolveMailSizeLimits(),
            maxMessageBytes: 4096,
            maxAttachmentBytes: 4096,
            maxTotalAttachmentBytes: 4096,
          },
          signal: expect.any(AbortSignal),
        })
        expect(
          events.find(event => event.type === 'mail.compose.completed')
            ?.messageSize,
        ).toBe(estimate)
        expect(events.map(event => event.type).slice(3)).toEqual([
          'mail.send.started',
          'mail.compose.completed',
          'smtp.envelope.completed',
          'smtp.data.completed',
          'mail.send.completed',
        ])
      },
    )

    it.each(['estimate', 'limit error', 'envelope'] as const)(
      'rejects oversized %s before MAIL FROM and keeps the session reusable',
      async mode => {
        greet()
        mockReader.read.mockResolvedValueOnce(reply('250 reset'))
        acceptData()
        const estimate = vi
          .spyOn(Email.prototype, 'estimateMessageSize')
          .mockReturnValue(128)
        const cause = new MailSizeLimitError('attachment too large', {
          limit: 'maxAttachmentBytes',
          max: 100,
          actual: 101,
        })
        if (mode === 'estimate') estimate.mockReturnValueOnce(4097)
        if (mode === 'limit error')
          estimate.mockImplementationOnce(() => {
            throw cause
          })
        const mailer = await EdgeMailer.connect(config)
        await expect(
          mailer.send({
            ...message,
            ...(mode === 'envelope' ? { envelope: { size: 4097 } } : {}),
          }),
        ).rejects.toMatchObject({
          stage: 'mail',
          reason: 'data_rejected',
          retryHint: 'do_not_retry',
          nextAction: 'reduce_message_size',
          ...(mode === 'limit error' ? { cause } : {}),
        })
        expect(writtenLines().some(line => line.startsWith('MAIL FROM'))).toBe(
          false,
        )
        expect(writtenLines()).toContain('RSET\r\n')
        expect(mailer.isActive()).toBe(true)
        await mailer.send(message)
        await mailer.close()
      },
    )

    it('enforces the caller limit on explicit envelope size even without server SIZE support', async () => {
      mockReader.read
        .mockResolvedValueOnce(reply('220 ready'))
        .mockResolvedValueOnce(reply('250 HELP'))
        .mockResolvedValueOnce(reply('250 reset'))
        .mockResolvedValueOnce(reply('221 bye'))
      vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(
        undefined,
      )
      const mailer = await EdgeMailer.connect({
        ...config,
        limits: { maxMessageBytes: 1000 },
      })
      await expect(
        mailer.send({ ...message, envelope: { size: 1001 } }),
      ).rejects.toMatchObject({
        stage: 'mail',
        nextAction: 'reduce_message_size',
      })
      expect(writtenLines().some(line => line.startsWith('MAIL FROM'))).toBe(
        false,
      )
      await mailer.close()
    })

    it.each(['limit', 'source', 'abort', 'write timeout'] as const)(
      'aborts incomplete DATA on %s without terminator or RSET',
      async mode => {
        greet()
        acceptData()
        vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(
          undefined,
        )
        const controller = new AbortController()
        const cause =
          mode === 'limit'
            ? new MailSizeLimitError('stream overflow', {
                limit: 'maxMessageBytes',
                max: 4096,
                actual: 4097,
              })
            : new Error('source failed')
        const cleanup = vi.fn()
        vi.spyOn(Email.prototype, 'streamSmtpDataChunks').mockImplementation(
          async function* () {
            try {
              yield new TextEncoder().encode('partial body\r\n')
              if (mode === 'abort') controller.abort('stop DATA')
              else if (mode !== 'write timeout') throw cause
              yield new TextEncoder().encode('.\r\n')
              return { size: 100 }
            } finally {
              cleanup()
            }
          },
        )
        if (mode === 'write timeout') {
          mockWriter.write.mockImplementation((chunk: Uint8Array) =>
            decodeWrite(chunk) === 'partial body\r\n'
              ? new Promise(() => {})
              : Promise.resolve(),
          )
        }
        const mailer = await EdgeMailer.connect(config)
        const result = mailer.send(message, { signal: controller.signal })
        if (mode === 'limit')
          await expect(result).rejects.toMatchObject({
            name: 'SMTPError',
            stage: 'body',
            command: '<message body>',
            reason: 'data_rejected',
            retryHint: 'do_not_retry',
            nextAction: 'reduce_message_size',
            cause,
          })
        else if (mode === 'abort')
          await expect(result).rejects.toMatchObject({ reason: 'aborted' })
        else if (mode === 'write timeout')
          await expect(result).rejects.toMatchObject({
            stage: 'body',
            message: 'Socket write timeout!',
          })
        else await expect(result).rejects.toBe(cause)
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce())
        expect(mockSocket.close).toHaveBeenCalled()
        expect(mailer.isActive()).toBe(false)
        expect(writtenLines()).toContain('partial body\r\n')
        expect(writtenLines()).not.toContain('.\r\n')
        expect(writtenLines()).not.toContain('RSET\r\n')
        await mailer.close()
        expect(writtenLines()).not.toContain('QUIT\r\n')
      },
    )

    it.each(['pending write', 'pending source', 'synchronous abort'] as const)(
      'does not hang or reset DATA when aborted during %s',
      async mode => {
        greet()
        acceptData()
        vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(
          undefined,
        )
        const controller = new AbortController()
        let release!: () => void
        const blocked = new Promise<void>(resolve => {
          release = resolve
        })
        const cleanup = vi.fn()
        vi.spyOn(Email.prototype, 'streamSmtpDataChunks').mockImplementation(
          async function* () {
            try {
              yield new TextEncoder().encode('partial body\r\n')
              if (mode === 'pending source') {
                queueMicrotask(() => controller.abort())
                await blocked
              } else if (mode === 'synchronous abort') {
                controller.abort()
                throw new Error('source rejected after abort')
              }
              yield new TextEncoder().encode('.\r\n')
              return { size: 100 }
            } finally {
              cleanup()
            }
          },
        )
        if (mode === 'pending write') {
          mockWriter.write.mockImplementation((chunk: Uint8Array) => {
            if (decodeWrite(chunk) !== 'partial body\r\n')
              return Promise.resolve()
            queueMicrotask(() => controller.abort())
            return blocked
          })
        }
        const mailer = await EdgeMailer.connect(config)
        try {
          await expect(
            mailer.send(message, { signal: controller.signal }),
          ).rejects.toMatchObject({ reason: 'aborted' })
          expect(mockSocket.close).toHaveBeenCalled()
          expect(mailer.isActive()).toBe(false)
          expect(writtenLines()).not.toContain('.\r\n')
          expect(writtenLines()).not.toContain('RSET\r\n')
        } finally {
          release()
          await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce())
          await mailer.close()
        }
      },
    )

    it('applies write timeouts to signed DKIM DATA too', async () => {
      greet()
      acceptData()
      vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(128)
      mockWriter.write.mockImplementation((chunk: Uint8Array) =>
        decodeWrite(chunk).startsWith('DKIM-Signature:')
          ? new Promise(() => {})
          : Promise.resolve(),
      )
      const mailer = await EdgeMailer.connect({
        ...config,
        dkim: {
          domainName: 'example.com',
          keySelector: 'test',
          privateKey: await generateDkimPrivateKey(),
        },
      })
      await expect(mailer.send(message)).rejects.toMatchObject({
        stage: 'body',
        message: 'Socket write timeout!',
      })
      expect(mockSocket.close).toHaveBeenCalled()
      expect(mailer.isActive()).toBe(false)
      expect(writtenLines()).not.toContain('RSET\r\n')
      await mailer.close()
    })

    it('times out stalled SMTP command writes without attempting RSET', async () => {
      greet()
      acceptData()
      vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(128)
      mockWriter.write.mockImplementation((chunk: Uint8Array) =>
        decodeWrite(chunk).startsWith('MAIL FROM')
          ? new Promise(() => {})
          : Promise.resolve(),
      )
      const mailer = await EdgeMailer.connect(config)
      await expect(mailer.send(message)).rejects.toMatchObject({
        message: 'Socket write timeout!',
      })
      expect(mockSocket.close).toHaveBeenCalled()
      expect(writtenLines()).not.toContain('RSET\r\n')
      await mailer.close()
    })

    it('rejects local DKIM with stream attachments before MAIL FROM', async () => {
      greet()
      mockReader.read
        .mockResolvedValueOnce(reply('250 reset'))
        .mockResolvedValueOnce(reply('221 bye'))
      const mailer = await EdgeMailer.connect({
        ...config,
        dkim: {
          domainName: 'example.com',
          keySelector: 'test',
          privateKey: await generateDkimPrivateKey(),
        },
      })
      await expect(
        mailer.send({
          ...message,
          attachments: [
            {
              filename: 'stream.bin',
              content: new ReadableStream<Uint8Array>(),
            },
          ],
        }),
      ).rejects.toMatchObject({
        stage: 'mail',
        reason: 'data_rejected',
        nextAction: 'check_message',
        message: expect.stringContaining(
          'Local DKIM signing does not support ReadableStream',
        ),
      })
      expect(writtenLines().some(line => line.startsWith('MAIL FROM'))).toBe(
        false,
      )
      expect(mailer.isActive()).toBe(true)
      await mailer.close()
    })

    it('checks the signed DKIM size before MAIL FROM', async () => {
      greet()
      mockReader.read
        .mockResolvedValueOnce(reply('250 reset'))
        .mockResolvedValueOnce(reply('221 bye'))
      vi.spyOn(Email.prototype, 'estimateMessageSize').mockReturnValue(1)
      const mailer = await EdgeMailer.connect({
        ...config,
        limits: { maxMessageBytes: 300 },
        dkim: {
          domainName: 'example.com',
          keySelector: 'test',
          privateKey: await generateDkimPrivateKey(),
        },
      })
      await expect(mailer.send(message)).rejects.toMatchObject({
        stage: 'mail',
        nextAction: 'reduce_message_size',
      })
      expect(writtenLines().some(line => line.startsWith('MAIL FROM'))).toBe(
        false,
      )
      await mailer.close()
    })

    it('aborts SMTP socket promptly when a stream overflows and source cancel() never settles', async () => {
      greet()
      mockReader.read
        .mockResolvedValueOnce(reply('250 sender'))
        .mockResolvedValueOnce(reply('250 recipient'))
        .mockResolvedValueOnce(reply('354 data'))
      const cancel = vi.fn(() => new Promise<void>(() => {}))
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2]))
        },
        cancel,
      })
      const mailer = await EdgeMailer.connect({
        ...config,
        limits: {
          maxAttachmentBytes: 1,
          maxTotalAttachmentBytes: 1,
          maxMessageBytes: 10_000,
        },
      })
      await expect(
        mailer.send({
          ...message,
          attachments: [{ filename: 'stuck.bin', content: input }],
        }),
      ).rejects.toMatchObject({
        stage: 'body',
        reason: 'data_rejected',
        nextAction: 'reduce_message_size',
      })
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(mockSocket.close).toHaveBeenCalled()
      expect(mailer.isActive()).toBe(false)
      expect(writtenLines().join('')).not.toContain('\r\n.\r\n')
      expect(writtenLines()).not.toContain('RSET\r\n')
    })

    it('times out a stalled attachment read without terminating or resetting DATA', async () => {
      greet()
      acceptData()
      const pull = vi.fn(() => new Promise<void>(() => {}))
      const cancel = vi.fn()
      const input = new ReadableStream<Uint8Array>({ pull, cancel })
      const mailer = await EdgeMailer.connect(config)
      const started = Date.now()
      const result = mailer.send({
        ...message,
        attachments: [{ filename: 'stalled.bin', content: input }],
      })
      await expect(result).rejects.toBeInstanceOf(SMTPError)
      await expect(result).rejects.toMatchObject({
        stage: 'body',
        command: '<message body>',
        message: 'Attachment stream read timeout!',
      })
      expect(Date.now() - started).toBeLessThan(1000)
      expect(pull).toHaveBeenCalledOnce()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(mockSocket.close).toHaveBeenCalled()
      expect(mailer.isActive()).toBe(false)
      expect(writtenLines().join('')).not.toContain('\r\n.\r\n')
      expect(writtenLines()).not.toContain('RSET\r\n')
      await mailer.close()
      expect(writtenLines()).not.toContain('QUIT\r\n')
    }, 1500)

    it.each(['timeout', 'abort'] as const)(
      'observes a late attachment read rejection after %s',
      async mode => {
        greet()
        acceptData()
        let rejectPull!: (error: Error) => void
        let startedPull!: () => void
        const pulling = new Promise<void>(resolve => {
          startedPull = resolve
        })
        const input = new ReadableStream<Uint8Array>(
          {
            pull() {
              startedPull()
              return new Promise<void>((_, reject) => {
                rejectPull = reject
              })
            },
          },
          { highWaterMark: 0 },
        )
        const controller = new AbortController()
        const mailer = await EdgeMailer.connect(config)
        const result = mailer.send(
          {
            ...message,
            attachments: [{ filename: 'late.bin', content: input }],
          },
          { signal: controller.signal },
        )
        const rejected = expect(result).rejects.toMatchObject(
          mode === 'timeout'
            ? { stage: 'body', message: 'Attachment stream read timeout!' }
            : { reason: 'aborted' },
        )
        await pulling
        if (mode === 'abort') controller.abort()
        await rejected
        rejectPull(new Error('late source failure'))
        await vi.waitFor(() => expect(input.locked).toBe(false))
        expect(mockSocket.close).toHaveBeenCalled()
        expect(mailer.isActive()).toBe(false)
        expect(writtenLines().join('')).not.toContain('\r\n.\r\n')
        expect(writtenLines()).not.toContain('RSET\r\n')
        await mailer.close()
      },
    )

    it('closes socket promptly on write timeout even when generator cleanup never settles', async () => {
      greet()
      mockReader.read
        .mockResolvedValueOnce(reply('250 sender'))
        .mockResolvedValueOnce(reply('250 recipient'))
        .mockResolvedValueOnce(reply('354 data'))
      const cancel = vi.fn(() => new Promise<void>(() => {}))
      const input = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(64).fill(0x41))
        },
        cancel,
      })
      const mailer = await EdgeMailer.connect({
        ...config,
        socketTimeoutMs: 25,
        responseTimeoutMs: 25,
      })
      mockWriter.write.mockImplementation((chunk: Uint8Array) => {
        const text = decodeWrite(chunk)
        if (
          text.startsWith('MAIL') ||
          text.startsWith('RCPT') ||
          text === 'DATA\r\n'
        ) {
          return Promise.resolve()
        }
        return new Promise(() => {})
      })
      await expect(
        mailer.send({
          ...message,
          attachments: [{ filename: 'stall.bin', content: input }],
        }),
      ).rejects.toMatchObject({
        stage: 'body',
        message: 'Socket write timeout!',
      })
      expect(mockSocket.close).toHaveBeenCalled()
      expect(mailer.isActive()).toBe(false)
      expect(writtenLines()).not.toContain('RSET\r\n')
    })
  })

  describe('hardening regressions', () => {
    const config = {
      host: 'smtp.example.com',
      port: 587,
      tlsPolicy: 'opportunistic' as const,
      logLevel: LogLevel.NONE,
      responseTimeoutMs: 50,
      socketTimeoutMs: 50,
    }
    const reply = (value: string) => ({
      value: new TextEncoder().encode(value + '\r\n'),
    })
    const message = {
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'test',
      text: 'test',
    }
    const greet = (capabilities = '250 HELP') => {
      mockReader.read
        .mockResolvedValueOnce(reply('220 ready'))
        .mockResolvedValueOnce(reply(capabilities))
    }

    it.each(['plain', 'login'] as const)(
      'encodes UTF-8 %s credentials and honors caller order',
      async method => {
        greet(
          '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN',
        )
        if (method === 'login') {
          mockReader.read
            .mockResolvedValueOnce(reply('334 username'))
            .mockResolvedValueOnce(reply('334 password'))
        }
        mockReader.read
          .mockResolvedValueOnce(reply('235 authenticated'))
          .mockResolvedValueOnce(reply('221 bye'))
        const username = '用户ä€😀'
        const password = '密碼ä€😀'
        const mailer = await EdgeMailer.connect({
          ...config,
          credentials: { username, password },
          authType:
            method === 'login' ? ['login', 'plain'] : ['plain', 'login'],
        })
        expect(mailer.capabilityProbe().auth.mechanisms).toEqual([
          'plain',
          'login',
        ])
        expect(mailer.capabilityProbe().capabilities).toEqual([
          'AUTH PLAIN LOGIN',
        ])
        if (method === 'plain') {
          expect(writtenLines()).toContain(
            `AUTH PLAIN ${base64(`\u0000${username}\u0000${password}`)}\r\n`,
          )
        } else {
          expect(writtenLines()).toContain('AUTH LOGIN\r\n')
          expect(writtenLines()).toContain(base64(username) + '\r\n')
          expect(writtenLines()).toContain(base64(password) + '\r\n')
          expect(
            writtenLines().some(line => line.startsWith('AUTH PLAIN')),
          ).toBe(false)
        }
        await mailer.close()
        await mailer.close()
        expect(writtenLines().filter(line => line === 'QUIT\r\n')).toHaveLength(
          1,
        )
      },
    )

    it.each(['timeout', 'abort'] as const)(
      'bounds STARTTLS upgrade by %s and closes late upgraded sockets',
      async mode => {
        const controller = new AbortController()
        greet('250-smtp.example.com\r\n250 STARTTLS')
        mockReader.read.mockResolvedValueOnce(reply('220 upgrade'))
        let resolveLateUpgrade!: (socket: typeof mockSocket) => void
        const lateUpgradedSocket = {
          readable: { getReader: () => mockReader },
          writable: { getWriter: () => mockWriter },
          close: vi.fn(),
        }
        mockSocket.startTls.mockImplementation(() => {
          if (mode === 'abort')
            queueMicrotask(() => controller.abort('stop TLS'))
          return new Promise(resolve => {
            resolveLateUpgrade = resolve
          })
        })
        await expect(
          EdgeMailer.connect({ ...config, signal: controller.signal }),
        ).rejects.toMatchObject({
          stage: 'starttls',
          ...(mode === 'timeout'
            ? {
                message: 'Timeout while upgrading STARTTLS',
                command: 'STARTTLS',
              }
            : { reason: 'aborted', cause: 'stop TLS' }),
        })
        expect(mockSocket.close).toHaveBeenCalled()
        expect(writtenLines()).not.toContain('QUIT\r\n')

        resolveLateUpgrade(lateUpgradedSocket)
        await Promise.resolve()
        await Promise.resolve()
        expect(lateUpgradedSocket.close).toHaveBeenCalledTimes(1)
      },
    )

    it.each(['timeout', 'abort'] as const)(
      'bounds asynchronous XOAUTH2 token resolution by %s',
      async mode => {
        const controller = new AbortController()
        greet('250 AUTH XOAUTH2')
        const accessToken = vi.fn(() => {
          if (mode === 'abort')
            queueMicrotask(() => controller.abort('stop token'))
          return new Promise<string>(() => {})
        })
        await expect(
          EdgeMailer.connect({
            ...config,
            signal: controller.signal,
            credentials: { username: 'test', accessToken },
          }),
        ).rejects.toMatchObject({
          stage: 'auth',
          ...(mode === 'timeout'
            ? {
                message: 'Timeout while resolving XOAUTH2 access token',
                command: 'AUTH XOAUTH2',
              }
            : { reason: 'aborted', cause: 'stop token' }),
        })
        expect(accessToken).toHaveBeenCalledOnce()
        expect(mockSocket.close).toHaveBeenCalled()
        expect(writtenLines()).not.toContain('QUIT\r\n')
      },
    )

    it('deduplicates probe AUTH capabilities and sends QUIT on success', async () => {
      greet(
        '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN',
      )
      mockReader.read.mockResolvedValueOnce(reply('221 bye'))
      const probe = await EdgeMailer.probe(config)
      expect(probe.auth.mechanisms).toEqual(['plain', 'login'])
      expect(probe.capabilities).toEqual(['AUTH PLAIN LOGIN'])
      expect(writtenLines()).toContain('QUIT\r\n')
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('aborts a failed probe without QUIT', async () => {
      mockReader.read.mockResolvedValueOnce(reply('554 unavailable'))
      await expect(EdgeMailer.probe(config)).rejects.toMatchObject({
        stage: 'greet',
      })
      expect(mockSocket.close).toHaveBeenCalled()
      expect(writtenLines()).not.toContain('QUIT\r\n')
    })

    it.each(['timeout', 'abort'] as const)(
      'skips QUIT when closing after send %s',
      async mode => {
        greet()
        const mailer = await EdgeMailer.connect(config)
        const controller = new AbortController()
        mockReader.read.mockImplementation(() => {
          if (mode === 'abort') queueMicrotask(() => controller.abort())
          return new Promise(() => {})
        })
        await expect(
          mailer.send(message, { signal: controller.signal }),
        ).rejects.toBeInstanceOf(SMTPError)
        await mailer.close()
        expect(mockSocket.close).toHaveBeenCalled()
        expect(writtenLines()).not.toContain('QUIT\r\n')
      },
    )

    it('does not swallow a last-message abort with continueOnError', async () => {
      greet()
      const controller = new AbortController()
      const mailer = await EdgeMailer.connect(config)
      vi.spyOn(mailer, 'send').mockImplementation(async () => {
        controller.abort()
        throw new Error('cancelled last message')
      })
      await expect(
        mailer.sendMany([message], {
          signal: controller.signal,
          continueOnError: true,
        }),
      ).rejects.toThrow('cancelled last message')
      await mailer.close(new Error('test cleanup'))
    })

    it.each([false, 'auto'] as const)(
      'rejects an empty envelope before MAIL with pipelining %s',
      async pipelining => {
        greet('250 PIPELINING')
        const mailer = await EdgeMailer.connect({ ...config, pipelining })
        mockReader.read
          .mockResolvedValueOnce(reply('250 reset'))
          .mockResolvedValueOnce(reply('221 bye'))
        await expect(
          mailer.send({ ...message, envelope: { to: [] } }),
        ).rejects.toMatchObject({
          stage: 'rcpt',
          reason: 'recipient_rejected',
          retryHint: 'do_not_retry',
          nextAction: 'check_recipient',
        })
        expect(writtenLines().some(line => line.startsWith('MAIL FROM'))).toBe(
          false,
        )
        await mailer.close()
      },
    )
  })

  describe('connection', () => {
    it('should connect to SMTP server successfully', async () => {
      // Mock successful connection sequence
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain', 'login'],
      })

      expect(connect).toHaveBeenCalledWith(
        {
          hostname: 'smtp.example.com',
          port: 587,
        },
        expect.any(Object),
      )
      expect(mailer).toBeInstanceOf(EdgeMailer)
    })

    it('should connect to SMTP server successfully with STARTTLS', async () => {
      // Mock successful connection sequence with STARTTLS
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-STARTTLS\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 Ready to start TLS\r\n'),
        })
        // After STARTTLS, server expects another EHLO
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain', 'login'],
      })

      expect(connect).toHaveBeenCalledWith(
        {
          hostname: 'smtp.example.com',
          port: 587,
        },
        {
          secureTransport: 'starttls',
          allowHalfOpen: false,
        },
      )
      expect(mailer).toBeInstanceOf(EdgeMailer)
    })

    it('should use fresh reader and writer after STARTTLS', async () => {
      const tlsReader = {
        read: vi.fn(),
        releaseLock: vi.fn(),
      }
      const tlsWriter = {
        write: vi.fn(),
        releaseLock: vi.fn(),
      }
      mockSocket.startTls.mockReturnValue({
        readable: { getReader: () => tlsReader },
        writable: { getWriter: () => tlsWriter },
        close: vi.fn(),
      })

      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-STARTTLS\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 Ready to start TLS\r\n'),
        })
      tlsReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      expect(
        mockWriter.write.mock.calls.map(([arg]: any[]) => decodeWrite(arg)),
      ).toEqual(['EHLO 127.0.0.1\r\n', 'STARTTLS\r\n'])
      expect(
        tlsWriter.write.mock.calls.map(([arg]: any[]) => decodeWrite(arg)),
      ).toEqual(['EHLO 127.0.0.1\r\n', expect.stringContaining('AUTH PLAIN')])
    })

    it('should connect to SMTP server successfully without STARTTLS when secure', async () => {
      // Mock successful connection sequence without STARTTLS
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain', 'login'],
      })

      expect(connect).toHaveBeenCalledWith(
        {
          hostname: 'smtp.example.com',
          port: 465,
        },
        {
          secureTransport: 'on',
          allowHalfOpen: false,
        },
      )
      expect(mailer).toBeInstanceOf(EdgeMailer)
    })

    it('should throw error on connection timeout', async () => {
      mockSocket.opened = new Promise(() => {}) // Never resolves

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          socketTimeoutMs: 100,
        }),
      ).rejects.toThrow('Socket timeout!')
    })

    it('should honor responseTimeoutMs for SMTP responses', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockImplementation(() => new Promise(() => {}))

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          responseTimeoutMs: 10,
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'ehlo',
        transient: false,
      })
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('should reject when the SMTP server closes the stream', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          done: true,
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'ehlo',
      })
    })

    it('rejects immediately when the connection signal is already aborted', async () => {
      const controller = new AbortController()
      controller.abort('cancelled by caller')

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'connect',
        reason: 'aborted',
        retryHint: 'do_not_retry',
        nextAction: 'none',
      })
      expect(connect).not.toHaveBeenCalled()
    })
  })

  describe('server capabilities', () => {
    it('probes capabilities without authenticating or sending mail', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN XOAUTH2\r\n250-SIZE 12345\r\n250-DSN\r\n250 PIPELINING\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const capabilities = await EdgeMailer.probe({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        startTls: false,
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
      })

      expect(capabilities).toMatchObject({
        host: 'smtp.example.com',
        port: 587,
        runtime: 'EdgeMailer',
        tlsMode: 'none',
        auth: {
          advertised: true,
          mechanisms: ['plain', 'xoauth2'],
        },
        extensions: {
          dsn: true,
          pipelining: true,
          size: true,
          maxMessageSize: 12345,
        },
      })
      expect(writtenLines()).toEqual(['EHLO 127.0.0.1\r\n', 'QUIT\r\n'])
    })

    it('should parse server capabilities correctly', async () => {
      // Mock server response with various capabilities
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-STARTTLS\r\n250-AUTH PLAIN LOGIN CRAM-MD5\r\n250 HELP\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 Ready to start TLS\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 HELP\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      expect(mailer).toBeInstanceOf(EdgeMailer)
      // Verify that STARTTLS was initiated due to server capability
      expect(mockSocket.startTls).toHaveBeenCalled()
    })

    it('should handle server without STARTTLS capability', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 HELP\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      expect(mailer).toBeInstanceOf(EdgeMailer)
      // Verify that STARTTLS was not attempted
      expect(mockSocket.startTls).not.toHaveBeenCalled()
    })

    it('fails when STARTTLS is required but not advertised', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 HELP\r\n',
          ),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'require-starttls',
          credentials: {
            username: 'test@example.com',
            password: 'password',
          },
          authType: ['plain'],
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'starttls',
        reason: 'tls_failed',
        nextAction: 'check_starttls',
      })
      expect(mockSocket.startTls).not.toHaveBeenCalled()
    })
  })

  describe('authentication', () => {
    it('should authenticate with PLAIN auth', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      expect(writtenLines()).toEqual([
        'EHLO 127.0.0.1\r\n',
        `AUTH PLAIN ${base64('\u0000test@example.com\u0000password')}\r\n`,
      ])
    })

    it('should authenticate with LOGIN auth', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH LOGIN\r\n250 AUTH=LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 VXNlcm5hbWU6\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 UGFzc3dvcmQ6\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['login'],
      })

      expect(writtenLines()).toEqual([
        'EHLO 127.0.0.1\r\n',
        'AUTH LOGIN\r\n',
        `${base64('test@example.com')}\r\n`,
        `${base64('password')}\r\n`,
      ])
    })

    it('should authenticate with CRAM-MD5 auth', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH CRAM-MD5\r\n250 AUTH=CRAM-MD5\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            `334 ${base64('<12345.67890@smtp.example.com>')}\r\n`,
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['cram-md5'],
      })

      expect(writtenLines()).toEqual([
        'EHLO 127.0.0.1\r\n',
        'AUTH CRAM-MD5\r\n',
        'dGVzdEBleGFtcGxlLmNvbSAxZTRhYTU3MzRhYzQyZGU0YTRlNmExMjkwMzQ4YTQxMg==\r\n',
      ])
    })

    it('should default to any supported auth type when credentials are present', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH LOGIN\r\n250 AUTH=LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 VXNlcm5hbWU6\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 UGFzc3dvcmQ6\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
      })

      expect(writtenLines()).toContain('AUTH LOGIN\r\n')
    })

    it('should default to XOAUTH2 when access token credentials are present', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH XOAUTH2 PLAIN\r\n250 AUTH=XOAUTH2 PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 2.7.0 Accepted\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          accessToken: 'ya29.access-token',
        },
      })

      expect(writtenLines()).toEqual([
        'EHLO 127.0.0.1\r\n',
        `AUTH XOAUTH2 ${base64('user=test@example.com\u0001auth=Bearer ya29.access-token\u0001\u0001')}\r\n`,
      ])
    })

    it('should resolve XOAUTH2 access tokens from a provider callback', async () => {
      const tokenProvider = vi.fn().mockResolvedValue('ya29.async-token')
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH XOAUTH2\r\n250 AUTH=XOAUTH2\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 2.7.0 Accepted\r\n'),
        })

      await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          accessToken: tokenProvider,
        },
      })

      expect(tokenProvider).toHaveBeenCalledOnce()
      expect(writtenLines()).toContain(
        `AUTH XOAUTH2 ${base64('user=test@example.com\u0001auth=Bearer ya29.async-token\u0001\u0001')}\r\n`,
      )
    })

    it('should fail XOAUTH2 auth with refresh-token guidance when the token is missing', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH XOAUTH2\r\n250 AUTH=XOAUTH2\r\n',
          ),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            accessToken: () => ' ',
          },
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'auth',
        command: 'AUTH XOAUTH2',
        reason: 'auth_failed',
        retryHint: 'do_not_retry',
        nextAction: 'refresh_token',
      })
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('should send an empty response before surfacing XOAUTH2 challenge failures', async () => {
      const challenge = base64(
        '{"status":"401","schemes":"bearer","scope":"https://mail.google.com/"}',
      )
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH XOAUTH2\r\n250 AUTH=XOAUTH2\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(`334 ${challenge}\r\n`),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '535 5.7.1 Username and Password not accepted\r\n',
          ),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            accessToken: 'expired-token',
          },
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'auth',
        command: 'AUTH XOAUTH2',
        responseCode: 535,
        nextAction: 'refresh_token',
      })
      expect(writtenLines()).toEqual([
        'EHLO 127.0.0.1\r\n',
        `AUTH XOAUTH2 ${base64('user=test@example.com\u0001auth=Bearer expired-token\u0001\u0001')}\r\n`,
        '\r\n',
      ])
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('should throw structured error on PLAIN auth failure', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('535 Authentication failed\r\n'),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            password: 'wrong',
          },
          authType: ['plain'],
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'auth',
        command: 'AUTH PLAIN',
        responseCode: 535,
        transient: false,
      })
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('should throw structured error on LOGIN auth failure', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH LOGIN\r\n250 AUTH=LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 VXNlcm5hbWU6\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 UGFzc3dvcmQ6\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('535 Authentication failed\r\n'),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            password: 'wrong',
          },
          authType: ['login'],
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'auth',
        command: 'AUTH LOGIN password',
        responseCode: 535,
        transient: false,
      })
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('should throw structured error on CRAM-MD5 auth failure', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH CRAM-MD5\r\n250 AUTH=CRAM-MD5\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            `334 ${base64('<12345.67890@smtp.example.com>')}\r\n`,
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('535 Authentication failed\r\n'),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            password: 'wrong',
          },
          authType: ['cram-md5'],
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'auth',
        command: 'AUTH CRAM-MD5',
        responseCode: 535,
        transient: false,
      })
      expect(mockSocket.close).toHaveBeenCalled()
    })

    it('should reject invalid CRAM-MD5 challenge encoding', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH CRAM-MD5\r\n250 AUTH=CRAM-MD5\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('334 not base64\r\n'),
        })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            password: 'password',
          },
          authType: ['cram-md5'],
        }),
      ).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'auth',
        command: 'AUTH CRAM-MD5',
      })
      expect(mockSocket.close).toHaveBeenCalled()
    })
  })

  describe('dsn', () => {
    it('should not send DSN if not supported', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        dsn: {
          RET: {
            HEADERS: true,
            FULL: false,
          },
          NOTIFY: {
            DELAY: true,
            FAILURE: true,
            SUCCESS: false,
          },
        },
      })

      await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Email with DSN',
        text: 'Hello World',
        dsnOverride: {
          envelopeId: '1234567890',
          RET: {
            HEADERS: false,
            FULL: true,
          },
          NOTIFY: {
            DELAY: false,
            FAILURE: false,
            SUCCESS: true,
          },
        },
      })

      const normalize = (str: string) => str.replace(/\s+/g, ' ').trim()
      const calls = mockWriter.write.mock.calls.map(([arg]: any[]) =>
        normalize(Buffer.from(arg).toString()),
      )

      expect(
        calls.some((call: string) =>
          call.includes(normalize('MAIL FROM: <sender@example.com>')),
        ),
      ).toBe(true)
      expect(
        calls.some((call: string) =>
          call.includes(normalize('RCPT TO: <recipient@example.com>')),
        ),
      ).toBe(true)
    })

    it('dsnOverride should override dsn', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250-AUTH=PLAIN LOGIN\r\n250 DSN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        dsn: {
          RET: {
            HEADERS: true,
            FULL: false,
          },
          NOTIFY: {
            DELAY: true,
            FAILURE: true,
            SUCCESS: false,
          },
        },
      })

      await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Email with DSN',
        text: 'Hello World',
        dsnOverride: {
          envelopeId: '1234567890',
          RET: {
            HEADERS: false,
            FULL: true,
          },
          NOTIFY: {
            DELAY: false,
            FAILURE: false,
            SUCCESS: true,
          },
        },
      })

      const normalize = (str: string) => str.replace(/\s+/g, ' ').trim()
      const calls = mockWriter.write.mock.calls.map(([arg]: any[]) =>
        normalize(Buffer.from(arg).toString()),
      )

      expect(
        calls.some((call: string) =>
          call.includes(
            normalize(
              'MAIL FROM: <sender@example.com> RET=FULL ENVID=1234567890',
            ),
          ),
        ),
      ).toBe(true)
      expect(
        calls.some((call: string) =>
          call.includes(
            normalize('RCPT TO: <recipient@example.com> NOTIFY=SUCCESS'),
          ),
        ),
      ).toBe(true)
    })

    it('should send email with DSN request', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250-AUTH=PLAIN LOGIN\r\n250 DSN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        dsn: {
          RET: {
            HEADERS: true,
            FULL: false,
          },
          NOTIFY: {
            DELAY: true,
            FAILURE: true,
            SUCCESS: true,
          },
        },
      })

      await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Email with DSN',
        text: 'This is a DSN test email',
        dsnOverride: {
          envelopeId: '1234567890',
        },
      })

      const normalize = (str: string) => str.replace(/\s+/g, ' ').trim()
      const calls = mockWriter.write.mock.calls.map(([arg]: any[]) =>
        normalize(Buffer.from(arg).toString()),
      )

      expect(
        calls.some((call: string) =>
          call.includes(
            normalize(
              'RCPT TO: <recipient@example.com> NOTIFY=SUCCESS,FAILURE,DELAY',
            ),
          ),
        ),
      ).toBe(true)
      expect(
        calls.some((call: string) =>
          call.includes(
            normalize(
              'MAIL FROM: <sender@example.com> RET=HDRS ENVID=1234567890',
            ),
          ),
        ),
      ).toBe(true)
    })
  })

  describe('email sending', () => {
    it('should send email successfully', async () => {
      // Mock successful connection, auth and send sequence
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      const receipt = await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Email',
        text: 'Hello World',
        messageId: '<typed-message@example.com>',
        inReplyTo: '<parent-message@example.com>',
        references: [
          '<root-message@example.com>',
          '<parent-message@example.com>',
        ],
      })

      expect(receipt).toMatchObject({
        messageId: '<typed-message@example.com>',
        inReplyTo: '<parent-message@example.com>',
        references: '<root-message@example.com> <parent-message@example.com>',
        envelope: {
          from: 'sender@example.com',
          to: ['recipient@example.com'],
        },
        accepted: ['recipient@example.com'],
        rejected: [],
        responseCode: 250,
      })
      expect(receipt.toJSON()).toMatchObject({
        messageId: '<typed-message@example.com>',
        inReplyTo: '<parent-message@example.com>',
        references: '<root-message@example.com> <parent-message@example.com>',
      })
      expect(receipt.response).toContain('Message accepted')

      // Verify email commands were sent
      expect(mockWriter.write).toHaveBeenCalledWith(expect.any(Uint8Array)) // MAIL FROM
      expect(mockWriter.write).toHaveBeenCalledWith(expect.any(Uint8Array)) // RCPT TO
      expect(mockWriter.write).toHaveBeenCalledWith(expect.any(Uint8Array)) // DATA
      expect(mockWriter.write).toHaveBeenCalledWith(expect.any(Uint8Array)) // Email content
    })

    it('should DKIM sign messages before SMTP DATA', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        dkim: {
          domainName: 'example.com',
          keySelector: 'test',
          privateKey: await generateDkimPrivateKey(),
        },
      })

      await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Signed Email',
        text: 'Hello World',
      })

      const dataWrite = writtenLines().find(line =>
        line.startsWith('DKIM-Signature:'),
      )
      expect(dataWrite).toContain('d=example.com')
      expect(dataWrite).toContain('s=test')
      expect(dataWrite).toContain('bh=')
      expect(dataWrite).toContain('b=')
      expect(dataWrite).toContain('\r\nMIME-Version: 1.0')
    })

    it('should handle recipient rejection', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('550 Recipient rejected\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Reset OK\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      const sendPromise = mailer.send({
        from: 'sender@example.com',
        to: 'invalid@example.com',
        subject: 'Test Email',
        text: 'Hello World',
      })

      await expect(sendPromise).rejects.toMatchObject({
        name: 'SMTPError',
        stage: 'rcpt',
        responseCode: 550,
        transient: false,
      })
    })
  })

  describe('batch sending', () => {
    it('should rotate pooled SMTP connections after max messages', async () => {
      const makeSocket = () => {
        const reader = {
          read: vi
            .fn()
            .mockResolvedValueOnce({
              value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode(
                '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
              ),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode(
                '235 Authentication successful\r\n',
              ),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode('250 Sender OK\r\n'),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode('250 Recipient OK\r\n'),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode('354 Start mail input\r\n'),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode('250 Message accepted\r\n'),
            })
            .mockResolvedValueOnce({
              value: new TextEncoder().encode('221 Bye\r\n'),
            }),
          releaseLock: vi.fn(),
        }
        const writer = {
          write: vi.fn(),
          releaseLock: vi.fn(),
        }
        return {
          reader,
          writer,
          socket: {
            readable: { getReader: () => reader },
            writable: { getWriter: () => writer },
            opened: Promise.resolve(),
            close: vi.fn(),
          },
        }
      }
      const first = makeSocket()
      const second = makeSocket()
      ;(connect as any)
        .mockReset()
        .mockReturnValueOnce(first.socket)
        .mockReturnValueOnce(second.socket)

      const pool = EdgeMailer.createPool({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        pool: {
          maxConnections: 1,
          maxMessagesPerConnection: 1,
          idleTimeoutMs: 0,
        },
      })

      await pool.send({
        from: 'sender@example.com',
        to: 'recipient1@example.com',
        subject: 'One',
        text: 'Hello one',
      })
      await pool.send({
        from: 'sender@example.com',
        to: 'recipient2@example.com',
        subject: 'Two',
        text: 'Hello two',
      })
      await pool.close()

      expect(connect).toHaveBeenCalledTimes(2)
      expect(
        first.writer.write.mock.calls.map(([arg]: any[]) => decodeWrite(arg)),
      ).toContain('QUIT\r\n')
      expect(
        second.writer.write.mock.calls.map(([arg]: any[]) => decodeWrite(arg)),
      ).toContain('QUIT\r\n')
    })

    it('should reuse one SMTP connection for a successful batch', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const results = await EdgeMailer.sendBatch(
        {
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            password: 'password',
          },
          authType: ['plain'],
        },
        [
          {
            from: 'sender@example.com',
            to: 'recipient1@example.com',
            subject: 'One',
            text: 'Hello one',
          },
          {
            from: 'sender@example.com',
            to: 'recipient2@example.com',
            subject: 'Two',
            text: 'Hello two',
          },
        ],
        { continueOnError: true },
      )

      expect(results.map(result => result.status)).toEqual([
        'fulfilled',
        'fulfilled',
      ])
      expect(connect).toHaveBeenCalledTimes(1)
      expect(
        writtenLines().filter(line => line.startsWith('AUTH PLAIN')),
      ).toHaveLength(1)
      expect(
        writtenLines().filter(line => line.startsWith('MAIL FROM')),
      ).toHaveLength(2)
    })

    it('should return ordered rejected and fulfilled results when continuing after an error', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('550 Recipient rejected\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Reset OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const results = await EdgeMailer.sendBatch(
        {
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          credentials: {
            username: 'test@example.com',
            password: 'password',
          },
          authType: ['plain'],
        },
        [
          {
            from: 'sender@example.com',
            to: 'invalid@example.com',
            subject: 'Rejected',
            text: 'Hello bad',
          },
          {
            from: 'sender@example.com',
            to: 'recipient@example.com',
            subject: 'Accepted',
            text: 'Hello good',
          },
        ],
        { continueOnError: true },
      )

      expect(results[0]).toMatchObject({
        status: 'rejected',
        reason: {
          name: 'SMTPError',
          stage: 'rcpt',
          responseCode: 550,
        },
      })
      expect(results[1]).toMatchObject({ status: 'fulfilled' })
      expect(writtenLines()).toContain('RSET\r\n')
      expect(connect).toHaveBeenCalledTimes(1)
    })
  })

  describe('pipelining', () => {
    it('should pipeline the envelope before DATA and the message body', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-PIPELINING\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Pipelined',
        text: 'Hello World',
      })
      await mailer.close()

      const writes = writtenLines()
      const mailIndex = writes.findIndex(line => line.startsWith('MAIL FROM'))
      const rcptIndex = writes.findIndex(line => line.startsWith('RCPT TO'))
      const dataIndex = writes.findIndex(line => line === 'DATA\r\n')
      const bodyIndex = writes.findIndex(line =>
        line.startsWith('MIME-Version: 1.0'),
      )

      expect(mailIndex).toBeGreaterThan(-1)
      expect(rcptIndex).toBeGreaterThan(mailIndex)
      expect(dataIndex).toBeGreaterThan(rcptIndex)
      expect(bodyIndex).toBeGreaterThan(dataIndex)
    })

    it('should handle pipelined SMTP replies coalesced in one socket read', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-PIPELINING\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250 Sender OK\r\n250 Recipient OK\r\n354 Start mail input\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Pipelined',
        text: 'Hello World',
      })
      await mailer.close()

      expect(
        writtenLines().some(line => line.startsWith('MIME-Version: 1.0')),
      ).toBe(true)
    })
  })

  describe('observation', () => {
    it('classifies generic connector failures by the active stage', async () => {
      const events: MailObservationEvent[] = []
      ;(connect as any).mockImplementationOnce(() => {
        throw new Error('dial refused')
      })

      await expect(
        EdgeMailer.connect({
          host: 'smtp.example.com',
          port: 587,
          tlsPolicy: 'opportunistic',
          logLevel: LogLevel.NONE,
          observation: {
            onEvent: event => events.push(event),
          },
        }),
      ).rejects.toThrow('dial refused')

      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: 'smtp.connect.completed',
        status: 'failed',
        reason: 'connect_failed',
        retryHint: 'retry',
        nextAction: 'retry',
      })
    })

    it('emits ordered SMTP lifecycle events for a STARTTLS send', async () => {
      const events: MailObservationEvent[] = []
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-STARTTLS\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 Ready to start TLS\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        observation: {
          mode: 'transcript',
          onEvent: event => events.push(event),
        },
      })

      const receipt = await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Observed',
        text: 'Hello observation',
      })
      await mailer.close()

      expect(events.map(event => event.type)).toEqual([
        'smtp.connect.completed',
        'smtp.greet.completed',
        'smtp.ehlo.completed',
        'smtp.starttls.completed',
        'smtp.ehlo.completed',
        'smtp.auth.completed',
        'mail.send.started',
        'mail.compose.completed',
        'smtp.envelope.completed',
        'smtp.data.completed',
        'mail.send.completed',
      ])
      expect(new Set(events.map(event => event.sessionId)).size).toBe(1)
      expect(receipt.attemptId).toMatch(/^mail_attempt_/)
      expect(receipt.durationMs).toBeGreaterThanOrEqual(0)
      expect(receipt.toJSON()).toMatchObject({
        attemptId: receipt.attemptId,
        responseCode: 250,
      })
      expect(
        events
          .filter(event => event.type.startsWith('mail.'))
          .map(event => event.attemptId),
      ).toEqual([receipt.attemptId, receipt.attemptId, receipt.attemptId])
      expect(
        events.find(event => event.type === 'smtp.ehlo.completed'),
      ).toMatchObject({
        command: 'EHLO 127.0.0.1',
        capabilities: expect.arrayContaining(['STARTTLS']),
      })
    })

    it('classifies recipient failure events and emits RSET recovery', async () => {
      const events: MailObservationEvent[] = []
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('550 5.1.1 Recipient rejected\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Reset OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        observation: {
          mode: 'transcript',
          onEvent: event => events.push(event),
        },
      })

      await expect(
        mailer.send({
          from: 'sender@example.com',
          to: ['accepted@example.com', 'recipient@example.com'],
          subject: 'Rejected',
          text: 'This should be rejected.',
        }),
      ).rejects.toMatchObject({
        reason: 'recipient_rejected',
        retryHint: 'do_not_retry',
        nextAction: 'check_recipient',
      })
      await mailer.close()

      expect(events.map(event => event.type)).toContain('smtp.rset.completed')
      expect(
        events.find(event => event.type === 'smtp.envelope.completed'),
      ).toMatchObject({
        status: 'failed',
        reason: 'recipient_rejected',
        responseCode: 550,
        acceptedCount: 1,
        rejectedCount: 1,
        command: 'RCPT TO: <***@example.com>',
      })
      expect(events.at(-1)).toMatchObject({
        type: 'mail.send.failed',
        status: 'failed',
        reason: 'recipient_rejected',
      })
    })

    it('does not let observation handler errors fail SMTP work', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Message accepted\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
        logLevel: LogLevel.NONE,
        observation: {
          onEvent() {
            throw new Error('handler failed')
          },
        },
      })

      await expect(
        mailer.send({
          from: 'sender@example.com',
          to: 'recipient@example.com',
          subject: 'Handler failure',
          text: 'Observation handler errors should not matter.',
        }),
      ).resolves.toMatchObject({ responseCode: 250 })
      await mailer.close()
    })

    it('serializes SMTP errors with redacted transcript fields', () => {
      const error = new SMTPError('Invalid recipient@example.com', {
        stage: 'rcpt',
        command: 'RCPT TO: <recipient@example.com>',
        response: '550 5.1.1 recipient@example.com rejected',
      })

      expect(error.toJSON()).toMatchObject({
        name: 'SMTPError',
        stage: 'rcpt',
        command: 'RCPT TO: <***@example.com>',
        response: '550 5.1.1 ***@example.com rejected',
        reason: 'recipient_rejected',
        retryHint: 'do_not_retry',
        nextAction: 'check_recipient',
      })
    })
  })

  describe('shutdown', () => {
    it('should reject a queued send after shutdown', async () => {
      let releaseBodyRead!: (value: { done: boolean }) => void
      let bodyReadStarted!: () => void
      const bodyReadStartedPromise = new Promise<void>(resolve => {
        bodyReadStarted = resolve
      })
      mockSocket.close = vi.fn().mockImplementation(() => {
        releaseBodyRead?.({ done: true })
        return Promise.resolve()
      })

      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN\r\n250 AUTH=PLAIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Sender OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('250 Recipient OK\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('354 Start mail input\r\n'),
        })
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseBodyRead = resolve
              bodyReadStarted()
            }),
        )

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      const first = mailer.send({
        from: 'sender@example.com',
        to: 'recipient1@example.com',
        subject: 'First',
        text: 'Hello one',
      })
      const firstHandled = first.then(
        () => undefined,
        error => error as Error,
      )
      const second = mailer.send({
        from: 'sender@example.com',
        to: 'recipient2@example.com',
        subject: 'Second',
        text: 'Hello two',
      })
      const secondHandled = second.then(
        () => undefined,
        error => error as Error,
      )

      await bodyReadStartedPromise
      await mailer.close(new Error('shutdown'))
      expect(await firstHandled).toBeInstanceOf(Error)
      expect(await secondHandled).toMatchObject({ message: 'shutdown' })
    })
  })

  describe('close', () => {
    it('should close connection properly', async () => {
      mockReader.read
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('220 smtp.example.com ready\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode(
            '250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 AUTH=PLAIN LOGIN\r\n',
          ),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('235 Authentication successful\r\n'),
        })
        .mockResolvedValueOnce({
          value: new TextEncoder().encode('221 Bye\r\n'),
        })

      const mailer = await EdgeMailer.connect({
        host: 'smtp.example.com',
        port: 587,
        tlsPolicy: 'opportunistic',
        credentials: {
          username: 'test@example.com',
          password: 'password',
        },
        authType: ['plain'],
      })

      await mailer.close()

      expect(mockWriter.write).toHaveBeenCalledWith(expect.any(Uint8Array)) // QUIT command
      expect(mockSocket.close).toHaveBeenCalled()
    })
  })
})

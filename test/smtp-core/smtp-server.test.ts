import { once } from 'node:events'
import net, { type AddressInfo } from 'node:net'
import { Readable, Writable } from 'node:stream'
import tls from 'node:tls'
import { SMTPServer, type SMTPServerOptions } from 'smtp-server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SMTPError,
  SmtpMailer,
  type EdgeMailerOptions,
  type SmtpCapabilityProbe,
} from '../../src/smtp/mailer.ts'
import type { EmailOptions } from '../../src/email'
import type { MailObservationEvent } from '../../src/observation'
import type { EdgeSocket, EdgeSocketConnector } from '../../src/runtime/socket'

const USERNAME = 'sender@example.com'
const PASSWORD = 'smtp-password'
const ACCESS_TOKEN = 'ya29.smtp-core-access-token'

type ServerState = {
  auths: { method: string; username?: string; accessToken?: string }[]
  mailFrom: { address: string; args: Record<string, unknown> }[]
  rcptTo: { address: string; args: Record<string, unknown> }[]
  messages: { raw: string; secure: boolean; transmissionType: string }[]
  secureCount: number
}

type TestServer = {
  port: number
  state: ServerState
  close(): Promise<void>
}

const activeServers: TestServer[] = []

function wrapNodeSocket(
  socket: net.Socket | tls.TLSSocket,
  hostname: string,
  opened: Promise<unknown>,
): EdgeSocket {
  return {
    readable: Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(socket) as WritableStream<Uint8Array>,
    opened,
    // Stream reads/writes report transport errors; this promise tracks closure only.
    closed: new Promise<void>(resolve => socket.once('close', () => resolve())),
    close() {
      socket.destroy()
    },
    async startTls() {
      socket.pause()
      const tlsSocket = tls.connect({
        socket,
        servername: tlsServerName(hostname),
        rejectUnauthorized: false,
      })
      return wrapNodeSocket(
        tlsSocket,
        hostname,
        once(tlsSocket, 'secureConnect'),
      )
    },
  }
}

const nodeSocketConnector: EdgeSocketConnector = {
  connect(options) {
    if (options.tls === 'on') {
      const socket = tls.connect({
        host: options.hostname,
        port: options.port,
        servername: tlsServerName(options.hostname),
        rejectUnauthorized: false,
      })
      return wrapNodeSocket(
        socket,
        options.hostname,
        once(socket, 'secureConnect'),
      )
    }

    const socket = net.connect({
      host: options.hostname,
      port: options.port,
      signal: options.signal,
    })
    return wrapNodeSocket(socket, options.hostname, once(socket, 'connect'))
  },
}

function tlsServerName(hostname: string) {
  return net.isIP(hostname) ? 'localhost' : hostname
}

class FunctionalMailer extends SmtpMailer {
  private constructor(options: EdgeMailerOptions) {
    super(options, nodeSocketConnector, 'FunctionalMailer')
  }

  static async connect(options: EdgeMailerOptions): Promise<FunctionalMailer> {
    const mailer = new FunctionalMailer(options)
    try {
      await mailer.initializeSmtpSession()
      return mailer
    } catch (error) {
      await mailer.abortConnection(error)
      throw error
    }
  }

  static async send(
    options: EdgeMailerOptions,
    email: EmailOptions,
  ): Promise<void> {
    const mailer = await FunctionalMailer.connect(options)
    try {
      await mailer.send(email)
    } finally {
      await mailer.close()
    }
  }

  static async sendBatch(
    options: EdgeMailerOptions,
    emails: EmailOptions[],
    batchOptions: { continueOnError?: boolean; signal?: AbortSignal } = {},
  ) {
    const mailer = await FunctionalMailer.connect(options)
    try {
      return await mailer.sendMany(emails, batchOptions)
    } finally {
      await mailer.close()
    }
  }

  static async probe(options: EdgeMailerOptions): Promise<SmtpCapabilityProbe> {
    const mailer = new FunctionalMailer(options)
    try {
      await mailer.initializeSmtpSession({ authenticate: false })
      await mailer.close()
      return mailer.capabilityProbe()
    } catch (error) {
      await mailer.abortConnection(error)
      throw error
    }
  }
}

async function startServer(
  options: SMTPServerOptions = {},
  behavior: {
    rejectRecipient?: string
    rejectRecipientCode?: number
  } = {},
): Promise<TestServer> {
  const state: ServerState = {
    auths: [],
    mailFrom: [],
    rcptTo: [],
    messages: [],
    secureCount: 0,
  }

  const server = new SMTPServer({
    name: 'smtp.test.local',
    banner: 'edge-mailer functional test server',
    size: 1024 * 1024,
    hideDSN: false,
    hideENHANCEDSTATUSCODES: false,
    authMethods: ['PLAIN', 'LOGIN', 'CRAM-MD5'],
    onSecure(_socket, _session, callback) {
      state.secureCount++
      callback()
    },
    onAuth(auth, _session, callback) {
      const authRecord: ServerState['auths'][number] = {
        method: auth.method,
        username: auth.username,
      }
      if ('accessToken' in auth && auth.accessToken) {
        authRecord.accessToken = auth.accessToken
      }
      state.auths.push(authRecord)
      const method = auth.method as string
      const valid =
        auth.username === USERNAME &&
        (method === 'XOAUTH2'
          ? auth.accessToken === ACCESS_TOKEN
          : method === 'CRAM-MD5'
            ? auth.validatePassword(PASSWORD)
            : auth.password === PASSWORD)

      if (valid) {
        callback(null, { user: auth.username })
        return
      }

      const error = new Error('Invalid credentials') as Error & {
        responseCode?: number
      }
      error.responseCode = 535
      callback(error)
    },
    onMailFrom(address, _session, callback) {
      state.mailFrom.push({
        address: address.address,
        args: address.args as Record<string, unknown>,
      })
      callback()
    },
    onRcptTo(address, _session, callback) {
      state.rcptTo.push({
        address: address.address,
        args: address.args as Record<string, unknown>,
      })
      if (address.address === behavior.rejectRecipient) {
        const error = new Error('Recipient rejected') as Error & {
          responseCode?: number
        }
        error.responseCode = behavior.rejectRecipientCode ?? 550
        callback(error)
        return
      }
      callback()
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = []
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)))
      stream.on('error', error => callback(error))
      stream.on('end', () => {
        state.messages.push({
          raw: Buffer.concat(chunks).toString('utf8'),
          secure: session.secure,
          transmissionType: session.transmissionType,
        })
        callback(null, 'queued')
      })
    },
    ...options,
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.server.address() as AddressInfo
  const testServer = {
    port: address.port,
    state,
    close: () =>
      new Promise<void>(resolve => {
        server.close(resolve)
      }),
  }
  activeServers.push(testServer)
  return testServer
}

function baseConfig(port: number): EdgeMailerOptions {
  return {
    host: '127.0.0.1',
    port,
    secure: false,
    startTls: false,
    tlsPolicy: 'opportunistic', // Explicit plaintext local test server.
    credentials: {
      username: USERNAME,
      password: PASSWORD,
    },
    authType: ['plain', 'login', 'cram-md5'],
    socketTimeoutMs: 2_000,
    responseTimeoutMs: 2_000,
  }
}

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map(server => server.close()))
})

describe('SmtpMailer functional SMTP server integration', () => {
  it('rejects custom limits before MAIL FROM and reuses the session for a bounded send', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
    })
    const mailer = await FunctionalMailer.connect({
      ...baseConfig(server.port),
      limits: { maxMessageBytes: 4096, maxAttachmentBytes: 64 },
    })
    const message = {
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Bounded DATA',
      text: 'bounded message\r\n.dot-stuffed line',
    }
    try {
      await expect(
        mailer.send({ ...message, text: 'x'.repeat(8192) }),
      ).rejects.toMatchObject({
        stage: 'mail',
        reason: 'data_rejected',
        nextAction: 'reduce_message_size',
      })
      await expect(
        mailer.send({
          ...message,
          attachments: [
            { filename: 'too-large.bin', content: new Uint8Array(65) },
          ],
        }),
      ).rejects.toMatchObject({
        stage: 'mail',
        nextAction: 'reduce_message_size',
      })
      expect(server.state.mailFrom).toEqual([])
      expect(server.state.messages).toEqual([])
      expect(mailer.isActive()).toBe(true)
      const receipt = await mailer.send({
        ...message,
        attachments: [
          { filename: 'bounded.bin', content: new Uint8Array([1, 2, 3]) },
        ],
      })
      expect(server.state.messages).toHaveLength(1)
      expect(receipt.size).toBe(Buffer.byteLength(server.state.messages[0].raw))
      expect(receipt.size).toBeLessThanOrEqual(4096)
      expect(Number(server.state.mailFrom[0].args.SIZE)).toBe(receipt.size)
    } finally {
      await mailer.close()
    }
  })

  it('sends an unsized stream without SIZE and reports its exact final message size', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
    })
    const mailer = await FunctionalMailer.connect({
      ...baseConfig(server.port),
      limits: { maxMessageBytes: 4096 },
    })
    try {
      const receipt = await mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Unsized DATA',
        text: 'streamed attachment',
        attachments: [
          {
            filename: 'stream.bin',
            content: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2]))
                controller.enqueue(new Uint8Array([3, 4]))
                controller.close()
              },
            }),
          },
        ],
      })
      expect(server.state.mailFrom[0].args.SIZE).toBeUndefined()
      expect(server.state.messages).toHaveLength(1)
      expect(server.state.messages[0].raw).toContain('AQIDBA==')
      expect(receipt.size).toBe(Buffer.byteLength(server.state.messages[0].raw))
    } finally {
      await mailer.close()
    }
  })

  it.each(['plain', 'login'] as const)(
    'authenticates UTF-8 credentials with real %s AUTH',
    async method => {
      const username = '用户ä€😀'
      const password = '密碼ä€😀'
      const auths: string[] = []
      const server = await startServer({
        disabledCommands: ['STARTTLS'],
        allowInsecureAuth: true,
        authMethods: ['PLAIN', 'LOGIN'],
        onAuth(auth, _session, callback) {
          auths.push(auth.method)
          if (auth.username === username && auth.password === password) {
            callback(null, { user: username })
          } else {
            callback(new Error('Invalid UTF-8 credentials'))
          }
        },
      })
      const mailer = await FunctionalMailer.connect({
        ...baseConfig(server.port),
        credentials: { username, password },
        authType: method === 'login' ? ['login', 'plain'] : ['plain', 'login'],
      })
      try {
        expect(auths).toEqual([method.toUpperCase()])
      } finally {
        await mailer.close()
      }
    },
  )

  it('sends through a real SMTP server with SIZE, 8BITMIME, SMTPUTF8, DSN, and PIPELINING', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
      hidePIPELINING: false,
      hide8BITMIME: false,
      hideSMTPUTF8: false,
    })

    await FunctionalMailer.send(baseConfig(server.port), {
      from: { name: 'Functional Sender', email: 'sender@example.com' },
      to: { name: 'Visible Recipient', email: 'visible@example.com' },
      cc: 'copy@example.com',
      bcc: 'hidden@example.com',
      envelope: {
        from: 'bounce@example.com',
        to: ['first@example.com', 'second@example.com'],
        body: '8BITMIME',
        smtpUtf8: true,
      },
      dsnOverride: {
        envelopeId: 'order 123+abc',
        RET: { HEADERS: true },
        NOTIFY: { SUCCESS: true, FAILURE: true },
        ORCPT: 'original@example.com',
      },
      subject: 'SMTP core send',
      text: 'Hello from a real SMTP parser.',
      html: '<p>Hello from a real SMTP parser.</p>',
    })

    expect(server.state.auths).toEqual([
      { method: 'PLAIN', username: USERNAME },
    ])
    expect(server.state.mailFrom).toHaveLength(1)
    expect(server.state.mailFrom[0].address).toBe('bounce@example.com')
    expect(server.state.mailFrom[0].args.BODY).toBe('8BITMIME')
    expect(server.state.mailFrom[0].args.SMTPUTF8).toBe(true)
    expect(server.state.mailFrom[0].args.RET).toBe('HDRS')
    expect(server.state.mailFrom[0].args.ENVID).toBe('order 123+abc')

    expect(server.state.rcptTo.map(recipient => recipient.address)).toEqual([
      'first@example.com',
      'second@example.com',
    ])
    expect(server.state.rcptTo[0].args.NOTIFY).toBe('SUCCESS,FAILURE')
    expect(server.state.rcptTo[0].args.ORCPT).toBe(
      'rfc822;original@example.com',
    )

    expect(server.state.messages).toHaveLength(1)
    expect(Number(server.state.mailFrom[0].args.SIZE)).toBe(
      Buffer.byteLength(server.state.messages[0].raw),
    )
    expect(server.state.messages[0].raw).toContain('To: "Visible Recipient"')
    expect(server.state.messages[0].raw).toContain('CC: copy@example.com')
    expect(server.state.messages[0].raw).not.toContain('hidden@example.com')
  })

  it('authenticates against a real CRAM-MD5 challenge', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
      authMethods: ['CRAM-MD5'],
    })

    await FunctionalMailer.send(
      {
        ...baseConfig(server.port),
        authType: 'cram-md5',
      },
      {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'CRAM-MD5',
        text: 'CRAM-MD5 functional test.',
      },
    )

    expect(server.state.auths).toEqual([
      { method: 'CRAM-MD5', username: USERNAME },
    ])
    expect(server.state.messages).toHaveLength(1)
  })

  it('authenticates against a real XOAUTH2 server challenge', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
      authMethods: ['XOAUTH2'],
    })

    await FunctionalMailer.send(
      {
        ...baseConfig(server.port),
        credentials: {
          username: USERNAME,
          accessToken: ACCESS_TOKEN,
        },
        authType: 'xoauth2',
      },
      {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'XOAUTH2',
        text: 'XOAUTH2 functional test.',
      },
    )

    expect(server.state.auths).toEqual([
      { method: 'XOAUTH2', username: USERNAME, accessToken: ACCESS_TOKEN },
    ])
    expect(server.state.messages).toHaveLength(1)
  })

  it('upgrades with STARTTLS before AUTH when the server requires TLS', async () => {
    const server = await startServer({
      authMethods: ['LOGIN'],
      allowInsecureAuth: false,
    })

    await FunctionalMailer.send(
      {
        ...baseConfig(server.port),
        startTls: true,
        authType: 'login',
      },
      {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'STARTTLS',
        text: 'STARTTLS functional test.',
      },
    )

    expect(server.state.secureCount).toBe(1)
    expect(server.state.auths).toEqual([
      { method: 'LOGIN', username: USERNAME },
    ])
    expect(server.state.messages[0].secure).toBe(true)
  })

  it('probes capabilities without authenticating or sending mail', async () => {
    const server = await startServer({
      authMethods: ['PLAIN', 'XOAUTH2'],
      disabledCommands: ['STARTTLS'],
      size: 65536,
    })

    const probe = await FunctionalMailer.probe({
      ...baseConfig(server.port),
      startTls: false,
    })

    expect(probe).toMatchObject({
      runtime: 'FunctionalMailer',
      tlsMode: 'none',
      auth: {
        advertised: true,
        mechanisms: expect.arrayContaining(['plain', 'xoauth2']),
      },
      extensions: {
        size: true,
        maxMessageSize: 65536,
      },
    })
    expect(server.state.auths).toEqual([])
    expect(server.state.messages).toEqual([])
  })

  it('aborts a failed capability probe without sending QUIT', async () => {
    const commands: string[] = []
    const logger = {
      debug(data: unknown) {
        if (
          typeof data === 'object' &&
          data !== null &&
          'tnx' in data &&
          data.tnx === 'command' &&
          'command' in data &&
          typeof data.command === 'string'
        )
          commands.push(data.command)
      },
      info() {},
      warn() {},
      error() {},
      trace() {},
      fatal() {},
      level() {},
    }
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      logger,
    })
    await expect(
      FunctionalMailer.probe({
        ...baseConfig(server.port),
        tlsPolicy: 'require-starttls',
      }),
    ).rejects.toMatchObject({ stage: 'starttls', reason: 'tls_failed' })
    expect(commands).toContain('EHLO')
    expect(commands).not.toContain('QUIT')
    expect(server.state.auths).toEqual([])
  })

  it('fails initialization when STARTTLS is required but unavailable', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
      authMethods: ['PLAIN'],
    })

    await expect(
      FunctionalMailer.connect({
        ...baseConfig(server.port),
        tlsPolicy: 'require-starttls',
      }),
    ).rejects.toMatchObject({
      name: 'SMTPError',
      stage: 'starttls',
      reason: 'tls_failed',
      retryHint: 'do_not_retry',
    })
    expect(server.state.auths).toEqual([])
  })

  it('sends REQUIRETLS over implicit TLS when advertised', async () => {
    const server = await startServer({
      secure: true,
      authMethods: ['PLAIN'],
      hideREQUIRETLS: false,
    } as SMTPServerOptions)

    await FunctionalMailer.send(
      {
        ...baseConfig(server.port),
        secure: true,
        startTls: false,
        authType: 'plain',
      },
      {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        envelope: {
          requireTls: true,
        },
        subject: 'REQUIRETLS',
        text: 'REQUIRETLS functional test.',
      },
    )

    expect(server.state.messages[0].secure).toBe(true)
    expect(server.state.mailFrom[0].args.REQUIRETLS).toBe(true)
  })

  it('fails before MAIL FROM when SMTPUTF8 is required but not advertised', async () => {
    const server = await startServer({
      disabledCommands: ['STARTTLS', 'AUTH'],
      hideSMTPUTF8: true,
    })

    await expect(
      FunctionalMailer.send(
        {
          ...baseConfig(server.port),
          credentials: undefined,
        },
        {
          from: 'sender@example.com',
          to: 'recipient@example.com',
          envelope: {
            smtpUtf8: true,
          },
          subject: 'SMTPUTF8 missing',
          text: 'This send should fail before MAIL FROM.',
        },
      ),
    ).rejects.toMatchObject({
      name: 'SMTPError',
      stage: 'mail',
      command: 'MAIL FROM',
    } satisfies Partial<SMTPError>)

    expect(server.state.mailFrom).toHaveLength(0)
  })

  it('continues a batch after recipient rejection using RSET on a real server', async () => {
    const server = await startServer(
      {
        disabledCommands: ['STARTTLS'],
        allowInsecureAuth: true,
      },
      {
        rejectRecipient: 'bad@example.com',
      },
    )

    const results = await FunctionalMailer.sendBatch(
      baseConfig(server.port),
      [
        {
          from: 'sender@example.com',
          to: 'bad@example.com',
          subject: 'bad',
          text: 'This recipient is rejected.',
        },
        {
          from: 'sender@example.com',
          to: 'good@example.com',
          subject: 'good',
          text: 'This recipient is accepted.',
        },
      ],
      { continueOnError: true },
    )

    expect(results.map(result => result.status)).toEqual([
      'rejected',
      'fulfilled',
    ])
    const rejected = results[0] as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(SMTPError)
    expect(rejected.reason).toMatchObject({
      responseCode: 550,
      enhancedStatusCode: '5.1.1',
      transient: false,
    })
    expect(server.state.mailFrom).toHaveLength(2)
    expect(server.state.messages).toHaveLength(1)
    expect(server.state.rcptTo.map(recipient => recipient.address)).toEqual([
      'bad@example.com',
      'good@example.com',
    ])
  })

  it('emits observation events for a successful real SMTP transaction', async () => {
    const events: MailObservationEvent[] = []
    const server = await startServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
    })

    const mailer = await FunctionalMailer.connect({
      ...baseConfig(server.port),
      observation: {
        mode: 'transcript',
        onEvent: event => events.push(event),
      },
    })
    try {
      const receipt = await mailer.send({
        from: 'sender@example.com',
        to: 'accepted@example.com',
        subject: 'Observed real SMTP',
        text: 'This send should be accepted by the local SMTP server.',
      })

      expect(receipt.attemptId).toMatch(/^mail_attempt_/)
      expect(receipt.durationMs).toBeGreaterThanOrEqual(0)
      expect(receipt.toJSON()).toMatchObject({
        attemptId: receipt.attemptId,
        responseCode: 250,
      })
    } finally {
      await mailer.close()
    }

    expect(events.map(event => event.type)).toEqual([
      'smtp.connect.completed',
      'smtp.greet.completed',
      'smtp.ehlo.completed',
      'smtp.auth.completed',
      'mail.send.started',
      'mail.compose.completed',
      'smtp.envelope.completed',
      'smtp.data.completed',
      'mail.send.completed',
    ])
    expect(
      events.find(event => event.type === 'smtp.data.completed'),
    ).toMatchObject({
      responseCode: 250,
      status: 'completed',
    })
  })

  it('classifies transient and permanent recipient failures from a real SMTP server', async () => {
    for (const [code, retryHint] of [
      [450, 'retry'],
      [550, 'do_not_retry'],
    ] as const) {
      const events: MailObservationEvent[] = []
      const server = await startServer(
        {
          disabledCommands: ['STARTTLS'],
          allowInsecureAuth: true,
        },
        {
          rejectRecipient: `bad-${code}@example.com`,
          rejectRecipientCode: code,
        },
      )

      const mailer = await FunctionalMailer.connect({
        ...baseConfig(server.port),
        observation: {
          mode: 'transcript',
          onEvent: event => events.push(event),
        },
      })
      try {
        await expect(
          mailer.send({
            from: 'sender@example.com',
            to: `bad-${code}@example.com`,
            subject: `Rejected ${code}`,
            text: 'This recipient should be rejected.',
          }),
        ).rejects.toMatchObject({
          responseCode: code,
          reason: 'recipient_rejected',
          retryHint,
        })
      } finally {
        await mailer.close()
      }

      expect(events.map(event => event.type)).toContain('smtp.rset.completed')
      expect(
        events.find(event => event.type === 'mail.send.failed'),
      ).toMatchObject({
        status: 'failed',
        reason: 'recipient_rejected',
        responseCode: code,
        retryHint,
      })
    }
  })
})

it('receives the complete DATA body on a real TCP server but loses the final acknowledgement', async () => {
  const sockets = new Set<net.Socket>()
  const received: string[] = []
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('220 local fixture\r\n')
    let buffer = '',
      data = false
    socket.on('data', chunk => {
      buffer += chunk.toString()
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n'),
          line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (data) {
          if (line === '.') {
            socket.destroy()
            return
          }
          received.push(line)
        } else if (/^(EHLO|HELO) /.test(line))
          socket.write('250 local fixture\r\n')
        else if (/^(MAIL FROM|RCPT TO):/.test(line)) socket.write('250 OK\r\n')
        else if (line === 'DATA') {
          data = true
          socket.write('354 Continue\r\n')
        }
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await expect(
      FunctionalMailer.send(
        {
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
          startTls: false,
          tlsPolicy: 'opportunistic',
          socketTimeoutMs: 1000,
          logLevel: 4,
        },
        {
          from: 'sender@example.com',
          to: 'recipient@example.com',
          subject: 'Lost acknowledgement',
          text: 'Complete body before disconnect',
        },
      ),
    ).rejects.toMatchObject({
      reason: 'delivery_unknown',
      retryHint: 'unknown',
    })
    expect(received.join('\n')).toContain('Complete body before disconnect')
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    )
  }
})

it('streams a multi-megabyte ReadableStream attachment over real TCP with exact SIZE and byte integrity', async () => {
  const totalBytes = 2 * 1024 * 1024
  const chunkSize = 64 * 1024
  const server = await startServer({
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    size: 10 * 1024 * 1024,
  })
  let produced = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= totalBytes) {
        controller.close()
        return
      }
      const next = Math.min(chunkSize, totalBytes - produced)
      const chunk = new Uint8Array(next)
      for (let index = 0; index < next; index++) {
        chunk[index] = (produced + index) & 0xff
      }
      produced += next
      controller.enqueue(chunk)
    },
  })

  const mailer = await FunctionalMailer.connect({
    ...baseConfig(server.port),
    limits: {
      maxAttachmentBytes: 3 * 1024 * 1024,
      maxTotalAttachmentBytes: 3 * 1024 * 1024,
      maxMessageBytes: 5 * 1024 * 1024,
    },
  })
  try {
    const receipt = await mailer.send({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Multi-MB streamed attachment',
      text: 'Attached binary payload.',
      attachments: [
        {
          filename: 'export.bin',
          content: stream,
          size: totalBytes,
          mimeType: 'application/octet-stream',
        },
      ],
    })
    expect(receipt.responseCode).toBe(250)
    expect(Number(server.state.mailFrom[0].args.SIZE)).toBe(receipt.size)
    expect(server.state.messages).toHaveLength(1)
    const raw = server.state.messages[0].raw
    const base64Section = raw
      .slice(raw.indexOf('Content-Transfer-Encoding: base64\r\n\r\n') + 37)
      .split('\r\n\r\n--mixed_')[0]
      .replace(/\s+/g, '')
    const decoded = Buffer.from(base64Section, 'base64')
    expect(decoded.length).toBe(totalBytes)
    expect(decoded[0]).toBe(0)
    expect(decoded[255]).toBe(255)
    expect(decoded[totalBytes - 1]).toBe((totalBytes - 1) & 0xff)
  } finally {
    await mailer.close()
  }
})

it('aborts TCP socket without terminator when an unsized ReadableStream overflows mid-DATA', async () => {
  const server = await startServer({
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    size: 10 * 1024 * 1024,
  })
  let cancelled = false
  let sentChunks = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sentChunks++
      controller.enqueue(new Uint8Array(1024).fill(0x41))
    },
    cancel() {
      cancelled = true
    },
  })

  const mailer = await FunctionalMailer.connect({
    ...baseConfig(server.port),
    limits: {
      maxAttachmentBytes: 2048,
      maxTotalAttachmentBytes: 2048,
      maxMessageBytes: 16_384,
    },
  })
  try {
    await expect(
      mailer.send({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Overflowing stream',
        text: 'This stream exceeds maxAttachmentBytes.',
        attachments: [
          {
            filename: 'too-big.bin',
            content: stream,
            mimeType: 'application/octet-stream',
          },
        ],
      }),
    ).rejects.toMatchObject({
      stage: 'body',
      reason: 'data_rejected',
      retryHint: 'do_not_retry',
      nextAction: 'reduce_message_size',
    })
    expect(cancelled).toBe(true)
    expect(sentChunks).toBeLessThanOrEqual(4)
    expect(mailer.isActive()).toBe(false)
    expect(server.state.messages).toHaveLength(0)
  } finally {
    await mailer.close()
  }
})

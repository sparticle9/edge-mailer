import { describe, expect, it, vi } from 'vitest'
import type { EmailOptions } from '../../src/email'
import type {
  EdgeMailerOptions,
  SmtpMailer,
  SmtpSendReceipt,
} from '../../src/smtp/mailer'
import { SmtpConnectionPool } from '../../src/smtp/pool'
import type { MailObservationEvent } from '../../src/observation'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(next => {
    resolve = next
  })
  return { promise, resolve }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

const email: EmailOptions = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Pool lifecycle',
  text: 'Pool lifecycle test.',
}

const receipt: SmtpSendReceipt = {
  attemptId: 'mail_attempt_pool',
  messageId: '<pool-lifecycle@example.com>',
  envelope: {
    from: 'sender@example.com',
    to: ['recipient@example.com'],
  },
  accepted: ['recipient@example.com'],
  rejected: [],
  response: '250 Message accepted',
  responseCode: 250,
  tlsMode: 'starttls',
  size: 512,
  durationMs: 1,
  toJSON() {
    return {
      attemptId: this.attemptId,
      messageId: this.messageId,
      envelope: this.envelope,
      accepted: this.accepted,
      rejected: this.rejected,
      response: this.response,
      responseCode: this.responseCode,
      enhancedStatusCode: this.enhancedStatusCode,
      tlsMode: this.tlsMode,
      size: this.size,
      durationMs: this.durationMs,
    }
  },
}

const options: EdgeMailerOptions = {
  host: 'smtp.example.com',
  port: 587,
  pool: {
    maxConnections: 1,
    maxMessagesPerConnection: 1,
    idleTimeoutMs: 0,
  },
}

describe('SmtpConnectionPool lifecycle', () => {
  function reusablePool(
    connect?: (options: EdgeMailerOptions) => Promise<SmtpMailer>,
    signal?: AbortSignal,
  ) {
    const mailer = {
      send: vi.fn(async () => receipt),
      close: vi.fn(async () => undefined),
      isActive: vi.fn(() => true),
    }
    const factory = vi.fn<(options: EdgeMailerOptions) => Promise<SmtpMailer>>(
      connect || (async () => mailer as unknown as SmtpMailer),
    )
    const pool = new SmtpConnectionPool<SmtpMailer>(
      { ...options, signal, pool: { maxConnections: 1, idleTimeoutMs: 0 } },
      factory,
    )
    return { pool, mailer, factory }
  }

  it.each(['call', 'pool'])(
    'rejects a pre-aborted %s signal before connecting',
    async scope => {
      const controller = new AbortController()
      controller.abort('cancelled')
      const { pool, factory } = reusablePool(
        undefined,
        scope === 'pool' ? controller.signal : undefined,
      )
      await expect(
        pool.send(email, scope === 'call' ? { signal: controller.signal } : {}),
      ).rejects.toMatchObject({
        message: 'SMTP operation aborted',
        stage: 'connect',
        cause: 'cancelled',
        reason: 'aborted',
        retryHint: 'do_not_retry',
        nextAction: 'none',
      })
      expect(factory).not.toHaveBeenCalled()
      await pool.close()
    },
  )

  it('removes aborted queued waiters and reuses the connection for a healthy waiter', async () => {
    const { pool, mailer, factory } = reusablePool()
    const gate = deferred<SmtpSendReceipt>()
    mailer.send.mockImplementationOnce(() => gate.promise)
    const first = pool.send(email)
    await flushMicrotasks()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const cancelled = pool.send(email, { signal: controller.signal })
    const healthy = pool.send(email)
    controller.abort('queued cancellation')
    await expect(cancelled).rejects.toMatchObject({
      reason: 'aborted',
      cause: 'queued cancellation',
    })
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    gate.resolve(receipt)
    await expect(first).resolves.toBe(receipt)
    await expect(healthy).resolves.toBe(receipt)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(mailer.send).toHaveBeenCalledTimes(2)
    await pool.close()
  })

  it.each([false, true])(
    'releases a late connection after caller cancellation (closed: %s)',
    async closed => {
      const gate = deferred<SmtpMailer>()
      const { pool, mailer, factory } = reusablePool(() => gate.promise)
      const controller = new AbortController()
      const cancelled = pool.send(email, { signal: controller.signal })
      controller.abort('connecting cancellation')
      await expect(cancelled).rejects.toMatchObject({ reason: 'aborted' })
      expect(factory.mock.calls[0][0].signal).toBeUndefined()
      const healthy = closed ? pool.close() : pool.send(email)
      gate.resolve(mailer as unknown as SmtpMailer)
      await healthy
      if (!closed) {
        expect(mailer.send).toHaveBeenCalledTimes(1)
        await expect(pool.send(email)).resolves.toBe(receipt)
      }
      await pool.close()
      expect(mailer.close).toHaveBeenCalledTimes(1)
    },
  )

  it('removes queued abort listeners on successful acquisition and pool close', async () => {
    const { pool, mailer } = reusablePool()
    const gate = deferred<SmtpSendReceipt>()
    mailer.send.mockImplementationOnce(() => gate.promise)
    const first = pool.send(email)
    await flushMicrotasks()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const queued = pool.send(email, { signal: controller.signal })
    gate.resolve(receipt)
    await Promise.all([first, queued])
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))

    const secondGate = deferred<SmtpSendReceipt>()
    mailer.send.mockImplementationOnce(() => secondGate.promise)
    const busy = pool.send(email)
    await flushMicrotasks()
    remove.mockClear()
    const rejected = pool.send(email, { signal: controller.signal })
    const result = expect(rejected).rejects.toThrow(
      'SMTP connection pool is closed',
    )
    await pool.close()
    await result
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    secondGate.resolve(receipt)
    await busy
  })

  it('checks cancellation before each batch message', async () => {
    const controller = new AbortController()
    const { pool, mailer } = reusablePool()
    mailer.send.mockImplementationOnce(async () => {
      controller.abort()
      return receipt
    })
    await expect(
      pool.sendMany([email, email], {
        signal: controller.signal,
        continueOnError: true,
      }),
    ).rejects.toMatchObject({ reason: 'aborted' })
    expect(mailer.send).toHaveBeenCalledTimes(1)
    await pool.close()
  })

  it('stops sendMany on abort even with continueOnError and no remaining messages', async () => {
    const controller = new AbortController()
    const { pool, mailer } = reusablePool(undefined, controller.signal)
    mailer.send.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error('cancelled send')
    })
    await expect(
      pool.sendMany([email], { continueOnError: true }),
    ).rejects.toThrow('cancelled send')
    expect(mailer.send).toHaveBeenCalledTimes(1)
    await pool.close()
  })

  it('emits lightweight pool observation events', async () => {
    const events: MailObservationEvent[] = []
    const mailer = {
      send: vi.fn(async () => receipt),
      close: vi.fn(async () => undefined),
      isActive: vi.fn(() => true),
    }
    const pool = new SmtpConnectionPool<SmtpMailer>(
      {
        ...options,
        pool: {
          maxConnections: 1,
          maxMessagesPerConnection: 2,
          idleTimeoutMs: 0,
        },
        observation: {
          onEvent: event => events.push(event),
        },
      },
      async () => mailer as unknown as SmtpMailer,
      'PoolTestMailer',
    )

    await pool.send(email)
    await pool.send(email)
    await pool.close()

    expect(events.map(event => event.type)).toEqual([
      'smtp.pool.connection.created',
      'smtp.pool.acquire.completed',
      'smtp.pool.connection.reused',
      'smtp.pool.acquire.completed',
      'smtp.pool.connection.closed',
    ])
    expect(events[0]).toMatchObject({
      runtime: 'PoolTestMailer',
      sessionId: expect.stringMatching(/^smtp_pool_/),
    })
    expect(events[1].pool).toMatchObject({
      waitMs: expect.any(Number),
      totalConnections: 1,
    })
  })

  it('waits for a retired SMTP client to close before pool close resolves', async () => {
    const closeStarted = deferred()
    const closeGate = deferred()
    const mailer = {
      send: vi.fn(async () => receipt),
      close: vi.fn(async () => {
        closeStarted.resolve()
        await closeGate.promise
      }),
      isActive: vi.fn(() => true),
    }
    const pool = new SmtpConnectionPool<SmtpMailer>(
      options,
      async () => mailer as unknown as SmtpMailer,
    )

    const sendPromise = pool.send(email)
    await closeStarted.promise

    let closeSettled = false
    const closePromise = pool.close().then(() => {
      closeSettled = true
    })
    await flushMicrotasks()

    expect(closeSettled).toBe(false)
    closeGate.resolve()
    await closePromise
    await expect(sendPromise).resolves.toBe(receipt)
    expect(mailer.close).toHaveBeenCalledTimes(1)
  })

  it('closes a connection that resolves after the pool has closed', async () => {
    const connectGate = deferred<SmtpMailer>()
    const closeStarted = deferred()
    const closeGate = deferred()
    const mailer = {
      send: vi.fn(async () => receipt),
      close: vi.fn(async () => {
        closeStarted.resolve()
        await closeGate.promise
      }),
      isActive: vi.fn(() => true),
    }
    const pool = new SmtpConnectionPool<SmtpMailer>(
      options,
      () => connectGate.promise,
    )

    const sendResult = pool.send(email).then(
      value => ({ status: 'fulfilled' as const, value }),
      reason => ({ status: 'rejected' as const, reason }),
    )
    await flushMicrotasks()

    let closeSettled = false
    const closePromise = pool.close().then(() => {
      closeSettled = true
    })
    await flushMicrotasks()
    expect(closeSettled).toBe(false)

    connectGate.resolve(mailer as unknown as SmtpMailer)
    await closeStarted.promise
    await flushMicrotasks()
    expect(closeSettled).toBe(false)

    closeGate.resolve()
    await closePromise
    const result = await sendResult
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') {
      expect(result.reason).toBeInstanceOf(Error)
      expect(result.reason.message).toBe('SMTP connection pool is closed')
    }
    expect(mailer.send).not.toHaveBeenCalled()
    expect(mailer.close).toHaveBeenCalledTimes(1)
  })

  it('releases replacement connection if waiter aborts after creation resolves but before handoff runs', async () => {
    const firstSendGate = deferred<SmtpSendReceipt>()
    const replacementConnectGate = deferred<SmtpMailer>()
    const firstMailer = {
      send: vi.fn(() => firstSendGate.promise),
      close: vi.fn(async () => undefined),
      isActive: vi.fn(() => true),
    }
    const replacementMailer = {
      send: vi.fn(async () => receipt),
      close: vi.fn(async () => undefined),
      isActive: vi.fn(() => true),
    }
    let connectCalls = 0
    const pool = new SmtpConnectionPool<SmtpMailer>(
      {
        ...options,
        pool: {
          maxConnections: 1,
          maxMessagesPerConnection: 1,
          idleTimeoutMs: 0,
        },
      },
      () => {
        connectCalls++
        if (connectCalls === 1) {
          return Promise.resolve(firstMailer as unknown as SmtpMailer)
        }
        return replacementConnectGate.promise
      },
    )

    const firstSend = pool.send(email)
    await flushMicrotasks()

    const controller = new AbortController()
    const queuedSend = pool.send(email, { signal: controller.signal })
    await flushMicrotasks()

    // Retiring firstMailer triggers dispatchWaiters -> createForCaller(waiter.signal).
    firstSendGate.resolve(receipt)
    await expect(firstSend).resolves.toBe(receipt)
    await flushMicrotasks()
    expect(connectCalls).toBe(2)

    // Resolve the replacement connection, then abort on the exact microtask
    // boundary between createForCaller resolving and waiter.resolve running.
    replacementConnectGate.resolve(replacementMailer as unknown as SmtpMailer)
    await Promise.resolve()
    controller.abort('handoff race')

    await expect(queuedSend).rejects.toMatchObject({
      stage: 'connect',
      reason: 'aborted',
      cause: 'handoff race',
    })
    await flushMicrotasks()

    // Pool slot must not be leaked; a subsequent send reuses replacementMailer.
    await expect(pool.send(email)).resolves.toBe(receipt)
    expect(replacementMailer.send).toHaveBeenCalledTimes(1)
    await pool.close()
    expect(replacementMailer.close).toHaveBeenCalledTimes(1)
  })
})

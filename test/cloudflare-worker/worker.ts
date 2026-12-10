import { EmailOptions } from '../../src/email'
import { LogLevel } from '../../src/logger'
import {
  EdgeMailer,
  type EdgeMailerOptions,
  type SmtpSendReceipt,
} from '../../src/mailer'
import type { MailObservationEvent } from '../../src/observation'

type SmokeRequest =
  | {
      mode?: 'send'
      config: EdgeMailerOptions
      email: EmailOptions
      captureObservation?: boolean
    }
  | {
      mode: 'batch' | 'sendMany'
      config: EdgeMailerOptions
      emails: EmailOptions[]
      continueOnError?: boolean
      captureObservation?: boolean
    }

function receiptToJson(receipt: SmtpSendReceipt) {
  return {
    messageId: receipt.messageId,
    accepted: receipt.accepted,
    rejected: receipt.rejected,
    responseCode: receipt.responseCode,
    attemptId: receipt.attemptId,
    durationMs: receipt.durationMs,
  }
}

function resultToJson(result: PromiseSettledResult<SmtpSendReceipt>) {
  if (result.status === 'fulfilled') {
    return { status: 'fulfilled', receipt: receiptToJson(result.value) }
  }
  const reason = result.reason
  if (reason instanceof Error) {
    return {
      status: 'rejected',
      reason: {
        name: reason.name,
        message: reason.message,
        ...(reason as any),
      },
    }
  }
  return { status: 'rejected', reason: String(reason) }
}

export default {
  async fetch(request: Request, env, ctx): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ error: 'Bad request' }, { status: 405 })
    }

    try {
      const body = (await request.json()) as SmokeRequest
      const logLevel =
        body.config.logLevel === undefined
          ? LogLevel.NONE
          : body.config.logLevel
      const observationEvents: MailObservationEvent[] = []
      const config: EdgeMailerOptions = {
        ...body.config,
        logLevel,
        observation: body.captureObservation
          ? {
              mode: 'summary',
              onEvent(event) {
                observationEvents.push(event)
              },
            }
          : body.config.observation,
      }

      if (body.mode === 'batch') {
        const results = await EdgeMailer.sendBatch(config, body.emails, {
          continueOnError: body.continueOnError,
        })
        return Response.json({
          ok: true,
          results: results.map(resultToJson),
          observation: body.captureObservation
            ? { events: observationEvents }
            : undefined,
        })
      }

      if (body.mode === 'sendMany') {
        const mailer = await EdgeMailer.connect(config)
        try {
          const results = await mailer.sendMany(body.emails, {
            continueOnError: body.continueOnError,
          })
          return Response.json({
            ok: true,
            results: results.map(resultToJson),
            observation: body.captureObservation
              ? { events: observationEvents }
              : undefined,
          })
        } finally {
          await mailer.close()
        }
      }

      if (!('email' in body)) throw new Error('Invalid send request')
      const receipt = await EdgeMailer.send(config, body.email)

      return Response.json({
        ok: true,
        receipt: receiptToJson(receipt),
        observation: body.captureObservation
          ? { events: observationEvents }
          : undefined,
      })
    } catch (error) {
      if (error instanceof Error) {
        return Response.json(
          {
            error: {
              name: error.name,
              message: error.message,
              ...(error as any),
            },
          },
          { status: 400 },
        )
      }
      return Response.json(
        { error: { name: 'UnknownError', message: 'Internal server error' } },
        { status: 500 },
      )
    }
  },
} satisfies ExportedHandler

# Build with the SMTP service you already use

Edge Mailer fits applications running on Cloudflare Workers or Deno that already
have an SMTP server, verified sender, and credentials. The library handles the
SMTP session, MIME, attachments, and structured results without adding runtime
dependencies. Your application owns who may send, when to retry, and how to
handle delivery outcomes.

For provider setup, use the [profile reference matrix](CLIENT-INTEGRATION.md#provider-compatibility--profile-reference).
For agent-assisted integration, start with the
[copy-paste prompt](CLIENT-INTEGRATION.md#ai-agent-integration-prompt).
Profile defaults and automated tests are not per-provider live-send verdicts;
qualify the specific tenant/relay before production use.

## Pick your first workflow

| User story                                                                 | What you can use today                                                  | Application work still needed                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| A small business receives contact-form submissions in its existing mailbox | Runnable form, fixed routing, Reply-To, Turnstile, D1 limits            | Deploy/configure the starter, choose traffic/privacy policy                |
| A SaaS sends receipts or account notifications from a queue                | Runnable D1 outbox, idempotency, attempt history, bounded retries       | Business transaction integration, quotas, operator reconciliation          |
| A booking app sends meeting invitations and cancellations                  | UTF-8 ICS, attendees, stable UID and sequence, REQUEST/CANCEL           | Persist event identity, timezone conversion, client rendering verification |
| A Deno cron job emails a small report or invoice                           | Raw-byte/Blob attachments, MIME, provider-managed or local DKIM         | Scheduler, attachment size policy, delivery follow-up                      |
| An administrator connects an existing SMTP provider                        | No-send capability probe, provider profiles, token callback for XOAUTH2 | OAuth consent/refresh, credentials storage, provider sending policy        |

Use the [Worker sample](https://github.com/sparticle9/edge-mailer/tree/main/sample/cloudflare-worker-smtp)
or [Deno sample](https://github.com/sparticle9/edge-mailer/tree/main/sample/deno-smtp)
for the first send. They expose server-to-server endpoints protected by a token;
they are SMTP connectivity samples. For a complete browser flow, use the
[contact form starter](https://github.com/sparticle9/edge-mailer/tree/main/sample/contact-form).
For durable background notifications, use the
[outbox starter](https://github.com/sparticle9/edge-mailer/tree/main/sample/durable-outbox),
including its retry and reconciliation runbook.

## Contact form: fixed sender and destination

Call this helper from your application's validated, rate-limited form handler.
Keep the SMTP configuration and destination in server-side settings. Set the
visitor as Reply-To so your SMTP sender identity stays under your control.

```ts
import { EdgeMailer, type EdgeMailerOptions } from 'edge-mailer/cloudflare'

export async function submitContact(
  config: EdgeMailerOptions,
  input: { email: string; message: string },
  signal?: AbortSignal,
) {
  return EdgeMailer.send(
    config,
    {
      from: 'website@example.com',
      to: 'team@example.com',
      reply: input.email,
      subject: 'Website enquiry',
      text: input.message,
    },
    { signal },
  )
}
```

The application must validate the visitor's address and authorize the request
before calling this helper. Prefer plain text for untrusted form content.
Successful submission returns an SMTP receipt; show users “submitted” rather
than promising inbox delivery.

## Queued notifications: make retries deliberate

Persist an outbox entry before enqueueing a notification. Give it an application
id and stable `messageId`, then record `attemptId`, response code, and acceptance
time. A Message-ID is a correlation identifier; SMTP servers do not promise
deduplication based on it.

| Outcome                                                        | Queue action                                                          |
| -------------------------------------------------------------- | --------------------------------------------------------------------- |
| Send returns a receipt                                         | Record acceptance, then acknowledge the job                           |
| Explicit transient SMTP rejection before acceptance            | Retry with backoff and a bounded attempt count                        |
| Permanent rejection, invalid input, or auth/TLS policy failure | Stop automatic retries; route to operator or dead-letter handling     |
| `reason: 'delivery_unknown'` after DATA                        | Hold for reconciliation; an automatic retry can duplicate the message |
| Cancellation after sending began                               | Treat delivery as potentially ambiguous; reconcile the attempt        |

Use one session or pool per Worker invocation and close it in `finally`.
Cloudflare sockets cannot be shared across requests, and outbound connections
to port 25 and Cloudflare IP ranges are blocked. See the
[Cloudflare socket restrictions](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/).
In a long-lived Deno process, a pool can be process-scoped and closed on shutdown.
Keep application concurrency bounded; the pool limits connections, not the
number of queued messages or memory used by callers.

Batch sending currently fails a message if any recipient is rejected; it does
not submit that message's body to the accepted subset. `continueOnError` applies
to the next message in the batch. Prefer one logical notification per recipient
when independent outcomes matter.

## Calendar invitations: preserve identity

```ts
const invitation = {
  from: 'bookings@example.com',
  to: 'guest@example.com',
  subject: 'Your appointment',
  text: 'Your appointment details are attached.',
  icalendar: {
    uid: 'booking-123@example.com',
    sequence: 0,
    method: 'REQUEST' as const,
    summary: 'Project consultation',
    start: '20261001T090000Z',
    end: '20261001T093000Z',
    organizer: { name: 'Bookings', email: 'bookings@example.com' },
    attendees: [{ email: 'guest@example.com', rsvp: true }],
  },
}
```

Send updates with the same UID and a higher sequence number. For cancellation,
use `method: 'CANCEL'` with the same UID. Times use UTC basic format
`YYYYMMDDTHHMMSSZ`; all-day events use `YYYYMMDD` with an exclusive end date.
Timezone conversion and recurring events are not provided. MIME/ICS tests do not
prove RSVP rendering in every mail client; test the clients your users rely on.

## Scope & maintenance boundary

### Supported & proven today

The zero-third-party-runtime-dependency SMTP core is production-proven in real
Worker workloads. Workers (`edge-mailer` / `edge-mailer/cloudflare`) and Deno
CLI / self-hosted Deno (`edge-mailer/deno` /
`jsr:@sparticle9/edge-mailer/deno`) support:

- Implicit TLS on `465`, STARTTLS on `587` / `2525`, and required TLS by default
  for authenticated connections.
- `PLAIN`, `LOGIN`, `CRAM-MD5`, and token-only `XOAUTH2`, UTF-8 credentials,
  and caller-ordered `authType` preferences.
- **Bounded streaming SMTP `DATA` composition:** `ReadableStream<Uint8Array>`
  and `Blob` attachments stream incrementally with base64 encoding and byte-level
  dot-stuffing. Streaming is always bounded, never unlimited. Configure `limits`
  (`maxAttachmentBytes`, `maxTotalAttachmentBytes`, `maxMessageBytes`,
  `maxAttachments`) in code, or `SMTP_MAX_*` env vars in the SMTP samples.
  Safe defaults are 10 MiB per attachment, 20 MiB total attachment bytes,
  25 MiB composed message bytes, and 50 attachments. Limits must be positive
  safe integers; omitted tighter limits clamp to lower caller-specified bounds,
  while explicit contradictions throw. Mid-stream overflows cancel the source
  reader and abort the socket without sending the final `.` terminator.
  Local RSA DKIM hashes the body before headers and rejects single-pass
  `ReadableStream` attachments: use provider-managed DKIM for streams, or bounded
  `Blob` / `Uint8Array` content within `limits` for local signing.
- Capability-aware `PIPELINING`, `SIZE`, `8BITMIME`, `SMTPUTF8`, `REQUIRETLS`,
  `DSN`, and no-send `probe()`.
- Single sends, reusable `connect` sessions, `sendBatch` / `sendMany` with
  `RSET` recovery, bounded `createPool` connections, and `AbortSignal`
  cancellation across connect, pool acquisition, STARTTLS, token callbacks,
  and sends.
- Multipart text/HTML, custom headers, CC/BCC, Reply-To, outbound threading,
  RFC 2047 UTF-8 display names/subjects, RFC 2231 UTF-8 attachment filenames,
  raw byte / `Blob` / inline CID attachments, UTF-8 `.ics`
  (`REQUEST` / `CANCEL` / `PUBLISH`), and folded RSA-SHA256 DKIM.
- Structured receipts/errors (including `delivery_unknown`) and redacted
  observation hooks.

Automated Workers, real local SMTP/TCP, D1 starter, package-archive, and Deno
test suites back this core. Qualify your own relay with `probe()` and the
[smoke scripts](README.md#smoke-and-dsn-evidence); SMTP acceptance is not an
inbox-delivery guarantee.

### Yet to be done — demand-driven, not actively scheduled

- **Richer calendars:** UTC `YYYYMMDDTHHMMSSZ` and all-day `YYYYMMDD` are
  supported with matching start/end types. `TZID` / `VTIMEZONE` conversion,
  `RRULE` recurrence, and `VALARM` reminders are not built in.
- **High-fanout pool controls:** `maxConnections` and cancellation are
  supported. `socketTimeoutMs` bounds each socket write (SMTP commands and
  streamed `DATA`) and each attachment-stream read during `DATA`. Stalled
  reads abort the socket without a final `.` terminator or `RSET`.
  Only pool wait-queue caps (`maxWaiters`) remain deferred.
- **More runtime adapters:** native outbound TCP/STARTTLS runtimes can integrate
  through `EdgeSocketConnector`. The Deno adapter remains supported through
  Deno's announced October 2027 maintenance window, then will be re-evaluated.
- **Provider compatibility reports:** helpers cover Google Workspace,
  Microsoft 365, SES, Yandex, and custom relays. Reproducible reports and PRs
  with concrete success criteria remain welcome via a
  [feature proposal](https://github.com/sparticle9/edge-mailer/issues/new/choose).

### Out of scope — permanent non-goals

Choose another service for provider HTTP REST SDK wrappers or multi-provider
routing (Resend, SendGrid, Postmark, SES HTTP, Gmail REST, Microsoft Graph);
OAuth consent, refresh-token storage, or secret custody; inbound email,
POP3/IMAP, mailbox polling, or MIME parsing; webhook receivers,
bounce/complaint normalization, suppression lists, open/click tracking,
templating engines, or campaign management.

Runtimes without outbound TCP (Vercel Edge, browsers) and Workers port `25`
are not supported. The default `cloudflare:sockets` entrypoint does not support
plain Node.js execution.

### Maintenance posture

The core is feature-complete and low-maintenance. Reproducible protocol/runtime
bug fixes, security fixes, and Workers/Deno compatibility updates continue on
the latest release line, as a community project without a commercial SLA.
The [README boundary](README.md#scope--maintenance-boundary) is the project
scope reference, not an open sprint backlog.

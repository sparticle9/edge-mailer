# Client Integration

Edge Mailer exposes one SMTP client API with runtime-specific entrypoints.
Cloudflare Workers and Deno are both first-class edge runtimes.

## Runtime Imports

Cloudflare Workers:

```ts
import { EdgeMailer } from 'edge-mailer/cloudflare'
```

Deno:

```ts
import { DenoMailer } from 'jsr:@sparticle9/edge-mailer/deno'
```

The default package entrypoint remains Cloudflare-compatible:

```ts
import { EdgeMailer } from 'edge-mailer'
```

The default npm entrypoint imports `cloudflare:sockets`, so it is not intended
to load directly in plain Node.js. Use a runtime-specific subpath for non-
Cloudflare environments.

## Provider Compatibility & Profile Reference

These are configuration profiles, **not dated live-send verdicts**. Defaults
are backed by the library's protocol/runtime suite; no row claims a live test
of your provider, tenant, or relay. Start with `probe()` for TLS/EHLO capabilities,
then use the repository's smoke scripts with an authorized recipient to verify
credentials and SMTP acceptance. A probe does not authenticate credentials or send mail, and SMTP
acceptance is not proof of inbox placement.

| Provider                            | Helper                   | Port & TLS                                                           | Auth                                                       | Verification & Key Prerequisites / Quirks                                                                                                                                                                                                            |
| ----------------------------------- | ------------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Amazon SES SMTP                     | `sesSmtpProfile`         | `email-smtp.<region>.amazonaws.com:587` STARTTLS; `465` implicit TLS | `PLAIN` / `LOGIN`                                          | Set the region (helper defaults to `us-east-1`); SMTP credentials differ from AWS IAM access keys. Verify sending identity and sandbox recipient restrictions. Provider-managed DKIM recommended.                                                    |
| Google Workspace                    | `googleWorkspaceProfile` | `smtp.gmail.com:587` STARTTLS                                        | `XOAUTH2`; App Password with `PLAIN` / `LOGIN`             | Helper defaults to XOAUTH2. Tokens need `https://mail.google.com/`; App Password availability depends on account/admin policy and requires an explicit password auth override.                                                                       |
| Microsoft 365 / Exchange Online     | `microsoft365Profile`    | `smtp.office365.com:587` STARTTLS                                    | `XOAUTH2`; `LOGIN` only where basic auth remains permitted | Delegated tokens need `https://outlook.office.com/SMTP.Send`. Tenant and mailbox SMTP AUTH policy must permit the connection (mailbox overrides apply). Consumer Outlook often disables SMTP AUTH; this profile is not a consumer-account guarantee. |
| Yandex SMTP                         | `yandexSmtpProfile`      | `smtp.yandex.com:465` implicit TLS                                   | `XOAUTH2` / `PLAIN` / `LOGIN`                              | Enable mail-client access and app-password/OAuth access as required; verify advertised AUTH and account sending limits. Helper preferences do not prove every mechanism is enabled for your account.                                                 |
| Custom / Postfix / self-hosted SMTP | `customSmtpProfile`      | Your host: `587` / `2525` STARTTLS; `465` implicit TLS               | `PLAIN` / `LOGIN`; configurable `CRAM-MD5` / `XOAUTH2`     | Defaults to `587`, STARTTLS enabled, `require-tls`, and PLAIN/LOGIN. Set explicit TLS and auth preferences; verify relay permissions, certificates, EHLO capabilities, and sender policy.                                                            |

Helpers are exported from both runtime entrypoints. `authType` uses lowercase
values, for example `['plain', 'login']`; set only the mechanisms appropriate to
your credential. Google App Password users must override `authType`; for token
profiles, prefer explicit `authType: 'xoauth2'`. When switching to port `465`,
set **all** of `port: 465`, `secure: true`, `startTls: false`, and
`tlsPolicy: 'require-tls'`. For `587` / `2525`, use `secure: false`,
`startTls: true`, and `tlsPolicy: 'require-starttls'`; changing the port alone
does not recompute the helper's TLS defaults. Add `limits` and `signal` to the
returned mailer config, not to the helper options.

Provider references: [SES SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html),
[Google SMTP](https://developers.google.com/workspace/gmail/imap/imap-smtp),
[Exchange Online SMTP AUTH policy](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/authenticated-client-smtp-submission),
and [Yandex mail-client settings](https://yandex.com/support/yandex-360/business/mail/en/mail-clients/mail-clients-troubleshooting).

## Minimal Send

```ts
const receipt = await EdgeMailer.send(
  {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    startTls: true,
    tlsPolicy: 'require-starttls',
    credentials: {
      username: 'sender@example.com',
      password: env.SMTP_PASSWORD,
    },
    authType: ['plain', 'login'],
  },
  {
    from: 'sender@example.com',
    to: 'recipient@example.net',
    subject: 'Hello',
    text: 'Hello from Edge Mailer.',
  },
)
```

`authType` arrays select the first server-supported mechanism in caller
preference order: `['plain', 'login']` prefers PLAIN over LOGIN. Password
authentication supports UTF-8 credentials; TLS remains required by default.

`send()` resolves to a structured receipt:

```ts
console.log(receipt.messageId)
console.log(receipt.accepted)
console.log(receipt.responseCode)
```

## Threading

Use the first send receipt as the stable outbound message identifier for later
follow-ups:

```ts
const initial = await EdgeMailer.send(config, {
  from: 'sender@example.com',
  to: 'recipient@example.net',
  subject: 'Project update',
  text: 'Initial note.',
})

const reply = await EdgeMailer.send(config, {
  from: 'sender@example.com',
  to: 'recipient@example.net',
  subject: 'Re: Project update',
  text: 'Follow-up note.',
  inReplyTo: initial.messageId,
  references: initial.messageId,
})

console.log(reply.messageId)
console.log(reply.inReplyTo)
console.log(reply.references)
```

Use `secure: true` with port `465` for implicit TLS. Use `secure: false` and
`startTls: true` with port `587` for STARTTLS. If `credentials` are omitted,
the client does not attempt `AUTH`; servers that require auth will reject the
envelope command.

Authenticated connections require TLS by default from 0.8.0. For production
SMTP submission, specify the required mode explicitly:

```ts
const config = {
  host: 'smtp.example.com',
  port: 587,
  secure: false,
  startTls: true,
  tlsPolicy: 'require-starttls',
  signal: request.signal,
} satisfies EdgeMailerOptions
```

Use `tlsPolicy: 'require-tls'` with `secure: true` on port `465`. The receipt
includes `tlsMode` so callers can persist whether the send used `none`,
`implicit`, or `starttls`.

For XOAUTH2, provide a valid OAuth access token. Edge Mailer formats and submits
the SMTP SASL payload; it does not refresh tokens or run provider consent flows.

```ts
const receipt = await EdgeMailer.send(
  {
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    startTls: true,
    tlsPolicy: 'require-starttls',
    credentials: {
      username: 'sender@example.com',
      accessToken: env.SMTP_XOAUTH2_ACCESS_TOKEN,
    },
  },
  email,
)
```

If `credentials.accessToken` is present and `authType` is omitted, the client
defaults to `XOAUTH2`. Google SMTP access tokens need the
`https://mail.google.com/` scope. Microsoft delegated SMTP tokens use
`https://outlook.office.com/SMTP.Send`.

Probe capabilities before onboarding a provider:

```ts
const capabilities = await EdgeMailer.probe({
  host: 'smtp.example.com',
  port: 587,
  startTls: true,
  tlsPolicy: 'require-starttls',
})

console.log(capabilities.auth.mechanisms)
console.log(capabilities.extensions)
```

Provider profile helpers are available when they reduce config mistakes:

```ts
import { googleWorkspaceProfile, sesSmtpProfile } from 'edge-mailer/cloudflare'

const googleConfig = googleWorkspaceProfile({
  username: 'sender@example.com',
  accessToken: env.SMTP_XOAUTH2_ACCESS_TOKEN,
})

const sesConfig = sesSmtpProfile({
  region: 'us-east-1',
  username: env.SES_SMTP_USERNAME,
  password: env.SES_SMTP_PASSWORD,
})
```

Minimal calendar-invite payload:

```ts
await EdgeMailer.send(config, {
  from: 'sender@example.com',
  to: 'attendee@example.com',
  subject: 'Team Sync',
  text: 'Calendar invite attached.',
  icalendar: {
    summary: 'Team Sync',
    start: '20260601T140000Z',
    end: '20260601T150000Z',
    organizer: { email: 'sender@example.com' },
    attendees: [{ email: 'attendee@example.com', rsvp: true }],
  },
})
```

Calendar `start` and `end` must use matching value types: UTC DATE-TIME
(`YYYYMMDDTHHMMSSZ`) or all-day DATE (`YYYYMMDD`, with an exclusive end date).
`dtstamp`, when provided, must always be a UTC DATE-TIME (`YYYYMMDDTHHMMSSZ`),
even for all-day events. `TZID`/`VTIMEZONE` conversion, `RRULE` recurrence, and
`VALARM` reminders are not built in.

### Obtaining XOAUTH2 Credentials

Edge Mailer consumes a short-lived access token at send time. It does **not**
refresh tokens or run provider consent flows. You must obtain and rotate tokens
outside the library.

**Google Workspace** — use a user OAuth flow or domain-wide delegation scoped
to `https://mail.google.com/`.

**Microsoft 365 / Exchange Online** — use an Entra ID app with delegated
`https://outlook.office.com/SMTP.Send` permission.

**Consumer Outlook / Hotmail** — SMTP AUTH is frequently disabled and often not
re-enabled for consumer mailboxes.

#### Spam Placement

SMTP AUTH logs into a submission server. SPF, DKIM, and DMARC concern sender
and domain authentication. None of these mechanisms guarantees inbox delivery. Gmail, Outlook, and other providers weigh many
signals beyond authentication, including sender reputation, domain age, sending
patterns, content, and recipient engagement. A message accepted by the SMTP
server may still land in the spam folder or be silently dropped.

For **Google Workspace** domains, configure SPF, DKIM, and DMARC correctly when
onboarding a new sending domain. With Google as your email provider, SPF should
include `_spf.google.com`, DKIM keys are generated in the Admin console, and a
DMARC policy (starting with `p=none` for monitoring) should be published at
`_dmarc.<domain>`. Detailed DNS configuration and deliverability tuning are
outside the scope of Edge Mailer.

## Reusing A Session

Use `connect()` when one request, queue batch, or job sends more than one
message:

```ts
const mailer = await EdgeMailer.connect(config)
try {
  await mailer.send(firstEmail)
  await mailer.send(secondEmail)
} finally {
  await mailer.close()
}
```

For ordered batch results:

```ts
const results = await EdgeMailer.sendBatch(config, emails, {
  continueOnError: true,
})
```

When `continueOnError` is true, a failed message is followed by `RSET` if the
session is still usable. Connection failures close the session; subsequent
messages may also fail. If any recipient is rejected, the message body is not
submitted, even when other recipients accepted the envelope.

Use a bounded pool when one invocation needs concurrent or repeated SMTP sends:

```ts
const pool = EdgeMailer.createPool({
  ...config,
  pool: {
    maxConnections: 2,
    maxMessagesPerConnection: 50,
    idleTimeoutMs: 30_000,
  },
})

try {
  const receipt = await pool.send(email, { signal: request.signal })
  console.log(receipt.messageId)
} finally {
  await pool.close()
}
```

For Cloudflare Workers, create and close pools inside a request, queue, or
scheduled handler. Do not rely on a global SMTP socket surviving across Worker
invocations. `pool.send(email, { signal })` cancels both waiting for a pool
connection and the send itself. Cancellation also covers connect, STARTTLS
upgrade, and token callbacks. `socketTimeoutMs` bounds each socket write
(SMTP commands and streamed `DATA`) and each attachment-stream read during
`DATA`. Stalled reads abort the socket without a final `.` terminator or
`RSET`. Pools bound connections, not the wait queue; only pool wait-queue caps
(`maxWaiters`) remain deferred.

## Observation

Observation is optional and runs inside the shared SMTP core for Cloudflare and
Deno. It reports the send attempt, SMTP session stages, per-stage timings,
retry classification, and lightweight pool activity. It proves whether the
configured SMTP server accepted or rejected the message; it does not report
final inbox placement, opens, clicks, provider webhooks, bounces, or complaints.

```ts
const events = []

const receipt = await EdgeMailer.send(
  {
    ...config,
    observation: {
      mode: 'summary',
      onEvent(event) {
        events.push(event)
      },
    },
  },
  email,
)

console.log(receipt.attemptId)
console.log(receipt.durationMs)
```

Use `mode: 'transcript'` only when debugging SMTP protocol behavior. Transcript
fields redact auth payloads, message bodies, attachment content, and SMTP
address local parts by default.

```ts
try {
  await EdgeMailer.send(config, email)
} catch (error) {
  if (error instanceof SMTPError) {
    console.log(error.reason)
    console.log(error.retryHint)
    console.log(error.nextAction)
    console.log(error.toJSON())
  }
}
```

## DKIM

Set `config.dkim` only when Edge Mailer should sign outbound messages before
SMTP `DATA`:

```ts
await EdgeMailer.send(
  {
    ...config,
    dkim: {
      domainName: 'example.com',
      keySelector: 'mail',
      privateKey: env.DKIM_PRIVATE_KEY,
    },
  },
  email,
)
```

If your SMTP provider manages DKIM for a verified sending domain, leave
`config.dkim` unset. Provider-managed DKIM means the provider stores or
generates the private key and asks you to publish only the DNS TXT public key,
usually at `<selector>._domainkey.<domain>` with `p=<base64-public-key>`.

If Edge Mailer signs, `privateKey` accepts PEM PKCS#8 private keys and RSA
private keys. That private key must match the DNS TXT public key for
`dkim.keySelector` and `dkim.domainName`. The DKIM `d=` domain should align with
the visible `From:` domain when DKIM is used for DMARC. Multiple DKIM signatures
are valid, but avoid double-signing unless you intentionally need both Edge
Mailer and the provider to sign.

Edge Mailer signs with RSA-SHA256 and folds long `DKIM-Signature` headers for
SMTP line-length compliance. Local signing hashes the body before headers and
buffers the message within `limits`; single-pass `ReadableStream` attachments
are rejected. Use provider-managed DKIM for streamed attachments, or pass bounded
`Blob` / `Uint8Array` content for local signing.

The default signed header list is `from`, `to`, `subject`, `date`,
`message-id`, `mime-version`, and `content-type`; override it with
`dkim.headerFieldNames`.

## MIME Attachments

Use `{ name, email }` for non-ASCII display names; display names and subjects
are encoded as RFC 2047 UTF-8 encoded-words. Non-ASCII attachment filenames use
RFC 2231 UTF-8 parameters. Pass the original Unicode strings, not pre-encoded
header fragments.

SMTP `DATA` composition streams incrementally, with hard `MailSizeLimits` on
attachment bytes, total attachment bytes, composed message bytes, and attachment
count. Streaming is never unlimited. Use signed download links for assets beyond
your configured limits.

Attachments from strings default to the previous base64-string behavior:

```ts
attachments: [
  {
    filename: 'report.txt',
    content: btoa('report body'),
    mimeType: 'text/plain',
  },
]
```

For new binary attachments, pass raw bytes directly. `Uint8Array`,
`ArrayBuffer`, typed-array views, and `Blob` content are encoded as MIME base64
by the library; `Blob.type` is used as the content type when no `mimeType` or
`contentType` is provided. Mailer sends handle `Blob` asynchronously. Direct
`Email` callers should use `getEmailDataAsync()` for `Blob` attachments.

```ts
attachments: [
  {
    filename: 'report.pdf',
    content: reportBytes, // Uint8Array or ArrayBuffer
    mimeType: 'application/pdf',
  },
  {
    filename: 'snapshot.json',
    content: new Blob([JSON.stringify(snapshot)], {
      type: 'application/json',
    }),
  },
]
```

Use `encoding` when the attachment content is raw text:

```ts
attachments: [
  {
    filename: 'plain.txt',
    content: 'plain ascii body',
    mimeType: 'text/plain',
    encoding: '7bit',
  },
  {
    filename: 'utf8.txt',
    content: 'ümlaut body',
    mimeType: 'text/plain',
    encoding: 'quoted-printable',
  },
]
```

Inline parts use `contentId` and are wrapped in `multipart/related`:

```ts
await EdgeMailer.send(config, {
  from: 'sender@example.com',
  to: 'recipient@example.net',
  subject: 'Inline image',
  html: '<img src="cid:logo">',
  attachments: [
    {
      filename: 'logo.png',
      content: logoBase64,
      mimeType: 'image/png',
      contentId: 'logo',
      disposition: 'inline',
    },
  ],
})
```

## Bounded Streaming Attachments (`ReadableStream` / R2)

Pass an object-storage body directly; no `arrayBuffer()` or whole-file base64
conversion is needed. Here `config` is your server-side SMTP configuration and
`env.REPORTS` is an R2 bucket binding. Use provider-managed DKIM for this path:

```ts
import {
  EdgeMailer,
  MailSizeLimitError,
  SMTPError,
} from 'edge-mailer/cloudflare'

const r2Object = await env.REPORTS.get('report.pdf')
if (!r2Object) throw new Error('Report not found')

const pool = EdgeMailer.createPool({
  ...config,
  dkim: undefined, // Provider signs; do not locally sign single-pass streams.
  limits: {
    maxAttachmentBytes: 10_485_760,
    maxTotalAttachmentBytes: 20_971_520,
    maxMessageBytes: 26_214_400,
    maxAttachments: 50,
  },
})
try {
  await pool.send({
    from: 'sender@example.com',
    to: 'recipient@example.net',
    subject: 'Your report',
    text: 'Your report is attached.',
    attachments: [
      {
        filename: 'report.pdf',
        content: r2Object.body, // ReadableStream<Uint8Array>
        size: r2Object.size, // Optional raw-byte hint, not a bypass of hard limits.
        mimeType: 'application/pdf',
      },
    ],
  })
} catch (error) {
  const sizeError =
    error instanceof MailSizeLimitError
      ? error
      : error instanceof SMTPError && error.cause instanceof MailSizeLimitError
        ? error.cause
        : undefined
  if (sizeError) {
    console.error('Attachment/message rejected', sizeError.limit, sizeError.max)
  } else if (error instanceof SMTPError) {
    // Reconcile delivery_unknown with the relay before considering a retry.
    console.error(error.reason, error.retryHint, error.nextAction)
  }
  throw error // No blind retry: streams are single-pass.
} finally {
  await pool.close()
}
```

The shown values are the safe defaults: 10 MiB / 20 MiB / 25 MiB / 50.
All configured limits must be positive safe integers. Omitted tighter limits
clamp to lower caller-specified bounds; explicit contradictions throw. Attachment
limits count raw/decoded bytes; `maxMessageBytes` counts composed MIME bytes
before dot-stuffing, including headers and base64 expansion. A `size` hint can
allow early rejection, but actual streamed bytes are always bounded. Mid-stream
overflow cancels the source reader and aborts the socket without sending the final
`.` terminator. Reopen the object to obtain a fresh stream for any deliberate retry.

Local RSA DKIM requires a body hash before headers and rejects single-pass
`ReadableStream` content. Leave `config.dkim` unset for provider-managed DKIM,
or use bounded `Blob` / `Uint8Array` content within `limits` for local signing.
The SMTP HTTP samples map `SMTP_MAX_ATTACHMENT_BYTES` to `maxAttachmentBytes`,
`SMTP_MAX_TOTAL_ATTACHMENT_BYTES` to `maxTotalAttachmentBytes`,
`SMTP_MAX_MESSAGE_BYTES` to `maxMessageBytes`, and `SMTP_MAX_ATTACHMENTS` to
`maxAttachments`, plus the
independent `SAMPLE_MAX_BODY_BYTES` JSON request ceiling (1 MiB by default).
JSON cannot carry a live `ReadableStream`; integrate R2 in server-side code.

## SMTP Feature Mapping

The client uses server-advertised EHLO capabilities and only sends extension
parameters when the server advertises support or the feature is required by the
message.

Supported SMTP features:

- `AUTH PLAIN`, `AUTH LOGIN`, `AUTH CRAM-MD5`, and `AUTH XOAUTH2`
- `STARTTLS` and implicit TLS
- `PIPELINING`
- Enhanced status code parsing from server replies
- `SIZE`
- `8BITMIME` through `envelope.body`
- `SMTPUTF8` through `envelope.smtpUtf8` or non-ASCII envelope addresses
- `REQUIRETLS` through `envelope.requireTls`
- `DSN` through `dsn` defaults and per-message `dsnOverride`
- DKIM signing before `DATA`
- Multipart alternative, related, and mixed MIME composition
- Attachments from base64 strings, raw bytes, or `Blob` content with `base64`,
  `7bit`, and `quoted-printable` transfer encodings; bounded `ReadableStream`
  attachments with incremental base64 encoding

## Envelope Options

The visible message headers and SMTP envelope can differ. Use `envelope` when a
bounce address, delivery recipient set, or SMTP extension parameter should not
be inferred from headers.

```ts
await EdgeMailer.send(config, {
  from: { name: 'Product', email: 'sender@example.com' },
  to: 'visible@example.net',
  bcc: 'audit@example.net',
  envelope: {
    from: 'bounce@example.com',
    to: ['visible@example.net', 'audit@example.net'],
    body: '8BITMIME',
    smtpUtf8: true,
    requireTls: true,
  },
  subject: 'Delivery',
  text: 'Message body.',
})
```

`envelope.size` can be supplied when an upstream system already knows the DATA
size before dot-stuffing and the final SMTP terminator. For known-size content,
the client estimates MIME size before DATA and checks the relay's advertised
limit. Unsized streams cannot supply an exact pre-DATA `SIZE`; hard application
`limits` still apply to actual composed bytes while streaming. A size hint or
`envelope.size` override never disables those limits.

## DSN Options

Set session defaults with `config.dsn` and override per message with
`dsnOverride`. Edge Mailer only sends DSN SMTP parameters when the server
advertises the `DSN` extension during EHLO.

```ts
const config = {
  host: 'smtp.example.com',
  port: 587,
  startTls: true,
  credentials,
  dsn: {
    RET: { HEADERS: true },
    NOTIFY: { FAILURE: true, DELAY: true },
  },
}

await EdgeMailer.send(config, {
  from: 'sender@example.com',
  to: 'recipient@example.net',
  dsnOverride: {
    envelopeId: 'order-123',
    RET: { FULL: true },
    NOTIFY: { SUCCESS: true, FAILURE: true },
    ORCPT: 'original@example.net',
  },
  subject: 'DSN request',
  text: 'Message body.',
})
```

`ORCPT` values without an address type are sent as `rfc822;<address>`.

DSN is a request to the configured SMTP server. It is not the same as inbox
placement proof, open/click tracking, provider webhooks, or bounce/complaint
normalization. For live smoke evidence, set `SMTP_SMOKE_DSN=1` on the sample
smoke commands; the generated JSON artifact records the requested DSN metadata,
SMTP acceptance result, observed capabilities, and whether `DSN` was advertised.

## Error Handling

SMTP failures throw `SMTPError` when the failure is known to come from the SMTP
conversation.

```ts
try {
  await EdgeMailer.send(config, email)
} catch (error) {
  if (error instanceof SMTPError) {
    console.log(error.stage)
    console.log(error.command)
    console.log(error.responseCode)
    console.log(error.enhancedStatusCode)
    console.log(error.transient)
  }
  throw error
}
```

Use `responseCode` and `enhancedStatusCode` for provider-specific routing, and
use the stage, reason, and retry hint together. A missing final DATA reply is
`delivery_unknown`: the server may already have accepted the message. Reconcile
the attempt before retrying. See [USE-CASES.md](USE-CASES.md) for queue guidance.

### Retry routing reference

| Failure / routing fields                                                                     | Application action                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reason: 'delivery_unknown'`                                                                 | Hold and reconcile with provider logs using message/attempt IDs before any retry, regardless of other hints.                                                                        |
| `retryHint: 'retry'`, e.g. explicit transient rejection, `connect_failed`, or `rate_limited` | Retry only a known non-accepted attempt, with backoff, a finite budget, and a fresh attachment stream.                                                                              |
| `auth_expired_token` / `nextAction: 'refresh_token'`                                         | Refresh outside the library; retry only after fixing the token and checking the attempt outcome.                                                                                    |
| `auth_failed`, `auth_invalid_scope`, `auth_disabled`, or `tls_failed`                        | Follow `check_credentials`, `check_server_policy`, or `check_starttls`; stop automatic retries until configuration is corrected.                                                    |
| Sender/recipient/DATA rejection or `unsupported_extension`                                   | Inspect response code and `nextAction` (`check_sender`, `check_recipient`, `check_message`, `reduce_message_size`, or `check_server_policy`); permanent failures are not retryable. |
| `aborted`, `client_closed`, or `retryHint: 'unknown'`                                        | Do not blindly retry; reconcile if submission might have occurred. `nextAction: 'none'` is not proof of non-delivery.                                                               |
| `MailSizeLimitError` directly or in `SMTPError.cause`                                        | Inspect `limit`, `max`, and `actual`; reduce content or use a download link. Do not retry the unchanged message.                                                                    |

Treat `reason`, `retryHint`, `nextAction`, stage, and response code together;
hints do not override ambiguous acceptance. Log selected status fields only,
not raw server responses, tokens, bodies, or recipient lists.

## AI Agent Integration Prompt

```text
Integrate Edge Mailer 0.9.0 into this app using CLIENT-INTEGRATION.md and
.agents/skills/edge-mailer/SKILL.md. Install with pnpm add edge-mailer for Workers,
or deno add jsr:@sparticle9/edge-mailer for Deno, and select the matching import.
Keep SMTP config and credentials server-side; choose the provider helper and
explicit TLS/auth policy. Add an onboarding probe() (no message submission).
Set bounded limits for attachment bytes, total bytes, composed MIME bytes, and
count; pass AbortSignal and close sessions/pools in finally. If R2 or another
ReadableStream attachment is needed, pass its body and size, use provider-managed
DKIM, and reopen it for a deliberate retry. Handle direct/wrapped MailSizeLimitError.
Route SMTPError.reason/retryHint/nextAction without parsing strings; persist
attempt/message IDs and reconcile delivery_unknown before retrying. Run local
checks with synthetic data and report results. Do not access secret files,
deploy, or send real email without authorization for the specific action.
```

## SMTP Core Verification

The SMTP core suite uses Nodemailer's `smtp-server` package as a real local
SMTP server. It validates the shared SMTP session logic against server-side
SMTP parsing for AUTH, TLS, STARTTLS, PIPELINING, SIZE, 8BITMIME, SMTPUTF8,
REQUIRETLS, DSN, and RSET recovery.

```sh
pnpm run test:smtp-core
```

Run the full local verification set:

```sh
pnpm test -- --run
pnpm run test:smtp-core
pnpm run build
pnpm run check:deno
pnpm run test:deno
```

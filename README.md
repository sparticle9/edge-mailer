# Edge Mailer

Edge Mailer is a serverless SMTP submission toolkit for applications that need
to send through existing SMTP infrastructure from modern edge runtimes.

The current implementation supports Cloudflare Workers and Deno as first-class
runtimes. It is production-proven in real Worker SMTP workloads, while the public
API remains versioned as a `0.x` prerelease surface.

Install from npm for Cloudflare Workers and Node-compatible build pipelines:

```sh
pnpm add edge-mailer
```

Use the JSR package for Deno:

```sh
deno add jsr:@sparticle9/edge-mailer
```

## Why use it?

Send transactional email from Cloudflare Workers or Deno using SMTP
infrastructure you already control. Keep the same message API across both
runtimes, with zero third-party runtime dependencies, typed receipts and errors,
TLS, attachments, and calendar invites.

Good first projects are contact-form notifications, queued account emails,
small scheduled reports, and booking invitations. See [USE-CASES.md](USE-CASES.md)
for recipes, retry decisions, and the application responsibilities for each.

Start with the runnable [contact form](https://github.com/sparticle9/edge-mailer/tree/main/sample/contact-form)
or [durable D1 outbox](https://github.com/sparticle9/edge-mailer/tree/main/sample/durable-outbox).
They include setup, abuse checks or retry/reconciliation policy, and
[0.8.5 scenario verdicts](https://github.com/sparticle9/edge-mailer/blob/main/sample/VERDICTS-0.8.5.md).
The starters live in the repository; npm and JSR contain the SMTP library and docs.

## First send

Call this from your server-side application after authorizing the action.
Supply SMTP settings through runtime secrets:

```ts
import { EdgeMailer } from 'edge-mailer/cloudflare'

const receipt = await EdgeMailer.send(
  {
    host: env.SMTP_HOST,
    port: 587,
    startTls: true,
    tlsPolicy: 'require-starttls',
    credentials: {
      username: env.SMTP_USERNAME,
      password: env.SMTP_PASSWORD,
    },
  },
  {
    from: 'sender@example.com',
    to: 'recipient@example.net',
    subject: 'Your report is ready',
    text: 'Your report is ready to view.',
  },
)

console.log({
  attemptId: receipt.attemptId,
  responseCode: receipt.responseCode,
})
```

For Deno, import `DenoMailer` from `jsr:@sparticle9/edge-mailer/deno` and use
`DenoMailer.send` with the same arguments. The default npm entrypoint imports
`cloudflare:sockets` and does not run in plain Node.js.

A receipt confirms SMTP server acceptance, not inbox delivery. Keep SMTP
credentials on the server, and never turn this snippet into an unauthenticated
public send endpoint. Runnable samples are linked below.

## Upgrading to 0.8

Authenticated connections now require TLS unless you explicitly opt into
`opportunistic` or `no-starttls` policy for a controlled plaintext server.
Servers that omit AUTH are rejected when credentials were supplied. Message
metadata rejects control characters and requires bare mailbox addresses; use
`{ name, email }` for display names. HTTP samples require `SAMPLE_SEND_TOKEN`.
The new `delivery_unknown` error reason must be reconciled before retrying.
See [SECURITY.md](SECURITY.md) for trust boundaries.

## Scope & maintenance boundary

### Supported & proven today

What works out of the box, with zero third-party runtime dependencies:

- Direct SMTP over implicit TLS (`465`) and STARTTLS (`587` / `2525`) from
  Cloudflare Workers (`edge-mailer`, `edge-mailer/cloudflare`) and Deno CLI /
  self-hosted Deno (`edge-mailer/deno`, `jsr:@sparticle9/edge-mailer/deno`).
- `PLAIN`, `LOGIN`, `CRAM-MD5`, and token-only `XOAUTH2`, including UTF-8
  credentials and caller-ordered `authType` preferences, with required-TLS-by-default
  safety.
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
- Single sends, reusable sessions (`connect`), batches (`sendBatch` / `sendMany`
  with `RSET` recovery), and bounded pools (`createPool`). `AbortSignal`
  cancellation covers connect, pool acquisition, STARTTLS upgrade, token callbacks,
  and sends.
- Multipart MIME: text, HTML, custom headers, CC/BCC, Reply-To, outbound threading,
  RFC 2047 UTF-8 display names/subjects, RFC 2231 UTF-8 attachment filenames, and
  raw byte / `Blob` / inline CID attachments. See the practical
  [bounded R2 streaming example](CLIENT-INTEGRATION.md#bounded-streaming-attachments-readablestream--r2).
- UTF-8 `.ics` calendar invites (`REQUEST` / `CANCEL` / `PUBLISH`), folded
  RSA-SHA256 DKIM signing, structured receipts/errors (including
  `delivery_unknown`), and redacted observation hooks.

Production-proven in real Worker SMTP workloads, backed by automated Workers,
real local SMTP/TCP, D1 starter, package-archive, and Deno test suites. This is
not a universal provider or inbox-placement guarantee. Use [`probe()`](#capability-probe)
and the repository's [smoke scripts](#smoke-and-dsn-evidence) to qualify your own
SMTP relay; see [DEVELOPMENT.md](https://github.com/sparticle9/edge-mailer/blob/main/DEVELOPMENT.md)
for local checks and reporting guidance.

### Yet to be done — known limits, not actively scheduled

These are demand-driven enhancements, not a committed roadmap:

- **Richer iCalendar semantics:** `.ics` generation covers UTC timestamps
  (`YYYYMMDDTHHMMSSZ`) and all-day dates (`YYYYMMDD`), with matching start/end
  value types. `TZID` / `VTIMEZONE` conversion, `RRULE` recurrence, and
  `VALARM` reminders are not built in.
- **High-fanout pool controls & stream-source deadlines:** pools bound
  `maxConnections`, support `AbortSignal` cancellation, and enforce per-write
  `socketTimeoutMs` deadlines on SMTP commands and streamed `DATA`. Pool
  wait-queue caps (`maxWaiters`) and attachment-source read deadlines remain
  deferred; bound slow attachment streams with `AbortSignal` (such as
  `AbortSignal.timeout(...)`).
- **Additional runtime adapters & post-2027 Deno evaluation:** runtimes with native
  outbound TCP/STARTTLS can integrate via `EdgeSocketConnector`. The Deno adapter
  remains supported through Deno's announced October 2027 maintenance window and
  will be re-evaluated afterward.
- **Community provider compatibility reports:** profile helpers exist for Google
  Workspace, Microsoft 365, SES SMTP, Yandex, and custom relays. Reproducible
  provider reports and PRs with concrete success criteria remain welcome.

### Out of scope — permanent non-goals

- Provider HTTP REST SDK wrappers or multi-provider routers (Resend, SendGrid,
  Postmark, SES HTTP, Gmail REST, Microsoft Graph).
- OAuth consent flows, refresh-token storage, or secret custody.
- Inbound email, POP3/IMAP, mailbox polling, or MIME parsing.
- Webhook receivers, bounce/complaint normalization, suppression lists, open/click
  tracking, templating engines, or campaign management.
- Runtimes without outbound TCP sockets (Vercel Edge, browsers), Cloudflare
  Workers port `25`, or plain Node.js runtime support on the default
  `cloudflare:sockets` entrypoint.

See [CLIENT-INTEGRATION.md](CLIENT-INTEGRATION.md) for runtime imports, SMTP
options, envelope/DSN usage, and real-server functional verification. The
[maintenance posture](#maintenance-posture) below describes ongoing support.
A sectioned `env.example` at the repo root covers common SMTP, XOAUTH2, DSN,
sample, and Graph showcase scenarios.

## Repository Shape

The npm and JSR packages ship the library build/source, core docs, `llms.txt`,
and the Edge Mailer agent skill. They intentionally do not ship runnable sample
apps or internal tests.

- `src/`: the package implementation and public runtime entrypoints.
- `sample/`: runnable OSS Worker/Deno apps with deploy and live-smoke
  instructions. Treat these as user-facing examples and integration starters.
- `test/`: internal verification suites for protocol, runtime boundaries, and
  regression coverage. Do not use this folder as user documentation.
- `scripts/`: release checks, local smoke helpers, and package maintenance.

## Capability Probe

Probe a provider before sending mail:

```ts
const capabilities = await EdgeMailer.probe({
  host: 'smtp.example.com',
  port: 587,
  startTls: true,
  tlsPolicy: 'require-starttls',
})
```

The probe connects, reads the greeting, sends `EHLO`, upgrades STARTTLS when
configured and advertised, reports capabilities, and closes without
authenticating or sending mail.

Provider profile helpers set conservative SMTP defaults without owning OAuth
consent, token refresh, or provider-native REST APIs:

```ts
import { googleWorkspaceProfile } from 'edge-mailer/cloudflare'

const config = googleWorkspaceProfile({
  username: 'sender@example.com',
  accessToken: env.SMTP_XOAUTH2_ACCESS_TOKEN,
})
```

## Smoke And DSN Evidence

Runtime smokes verify SMTP server acceptance, not inbox placement. Enable
best-effort DSN capture when you want a machine-readable artifact from live
smokes:

```sh
SMTP_SMOKE_DSN=1 pnpm run test:smoke:cloudflare
SMTP_SMOKE_DSN=1 pnpm run test:smoke:deno
```

The smoke requests `RET=HDRS` and `NOTIFY=SUCCESS,FAILURE,DELAY` with a unique
`ENVID`, then writes JSON under `smoke-artifacts/` by default. The artifact
includes the generated `ENVID`, accepted/rejected recipients, response code,
attempt duration, message id, observed EHLO capabilities, and whether the SMTP
server advertised `DSN`.

If the server does not advertise `DSN`, Edge Mailer still sends normally and
records `dsnAdvertised: false`; it does not force unsupported SMTP extension
parameters. DSN capture does not run a mailbox poller, webhook receiver, bounce
normalizer, or inbox-placement check.

## Runtime Entrypoints

Use the default import or Cloudflare subpath for Cloudflare Workers:

```ts
import { EdgeMailer } from 'edge-mailer/cloudflare'
```

The default npm entrypoint is Cloudflare-compatible and imports
`cloudflare:sockets`; it is not intended to load directly in plain Node.js.

Use the Deno subpath for Deno:

```ts
import { DenoMailer } from 'jsr:@sparticle9/edge-mailer/deno'
```

Runnable samples and deploy quickstarts live in [sample](https://github.com/sparticle9/edge-mailer/tree/main/sample):

- [sample/cloudflare-worker-smtp](https://github.com/sparticle9/edge-mailer/tree/main/sample/cloudflare-worker-smtp)
- [sample/deno-smtp](https://github.com/sparticle9/edge-mailer/tree/main/sample/deno-smtp)

## Runtime Matrix

| Capability              | Cloudflare Workers                                                                                                                | Deno CLI / self-hosted runtime                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Import path             | `edge-mailer/cloudflare`                                                                                                          | `edge-mailer/deno`                                 |
| Runtime class           | `EdgeMailer`                                                                                                                      | `DenoMailer`                                       |
| Socket backend          | `cloudflare:sockets`                                                                                                              | `Deno.connect`, `Deno.connectTls`, `Deno.startTls` |
| Direct SMTP             | Yes, outbound TCP sockets                                                                                                         | Yes, Deno TCP/TLS sockets                          |
| Port `587` STARTTLS     | Yes                                                                                                                               | Yes                                                |
| Port `465` implicit TLS | Yes                                                                                                                               | Yes                                                |
| Port `25`               | Not supported by Cloudflare Workers                                                                                               | Not recommended; provider/runtime policy may vary  |
| Auth                    | `PLAIN`, `LOGIN`, `CRAM-MD5`, `XOAUTH2`                                                                                           | `PLAIN`, `LOGIN`, `CRAM-MD5`, `XOAUTH2`            |
| SMTP extensions         | `PIPELINING`, `SIZE`, `8BITMIME`, `SMTPUTF8`, `REQUIRETLS`, `DSN`                                                                 | Same shared SMTP core                              |
| Message features        | Text, HTML, custom headers, CC/BCC, reply-to, outbound threading headers, inline/CID attachments, raw byte/Blob attachment inputs | Same shared MIME/message builder                   |
| Pooling and batch       | Bounded pool, `send`, `sendBatch`, `sendMany`                                                                                     | Same API and behavior                              |
| DKIM                    | RSA DKIM signing before `DATA`                                                                                                    | Same DKIM implementation                           |
| Smoke status            | Automated Worker tests; prior live acceptance, not rerun for every release                                                        | Automated local Deno SMTP tests                    |
| Status                  | First-class edge runtime support                                                                                                  | First-class edge runtime support                   |

Cloudflare Workers is the only supported hosted deployment target. Following
[the Deno team joining Cloudflare](https://deno.com/blog/cloudflare)
([Cloudflare announcement](https://blog.cloudflare.com/deno-joins-cloudflare/)),
the Deno runtime is scheduled for a 12-month maintenance window (through October 2027) before sunsetting active core development; Edge Mailer is keeping its Deno
runtime adapter and npm/JSR distribution for now and will re-evaluate as the
ecosystem evolves.

## Maintenance posture

Edge Mailer is a feature-complete, low-maintenance core. Reproducible
protocol/runtime bug fixes, security fixes, and Workers/Deno compatibility
updates continue on the latest release line. This is a community project
without a commercial SLA; demand-driven enhancements above are not actively
scheduled.

See [USE-CASES.md](USE-CASES.md) for workflow recipes and application
responsibilities. Keep application concurrency bounded and qualify your relay
before production use.

## Contributing and security

See [CONTRIBUTING.md](https://github.com/sparticle9/edge-mailer/blob/main/CONTRIBUTING.md)
for local checks and contribution guidance, and [SECURITY.md](SECURITY.md) for
private vulnerability reporting. Licensed under [MIT](LICENSE).

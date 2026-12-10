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

## Use with an AI coding agent

Give your agent [llms.txt](llms.txt) and the packaged
[Edge Mailer skill](.agents/skills/edge-mailer/SKILL.md), then paste:

```text
Integrate Edge Mailer 0.9.0 into this existing Worker or Deno app. Read llms.txt,
.agents/skills/edge-mailer/SKILL.md, and CLIENT-INTEGRATION.md first. Select the
runtime import and provider profile, use required TLS, probe() before onboarding,
bounded limits and AbortSignal. Keep secrets server-side. Handle MailSizeLimitError
and reconcile delivery_unknown before retrying. Verify locally; do not deploy
or send live email unless I authorize that action and its target/recipient.
```

## Upgrading to 0.9

Version 0.9 adds bounded streaming attachments and `MailSizeLimits`. Review
[streaming and size-limit integration](CLIENT-INTEGRATION.md#bounded-streaming-attachments-readablestream--r2)
when upgrading: existing oversized messages can now be rejected. Handle
`MailSizeLimitError`, including when wrapped in `SMTPError.cause`, and reopen
single-pass streams for any deliberate retry. Local DKIM cannot sign single-pass
`ReadableStream` attachments; use provider-managed DKIM or bounded replayable content.

### Earlier 0.8 security changes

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
- **High-fanout pool controls:** pools bound `maxConnections` and support
  `AbortSignal` cancellation. `socketTimeoutMs` bounds each socket write (SMTP
  commands and streamed `DATA`) and each attachment-stream read during `DATA`.
  Stalled reads abort the socket without a final `.` terminator or `RSET`.
  Only pool wait-queue caps (`maxWaiters`) remain deferred.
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

| Capability              | Cloudflare Workers                                                                                                                                     | Deno CLI / self-hosted runtime                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Import path             | `edge-mailer/cloudflare`                                                                                                                               | `edge-mailer/deno`                                 |
| Runtime class           | `EdgeMailer`                                                                                                                                           | `DenoMailer`                                       |
| Socket backend          | `cloudflare:sockets`                                                                                                                                   | `Deno.connect`, `Deno.connectTls`, `Deno.startTls` |
| Direct SMTP             | Yes, outbound TCP sockets                                                                                                                              | Yes, Deno TCP/TLS sockets                          |
| Port `587` STARTTLS     | Yes                                                                                                                                                    | Yes                                                |
| Port `465` implicit TLS | Yes                                                                                                                                                    | Yes                                                |
| Port `25`               | Not supported by Cloudflare Workers                                                                                                                    | Not recommended; provider/runtime policy may vary  |
| Auth                    | `PLAIN`, `LOGIN`, `CRAM-MD5`, `XOAUTH2`                                                                                                                | `PLAIN`, `LOGIN`, `CRAM-MD5`, `XOAUTH2`            |
| SMTP extensions         | `PIPELINING`, `SIZE`, `8BITMIME`, `SMTPUTF8`, `REQUIRETLS`, `DSN`                                                                                      | Same shared SMTP core                              |
| Message features        | Text, HTML, custom headers, CC/BCC, reply-to, outbound threading headers, inline/CID attachments, raw byte/Blob and bounded ReadableStream attachments | Same shared MIME/message builder                   |
| Pooling and batch       | Bounded pool, `send`, `sendBatch`, `sendMany`                                                                                                          | Same API and behavior                              |
| DKIM                    | RSA DKIM signing before `DATA`                                                                                                                         | Same DKIM implementation                           |
| Smoke status            | Automated Worker tests; prior live acceptance, not rerun for every release                                                                             | Automated local Deno SMTP tests                    |
| Status                  | First-class edge runtime support                                                                                                                       | First-class edge runtime support                   |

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

---
name: edge-mailer
description: Use when building or integrating Edge Mailer SMTP sends from Cloudflare Workers or Deno.
---

# Edge Mailer Skill

Use this skill for `edge-mailer`, a serverless SMTP submission toolkit for
Cloudflare Workers and Deno.

## Import Paths

- Cloudflare Workers: `import { EdgeMailer } from 'edge-mailer/cloudflare'`
- Deno: `import { DenoMailer } from 'edge-mailer/deno'`
- JSR Deno: `import { DenoMailer } from 'jsr:@sparticle9/edge-mailer/deno'`

## Safe Defaults

- Prefer port `587`, `startTls: true`, and `tlsPolicy: 'require-starttls'`.
- Use port `465`, `secure: true`, and `tlsPolicy: 'require-tls'` for implicit
  TLS providers.
- Pass an `AbortSignal` from request, queue, cron, or agent cancellation paths;
  use `pool.send(email, { signal })` to cancel pool acquisition and sending.
- Use `probe(config)` before onboarding a new SMTP provider.
- Use structured `SMTPError.reason`, `retryHint`, and `nextAction` instead of
  parsing error strings. Reconcile `delivery_unknown` before retrying.
- Keep sample tokens on the server; HTTP samples deny requests when no token is configured.

## Scope & maintenance boundary

### Supported & proven today

- Zero third-party runtime dependencies; direct SMTP from Workers
  (`edge-mailer` / `edge-mailer/cloudflare`) and Deno CLI / self-hosted Deno
  (`edge-mailer/deno` / `jsr:@sparticle9/edge-mailer/deno`).
- Implicit TLS (`465`), STARTTLS (`587` / `2525`), and required TLS by default
  for authenticated connections.
- `PLAIN`, `LOGIN`, `CRAM-MD5`, token-only `XOAUTH2`, UTF-8 credentials,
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
- Capability-aware `PIPELINING`, `SIZE`, `8BITMIME`, `SMTPUTF8`,
  `REQUIRETLS`, `DSN`, and no-send `probe()`.
- Single sends, `connect` sessions, `sendBatch` / `sendMany` with `RSET`
  recovery, bounded `createPool` connections, and `AbortSignal` cancellation
  across connect, pool acquisition, STARTTLS upgrade, token callbacks, and sends.
- Multipart text/HTML, custom headers, CC/BCC, Reply-To, outbound threading,
  RFC 2047 UTF-8 display names/subjects, RFC 2231 UTF-8 attachment filenames,
  raw byte / `Blob` / inline CID attachments, UTF-8 `.ics`
  (`REQUEST` / `CANCEL` / `PUBLISH`), and folded RSA-SHA256 DKIM.
- Structured receipts/errors (including `delivery_unknown`) and redacted
  observation hooks.

Production-proven in real Worker SMTP workloads; backed by automated Workers,
real local SMTP/TCP, D1 starter, package-archive, and Deno test suites. Qualify
each relay using `probe()` and the repository's smoke scripts
(`pnpm run test:smoke:cloudflare`, `pnpm run test:smoke:deno`, or
`pnpm run test:smoke:smtp`). SMTP acceptance does not guarantee inbox placement.

### Yet to be done — known limits, not actively scheduled

- iCalendar supports UTC `YYYYMMDDTHHMMSSZ` and all-day `YYYYMMDD` with
  matching start/end types. `TZID` / `VTIMEZONE` conversion, `RRULE`
  recurrence, and `VALARM` reminders are not built in.
- Pools bound `maxConnections` and support cancellation. `socketTimeoutMs`
  bounds each socket write (SMTP commands and streamed `DATA`) and each
  attachment-stream read during `DATA`. Stalled reads abort the socket without
  a final `.` terminator or `RSET`. Only high-fanout pool wait-queue caps
  (`maxWaiters`) remain deferred.
- Additional runtimes need native outbound TCP/STARTTLS and an
  `EdgeSocketConnector` adapter. The Deno adapter remains supported through
  Deno's announced October 2027 maintenance window and will be re-evaluated
  afterward.
- Provider helpers exist for Google Workspace, Microsoft 365, SES, Yandex, and
  custom relays. Reproducible community compatibility reports and PRs with
  concrete success criteria remain welcome.

These enhancements are demand-driven, not a committed roadmap.

### Out of scope — permanent non-goals

- Provider HTTP REST SDK wrappers or multi-provider routers (Resend, SendGrid,
  Postmark, SES HTTP, Gmail REST, Microsoft Graph).
- OAuth consent flows, refresh-token storage, or secret custody.
- Inbound email, POP3/IMAP, mailbox polling, or MIME parsing.
- Webhook receivers, bounce/complaint normalization, suppression lists,
  open/click tracking, templating engines, or campaign management.
- Runtimes without outbound TCP (Vercel Edge, browsers), Workers port `25`,
  or plain Node.js runtime support on the default `cloudflare:sockets`
  entrypoint.

### Maintenance posture

Feature-complete, low-maintenance core: reproducible protocol/runtime bug fixes,
security fixes, and Workers/Deno compatibility updates continue on the latest
release line. This is a community project without a commercial SLA.

## Integration guardrails

- Keep runtime-specific code behind Cloudflare or Deno entrypoints.
- Keep runnable samples under `sample/`.
- Keep OAuth, secret custody, and permanent non-goals outside the OSS core.
- Do not read or print `.env` secrets unless an explicitly authorized live
  smoke requires them.
- Consult `README.md` for the canonical scope and maintenance boundary,
  `CLIENT-INTEGRATION.md` for API details, and `CHANGELOG.md` for release history.

## Checks

Run targeted checks first, then release checks:

```sh
pnpm test -- --run
pnpm run test:smtp-core
pnpm run build
pnpm run check:deno
pnpm run test:deno
```

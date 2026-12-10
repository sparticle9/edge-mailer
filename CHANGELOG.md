# edge-mailer

## 0.9.0

- Add the provider compatibility/profile reference matrix, align integration and
  deployment guides for bounded 0.9.0 streaming, and upgrade the packaged agent
  skill, `llms.txt`, and copy-paste integration/deployment prompts.

- Add bounded streaming SMTP `DATA` composition for `ReadableStream<Uint8Array>`
  and `Blob` attachments (`Email.streamMessageChunks()`,
  `Email.streamSmtpDataChunks()`, `Email.estimateMessageSize()`,
  `Email.hasStreamAttachment()`, and optional `EmailAttachment.size` hints),
  with incremental 57-byte-stride `base64`, `7bit`, and `quoted-printable`
  encoding plus byte-level CRLF normalization and RFC 5321 dot-stuffing.
- Add developer-configurable hard size limits (`MailSizeLimits`,
  `DEFAULT_MAIL_SIZE_LIMITS`, `MailSizeLimitError`, `resolveMailSizeLimits`) on
  `EdgeMailerOptions` and `EmailStreamOptions`, enforcing bounded defaults
  (10 MiB per attachment, 20 MiB total attachments, 25 MiB composed message,
  50 attachments) and rejecting unbounded or contradictory configurations.
- Enforce per-chunk `socketTimeoutMs` deadlines and `AbortSignal` cancellation
  on both socket writes and attachment-stream reads during `DATA`; immediately
  abort the TCP socket and cancel the source stream without sending the final
  `.` terminator or `RSET` on mid-`DATA` overflow, timeout, or cancellation.
- Reject single-pass `ReadableStream` attachments when local RSA DKIM signing is
  configured (recommending provider-managed DKIM or bounded `Blob`/`Uint8Array`
  within `limits`), and strictly validate base64 string attachment alphabet,
  padding, and quartet structure before computing decoded byte counts.
- Expose configurable deployment and sample size-limit env variables
  (`SMTP_MAX_ATTACHMENT_BYTES`, `SMTP_MAX_TOTAL_ATTACHMENT_BYTES`,
  `SMTP_MAX_MESSAGE_BYTES`, `SMTP_MAX_ATTACHMENTS`, `SAMPLE_MAX_BODY_BYTES`) in
  `scripts/deploy/config.mjs`, `sample/http.ts`, and the Cloudflare/Deno SMTP
  samples (including `413` enforcement on Cloudflare `/dry-run`).
- Expand `scripts/check-package.mjs` external ESM/CJS TypeScript consumer checks
  to cover streaming and size-limit exports, and update `test/tsconfig.json` for
  strict test typechecking under `@cloudflare/vitest-plugin`.

## 0.8.7

- Support `AbortSignal` cancellation across `SmtpConnectionPool` acquisition,
  queued waiters, in-flight pool connects, and `sendMany()` (`continueOnError`
  now stops immediately when aborted).
- Add timeout and abort guards to `STARTTLS` socket upgrades and async `XOAUTH2`
  token callbacks; skip sending `QUIT` on already-failed or inactive sessions
  and abort cleanly when `probe()` fails during initialization.
- Encode SMTP `AUTH` payloads (`PLAIN`, `LOGIN`, `CRAM-MD5`, `XOAUTH2`) as UTF-8
  before base64, deduplicate advertised `AUTH` mechanisms, honor caller
  `authType` preference order, and reject empty recipient envelopes before
  `MAIL FROM`.
- Enforce non-empty recipients and case-insensitive singleton MIME headers in
  `Email`; emit unquoted RFC 2047 UTF-8 display names and `<= 75`-char folded
  encoded-words; emit RFC 2231 UTF-8 attachment filename parameters.
- Fold emitted `DKIM-Signature` headers for RFC 5322 line-length safety (verified
  with independent Web Crypto RSA-SHA256 2048/4096-bit tests) and validate
  matching iCalendar `DATE` / `DATE-TIME` formats, UTC `DTSTAMP`, real calendar
  dates, and `end > start`.
- Document the steady-state scope and maintenance boundary (_Supported & proven
  today_, _Yet to be done_, _Out of scope_, and _Maintenance posture_), remove
  stale Deno Deploy references, and group Dependabot updates monthly with pinned
  Node 24 / TypeScript 6 ignores.

## 0.8.6

- Re-export `type { EdgeSocketConnector }` from `.`, `./cloudflare`, and `./deno`
  to preserve external ESM and CJS declaration inference.
- Validate packed npm archive export targets and external ESM/CJS TypeScript
  consumer compilation in `scripts/check-package.mjs`.
- Upgrade pinned development tooling (`mise.toml`, `@cloudflare/vitest-plugin`,
  Wrangler, Vite, Vitest, TypeScript 6, and `tsup` 9) with zero runtime
  dependencies and clean dependency audit.
- Focus repository sample deployment automation on configurable Cloudflare
  Workers hosting and add post-deployment verification guides; note continued
  Deno CLI runtime support during Deno's 12-month maintenance window in `README.md`.
- Align historical changelog entries for `0.7.0`, `0.7.5`, and `0.8.0`.

## 0.8.5

### Runnable application starters

- Add a Cloudflare contact form with browser UI, fixed sender/recipient, validated
  Reply-To, Turnstile hostname/action verification, honeypot, and atomic D1 limits.
- Add a D1 outbox with authenticated enqueue/status APIs, idempotency conflict
  checks, atomic claims, attempt history, acceptance persistence, bounded retries,
  dead-letter states, and conservative handling of uncertain sends and crashes.
- Document clean-clone setup, secret delivery, deployment, operator reconciliation,
  retention and business-transaction boundaries. Starters remain repository-only.
- Validate 26 starter scenarios plus a real TCP lost-DATA-acknowledgement test;
  include starter type/bundle checks in the release gate. No core API changes.

## 0.8.0

- Require TLS by default when authenticating; reject missing AUTH rather than
  silently continuing without authentication. Explicit plaintext policy remains
  available for controlled local SMTP servers.
- Reject SMTP/MIME metadata injection, escape quoted parameters, normalize DATA
  line endings, discard pre-TLS buffered replies, and bound server responses.
- Check advertised SIZE limits, measure SIZE before dot-stuffing, preserve empty
  reverse paths, and avoid entering DATA after a failed pipelined envelope.
- Classify missing final DATA replies as `delivery_unknown`; propagate one-shot
  send cancellation through connection setup.
- Support UTF-8 calendar attachments and octet-based folding; validate calendar
  metadata and mark all-day dates explicitly.
- Require HTTP sample tokens, bound request bodies, and reject malformed JSON.
- Add first-send and use-case guidance, contribution and security reporting docs,
  automated pull-request CI, package-content checks, and patched dev tooling.

- Add abortable connect/send/batch operations, explicit TLS policy controls,
  no-send capability probing, and receipt TLS mode metadata.
- Add provider profile helpers for Google Workspace, Microsoft 365, SES SMTP,
  Yandex SMTP, and custom SMTP.
- Upgrade the Cloudflare Worker sample with health, capability probe, dry-run,
  and send routes.
- Add `llms.txt` and a repo-local Edge Mailer agent skill artifact.

Migration: use bare mailbox addresses or `{ name, email }` objects and single-line
header values. Set a sample token before using HTTP endpoints. Handle
`delivery_unknown` without blindly retrying. Review explicit plaintext TLS policy
settings before upgrading.

## 0.7.5

- Add ICS calendar invite support (`icalendar` attachment generation).

## 0.7.0

- Add SMTP `XOAUTH2` authentication support.
- Add typed outbound threading metadata (`Message-ID`, `In-Reply-To`, `References`).
- Add opt-in DSN smoke capture, sectioned `env.example`, and Microsoft Graph send showcase docs.

## 0.6.5

- Add lightweight SMTP observation events, redacted transcript summaries, stable
  attempt IDs, and JSON-safe receipt/error output.
- Add compact failure reasons, retry hints, and next-action metadata for SMTP
  errors.
- Add opt-in DSN capture for live smoke scripts. Smokes can request DSN,
  record SMTP acceptance and observed server capabilities, and write a local
  JSON artifact without adding mailbox polling or webhook receivers.
- Keep disabled observation lightweight with lazy session/pool IDs and no
  telemetry backend dependency.

## 0.6.1

- Add JSR module documentation for public entrypoints.
- Add JSDoc for exported symbols to improve generated API documentation.

## 0.6.0

- Start public prerelease versioning at `v0.6.0`.
- Publish the Cloudflare Workers SMTP toolkit as `edge-mailer` on npm.
- Publish the Deno-compatible source package as `@sparticle9/edge-mailer` on JSR.
- Include Cloudflare Workers as the production baseline and Deno CLI / Deno Deploy v2 as experimental runtime support.

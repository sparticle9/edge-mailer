# edge-mailer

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

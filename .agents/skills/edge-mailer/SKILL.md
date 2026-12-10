---
name: edge-mailer
description: Integrate or deploy Edge Mailer SMTP from Cloudflare Workers or Deno with required TLS, bounded attachments, and explicit retry policy.
---

# Edge Mailer 0.9 Integration Skill

Use this skill for direct SMTP submission. Inspect the existing app, runtime,
package manager, and authorization scope first. Preserve its secret workflow.
The skill ships in npm and JSR; runnable samples and verification commands below
require the [source repository](https://github.com/sparticle9/edge-mailer).

## 1. Install and choose the runtime

```sh
# Cloudflare Workers application
pnpm add edge-mailer
# Deno application
deno add jsr:@sparticle9/edge-mailer
```

- Workers: `import { EdgeMailer } from 'edge-mailer/cloudflare'`.
- Deno: `import { DenoMailer } from 'jsr:@sparticle9/edge-mailer/deno'`.
  Use the same methods on `DenoMailer`; npm consumers can use `edge-mailer/deno`.
- The default npm entrypoint imports `cloudflare:sockets`; it does not run in
  plain Node.js, browsers, or runtimes without outbound TCP. Workers block port 25.

## 2. Configure and probe before sending

Keep host, credentials, sender and recipient policy server-owned. Select
`sesSmtpProfile`, `googleWorkspaceProfile`, `microsoft365Profile`,
`yandexSmtpProfile`, or `customSmtpProfile` from the same runtime entrypoint.
See the [provider matrix](../../../CLIENT-INTEGRATION.md#provider-compatibility--profile-reference)
for endpoints, auth overrides and account prerequisites. Helpers are tested
configuration defaults, not live-provider guarantees.

```ts
import { EdgeMailer, customSmtpProfile } from 'edge-mailer/cloudflare'

const config = {
  ...customSmtpProfile({
    host: env.SMTP_HOST,
    port: 587,
    secure: false,
    startTls: true,
    tlsPolicy: 'require-starttls',
    username: env.SMTP_USERNAME,
    password: env.SMTP_PASSWORD,
    authType: ['plain', 'login'],
  }),
  signal: AbortSignal.timeout(30_000),
}
const capabilities = await EdgeMailer.probe(config)
// Inspect capabilities.auth.mechanisms and capabilities.extensions.
// Probe skips AUTH and message submission; qualify credentials via an authorized smoke.
```

For implicit TLS use `port: 465`, `secure: true`, `startTls: false`, and
`tlsPolicy: 'require-tls'` together. For 587/2525 require STARTTLS. Never weaken
TLS to work around a failure. OAuth consent, token refresh, and custody belong
to the application. Pass a fresh `AbortSignal` for each request/job (a completed
probe's deadline may already be expired). `pool.send(email, { signal })` also
cancels acquisition. Keep Worker sessions/pools inside the invocation and close
in `finally`; bound application concurrency as pools do not cap waiter count.

## 3. Bound every attachment and message

```ts
import { EdgeMailer, type MailSizeLimits } from 'edge-mailer/cloudflare'

const limits = {
  maxAttachmentBytes: 10_485_760,
  maxTotalAttachmentBytes: 20_971_520,
  maxMessageBytes: 26_214_400,
  maxAttachments: 50,
} satisfies MailSizeLimits

// config: server-owned SMTP settings; object: a fetched R2 object (check for null).
// signal: cancellation/deadline owned by this request or job.
await EdgeMailer.send(
  { ...config, dkim: undefined, limits }, // Provider-managed DKIM for streams.
  {
    from: 'sender@example.com',
    to: 'recipient@example.net',
    subject: 'Report',
    text: 'Your report is attached.',
    attachments: [
      { filename: 'report.pdf', content: object.body, size: object.size },
    ],
  },
  { signal },
)
```

`object.body` is a `ReadableStream<Uint8Array>`; `size` is an optional raw-byte
hint, never a bypass of actual byte limits. Limits are positive safe integers;
omitted tighter limits clamp to lower supplied bounds, explicit contradictions
throw. Defaults are 10 MiB per attachment, 20 MiB total, 25 MiB composed MIME,
and 50 attachments. MIME limits include headers/base64 expansion before
dot-stuffing. Mid-stream overflow cancels the reader and aborts the socket
without the final `.` terminator. Reopen streams before deliberate retries.
Local DKIM rejects single-pass streams; use bounded `Blob` / `Uint8Array` for
local signing instead. JSON endpoints cannot accept a live stream.

The SMTP HTTP samples expose `SMTP_MAX_ATTACHMENT_BYTES`,
`SMTP_MAX_TOTAL_ATTACHMENT_BYTES`, `SMTP_MAX_MESSAGE_BYTES`, and
`SMTP_MAX_ATTACHMENTS`. Their independent `SAMPLE_MAX_BODY_BYTES` JSON ceiling
is 1 MiB by default. These env adapters are sample code, not automatic library
configuration; contact-form/outbox have their own smaller input policies.

## 4. Route structured failures

Import `SMTPError` and `MailSizeLimitError` from your runtime entrypoint.
Check `error instanceof MailSizeLimitError` and, for SMTP failures,
`error instanceof SMTPError && error.cause instanceof MailSizeLimitError`.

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

## 5. Choose the deployment workflow

These paths are relative to the repository root; samples are not in packages.
Use only the deployment/credential/send authority already granted by the user.

- **SMTP HTTP service:** `sample/cloudflare-worker-smtp/README.md` and
  [sample/deploy/README.md](https://github.com/sparticle9/edge-mailer/blob/main/sample/deploy/README.md).
  Prepare the explicit ignored `.env.deploy.cloudflare` from
  `sample/deploy/cloudflare.env.example`. Validate from repo root with
  `pnpm deploy:setup cloudflare --env-file .env.deploy.cloudflare --repo OWNER/REPO`.
  Add `--apply` to upload the allowlisted GitHub secret (this does not deploy),
  then run `gh workflow run deploy-cloudflare.yml --repo OWNER/REPO` on the
  default branch. Health/401 verification sends zero emails. Only opt in to
  `-f send_test_email=true` for one authorized recipient/send. Keep
  `SAMPLE_SEND_TOKEN` server-side; token holders can choose recipients.
- **Public contact form:**
  [sample/contact-form/README.md](https://github.com/sparticle9/edge-mailer/blob/main/sample/contact-form/README.md).
  Work in `sample/contact-form`; create D1, replace `database_id` in
  `wrangler.jsonc`, apply migrations, configure fixed `MAIL_FROM`/`MAIL_TO`,
  `PUBLIC_ORIGIN` and Turnstile. Deliver `SMTP_USERNAME`, `SMTP_PASSWORD`,
  `TURNSTILE_SECRET_KEY`, `RATE_LIMIT_SECRET` via Worker secrets, then deploy.
  Preserve Turnstile validation, fixed routing, and durable rate limits.
- **Durable notifications:**
  [sample/durable-outbox/README.md](https://github.com/sparticle9/edge-mailer/blob/main/sample/durable-outbox/README.md).
  Work in `sample/durable-outbox`; create D1, replace the database ID, apply
  migrations, configure sender and SMTP, and deliver `SMTP_USERNAME`,
  `SMTP_PASSWORD`, `OUTBOX_TOKEN` as Worker secrets. Deploy with the cron
  consumer. Preserve idempotency keys, bounded retry budgets, and the `unknown`
  reconciliation policy; cron can send pending mail after deployment.

The shared workflow deploys only the SMTP sample. Starter local secrets use
ignored `.dev.vars`; never print, commit, or put secrets in argv/client bundles.
Keep a recoverable source in the deployer's secret system. Upload and deployment
are separate mutations; local checks do not establish runtime health or delivery.

## 6. Verify and report

From the source repo, using pinned tools:

```sh
mise exec -- pnpm install --frozen-lockfile
pnpm run test:deploy
pnpm run test:starters
pnpm run check:starters
pnpm run release:dry-run
```

The full release gate includes protocol/runtime tests, build, Deno checks, npm
archive checks and JSR dry-run; it does not publish or send external mail.
Only with explicit live-send authorization run `pnpm run test:smoke:cloudflare`
(one email), `pnpm run test:smoke:deno` (one), or `pnpm run test:smoke:smtp`
(three). These scripts use the repo's existing direnv/env workflow; do not read
secret files or run them as ordinary local tests. Reconcile unconfirmed sends
before retrying. Report local checks, deployment, SMTP acceptance, and mailbox
receipt separately; never infer one from another.

## Scope boundaries

Keep runtime-specific imports and samples separate from the core. No provider
HTTP SDK/router, OAuth lifecycle, inbound email/IMAP/POP3, MIME parsing,
webhooks, bounce normalization, tracking, templating or campaign management.
Calendar support is UTC/all-day only; no timezone conversion/recurrence/reminders.
Do not modify infrastructure, issue credentials, publish, or send mail beyond
explicit task scope. Use synthetic `example.com` / `example.net` addresses in
committed examples. Read [README.md](../../../README.md),
[CLIENT-INTEGRATION.md](../../../CLIENT-INTEGRATION.md), and
[SECURITY.md](../../../SECURITY.md) for the complete contract.

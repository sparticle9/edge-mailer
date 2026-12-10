# Edge Mailer Samples

This folder contains runnable SMTP samples for the two supported runtime lanes.
It also includes application starters for Cloudflare Workers.
Each runtime folder has local smoke guidance. Hosted deployment targets
Cloudflare Workers only; the Deno sample remains a local/self-hosted runtime example.

`sample/` is deliberately different from `test/`: samples are user-facing,
deployable starting points for real SMTP credentials, while `test/` is the
internal regression suite. Samples live in the OSS repository for DX and
copy/adapt workflows, but they are not shipped inside the npm or JSR package.

| Runtime            | Folder                                           | Live deploy target              | Direct SMTP support                                | Current proof                                                                    |
| ------------------ | ------------------------------------------------ | ------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------- |
| Cloudflare Workers | [cloudflare-worker-smtp](cloudflare-worker-smtp) | `workers.dev` or a Worker route | `cloudflare:sockets` outbound TCP                  | Automated Worker tests; historical live acceptance, not a 0.9.0 provider verdict |
| Deno               | [deno-smtp](deno-smtp)                           | Local / self-hosted Deno        | `Deno.connect`, `Deno.connectTls`, `Deno.startTls` | Local Deno SMTP tests                                                            |

## Fast Path

Choose one runtime:

- Use Cloudflare Workers when your application already runs on Workers or you
  want a small hosted mail sender on `workers.dev`.
- Use Deno when you want a plain Deno server locally or on your own host.

Common SMTP environment names live in the root `env.example`.
Copy the section you need into a local env file and fill in values.

The core SMTP smoke/sample section covers:

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USERNAME=sender@example.com
SMTP_PASSWORD=secret
SMTP_FROM=Edge Mailer <sender@example.com>
SMTP_TO=recipient@example.net
TEST_RECIPIENT_EMAIL=recipient@example.net
SMTP_AUTH_TYPE=plain,login
```

For token-only XOAUTH2, use the XOAUTH2 section from `env.example` and set
`SMTP_AUTH_TYPE=xoauth2` with `SMTP_XOAUTH2_ACCESS_TOKEN` instead of
`SMTP_PASSWORD`.

Recommended hosted sample protection:

```env
SAMPLE_SEND_TOKEN=generate-a-long-random-token
```

Optional DKIM self-signing environment names:

```env
DKIM_DOMAIN=example.com
DKIM_SELECTOR=mail
DKIM_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

Set these only when Edge Mailer should sign before SMTP delivery. If your SMTP
provider manages DKIM, it keeps the private key and gives you only the DNS TXT
public key (`p=...`); leave `DKIM_PRIVATE_KEY` unset.

## GitHub Actions deployment

[Deploy the Cloudflare SMTP sample from an explicit `.env.deploy.cloudflare` file](deploy), with one
CLI upload and a manual workflow run. Live SMTP sending is an optional checkbox.

## Application starters

These starters use the current library. The linked 0.8.5 verdicts are historical
evidence, not fresh 0.9.0 deployment or delivery checks.

- [Contact form](contact-form): browser UI, fixed recipient/sender, validated
  Reply-To, Turnstile, HMAC IP keys, and durable submission limits.
- [Durable outbox](durable-outbox): authenticated enqueue/status, D1 work queue,
  atomic claims, acceptance receipts, retry budget, and reconciliation runbook.
- [Scenario verdicts](VERDICTS-0.8.5.md): reproducible success/failure evidence and
  the limits of the validation.

Run `pnpm run test:starters` and `pnpm run check:starters` from the repository root.
These checks use no real SMTP credentials and send no external email.

## 0.9.0 bounds and provider setup

Use the [provider matrix](../CLIENT-INTEGRATION.md#provider-compatibility--profile-reference)
to select a profile, then `probe()` and an explicitly authorized smoke to
qualify your own tenant/relay. SMTP HTTP samples expose
`SMTP_MAX_ATTACHMENT_BYTES`, `SMTP_MAX_TOTAL_ATTACHMENT_BYTES`,
`SMTP_MAX_MESSAGE_BYTES`, `SMTP_MAX_ATTACHMENTS`, and the separate
`SAMPLE_MAX_BODY_BYTES` JSON ceiling; see each runtime guide for defaults.
Programmatic R2/`ReadableStream` attachments use `limits` and an optional `size`
hint with provider-managed DKIM. JSON requests cannot contain live streams.
Contact-form/outbox deliberately accept smaller text-only payloads and do not
consume those SMTP sample env overrides.

## Runtime Guides

- [Cloudflare Worker sample](cloudflare-worker-smtp)
- [Deno sample](deno-smtp)

Both guides keep credentials in ignored local files and upload SMTP credentials
as runtime secrets. Do not put SMTP passwords, OAuth tokens, API tokens, or DKIM
private keys in source files or committed config.

## Optional DSN Smoke Capture

Live smokes can request SMTP Delivery Status Notifications when the configured
server advertises `DSN`:

```sh
SMTP_SMOKE_DSN=1 pnpm run test:smoke:smtp
SMTP_SMOKE_DSN=1 pnpm run test:smoke:cloudflare
SMTP_SMOKE_DSN=1 pnpm run test:smoke:deno
```

When enabled, the smoke adds a unique `ENVID`, requests `RET=HDRS` and
`NOTIFY=SUCCESS,FAILURE,DELAY`, and writes a JSON capture under
`smoke-artifacts/` by default. The capture records SMTP acceptance, generated
message IDs, requested DSN options, and whether observation saw the server
advertise `DSN`. It does not poll a mailbox, receive webhooks, or prove inbox
placement.

Set `SMTP_SMOKE_DSN_OUTPUT=/path/to/file.json` to choose a capture path. A later
GitHub Actions smoke workflow can upload this JSON as an artifact once live SMTP
secrets are configured for CI.

## Expected Smoke Emails

| Smoke command                                               | Expected emails                                                                                                                                                             |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run test:smoke:cloudflare`                            | 1 email to `SMTP_TO` or `TEST_RECIPIENT_EMAIL`: subject `[edge-mailer sample] cloudflare-<ISO timestamp>`                                                                   |
| Cloudflare live smoke in `cloudflare-worker-smtp/README.md` | 2 emails to `SMTP_TO` or `TEST_RECIPIENT_EMAIL`: subjects `[edge-mailer sample] cloudflare-<ISO timestamp>` and `[edge-mailer sample] Cloudflare rich MIME <ISO timestamp>` |
| `pnpm run test:smoke:deno`                                  | 1 email to `SMTP_TO` or `TEST_RECIPIENT_EMAIL`: subject `[edge-mailer smoke] deno-<ISO timestamp>`                                                                          |

## AI Agent Prompt

Use this prompt with a local AI coding assistant after filling local secret
values:

```text
Use the Edge Mailer sample in this folder. Do not print or commit secrets.
Read .agents/skills/edge-mailer/SKILL.md and the runtime-specific README. Use
required TLS, bounded limits, and the provider matrix. Run local checks first.
Within my explicitly authorized target/recipient scope, deploy and verify health
and unauthenticated rejection. Send live mail only if opted in, state the expected
email count first, and reconcile delivery_unknown before retrying. Report SMTP
acceptance separately from mailbox receipt.
```

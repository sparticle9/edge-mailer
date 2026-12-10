# Deno SMTP Sample

Deno sample for `edge-mailer/deno` using `Deno.connect`,
`Deno.connectTls`, and `Deno.startTls`. It runs locally with Deno CLI or on
your own Deno host. Deno Deploy is no longer a supported hosting target.

## Hosted deployment

For hosting, use the Cloudflare sample and its repeatable `.env.*` → GitHub
secret → deployment flow in the [shared deployment guide](../deploy).
Setup requires no GitHub settings-page
entry. The workflows check health/auth by default; sending one test email is opt-in.
After the run succeeds, follow [After deployment](../deploy/README.md#4-after-deployment)
for the URL, first real email, backend integration, and troubleshooting.

## Provider onboarding

Select endpoints/auth using the [provider matrix](../../CLIENT-INTEGRATION.md#provider-compatibility--profile-reference).
Use `probe()` for TLS/EHLO, then an authorized live smoke for authentication and
SMTP acceptance. Automated suites do not establish live compatibility with your
tenant. Never automatically repeat a send after `delivery_unknown` or an
unconfirmed HTTP result. These guides use the 0.9.0 bounded streaming core;
[R2/stream integration](../../CLIENT-INTEGRATION.md#bounded-streaming-attachments-readablestream--r2)
is server-side code, not a JSON upload format.

## Env

Start from the root `env.example` and copy the sections you need into a local
ignored env file.

The commands below use the root ignored `.env` through the existing direnv
workflow. An ignored `sample/deno-smtp/.env.production` is an optional storage
location; these commands do not automatically load that file. Deliver its
settings through your host environment if you use it.

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USERNAME=sender@example.com
SMTP_PASSWORD=secret
TEST_RECIPIENT_EMAIL=recipient@example.net
SMTP_AUTH_TYPE=plain,login
SAMPLE_SEND_TOKEN=generate-a-long-random-token
```

For XOAUTH2, set `SMTP_AUTH_TYPE=xoauth2` and
`SMTP_XOAUTH2_ACCESS_TOKEN=<access-token>` instead of `SMTP_PASSWORD`.

Optional runtime env:

```env
SMTP_FROM=sender@example.com
SMTP_REPLY_TO=reply@example.com
SMTP_POOL_MAX_CONNECTIONS=1
SMTP_POOL_MAX_MESSAGES_PER_CONNECTION=20
SMTP_POOL_IDLE_TIMEOUT_MS=1000
SMTP_RESPONSE_TIMEOUT_MS=30000
SMTP_SOCKET_TIMEOUT_MS=30000
DKIM_DOMAIN=example.com
DKIM_SELECTOR=mail
DKIM_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

Set `DKIM_*` only for Edge Mailer self-signing. If your SMTP provider manages
DKIM, it keeps the private key and gives you only the DNS TXT public key
(`p=...`); leave `DKIM_PRIVATE_KEY` unset. For self-signing, publish the public
key matching `DKIM_PRIVATE_KEY` at
`<DKIM_SELECTOR>._domainkey.<DKIM_DOMAIN>`.

This sample owns `deno.json`; the package root intentionally does not.

### Optional size limits

| Parameter                         | Default             | Meaning                                                              |
| --------------------------------- | ------------------- | -------------------------------------------------------------------- |
| `SMTP_MAX_ATTACHMENT_BYTES`       | `10485760` (10 MiB) | Raw/decoded bytes per attachment                                     |
| `SMTP_MAX_TOTAL_ATTACHMENT_BYTES` | `20971520` (20 MiB) | Combined raw/decoded attachment bytes                                |
| `SMTP_MAX_MESSAGE_BYTES`          | `26214400` (25 MiB) | Composed MIME bytes, including base64 expansion, before dot-stuffing |
| `SMTP_MAX_ATTACHMENTS`            | `50`                | Attachment count                                                     |
| `SAMPLE_MAX_BODY_BYTES`           | `1048576` (1 MiB)   | HTTP JSON request body bytes                                         |

These optional runtime parameters must be decimal positive safe integers.
SMTP overrides map to `EdgeMailerOptions.limits`; if none are set, library
defaults apply. Omitted tighter limits clamp to lower caller-specified bounds.
Explicit limits must satisfy per-attachment ≤ total attachment ≤ message bytes.
Streaming is always bounded, never unlimited. A mid-stream overflow cancels the
source reader and aborts the socket without the final `.` terminator.
`SAMPLE_MAX_BODY_BYTES` is independent of SMTP limits: oversized JSON returns
HTTP 400 with the configured byte ceiling. JSON cannot carry a live stream;
use server-side code for streamed object-storage attachments.

Local RSA DKIM hashes the body before headers and rejects single-pass
`ReadableStream` attachments. Use provider-managed DKIM for streams (leave
`DKIM_*` unset), or bounded `Blob` / `Uint8Array` content for local signing.
See [bounded streaming integration](../../CLIENT-INTEGRATION.md#bounded-streaming-attachments-readablestream--r2).

## Local Smoke

```sh
direnv exec . sh -c 'cd sample/deno-smtp && deno task smoke'
```

Expected email:

| Count | Recipient                           | Subject                                    |
| ----- | ----------------------------------- | ------------------------------------------ |
| 1     | `SMTP_TO` or `TEST_RECIPIENT_EMAIL` | `[edge-mailer smoke] deno-<ISO timestamp>` |

The local smoke sends text, HTML, custom headers, and
`edge-mailer-smoke.txt` as a raw-byte attachment through a bounded pool.

To request and capture SMTP DSN evidence during the local smoke:

```sh
SMTP_SMOKE_DSN=1 direnv exec . sh -c 'cd sample/deno-smtp && deno task smoke'
```

This writes a JSON capture under `smoke-artifacts/` by default. The capture
records the generated `ENVID`, requested `RET/NOTIFY` values, SMTP acceptance,
and whether observation saw the server advertise `DSN`.

## Local HTTP Server

```sh
direnv exec . sh -c 'cd sample/deno-smtp && deno task serve'
```

SMTP acceptance means the provider accepted the message. Inbox placement still
depends on provider queueing, sender policy, spam filtering, and mailbox rules.
DSN smoke capture is best-effort evidence only; it does not run a webhook or
mailbox receiver.

## Notes

- Set `SAMPLE_SEND_TOKEN` before using the HTTP endpoints. Missing or invalid tokens return 401. Keep the token on your server; add application authorization and rate limits before exposing a user-facing mail feature.
- Deno docs: [Deno.connectTls](https://docs.deno.com/api/deno/~/Deno.connectTls), [Deno.startTls](https://docs.deno.com/api/deno/~/Deno.startTls).
- [Deno's announcement](https://deno.com/blog/cloudflare) retires its hosting platform separately from the runtime and JSR. Hosted deployment here uses Cloudflare Workers.

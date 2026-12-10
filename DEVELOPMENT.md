# Development

## 0.9.0 integration checklist

Use the [provider profile matrix](CLIENT-INTEGRATION.md#provider-compatibility--profile-reference)
and [agent skill](.agents/skills/edge-mailer/SKILL.md) when onboarding an app.
Probe TLS/EHLO first; live smokes below send real mail and require explicit
recipient authorization. Protocol tests are not provider-specific live verdicts.
For attachments, set `limits`, handle direct/wrapped `MailSizeLimitError`, and
follow the [bounded streaming recipe](CLIENT-INTEGRATION.md#bounded-streaming-attachments-readablestream--r2).
Keep `ReadableStream` plus `size` server-side, use provider-managed DKIM for
streams, and reconcile `delivery_unknown` before opening a new stream to retry.

## Quickstart

Configure the Worker compatibility date:

```toml
compatibility_date = "2026-10-19"
```

Edge Mailer uses Workers-native APIs and does not require `nodejs_compat`.

Use `EdgeMailer` from a Cloudflare Worker:

```ts
import { EdgeMailer } from 'edge-mailer/cloudflare'

export default {
  async fetch(request, env) {
    // Call only after application authorization; never expose an open relay.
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
        from: { name: 'Edge Mailer', email: 'sender@example.com' },
        to: 'recipient@example.net',
        subject: 'SMTP from Cloudflare Workers',
        text: 'Hello from Edge Mailer.',
        html: '<p>Hello from <strong>Edge Mailer</strong>.</p>',
      },
    )

    return Response.json({ ok: true, messageId: receipt.messageId })
  },
}
```

Use `DenoMailer` from Deno:

```ts
import { DenoMailer } from 'jsr:@sparticle9/edge-mailer/deno'

const env = { SMTP_PASSWORD: Deno.env.get('SMTP_PASSWORD') }

const receipt = await DenoMailer.send(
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
    subject: 'SMTP from Deno',
    text: 'Hello from Edge Mailer.',
  },
)

console.log(receipt.messageId)
```

For Queue consumers and scheduled jobs, follow the outcome table and outbox
requirements in [USE-CASES.md](USE-CASES.md). Scope sessions to a Worker
invocation and close them in `finally`; handle permanent errors and ambiguous
DATA outcomes explicitly before enabling queue retries.

SMTP failures throw `SMTPError` when the error came from the SMTP session.

```ts
import { EdgeMailer, SMTPError } from 'edge-mailer/cloudflare'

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

Use the error stage, reason and retry hint together. A missing final DATA reply
is `delivery_unknown`; a boolean transient flag alone is not a retry policy.

## Local Checks

Install the exact Node, pnpm and Deno versions from `mise.toml`, then install
dependencies from the lockfile:

```sh
mise install
mise exec -- pnpm install --frozen-lockfile
```

Run the commands below inside `mise exec -- <command>` unless the pinned tools
are already active in your shell. CI, release and sample-deployment workflows
read the same mise configuration; they do not select floating runtime versions.

The Workers test integration uses `@cloudflare/vitest-plugin` (the renamed
Workers pool) with Vitest 5 and Vite 8. TypeScript stays on the latest 6.x
compiler because tsup's declaration bundler needs the legacy JavaScript compiler
API removed in TypeScript 7. Node types follow Node 24 rather than the latest
non-LTS Node major. Development-only Undici and Zod patches remain in
`pnpm-workspace.yaml` until upstream Workers tools include the fixed versions.

Run the unit tests:

```sh
pnpm test -- --run
```

Run the SMTP core tests against a real local SMTP server:

```sh
pnpm run test:smtp-core
```

Run Deno checks:

```sh
pnpm run check:deno
pnpm run test:deno
```

The Deno sample owns its own `sample/deno-smtp/deno.json`; the repo root does
not use a root Deno config.

Build the package:

```sh
pnpm run build
```

Format the repo:

```sh
pnpm run format
```

## Release Management

Public releases use SemVer with `vX.Y.Z` GitHub releases. The package version
must stay in sync across `package.json`, `jsr.json`, the Git tag, npm, and JSR.

Run the local release gate from a clean committed worktree (JSR dry-run rejects
uncommitted changes):

```sh
pnpm run release:dry-run
```

`release:check` also guards package shape: `llms.txt` and the Edge Mailer skill
must be included, while `sample/` and `test/` stay repo-only. Use
`npm pack --dry-run --json` before publishing and review the file list; it
should contain `dist`, public docs, `llms.txt`, the skill file, and package
metadata, not local samples, tests, smoke artifacts, reference checkouts, or
secrets.

Future release notes and version bumps should start with Changesets:

```sh
pnpm changeset
pnpm run version
```

Publishing is triggered by publishing a GitHub Release with the matching tag.
The workflow publishes to npm and JSR using existing trusted publisher links;
no local publish or registry token is needed. Review the exact release commit,
wait for CI, then publish the matching tag through GitHub. If one registry
succeeds and the other fails, inspect the workflow logs before retrying; never
change source under an already published version.

## Test Layout

`test/` is internal verification. It proves library behavior and runtime
boundaries; it is not a user-facing integration template and is not included in
the npm or JSR package. Tests are grouped by runtime purpose:

- `test/unit/`: Cloudflare-pool Vitest unit tests and runtime boundary checks.
- `test/smtp-core/`: Node Vitest tests for shared SMTP session behavior against
  a real local SMTP server.
- `test/deno/`: Deno-native connector tests.
- `test/cloudflare-worker/`: Wrangler Worker smoke harness used by the SMTP
  smoke script.

## Runtime Samples

`sample/` is user-facing runnable material. These apps are kept in the OSS repo
so users can deploy or adapt them, but they are not part of the npm/JSR package
payload. Sample code may use local env files and deployment configs; test code
should remain focused on assertions and regression coverage.

Run the Cloudflare Worker sample from the repo root:

```sh
pnpm run test:smoke:cloudflare
```

Run the Deno direct SMTP smoke from the repo root:

```sh
pnpm run test:smoke:deno
```

Run the Deno HTTP sample locally:

```sh
direnv exec . sh -c 'cd sample/deno-smtp && deno task serve'
```

Runtime sample quickstarts and hosted deployment commands live in
[sample](sample), [sample/cloudflare-worker-smtp](sample/cloudflare-worker-smtp),
and [sample/deno-smtp](sample/deno-smtp).

Cloudflare Workers is the only supported hosting target. Deno's
[October 9, 2026 announcement](https://deno.com/blog/cloudflare) gives Deno Deploy
six more months of operation before shutdown; this repo no longer supplies its
deployment workflow or credential bundle. Deno CLI checks, the runtime adapter,
and JSR package distribution remain in place. Public workflows and examples stay
account-neutral; deployment accounts and credentials are operator configuration,
not part of the public package.

## SMTP Core Server Suite

`pnpm run test:smtp-core` starts a local SMTP server with Nodemailer's
`smtp-server` package. This is a real SMTP parser/server for the shared SMTP
core and covers AUTH, including XOAUTH2, implicit TLS, STARTTLS, PIPELINING,
SIZE, 8BITMIME, SMTPUTF8, REQUIRETLS, DSN, and RSET recovery without using
external credentials.

## SMTP Smoke

Put real smoke credentials in local `.env`; `.envrc` loads them through direnv.
Do not commit real credentials. For a commented starter, copy the root
`env.example` and fill only the sections you need for the scenario you are
running.

```env
SMTP_HOST=smtp.example.com
SMTP_USERNAME=sender@example.com
SMTP_PASSWORD=secret
TEST_RECIPIENT_EMAIL=recipient@example.net
SMTP_AUTH_TYPE=plain,login
SMTP_POOL_MAX_CONNECTIONS=1
SMTP_POOL_MAX_MESSAGES_PER_CONNECTION=20
```

For XOAUTH2 smoke, use `SMTP_AUTH_TYPE=xoauth2` and
`SMTP_XOAUTH2_ACCESS_TOKEN` instead of `SMTP_PASSWORD`. Tokens must stay in
local env/secret storage and are never printed by the smoke scripts.

Run the smoke harness:

```sh
pnpm run test:smoke:smtp
```

The smoke harness starts a local Wrangler Worker, sends through port `587`
with STARTTLS, then sends through port `465` with implicit TLS.

Expected emails for `pnpm run test:smoke:smtp`:

| Count | Recipient                           | Subject                                              |
| ----- | ----------------------------------- | ---------------------------------------------------- |
| 1     | `SMTP_TO` or `TEST_RECIPIENT_EMAIL` | `[edge-mailer smoke] 587 text <ISO timestamp>`       |
| 1     | `SMTP_TO` or `TEST_RECIPIENT_EMAIL` | `[edge-mailer smoke] 587 html <ISO timestamp>`       |
| 1     | `SMTP_TO` or `TEST_RECIPIENT_EMAIL` | `[edge-mailer smoke] 465 attachment <ISO timestamp>` |

## Reports

When reporting a delivery or compatibility issue, include:

- Runtime: local Wrangler, deployed Cloudflare Worker, or another target.
- Edge Mailer commit SHA.
- SMTP provider and port, for example `smtp.example.com:587`.
- TLS mode: implicit TLS, STARTTLS, or plaintext test server.
- Auth method requested and auth method advertised by the server.
- Redacted config with passwords, tokens, and recipient PII removed.
- The structured `SMTPError` fields: `stage`, `command`, `response`,
  `responseCode`, `reason`, `retryHint`, and `nextAction`. Redact the response
  text; servers may reflect sensitive input.
- Whether the failure is reproducible with `pnpm run test:smoke:smtp`.

Never share SMTP passwords, OAuth tokens, private keys, or full recipient lists
in reports.

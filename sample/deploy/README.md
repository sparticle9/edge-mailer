# Deploy the Cloudflare SMTP sample with GitHub Actions

One explicit `.env.deploy.cloudflare` file, one GitHub secret upload, then a manual
workflow run. No settings-page data entry or private branch is needed. This
workflow deploys the existing [Cloudflare](../cloudflare-worker-smtp) SMTP sample.
The contact-form/D1 outbox starters retain their own deployment guides.
Cloudflare Workers is the only supported hosting target. Deno CLI compatibility
and npm/JSR distribution remain separate from the retired Deno Deploy integration.

## 1. Fill a local deployment file

Use Node 24, pnpm, and an authenticated GitHub CLI account with permission to set
secrets and run workflows in **your own repository**. The deployment workflows
must exist on that repository's default branch. A fork or independently copied
repository works; you must enable Actions if your repository has them disabled.

```sh
pnpm install --frozen-lockfile
cp sample/deploy/cloudflare.env.example .env.deploy.cloudflare
```

The `.env.deploy.cloudflare` file is already ignored. Supply scoped provider
credentials, your SMTP settings, a single test
recipient you control, and a `SAMPLE_SEND_TOKEN` of at least 32 characters.
`openssl rand -hex 32` generates an appropriate sample token. Do not use the
SMTP password as that token. The deployed SMTP endpoints allow token holders to
choose message recipients; keep this token on trusted servers.

Cloudflare needs a token for the selected account with Workers Scripts Write and
Account Settings Read. By default the workflow deploys to `workers.dev`, without
zone/DNS changes. Choose the account explicitly in `CLOUDFLARE_ACCOUNT_ID` and use a
dedicated `CLOUDFLARE_WORKER_NAME`, not another service's Worker. No owner account
or credentials are embedded in this public repository.

Optionally set `CLOUDFLARE_CUSTOM_DOMAIN=mail.example.com` to add a
[Workers Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
in a zone on that account. Use a bare hostname, without `https://` or a path.
Use credentials authorized for the selected zone and custom-domain operation;
deployment changes DNS/routing. Verification uses that exact custom domain,
not a `workers.dev` URL from the command output. The sample's existing
`workers.dev` alias remains enabled; a custom domain alone is not an Access
security boundary. `SAMPLE_SEND_TOKEN` protects sends on both hostnames.

To move accounts later, explicitly change the account ID, scoped API token,
Worker name if needed, and custom domain in your private deployment file, then
validate and replace the GitHub bundle. The sample has no D1/KV data to migrate;
the contact-form and outbox starters do. A new deployment does not remove the
old Worker, revoke its tokens, or move your domain/data. Check the destination's
plan and resources separately; changing an account ID does not enable Workers Paid.

The reader uses Node's dotenv parser: **no shell execution, variable expansion,
or implicit loading of the root `.env`**. Quote values containing `#` or spaces.
For multiline DKIM keys, use a quoted multiline value or the sample's literal
`\n` representation. `SMTP_USER` and `TEST_RECIPIENT_EMAIL`
are accepted aliases for existing setups.

## 2. Validate and upload

```sh
# Checks the file without contacting GitHub or a provider. Prints no values.
pnpm deploy:setup cloudflare --env-file .env.deploy.cloudflare --repo OWNER/REPO

# Uploads only the allowlisted settings as one encrypted GitHub Actions secret.
pnpm deploy:setup cloudflare --env-file .env.deploy.cloudflare --repo OWNER/REPO --apply
```

Use `--gh ghx` if your workstation routes GitHub accounts with `ghx`. Every upload
specifies the repository explicitly; the helper never switches your CLI account.
The normal `gh` command is the default for community users.

GitHub stores `EDGE_MAILER_CLOUDFLARE_DEPLOY`, an allowlisted JSON bundle, not the original
file. Unrelated entries (including GitHub tokens and other provider keys) are
excluded. Values pass through stdin to `gh secret set`, not command arguments.
Running setup again replaces that target's bundle. It does **not** deploy.

## 3. Run the deployment

```sh
gh workflow run deploy-cloudflare.yml --repo OWNER/REPO
```

Or select **Deploy cloudflare sample** in Actions and
choose **Run workflow**. Use `ghx` in place of `gh` on workstations that require
account routing. Deployments are restricted to the default branch; other branch
runs are skipped. Deployments for the same target run serially.

Each workflow deploys, discovers the application URL, checks configured/protected
health, and confirms unauthenticated POST returns 401. It prints a sanitized
verdict and the deployed URL. By default it sends **zero emails**.

To send exactly one SMTP test message to your configured recipient:

```sh
gh workflow run deploy-cloudflare.yml --repo OWNER/REPO -f send_test_email=true
```

The checkbox is also available in the Actions UI. Test sends are never retried
automatically. If the result is unconfirmed, inspect provider logs before rerunning
a workflow with sending enabled. SMTP acceptance is reported separately; mailbox
receipt is not checked. Manually confirm the test message in your destination
mailbox when you need delivery evidence.

## Secret delivery and recovery

| Location                                      | Contents and ownership                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Your secret manager / local explicit env file | Source values, owned and recoverable by the deployer                                               |
| GitHub Actions repository secret              | One target-specific deployment bundle; a delivery copy                                             |
| Runner temporary directory                    | Runtime-only file, private permissions, removed on success/failure                                  |
| Cloudflare Worker                             | SMTP and sample runtime settings; provider deployment credentials excluded                         |
| Public Git repository/package                 | Generic workflows, helper code and blank/example templates only                                    |

The exact allowlist is in [`config.mjs`](../../scripts/deploy/config.mjs).
TLS is required on ports 465, 587 or 2525. The active password/OAuth mechanism is
always explicit. GitHub secrets are not a recovery source: keep the source values
in your normal credential system and repeat setup after moving repositories.
No particular secret manager is required by these scripts.
The helper disables Wrangler's implicit dotenv loading with `--env-file /dev/null`;
the selected bundle supplies deployment credentials and the runtime-only secrets
file. A local `.env` cannot silently select a different deployment account.

Rotation is two steps: update/upload the local bundle, then run deployment.
Provider updates are additive: omitted runtime settings are **not deleted**.
Explicitly remove retired credentials/settings in the provider when appropriate,
particularly after changing authentication mechanisms. The sample's explicit
auth type prevents an old password from silently taking precedence over OAuth.

Workflows, helper code and dependencies with access to credentials must be
trusted. Keep deployment secrets out of PR jobs, review default-branch changes,
and configure additional GitHub protections if your collaboration model needs
them. Raw provider CLI output is deliberately withheld because it may contain
runtime settings; errors identify the failed stage. Use the provider dashboard
or a private local session for detailed troubleshooting. The deployed URL is
printed in public Actions logs.

## Verification

`pnpm run test:deploy` tests validation, allowlisting, stdin upload, temporary-file
cleanup, rejection of retired hosting targets, and opt-in sending.
Provider/GitHub operations use controlled test doubles;
there are no live credential or deployment calls in these tests. They are also
part of the regular release checks. The workflows need live credentials to prove
actual provider deployment; local tests alone do not establish that verdict.

References: [GitHub secret CLI](https://cli.github.com/manual/gh_secret_set),
[Wrangler deployment](https://developers.cloudflare.com/workers/wrangler/commands/),
[Deno's hosting retirement announcement](https://deno.com/blog/cloudflare).

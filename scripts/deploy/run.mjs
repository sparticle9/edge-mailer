import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deploymentConfig, runtimeEnv } from './config.mjs'

class DeploymentError extends Error {}

export async function verifyDeployment(
  url,
  token,
  sendTestEmail,
  request = fetch,
) {
  const origin = new URL(url)
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new DeploymentError('Deployment returned an invalid HTTPS origin')
  const health = await request(origin, {
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  let data
  try {
    data = await health.json()
  } catch {
    throw new DeploymentError('Deployment health returned invalid JSON')
  }
  if (!health.ok || !data.configured || !data.protected)
    throw new DeploymentError('Deployment health/configuration check failed')
  const denied = await request(origin, {
    method: 'POST',
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (denied.status !== 401)
    throw new DeploymentError('Unauthenticated POST was not rejected')
  if (sendTestEmail) {
    // One attempt only. Do not retry an ambiguous HTTP/SMTP result.
    const result = await request(origin, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(90_000),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subject: `[edge-mailer deploy test] ${crypto.randomUUID()}`,
        text: 'One explicitly requested deployment test email.',
      }),
    })
    let sent
    try {
      sent = await result.json()
    } catch {
      throw new DeploymentError(
        'Test send result unconfirmed; inspect provider logs before retrying',
      )
    }
    if (!result.ok || sent.accepted !== true)
      throw new DeploymentError(
        'Test send not confirmed; inspect provider logs before retrying',
      )
  }
}
export async function deploy(
  config,
  {
    root = process.cwd(),
    run = spawnSync,
    verify = verifyDeployment,
    sendTestEmail = false,
  } = {},
) {
  if (config.target !== 'cloudflare')
    throw new DeploymentError('Only Cloudflare Workers deployment is supported')
  const temporary = await mkdtemp(join(tmpdir(), 'edge-mailer-deploy-'))
  const env = { ...process.env }
  // The full GitHub bundle should not reach child tools or the deployed runtime.
  delete env.EDGE_MAILER_DEPLOY_CONFIG
  const execute = (label, command, args, options = {}) => {
    const result = run(command, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600_000,
      maxBuffer: 4 * 1024 * 1024,
      ...options,
    })
    if (result.error || result.status !== 0)
      throw new DeploymentError(
        `${label} failed (exit ${result.status ?? 'unavailable'}). Check credentials, permissions and target configuration. Provider output is withheld to protect secrets.`,
      )
    console.log(`PASS ${label}`)
    return result.stdout
  }
  try {
    const runtime = runtimeEnv(config)
    env.CLOUDFLARE_API_TOKEN = config.env.CLOUDFLARE_API_TOKEN
    env.CLOUDFLARE_ACCOUNT_ID = config.env.CLOUDFLARE_ACCOUNT_ID
    const file = join(temporary, 'runtime.json')
    await writeFile(file, JSON.stringify(runtime), { mode: 0o600 })
    const output = execute('Cloudflare deployment', 'pnpm', [
      'exec',
      'wrangler',
      'deploy',
      '--config',
      'sample/cloudflare-worker-smtp/wrangler.toml',
      '--env-file',
      '/dev/null',
      '--name',
      config.env.CLOUDFLARE_WORKER_NAME,
      ...(config.env.CLOUDFLARE_CUSTOM_DOMAIN
        ? ['--domain', config.env.CLOUDFLARE_CUSTOM_DOMAIN]
        : []),
      '--secrets-file',
      file,
    ])
    const url = config.env.CLOUDFLARE_CUSTOM_DOMAIN
      ? `https://${config.env.CLOUDFLARE_CUSTOM_DOMAIN}`
      : output.match(/https:\/\/[a-z0-9.-]+\.workers\.dev\b/i)?.[0]
    if (!url)
      throw new DeploymentError(
        'Deployment completed but no public URL was returned; inspect the provider dashboard',
      )
    await verify(url, runtime.SAMPLE_SEND_TOKEN, sendTestEmail)
    console.log(`PASS deployed health and unauthenticated rejection: ${url}`)
    console.log(
      sendTestEmail
        ? 'PASS one SMTP test accepted; mailbox receipt not checked'
        : 'SMTP test not requested; no email sent',
    )
    return url
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
export async function main() {
  const target = process.argv[2]
  let input
  try {
    input = JSON.parse(process.env.EDGE_MAILER_DEPLOY_CONFIG || '')
  } catch {
    throw new DeploymentError(
      'Missing or invalid deployment bundle; run deploy:setup first',
    )
  }
  if (input.version !== 1 || input.target !== target)
    throw new DeploymentError('Deployment bundle target/version mismatch')
  const config = deploymentConfig(target, input.env)
  await deploy(config, {
    sendTestEmail: process.env.SEND_TEST_EMAIL === 'true',
  })
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch(error => {
    console.error(
      error instanceof DeploymentError
        ? error.message
        : 'Deployment or verification could not complete; inspect the last completed step and provider dashboard.',
    )
    console.error(
      'No automatic send retry was performed. Raw provider errors are withheld to protect credentials.',
    )
    process.exitCode = 1
  })
}

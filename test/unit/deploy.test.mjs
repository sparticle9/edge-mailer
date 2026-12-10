import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { deploymentConfig, runtimeEnv } from '../../scripts/deploy/config.mjs'
import { uploadConfig } from '../../scripts/deploy/setup.mjs'
import { deploy, verifyDeployment } from '../../scripts/deploy/run.mjs'
import {
  readSampleBody,
  sampleMailLimits,
  samplePositiveInteger,
} from '../../sample/http.ts'

const root = process.cwd()
const common = {
  SMTP_HOST: 'smtp.example.com',
  SMTP_USERNAME: 'sender@example.com',
  SMTP_PASSWORD: 'fixture-not-a-real-password',
  TEST_RECIPIENT_EMAIL: 'recipient@example.com',
  SAMPLE_SEND_TOKEN: 'fixture-send-token-00000000000000000',
}
const cf = () =>
  deploymentConfig('cloudflare', {
    ...common,
    CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'fixture-cloudflare-token',
    CLOUDFLARE_WORKER_NAME: 'edge-mailer-test',
  })
const success = stdout => ({ status: 0, stdout: stdout || '', stderr: '' })

test('normalizes existing aliases and excludes unrelated env values and provider credentials from runtime', () => {
  const config = deploymentConfig('cloudflare', {
    ...cf().env,
    SMTP_TO: '',
    TEST_RECIPIENT_EMAIL: common.TEST_RECIPIENT_EMAIL,
    DENO_ACCESS_TOKEN: 'fixture',
    GH_TOKEN: 'must-not-upload',
    UNRELATED_PASSWORD: 'must-not-upload',
  })
  assert.equal(config.env.SMTP_TO, 'recipient@example.com')
  assert.equal(config.env.DENO_ACCESS_TOKEN, undefined)
  assert.equal(config.env.GH_TOKEN, undefined)
  assert.equal(config.env.UNRELATED_PASSWORD, undefined)
  assert.equal(runtimeEnv(config).CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(config.env.SMTP_TLS_POLICY, 'require-starttls')
})

const sizeLimits = {
  SMTP_MAX_ATTACHMENT_BYTES: '1048576',
  SMTP_MAX_TOTAL_ATTACHMENT_BYTES: '2097152',
  SMTP_MAX_MESSAGE_BYTES: '3145728',
  SMTP_MAX_ATTACHMENTS: '5',
  SAMPLE_MAX_BODY_BYTES: '524288',
}

test('valid size limits are validated and forwarded unchanged to runtime', () => {
  const config = deploymentConfig('cloudflare', { ...cf().env, ...sizeLimits })
  for (const [key, value] of Object.entries(sizeLimits)) {
    assert.equal(config.env[key], value)
    assert.equal(runtimeEnv(config)[key], value)
    assert.equal(runtimeEnv(cf())[key], undefined)
  }
  // Lowering only a broader bound lets the library clamp omitted tighter limits.
  for (const key of [
    'SMTP_MAX_MESSAGE_BYTES',
    'SMTP_MAX_TOTAL_ATTACHMENT_BYTES',
  ]) {
    const partial = deploymentConfig('cloudflare', {
      ...cf().env,
      [key]: '1024',
    })
    assert.equal(runtimeEnv(partial)[key], '1024')
    assert.equal(runtimeEnv(partial).SMTP_MAX_ATTACHMENT_BYTES, undefined)
  }
  assert.equal(
    runtimeEnv(
      deploymentConfig('cloudflare', {
        ...cf().env,
        SAMPLE_MAX_BODY_BYTES: String(Number.MAX_SAFE_INTEGER),
      }),
    ).SAMPLE_MAX_BODY_BYTES,
    String(Number.MAX_SAFE_INTEGER),
  )
})

test('size limits reject non-positive, non-integer and unsafe values without echoing them', () => {
  for (const key of Object.keys(sizeLimits)) {
    for (const value of [
      '0',
      '-1',
      'NaN',
      'Infinity',
      '1.5',
      '1e3',
      ' 2',
      '9007199254740992',
    ]) {
      assert.throws(
        () => deploymentConfig('cloudflare', { ...cf().env, [key]: value }),
        { message: `Invalid ${key}` },
      )
    }
  }
})

test('contradictory size limits are rejected, including non-adjacent explicit bounds', () => {
  for (const changes of [
    {
      SMTP_MAX_ATTACHMENT_BYTES: '2048',
      SMTP_MAX_TOTAL_ATTACHMENT_BYTES: '1024',
    },
    { SMTP_MAX_TOTAL_ATTACHMENT_BYTES: '2048', SMTP_MAX_MESSAGE_BYTES: '1024' },
    { SMTP_MAX_ATTACHMENT_BYTES: '2048', SMTP_MAX_MESSAGE_BYTES: '1024' },
  ]) {
    assert.throws(
      () => deploymentConfig('cloudflare', { ...cf().env, ...changes }),
      /SMTP_MAX_.* must not exceed SMTP_MAX_/,
    )
  }
})

test('sample parsers map optional limits and reject invalid or contradictory env strings', () => {
  assert.deepEqual(
    sampleMailLimits(() => undefined),
    {},
  )
  assert.deepEqual(
    sampleMailLimits(key => sizeLimits[key]),
    {
      limits: {
        maxAttachmentBytes: 1048576,
        maxTotalAttachmentBytes: 2097152,
        maxMessageBytes: 3145728,
        maxAttachments: 5,
      },
    },
  )
  assert.deepEqual(
    sampleMailLimits(key =>
      key === 'SMTP_MAX_MESSAGE_BYTES' ? '1024' : undefined,
    ),
    {
      limits: { maxMessageBytes: 1024 },
    },
  )
  for (const key of Object.keys(sizeLimits)) {
    for (const value of [
      '',
      '0',
      '-1',
      'NaN',
      'Infinity',
      '1.5',
      '1e3',
      '9007199254740992',
    ]) {
      assert.throws(() => samplePositiveInteger(value, key), {
        message: `${key} must be a positive safe integer`,
      })
      if (key !== 'SAMPLE_MAX_BODY_BYTES') {
        assert.throws(
          () => sampleMailLimits(name => (name === key ? value : undefined)),
          /positive safe integer/,
        )
      }
    }
  }
  assert.throws(
    () =>
      sampleMailLimits(
        key =>
          ({
            SMTP_MAX_ATTACHMENT_BYTES: '2048',
            SMTP_MAX_TOTAL_ATTACHMENT_BYTES: '1024',
          })[key],
      ),
    /must not exceed/,
  )
  assert.throws(
    () =>
      sampleMailLimits(
        key =>
          ({
            SMTP_MAX_TOTAL_ATTACHMENT_BYTES: '2048',
            SMTP_MAX_MESSAGE_BYTES: '1024',
          })[key],
      ),
    /must not exceed/,
  )
})

test('sample JSON ceiling counts bytes, permits its exact boundary, and validates before reading', async () => {
  const request = body =>
    new Request('https://example.com', { method: 'POST', body })
  const json = '{"text":"é"}'
  const bytes = new TextEncoder().encode(json).byteLength
  assert.deepEqual(await readSampleBody(request(json), bytes), { text: 'é' })
  await assert.rejects(
    readSampleBody(request(json), bytes - 1),
    /SAMPLE_MAX_BODY_BYTES/,
  )
  for (const max of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      readSampleBody(new Request('https://example.com'), max),
      /positive safe integer/,
    )
  }
  await assert.rejects(
    readSampleBody(request(' '.repeat(1_048_577))),
    /1048576 bytes/,
  )
  for (const body of ['[]', 'null', 'not json']) {
    await assert.rejects(
      readSampleBody(request(body)),
      /Expected a JSON object/,
    )
  }
})

test('sample JSON overflow cancels the source even without an honest Content-Length', async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(33))
    },
    cancel() {
      cancelled = true
    },
  })
  const request = new Request('https://example.com', {
    method: 'POST',
    body,
    duplex: 'half',
    headers: { 'Content-Length': '1' },
  })
  await assert.rejects(readSampleBody(request, 32), /32 bytes/)
  assert.equal(cancelled, true)
  assert.equal(body.locked, false)
})

test('rejects unsupported targets and unsafe settings without disclosing values', async () => {
  for (const changes of [
    { SMTP_PASSWORD: '' },
    { SAMPLE_SEND_TOKEN: 'short' },
    { SMTP_PORT: '25' },
    { SMTP_HOST: 'bad\nsecret' },
    { SMTP_POOL_MAX_CONNECTIONS: 'NaN' },
    { DKIM_DOMAIN: 'example.com' },
    ...[
      'https://mail.example.com',
      'mail.example.com/path',
      'mail.example.com?token=secret',
      'mail.example.com:443',
      '*.example.com',
      'mail..example.com',
      '-mail.example.com',
      '127.0.0.1',
      'sample.example.workers.dev',
    ].map(CLOUDFLARE_CUSTOM_DOMAIN => ({ CLOUDFLARE_CUSTOM_DOMAIN })),
  ]) {
    assert.throws(() =>
      deploymentConfig('cloudflare', { ...cf().env, ...changes }),
    )
  }
  assert.throws(() => deploymentConfig('unknown', {}), /Target/)
  assert.throws(() => deploymentConfig('cloudflare', []), /env object/)
  assert.throws(
    () => deploymentConfig('deno', {}),
    /Deno Deploy is no longer supported/,
  )
  await assert.rejects(
    deploy(
      { target: 'deno', env: cf().env },
      {
        run() {
          throw new Error('Unexpected deployment attempt')
        },
      },
    ),
    /Only Cloudflare Workers deployment is supported/,
  )
})

test('makes OAuth selection explicit and prevents stale-password fallback on the runtime', () => {
  const config = deploymentConfig('cloudflare', {
    ...cf().env,
    SMTP_AUTH_TYPE: 'xoauth2',
    SMTP_XOAUTH2_ACCESS_TOKEN: 'fixture-oauth',
  })
  assert.equal(config.env.SMTP_AUTH_TYPE, 'xoauth2')
  assert.equal(config.env.SMTP_PASSWORD, undefined)
  assert.throws(
    () =>
      deploymentConfig('cloudflare', {
        ...cf().env,
        SMTP_PASSWORD: '',
        SMTP_AUTH_TYPE: 'plain',
        SMTP_XOAUTH2_ACCESS_TOKEN: 'fixture-oauth',
      }),
    /SMTP_PASSWORD/,
  )
  assert.throws(
    () =>
      deploymentConfig('cloudflare', {
        ...config.env,
        SMTP_XOAUTH2_ACCESS_TOKEN: '',
      }),
    /SMTP_XOAUTH2_ACCESS_TOKEN/,
  )
})

test('GitHub upload uses an explicit repo and stdin, never credential-bearing arguments', () => {
  const config = cf()
  uploadConfig(config, 'example/repo', 'ghx', (command, args, options) => {
    assert.equal(command, 'ghx')
    assert.deepEqual(args, [
      'secret',
      'set',
      'EDGE_MAILER_CLOUDFLARE_DEPLOY',
      '--repo',
      'example/repo',
    ])
    assert.deepEqual(JSON.parse(options.input), config)
    assert(!args.join(' ').includes(common.SMTP_PASSWORD))
    return success()
  })
  assert.throws(() => uploadConfig(config, '-bad', 'gh'), /OWNER/)
  assert.throws(() => uploadConfig(config, 'example/repo', 'sh'), /--gh/)
})

test('GitHub upload failures suppress raw CLI output containing secrets', () => {
  assert.throws(
    () =>
      uploadConfig(cf(), 'example/repo', 'gh', () => ({
        status: 1,
        stderr: common.SMTP_PASSWORD,
      })),
    error =>
      !error.message.includes(common.SMTP_PASSWORD) &&
      /upload failed/.test(error.message),
  )
})

test('setup defaults to validation only, reads only the chosen file and does not evaluate shell expansions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edge-mailer-setup-test-'))
  try {
    const file = join(dir, '.env.deploy.cloudflare')
    await writeFile(
      file,
      Object.entries(cf().env)
        .map(([k, v]) => `${k}='${v}'`)
        .join('\n') + '\nUNRELATED_SECRET=$(do-not-execute)\n',
    )
    const result = spawnSync(
      process.execPath,
      [
        'scripts/deploy/setup.mjs',
        'cloudflare',
        '--env-file',
        file,
        '--repo',
        'example/repo',
      ],
      { cwd: root, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Check only/)
    assert(!result.stdout.includes(common.SMTP_PASSWORD))
    assert(!result.stdout.includes('do-not-execute'))
    assert.equal(
      parseEnv("PASSWORD='$(do-not-execute)'").PASSWORD,
      '$(do-not-execute)',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Cloudflare handoff creates a private runtime-only file and removes it after success', async () => {
  let runtimeFile
  const config = cf()
  const url = await deploy(config, {
    run(command, args, options) {
      assert.equal(command, 'pnpm')
      assert.equal(args[args.indexOf('--env-file') + 1], '/dev/null')
      runtimeFile = args.at(-1)
      assert.equal(
        options.env.CLOUDFLARE_API_TOKEN,
        config.env.CLOUDFLARE_API_TOKEN,
      )
      assert.equal(options.env.EDGE_MAILER_DEPLOY_CONFIG, undefined)
      assert(!args.join(' ').includes(config.env.CLOUDFLARE_API_TOKEN))
      return success('Deployed https://edge-mailer-test.example.workers.dev')
    },
    async verify(url, token, send) {
      assert.equal(url, 'https://edge-mailer-test.example.workers.dev')
      assert.equal(token, common.SAMPLE_SEND_TOKEN)
      assert.equal(send, false)
      assert.deepEqual(
        JSON.parse(await readFile(runtimeFile, 'utf8')),
        runtimeEnv(config),
      )
      assert.equal((await stat(runtimeFile)).mode & 0o777, 0o600)
    },
  })
  assert.match(url, /workers.dev/)
  await assert.rejects(readFile(runtimeFile), { code: 'ENOENT' })
})

test('a different account and custom domain select the deployment and verification target, not runtime secrets', async () => {
  const config = deploymentConfig('cloudflare', {
    ...cf().env,
    CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
    CLOUDFLARE_WORKER_NAME: 'another-mailer',
    CLOUDFLARE_CUSTOM_DOMAIN: 'Mail.Other-Account.Example',
  })
  let runtimeFile
  try {
    const url = await deploy(config, {
      run(_command, args, options) {
        assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, '1'.repeat(32))
        assert.equal(args[args.indexOf('--name') + 1], 'another-mailer')
        assert.equal(
          args[args.indexOf('--domain') + 1],
          'mail.other-account.example',
        )
        runtimeFile = args.at(-1)
        // Both URLs may appear; never verify the old workers.dev alias instead.
        return success(
          'https://old.example.workers.dev\nhttps://mail.other-account.example',
        )
      },
      async verify(url, token, send) {
        assert.equal(url, 'https://mail.other-account.example')
        assert.equal(token, common.SAMPLE_SEND_TOKEN)
        assert.equal(send, false)
        const runtime = JSON.parse(await readFile(runtimeFile, 'utf8'))
        assert.equal(runtime.CLOUDFLARE_ACCOUNT_ID, undefined)
        assert.equal(runtime.CLOUDFLARE_CUSTOM_DOMAIN, undefined)
      },
    })
    assert.equal(url, 'https://mail.other-account.example')
    await assert.rejects(readFile(runtimeFile), { code: 'ENOENT' })
  } finally {
    if (runtimeFile) await rm(runtimeFile, { force: true })
  }
})

test('temporary secrets are also removed on provider failure and raw output is withheld', async () => {
  let file
  await assert.rejects(
    deploy(cf(), {
      run(_command, args) {
        file = args.at(-1)
        return { status: 1, stderr: common.SMTP_PASSWORD }
      },
    }),
    error =>
      /Cloudflare deployment failed/.test(error.message) &&
      !error.message.includes(common.SMTP_PASSWORD),
  )
  await assert.rejects(readFile(file), { code: 'ENOENT' })
})

test('default verification performs no authorized send; explicit opt-in sends once', async () => {
  for (const send of [false, true]) {
    const requests = []
    await verifyDeployment(
      'https://app.example.com',
      common.SAMPLE_SEND_TOKEN,
      send,
      async (_url, options) => {
        requests.push(options)
        if (!options.method)
          return Response.json({ configured: true, protected: true })
        if (!options.headers) return new Response('', { status: 401 })
        return Response.json({ accepted: true })
      },
    )
    assert.equal(requests.length, send ? 3 : 2)
    if (send)
      assert.equal(
        requests[2].headers.Authorization,
        `Bearer ${common.SAMPLE_SEND_TOKEN}`,
      )
  }
})

test('verification rejects unprotected endpoints, redirects and ambiguous sends without retry', async () => {
  await assert.rejects(
    verifyDeployment('http://app.example.com', 'token', false),
    /HTTPS/,
  )
  let count = 0
  await assert.rejects(
    verifyDeployment(
      'https://app.example.com',
      'token',
      true,
      async (_url, options) => {
        count++
        assert.equal(options.redirect, 'error')
        if (count === 1)
          return Response.json({ configured: true, protected: true })
        if (count === 2) return new Response('', { status: 401 })
        throw new Error('lost HTTP response')
      },
    ),
    /lost HTTP/,
  )
  assert.equal(count, 3)
  await assert.rejects(
    verifyDeployment('https://app.example.com', 'token', false, async () =>
      Response.json({ configured: true, protected: false }),
    ),
    /configuration/,
  )
})

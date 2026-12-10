import { execFileSync } from 'node:child_process'
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [archive] = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' }),
)
const docs = new Set([
  'package.json',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'CLIENT-INTEGRATION.md',
  'llms.txt',
  'USE-CASES.md',
  'SECURITY.md',
  '.agents/skills/edge-mailer/SKILL.md',
])
const unexpected = archive.files.filter(
  ({ path }) =>
    !docs.has(path) &&
    !/^dist\/[A-Za-z0-9_-]+\.(?:js|mjs|d\.ts|d\.mts)$/.test(path),
)
if (unexpected.length) {
  throw new Error(
    `Unexpected package files: ${unexpected.map(file => file.path).join(', ')}`,
  )
}
for (const path of [
  ...docs,
  'dist/index.mjs',
  'dist/cloudflare.mjs',
  'dist/deno.mjs',
]) {
  if (!archive.files.some(file => file.path === path))
    throw new Error(`Missing package file: ${path}`)
}
console.log(
  `Package contents OK: ${archive.files.length} files, ${archive.size} bytes packed`,
)

// Compile against the actual archive, without checkout-only declarations or files.
const temporary = await mkdtemp(join(tmpdir(), 'edge-mailer-package-check-'))
try {
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', temporary], {
      encoding: 'utf8',
    }),
  )
  const installed = join(temporary, 'node_modules/edge-mailer')
  await mkdir(installed, { recursive: true })
  execFileSync('tar', [
    '-xzf',
    join(temporary, packed.filename),
    '-C',
    installed,
    '--strip-components=1',
  ])
  const manifest = JSON.parse(
    await readFile(join(installed, 'package.json'), 'utf8'),
  )
  for (const conditions of Object.values(manifest.exports)) {
    for (const target of Object.values(conditions)) {
      await access(join(installed, target))
    }
  }
  const consumer = `
import {
  EdgeMailer,
  cloudflareSocketConnector,
  DEFAULT_MAIL_SIZE_LIMITS,
  MailSizeLimitError,
  resolveMailSizeLimits,
  Email,
  type EdgeMailerOptions,
  type MailSizeLimits,
  type EmailStreamOptions,
  type EmailStreamResult,
} from 'edge-mailer'
import { EdgeMailer as CloudflareMailer } from 'edge-mailer/cloudflare'
import { DenoMailer, createDenoSocketConnector } from 'edge-mailer/deno'
export const cloudflareConnector = cloudflareSocketConnector
export const denoConnector = createDenoSocketConnector()
export const send = EdgeMailer.send
export const sendCloudflare = CloudflareMailer.send
export const sendDeno = DenoMailer.send
export const pool = CloudflareMailer.createPool
export const limits: MailSizeLimits = { ...DEFAULT_MAIL_SIZE_LIMITS }
export const resolvedLimits = resolveMailSizeLimits(limits)
export const options: EdgeMailerOptions = {
  host: 'smtp.example.com',
  port: 587,
  limits,
}
export const limitError = new MailSizeLimitError('Attachment too large', {
  limit: 'maxAttachmentBytes',
  max: resolvedLimits.maxAttachmentBytes,
  actual: resolvedLimits.maxAttachmentBytes + 1,
})
export function createEmail() {
  return new Email({
    from: 'sender@example.com',
    to: 'recipient@example.com',
    subject: 'Packed streaming consumer',
    text: 'Hello',
    attachments: [{
      filename: 'stream.bin',
      content: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.close()
        },
      }),
      size: 3,
    }],
  })
}
export const estimatedSize: number | undefined =
  createEmail().estimateMessageSize({ limits })
export const streamOptions: EmailStreamOptions = {
  limits,
  signal: new AbortController().signal,
}
export const messageChunks: AsyncGenerator<Uint8Array, EmailStreamResult, void> =
  createEmail().streamMessageChunks(streamOptions)
export const smtpDataChunks: AsyncGenerator<Uint8Array, EmailStreamResult, void> =
  createEmail().streamSmtpDataChunks(streamOptions)
export async function consumeMessage(): Promise<EmailStreamResult> {
  while (true) {
    const step = await messageChunks.next()
    if (step.done) return step.value
    const chunk: Uint8Array = step.value
    chunk.byteLength
  }
}
`
  for (const extension of ['mts', 'cts']) {
    await writeFile(join(temporary, `consumer.${extension}`), consumer)
  }
  await writeFile(
    join(temporary, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ESNext',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ESNext', 'DOM'],
        types: [],
        strict: true,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: 'types',
      },
      files: ['consumer.mts', 'consumer.cts'],
    }),
  )
  execFileSync(
    process.execPath,
    [
      resolve('node_modules/typescript/bin/tsc'),
      '-p',
      join(temporary, 'tsconfig.json'),
    ],
    { stdio: 'inherit' },
  )
  console.log(
    'Packed export targets and declarations OK: external ESM and CJS consumer inference',
  )
} finally {
  await rm(temporary, { recursive: true, force: true })
}

/**
 * Cloudflare-compatible SMTP submission, MIME generation, DKIM signing, and
 * connection pooling primitives.
 *
 * The default entrypoint is intended for Cloudflare Workers and other build
 * pipelines that understand the `cloudflare:sockets` module. Use
 * `edge-mailer/deno` for Deno CLI or self-hosted Deno.
 *
 * @module edge_mailer
 */
export * from './email.ts'
export * from './dkim.ts'
export * from './icalendar.ts'
export * from './limits.ts'
export * from './observation.ts'
export * from './providers.ts'
export * from './mailer.ts'
export * from './smtp/pool.ts'
export type { EdgeSocketConnector } from './runtime/socket.ts'
export { LogLevel } from './logger.ts'

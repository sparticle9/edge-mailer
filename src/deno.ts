/**
 * Deno SMTP submission over `Deno.connect`, `Deno.connectTls`, and
 * `Deno.startTls`.
 *
 * @example
 * ```ts
 * import { DenoMailer } from "edge-mailer/deno";
 * ```
 *
 * @module deno
 */
export * from './email.ts'
export * from './dkim.ts'
export * from './icalendar.ts'
export * from './limits.ts'
export * from './observation.ts'
export * from './providers.ts'
export * from './runtime/deno.ts'
export * from './smtp/mailer.ts'
export * from './smtp/pool.ts'
export type { EdgeSocketConnector } from './runtime/socket.ts'
export { LogLevel } from './logger.ts'

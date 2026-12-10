// Bindings configured by test/cloudflare-worker/wrangler.toml.
declare namespace Cloudflare {
  interface Env {
    STARTER_DB: D1Database
  }
}

import * as NodePath from "node:path"

import { S3Client } from "bun"

export function origin(value: string) {
  const url = new URL(value)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href !== url.origin + "/")
    throw new Error("Expected an HTTP(S) origin without a path")
  return url
}
function port(value: string) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error("Invalid port")
  return number
}
function validateHosts(app: URL, sites: URL | null, previews: URL | null) {
  for (const wildcard of [sites, previews]) {
    if (!wildcard) continue
    if (/^\d+\.\d+\.\d+\.\d+$/.test(wildcard.hostname) || wildcard.hostname.includes(":"))
      throw new Error("Wildcard origins require a DNS name")
    if (app.hostname === wildcard.hostname || app.hostname.endsWith("." + wildcard.hostname))
      throw new Error("Keep the dashboard outside the site and preview namespaces")
    if (app.protocol === "https:" && wildcard.protocol !== "https:") throw new Error("Use HTTPS for all origins")
  }
  if (sites && previews && sites.hostname === previews.hostname) throw new Error("Site and preview hosts must differ")
}

export function config(env: NodeJS.ProcessEnv) {
  const appPort = port(env.PORT ?? "4100")
  const app = origin(env.PUBLIC_URL ?? "http://127.0.0.1:" + appPort)
  const sites = env.SITE_ORIGIN ? origin(env.SITE_ORIGIN) : null
  const previews = env.PREVIEW_ORIGIN ? origin(env.PREVIEW_ORIGIN) : null
  validateHosts(app, sites, previews)
  const username = env.BOOTSTRAP_USERNAME,
    password = env.BOOTSTRAP_PASSWORD
  if (!!username !== !!password) throw new Error("Set both bootstrap variables or neither")
  let s3: S3Client | undefined
  if (env.S3_BUCKET) {
    if (!env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) throw new Error("S3 credentials are required")
    s3 = new S3Client({
      bucket: env.S3_BUCKET,
      region: env.S3_REGION ?? "us-east-1",
      ...(env.S3_ENDPOINT && { endpoint: env.S3_ENDPOINT }),
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY
    })
  }
  return {
    app,
    sites,
    previews,
    host: env.HOST ?? "127.0.0.1",
    port: appPort,
    previewPort: port(env.PREVIEW_PORT ?? "4101"),
    trustProxy: env.TRUST_PROXY === "true",
    dataDir: NodePath.resolve(env.DATA_DIR ?? ".data-v2"),
    legacy: env.LEGACY_DATA_DIR,
    bootstrap: username && password ? { username, password } : undefined,
    storage: s3 ? { s3 } : {},
    github: env.GITHUB_TOKEN ? { githubToken: env.GITHUB_TOKEN } : {}
  }
}

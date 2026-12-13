import { expect, test } from "bun:test"

import * as Schema from "effect/Schema"

import manifest from "../package.json"

test("Bun types and the Docker builder follow the workspace version", async () => {
  const version = manifest.devDependencies["@types/bun"]
  expect(manifest.packageManager).toBe("bun@" + version)
  const dockerfile = await Bun.file(new URL("../Dockerfile", import.meta.url)).text()
  expect(dockerfile).toContain(`FROM oven/bun:${version}-slim@sha256:`)
})

const lock: unknown = Bun.JSONC.parse(await Bun.file(new URL("../bun.lock", import.meta.url)).text())
const peers = Schema.Struct({
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  optionalPeers: Schema.optionalKey(Schema.Array(Schema.String))
})
const registryPackage = Schema.Tuple([Schema.String, Schema.String, peers, Schema.String])
const { packages } = Schema.decodeUnknownSync(
  Schema.Struct({ packages: Schema.Record(Schema.String, registryPackage) })
)(lock)

const direct = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }))

test("installed direct dependencies match the lockfile", async () => {
  for (const name of direct) {
    const file = new URL(`../node_modules/${name}/package.json`, import.meta.url)
    const installed: unknown = await Bun.file(file).json()
    expect(installed, name).toHaveProperty("version", packages[name]?.[0].slice(name.length + 1))
  }
})

// Nested Bun lock keys include their parents. Keep @scope/name together when
// finding the closest sibling, including for platform packages absent on this host.
function peerVersion(key: string, peer: string) {
  if (direct.has(key) && !direct.has(peer)) return undefined
  const path = key.match(/(?:@[^/]+\/)?[^/]+/g) ?? []
  while (path.length) {
    path.pop()
    const spec = packages[[...path, peer].join("/")]?.[0]
    if (spec) return spec.slice(spec.lastIndexOf("@") + 1)
  }
  return undefined
}

test("locked packages have compatible peers and direct requirements are explicit", () => {
  for (const [key, [, , metadata]] of Object.entries(packages)) {
    for (const [peer, range] of Object.entries(metadata.peerDependencies ?? {})) {
      const version = peerVersion(key, peer)
      if (!version && metadata.optionalPeers?.includes(peer)) continue
      const reason = `${key} requires ${peer}@${range}, found ${version ?? "no peer"}`
      expect(version && Bun.semver.satisfies(version, range), reason).toBe(true)
    }
  }
})

// Bun 1.4.5 accepts a frozen lockfile after a direct dependency is removed.
test("the lockfile matches both dependency lists, including removals", () => {
  for (const section of ["dependencies", "devDependencies"] as const) {
    expect(lock).toHaveProperty(["workspaces", "", section], manifest[section])
  }
})

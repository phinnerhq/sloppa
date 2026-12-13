import * as NodeAssert from "node:assert/strict"
import * as NodeFSP from "node:fs/promises"
import * as NodePath from "node:path"

import { buildVersion } from "../scripts/version.ts"
import { binaryVersion, fixture } from "./fixture.ts"

const version = buildVersion()

async function checkManagement(url: string, headers: HeadersInit) {
  const document = await fetch(url + "/api/openapi.json")
  NodeAssert.equal(document.status, 200)
  const spec: unknown = await document.json()
  NodeAssert.ok(spec && typeof spec === "object" && "paths" in spec)
  NodeAssert.partialDeepStrictEqual(spec, { info: { version } })
  const paths = spec.paths
  NodeAssert.ok(paths && typeof paths === "object")
  for (const [path, methods] of [
    ["/api/login", ["post"]],
    ["/api/session", ["get"]],
    ["/api/machines/{id}", ["delete"]],
    ["/api/agents/skills/{id}", ["put", "patch", "delete"]],
    ["/api/agents/sync", ["get", "post"]],
    ["/api/previews", ["get", "post"]],
    ["/api/publications/{name}", ["post", "delete"]],
    ["/api/publications/{name}/rollback", ["post"]],
    ["/api/blobs/missing", ["post"]]
  ] as const) {
    const item: unknown = Object.getOwnPropertyDescriptor(paths, path)?.value
    NodeAssert.ok(item && typeof item === "object", "Missing " + path)
    for (const method of methods) {
      const operation: unknown = Object.getOwnPropertyDescriptor(item, method)?.value
      NodeAssert.ok(
        operation && typeof operation === "object" && "responses" in operation,
        "Missing " + method + " " + path
      )
      const responses = operation.responses
      NodeAssert.ok(responses && typeof responses === "object" && "default" in responses)
      NodeAssert.partialDeepStrictEqual(responses.default, {
        content: { "application/json": { schema: { properties: { error: { type: "string" } }, required: ["error"] } } }
      })
    }
  }
  const session = await fetch(url + "/api/session", { headers })
  NodeAssert.equal(session.headers.get("cache-control"), "no-store")
  NodeAssert.deepEqual(await session.json(), { username: "demo", machineId: null, origin: url + "/p" })
  const post = (path: string, body: string) => fetch(url + path, { method: "POST", headers, body })
  NodeAssert.equal((await post("/api/agents/sync", "{}")).status, 403)
  NodeAssert.equal((await post("/api/blobs/missing", " ".repeat(128 * 1024 + 1))).status, 413)
  NodeAssert.equal((await post("/api/login", "{")).status, 400)
  const invalid = await post(
    "/api/publications/first",
    JSON.stringify({ entries: [], base: null, collection: "", extra: true })
  )
  NodeAssert.equal(invalid.status, 400)
  NodeAssert.deepEqual(await invalid.json(), { error: "Invalid request body" })
  const unknown = await fetch(url + "/api/unknown", { headers })
  NodeAssert.equal(unknown.status, 404)
  NodeAssert.deepEqual(await unknown.json(), { error: "Unknown endpoint" })
}

async function checkPasswordChange(url: string, headers: HeadersInit) {
  const post = (path: string, payload: unknown) =>
    fetch(url + path, { method: "POST", headers, body: JSON.stringify(payload) })
  const other = await post("/api/login", { username: "demo", password: "demo" })
  const cookie = other.headers.get("set-cookie")?.split(";")[0]
  NodeAssert.ok(cookie)
  const pending: unknown = await (await post("/api/setup", {})).json()
  NodeAssert.ok(pending && typeof pending === "object" && "url" in pending && typeof pending.url === "string")
  const code = new URL(pending.url).hash.slice(1)
  const change = await post("/api/session/password", { current: "demo", next: "new-demo" })
  NodeAssert.equal(change.status, 204)
  NodeAssert.equal((await fetch(url + "/api/session", { headers })).status, 200)
  NodeAssert.equal((await fetch(url + "/api/session", { headers: { cookie } })).status, 401)
  NodeAssert.equal((await post("/api/exchange", { name: "Old link", code })).status, 401)
}

NodeAssert.equal(await binaryVersion(), version)
const { dir, url, legacyId, headers, cli, close, checkPreview, setup } = await fixture()
try {
  NodeAssert.equal(await cli("-v"), version)
  NodeAssert.equal(await cli(), await cli("help"))
  NodeAssert.equal(await cli("help", "-h"), await cli("--help"))
  NodeAssert.equal(await cli("help", "publish", "--help"), await cli("publish", "--help"))
  NodeAssert.doesNotMatch(await cli("agents", "skill", "remove", "--help"), /\[=|choices: true/)
  NodeAssert.match(await cli("login", "--help"), /Pair this machine/)
  NodeAssert.match(await cli("agents", "help"), /instructions/)
  const skills = await cli("agents", "skill", "--help")
  NodeAssert.match(skills, /enable .*--machine/)
  NodeAssert.match(skills, /disable .*--machine/)
  NodeAssert.match(skills, /remove .*--dry-run .*--yes/)
  NodeAssert.match(await cli("help", "preview", "run"), /preview_ready/)
  NodeAssert.match(await cli("--completions", "bash"), /sloppa.*publish/)
  NodeAssert.doesNotMatch(await cli("--completions", "fish"), /--no-(help|version)/)
  await NodeAssert.rejects(cli("cat", "test/index.html", "--json"), {
    code: 1,
    stdout: "",
    stderr: /--json[\s\S]*sloppa cat --help/
  })
  await checkManagement(url, headers)
  const status = async (path: string, init?: RequestInit) => (await fetch(url + path, init)).status
  NodeAssert.equal(await status("/api/publications?q=&cursor=0"), 401)
  NodeAssert.equal(await status("/api/setup", { headers: { cookie: headers.cookie }, method: "POST" }), 403)
  NodeAssert.equal(
    await status("/api/exchange", {
      method: "POST",
      body: JSON.stringify({ name: "Second", code: new URL(setup).hash.slice(1) })
    }),
    401
  )
  NodeAssert.match(await cli("whoami"), /demo/)
  const site = NodePath.join(dir, "site")
  await NodeFSP.mkdir(NodePath.join(site, "assets"), { recursive: true })
  await NodeFSP.writeFile(NodePath.join(site, "assets", "index.html"), "nested")
  await NodeFSP.writeFile(NodePath.join(site, "index.json"), "[1]")
  await NodeFSP.writeFile(NodePath.join(site, "empty.txt"), "")
  await NodeFSP.writeFile(NodePath.join(site, "index.html"), "first version")
  const publish = () => cli("publish", "site", "--name", "test", "-c", "Studies")
  const first = await publish()
  NodeAssert.equal(first, url + "/p/test/index.html")
  NodeAssert.equal(await (await fetch(url + "/p/test/assets/")).text(), "nested")
  NodeAssert.equal(await (await fetch(url + "/p/test/index.json")).text(), "[1]")
  const r = await fetch(first)
  NodeAssert.match(r.headers.get("content-security-policy") ?? "", /sandbox/)
  NodeAssert.equal(await r.text(), "first version")
  const tag = r.headers.get("etag")
  NodeAssert.ok(tag)
  NodeAssert.equal((await fetch(first, { headers: { "if-none-match": tag } })).status, 304)
  const slice = await fetch(first, { headers: { range: "bytes=0-4" } })
  NodeAssert.equal(slice.status, 206)
  NodeAssert.equal(await slice.text(), "first")
  NodeAssert.equal((await fetch(first, { headers: { range: "bytes=30-" } })).status, 416)
  NodeAssert.equal((await fetch(first, { method: "HEAD" })).headers.get("content-length"), "13")
  await NodeFSP.writeFile(NodePath.join(site, "index.html"), "second")
  NodeAssert.equal(await publish(), first)
  NodeAssert.equal(await publish(), first)
  NodeAssert.equal(await (await fetch(first)).text(), "second")
  NodeAssert.equal(await (await fetch(url + "/p/test/~1/index.html")).text(), "first version")
  NodeAssert.match(await cli("ls", "--search", "studies"), /test/)
  NodeAssert.match(await cli("ls", "test"), /index.json/)
  NodeAssert.equal((await cli("history", "test")).split("\n").length, 2)
  NodeAssert.equal(await cli("cat", "test/index.html"), "second")
  await cli("rollback", "test", "1")
  NodeAssert.equal(
    await status("/api/publications/test/rollback", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ base: 2, revision: 1 })
    }),
    409
  )
  await cli("pull", "test", "out")
  NodeAssert.equal(await NodeFSP.readFile(NodePath.join(dir, "out/index.html"), "utf8"), "first version")
  NodeAssert.equal(await NodeFSP.readFile(NodePath.join(dir, "out/empty.txt"), "utf8"), "")
  NodeAssert.match(await cli("artifact", "upload", "-c", "Notes", "site/index.html"), /~4\/index.html/)
  NodeAssert.equal(await status("/api/agents", { headers }), 200)
  await cli("agents", "status", "--json")
  await cli("preview", "list", "--json")
  await checkPreview()
  for (const path of ["a", "f", "t", "api/artifacts"]) NodeAssert.equal(await status("/" + path + "/" + legacyId), 200)
  await cli("move", "test", "-c", "Retired")
  NodeAssert.match(await cli("ls", "--search", "Retired"), /test/)
  await cli("unpublish", "test", "--yes")
  NodeAssert.equal(await status("/p/test/index.html"), 404)
  NodeAssert.equal(await status("/p/test/~1/index.html"), 404)
  await NodeAssert.rejects(publish())
  await checkPasswordChange(url, headers)
  NodeAssert.match(await cli("whoami"), /demo/)
  await cli("logout")
  await NodeAssert.rejects(cli("whoami"))
  console.log("Standalone CLI, enrollment, publish, pinned reads, rollback, sync status and legacy links passed.")
} finally {
  await close()
}

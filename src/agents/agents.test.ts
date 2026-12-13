import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import * as NodeAssert from "node:assert/strict"
import * as NodeFS from "node:fs"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"
import * as NodeZlib from "node:zlib"

import { BunHttpServer } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Schema from "effect/Schema"
import { SqlClient } from "effect/sql"
import { create, Pax } from "tar"

import { AgentsApi, ImportedSkills } from "../contract/agents.ts"
import { runCli } from "../main.ts"
import { Actor, apiRequests } from "../server/http.ts"
import { github, type Download } from "./github.ts"
import { agentHandlers } from "./index.ts"
import { Overview, Plan, Skill, SkillContent, SourceListing } from "./model.ts"
import { inspect } from "./skill.ts"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})
function temporary() {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sloppa-test-agents-"))
  cleanup.push(() => NodeFS.rmSync(home, { recursive: true, force: true }))
  return home
}
async function api(download: Download = () => Effect.die("Unexpected network request"), filename = ":memory:") {
  const runtime = ManagedRuntime.make(SqliteClient.layer({ filename }))
  cleanup.push(runtime.dispose)
  const db = await runtime.runPromise(SqlClient.SqlClient)
  await Effect.runPromise(
    db.batch([
      db`PRAGMA foreign_keys=ON`,
      db`CREATE TABLE machines(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_ms INTEGER NOT NULL, token_hash TEXT NOT NULL)`,
      db`INSERT INTO machines VALUES ('a','laptop',1,''),('b','desktop',2,'')`
    ])
  )
  const logs: unknown[] = []
  const logger = Logger.make(({ message }) => logs.push(message))
  const app = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(AgentsApi).pipe(
      Layer.provide(agentHandlers({ db, download })),
      Layer.provide(apiRequests),
      Layer.provide(BunHttpServer.layerHttpServices)
    ),
    { disableLogger: true }
  )
  cleanup.push(app.dispose)
  const route = (request: Request, id: string | null) =>
    app.handler(
      request,
      Context.make(Actor, { id, session: null }).pipe(Context.add(Logger.CurrentLoggers, new Set([logger])))
    )
  const request = (path: string, method = "GET", body?: unknown, machine: string | null = "a") =>
    route(
      new Request("http://localhost/api/agents" + path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      }),
      machine
    )
  async function get<T>(schema: Schema.Decoder<T>, path: string, method = "GET", body?: unknown, machine = "a") {
    const response = await request(path, method, body, machine)
    if (!response.ok) throw new Error(await response.text())
    return Schema.decodeUnknownSync(schema)(await response.json())
  }
  return { db, route, request, get, logs }
}

const file = (path: string, text = "demo", executable = false) => ({
  path,
  content: Buffer.from(text).toString("base64"),
  executable
})
const files = [
  file("scripts/run.sh", "test", true),
  file("SKILL.md", "---\nname: demo\ndescription: >\n  Do\n  useful work\n---\n")
]
const hash = inspect(files).hash
const plan = { machineId: "a", fingerprint: "a".repeat(64), instructions: "hello\n", skills: [{ name: "demo", hash }] }

test("existing dashboard tables and JSON survive a write through Effect SQL", async () => {
  const filename = NodePath.join(temporary(), "dashboard.sqlite")
  using fixture = new Database(filename, { create: true, strict: true })
  fixture.run(`CREATE TABLE agents_shared(id INTEGER PRIMARY KEY CHECK(id=1), content TEXT NOT NULL);
    INSERT INTO agents_shared VALUES (1,'shared');
    CREATE TABLE agents_skills(name TEXT PRIMARY KEY, metadata TEXT NOT NULL, files TEXT NOT NULL);`)
  const metadata = {
    name: "demo",
    hash,
    size: inspect(files).size,
    description: "Do useful work",
    files: files.length,
    source: "",
    sourcePath: "",
    sourceRef: "",
    updatedAt: "2025-01-01T00:00:00.000Z",
    enabled: true,
    disabledOn: ["b"]
  }
  fixture.run("INSERT INTO agents_skills VALUES (?,?,?)", ["demo", JSON.stringify(metadata), JSON.stringify(files)])
  const { get } = await api(undefined, filename)
  expect((await get(Plan, "/sync")).instructions).toBe("shared\n")
  expect((await get(SkillContent, "/skills/demo/files")).files).toEqual(files)
  expect(await get(Skill, "/skills/demo", "PUT", { files })).toEqual(metadata)
  await get(Skill, "/skills/demo", "PATCH", { enabled: false })
  const row = fixture.query<{ metadata: string }, []>("SELECT metadata FROM agents_skills").get()
  expect(JSON.parse(row?.metadata ?? "null")).toEqual({ ...metadata, enabled: false })
})

test("plans compose instructions, preserve settings on push, report drift and require machine identity", async () => {
  const { request, get, db } = await api()
  expect((await request("/sync", "GET", undefined, null)).status).toBe(403)
  expect((await request("/sync", "POST", {}, null)).status).toBe(403)
  expect((await request("/instructions/no", "PUT", { content: "oops" })).status).toBe(404)
  expect((await request("/instructions", "PUT", { content: "x".repeat(262145) })).status).toBe(413)
  expect((await request("/instructions", "PUT", { content: "shared\n\n" })).status).toBe(204)
  await request("/instructions/a", "PUT", { content: "  laptop  " })
  const saved = await get(Skill, "/skills/demo", "PUT", { files })
  expect(saved.description).toBe("Do useful work")
  expect(saved.hash).toBe(hash)
  expect((await request("/skills/demo", "PATCH", { disable: ["no"] })).status).toBe(404)
  await request("/skills/demo", "PATCH", { disable: ["b"] })
  const first = await get(Plan, "/sync")
  expect(first.instructions).toBe("shared\n\nlaptop\n")
  expect(first.skills).toEqual(plan.skills)
  expect((await get(Plan, "/sync", "GET", undefined, "b")).skills).toEqual([])
  expect((await request("/sync", "POST", { fingerprint: first.fingerprint, problems: ["offline"] })).status).toBe(204)
  const next = await get(Skill, "/skills/demo", "PUT", { files: [file("SKILL.md")] })
  expect(next.disabledOn).toEqual(["b"])
  const machine = (await get(Overview, "")).machines.find((m) => m.machineId === "a")
  expect(machine?.lastSync?.fingerprint).toBe(first.fingerprint)
  expect(machine?.lastSync?.problems).toEqual(["offline"])
  expect(machine?.fingerprint).not.toBe(first.fingerprint)
  expect((await get(Skill, "/skills/demo", "PATCH", { enable: ["b"] })).disabledOn).toEqual([])
  expect((await get(Skill, "/skills/demo", "PATCH", { enabled: false })).enabled).toBe(false)
  expect((await get(Plan, "/sync")).skills).toEqual([])
  expect((await request("/skills/demo", "DELETE")).status).toBe(204)
  expect((await request("/skills/demo/files")).status).toBe(404)
  await Effect.runPromise(db`DELETE FROM machines WHERE id='a'`)
  expect((await request("/sync")).status).toBe(404)
})

test("the HTTP contract keeps machine identity request-scoped and validates input before mutating data", async () => {
  const { request, get } = await api()
  const [a, b, dashboard] = await Promise.all([
    get(Plan, "/sync", "GET", undefined, "a"),
    get(Plan, "/sync", "GET", undefined, "b"),
    request("/sync", "POST", {}, null)
  ])
  expect([a.machineId, b.machineId]).toEqual(["a", "b"])
  expect(dashboard.status).toBe(403)
  expect(await dashboard.json()).toEqual({ error: "Use a machine token to sync" })

  const extra = await request("/instructions", "PUT", { content: "unexpected", unknown: true })
  expect(extra.status).toBe(400)
  expect(await extra.json()).toEqual({ error: "Invalid request body" })
  const oversized = await request("/instructions", "PUT", { content: "x".repeat(2 * 1024 * 1024) })
  expect(oversized.status).toBe(413)
  expect(await oversized.json()).toEqual({ error: "Request too large" })
  expect((await get(Overview, "")).instructions).toBe("")
  expect((await request("/skills/invalid!", "PUT", { files })).status).toBe(400)
  expect((await get(Overview, "")).skills).toHaveLength(0)
})

test("reject invalid skill selections before fetching the source or updating a repository", async () => {
  let downloads = 0
  const { request } = await api(() => {
    downloads++
    return Effect.die("Unexpected download")
  })
  const names = ["BAD!"]
  expect((await request("/skills/import", "POST", { source: "example/repo", names })).status).toBe(400)
  expect((await request("/skills/update", "POST", { names })).status).toBe(400)
  expect(downloads).toBe(0)
})

test("log unexpected management failures once without returning or logging raw stored data", async () => {
  const { db, request, logs } = await api()
  expect((await request("/skills/invalid!", "PUT", { files })).status).toBe(400)
  expect(logs).toHaveLength(0)
  await Effect.runPromise(db`INSERT INTO agents_skills VALUES ('broken','private-fixture-text','[]')`)
  const response = await request("")
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({ error: "Internal server error" })
  expect(logs).toHaveLength(1)
  expect(JSON.stringify(logs)).toContain("Sloppa request failed")
  expect(JSON.stringify(logs)).toContain("/api/agents")
  expect(JSON.stringify(logs)).toContain("GET")
  expect(JSON.stringify(logs)).not.toContain("private-fixture-text")
})

test("reject malformed skill input before replacing existing data", async () => {
  const { request, get } = await api()
  await request("/skills/demo", "PUT", { files })
  for (const invalid of [
    [file("a")],
    [...files, file("../a")],
    [...files, file("SKILL.MD")],
    [...files, file("scripts")],
    [...files, file("a\\b")],
    [{ path: "SKILL.md", content: "!" }],
    [...files, file("/abs")]
  ]) {
    expect((await request("/skills/demo", "PUT", { files: invalid })).status).toBe(400)
  }
  expect(
    (await request("/skills/demo", "PUT", { files: Array.from({ length: 501 }, (_, i) => file(String(i))) })).status
  ).toBe(413)
  expect((await get(SkillContent, "/skills/demo/files")).hash).toBe(hash)
})

function mockDownload(fetchArchive: (request: Request) => Response) {
  const mock = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => fetchArchive(new Request(input, init)),
    { preconnect: () => {} }
  )
  return github("test-token")("test/repo").pipe(Effect.provideService(FetchHttpClient.Fetch, mock))
}

test("GitHub rejects redirects outside codeload and stops reading oversized archives", async () => {
  let calls = 0
  const redirect = mockDownload(() => {
    calls++
    return new Response(null, { status: 302, headers: { location: "https://example.com/archive" } })
  })
  expect(await Effect.runPromise(Effect.flip(redirect))).toMatchObject({ status: 502 })
  expect(calls).toBe(1)

  const chunk = new Uint8Array(1024 * 1024)
  let cancelled = false
  let sent = 0
  const oversized = mockDownload(
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (sent++ === 68) controller.close()
            else controller.enqueue(chunk)
          },
          cancel() {
            cancelled = true
          }
        })
      )
  )
  expect(await Effect.runPromise(Effect.flip(oversized))).toMatchObject({ status: 413 })
  expect(cancelled).toBe(true)
})

test("GitHub follows one codeload redirect without forwarding credentials and cancels the body on interruption", async () => {
  const calls: Request[] = []
  const reading = Promise.withResolvers<void>()
  const fiber = Effect.runFork(
    mockDownload((request) => {
      calls.push(request)
      if (calls.length === 1)
        return new Response(null, { status: 302, headers: { location: "https://codeload.github.com/test/repo" } })
      return new Response(
        new ReadableStream({
          pull() {
            reading.resolve()
          }
        })
      )
    })
  )
  await reading.promise
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(calls.map((request) => request.url)).toEqual([
    "https://api.github.com/repos/test/repo/tarball",
    "https://codeload.github.com/test/repo"
  ])
  expect(calls.map((request) => request.headers.get("authorization"))).toEqual(["Bearer test-token", null])
  expect(calls.some(({ headers }) => headers.has("b3") || headers.has("traceparent"))).toBe(false)
  expect(calls.map((request) => request.redirect)).toEqual(["manual", "error"])
  expect(calls[1]?.signal.aborted).toBe(true)
})

test("a later invalid skill rolls back all earlier writes in the import", async () => {
  const dir = temporary()
  const archive = NodePath.join(dir, "test.tar")
  NodeFS.mkdirSync(NodePath.join(dir, "repo/bad"), { recursive: true })
  NodeFS.writeFileSync(NodePath.join(dir, "repo/SKILL.md"), "---\nname: root\n---\n")
  NodeFS.writeFileSync(NodePath.join(dir, "repo/bad/SKILL.md"), "demo")
  NodeFS.writeFileSync(NodePath.join(dir, "repo/bad/invalid:name"), "invalid")
  await create({ file: archive, cwd: dir }, ["repo"])
  const { request, get } = await api(() => Effect.succeed(NodeFS.readFileSync(archive)))
  expect((await request("/skills/import", "POST", { source: "test/repo", names: ["root", "bad"] })).status).toBe(400)
  expect((await get(Overview, "")).skills).toHaveLength(0)
})

test("GitHub archive import separates nested skills, preserves executables and follows the original folder", async () => {
  const dir = temporary()
  const archive = NodePath.join(dir, "test.tar.gz")
  NodeFS.mkdirSync(NodePath.join(dir, "repo/nested"), { recursive: true })
  NodeFS.writeFileSync(NodePath.join(dir, "repo/SKILL.md"), "---\nname: root\n---\n")
  NodeFS.writeFileSync(NodePath.join(dir, "repo/nested/SKILL.md"), "demo")
  NodeFS.writeFileSync(NodePath.join(dir, "repo/script"), "hello", { mode: 0o755 })
  NodeFS.symlinkSync("script", NodePath.join(dir, "repo/link"))
  const ref = "ab".repeat(20)
  let calls = 0
  const updating = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const { request, get } = await api((source) =>
    Effect.promise(async () => {
      expect(source).toBe("test/repo")
      calls++
      if (calls === 5) {
        updating.resolve()
        await resume.promise
      }
      await create({ file: archive, cwd: dir }, ["repo"])
      return NodeZlib.gzipSync(Buffer.concat([new Pax({ comment: ref }, true).encode(), NodeFS.readFileSync(archive)]))
    })
  )
  const source = "https://github.com/test/repo.git"
  expect((await request("/sources", "POST", { source: "../.." })).status).toBe(400)
  const listing = await get(SourceListing, "/sources", "POST", { source })
  expect(listing.skills.map((s) => s.name).sort()).toEqual(["nested", "root"])
  expect((await request("/skills/import", "POST", { source, names: ["root", "missing"] })).status).toBe(404)
  expect((await get(Overview, "")).skills).toHaveLength(0)
  const imported = await get(ImportedSkills, "/skills/import", "POST", { source, names: ["root", "nested"] })
  expect(imported[0]?.files).toBe(2)
  expect(imported[0]?.sourceRef).toBe(ref)
  expect((await get(SkillContent, "/skills/root/files")).files.find((f) => f.path === "script")?.executable).toBe(true)
  NodeFS.writeFileSync(NodePath.join(dir, "repo/nested/SKILL.md"), "---\nname: renamed\n---\n")
  expect(await (await request("/skills/update", "POST", {})).json()).toEqual({
    updated: ["nested"],
    unchanged: ["root"],
    failed: []
  })
  expect(calls).toBe(4)
  const pending = request("/skills/update", "POST", { names: ["root"] })
  await updating.promise
  expect((await get(Skill, "/skills/root", "PUT", { files })).source).toBe("")
  resume.resolve()
  expect(await (await pending).json()).toMatchObject({ failed: [{ name: "root" }] })
  expect((await get(SkillContent, "/skills/root/files")).hash).toBe(hash)
})

test("CLI rejects conflicting or misplaced agent flags and invalid selections before sending requests", async () => {
  let requests = 0
  const client = {
    url: "http://localhost",
    token: "test",
    async request() {
      requests++
      throw new Error("Unexpected request")
    }
  }
  const run = (...args: string[]) => runCli(["agents", ...args], client)
  await NodeAssert.rejects(run("instructions", "show", "--composed"), /--machine/)
  await NodeAssert.rejects(run("instructions", "set", "-", "-m", "this", "--machine", "b"), /--machine.*at most 1/)
  await NodeAssert.rejects(run("skill", "import", "test/repo", "demo", "--all"), /Choose --all/)
  await NodeAssert.rejects(run("skill", "push", "demo", "--dry-run"), /--dry-run/)
  await NodeAssert.rejects(run("skill", "remove", "demo", "--yes", "-m", "this"), /-m/)
  await NodeAssert.rejects(run("skill", "remove", "demo"), /--yes/)
  await NodeAssert.rejects(run("skill", "remove", "demo", "--yes=false"), /--yes/)
  await NodeAssert.rejects(run("skill", "remove", "demo", "BAD!", "--yes"), /Invalid skill name/)
  await NodeAssert.rejects(run("sync", "--dry-run=false"), /--dry-run/)
  await NodeAssert.rejects(run("sync", "--n=false"), /--n/)
  await NodeAssert.rejects(run("sync", "--dry-run=1"), /--dry-run/)
  expect(requests).toBe(0)
})

test("CLI pushes a folder, resolves this machine, syncs and reports against an isolated server", async () => {
  const home = temporary()
  NodeFS.mkdirSync(NodePath.join(home, "fixture"))
  NodeFS.writeFileSync(NodePath.join(home, "fixture/SKILL.md"), "---\nname: demo\n---\ncli")
  NodeFS.writeFileSync(NodePath.join(home, "shared.md"), "hello")
  const { route, get } = await api()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => route(req, "a") })
  try {
    const script = `
      import { runCli } from "${import.meta.dir}/../main.ts"
      import { createClient } from "${import.meta.dir}/../client.ts"
      const client=createClient("http://127.0.0.1:${server.port}", "local")
      for (const args of [
        ["instructions","set","shared.md"],
        ["instructions","set","-","--machine","this"],
        ["instructions","show","--composed","-m","a"],
        ["skill","push","fixture","--name","true"],
        ["skill","push","fixture","--name","1"],
        ["skill","remove","-n","1","true","--yes"],
        ["skill","remove","--yes","true","1"],
        ["skill","push","fixture"],
        ["skill","show","demo","--files"],
        ["skill","show","demo"],
        ["skill","disable","demo","--machine","desktop","-m","this"],
        ["skill","list"],
        ["skill","enable","demo","-ma"],
        ["sync","--dry-run","--json"],
        ["sync","--json"],
        ["status","--json"]
      ]) await runCli(["agents", ...args], client)
    `
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      cwd: home,
      env: { HOME: home, USERPROFILE: home },
      stdin: Buffer.from("laptop"),
      stdout: "pipe",
      stderr: "pipe"
    })
    const [exit, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text()
    ])
    expect(errors).toBe("")
    expect(exit).toBe(0)
    expect(output).toContain("hello\n\nlaptop\n")
    expect(output).toContain("Would remove 1\nWould remove true\nRemoved true\nRemoved 1\n")
    expect(output).toContain("SKILL.md\n---\nname: demo\n---\ncliDisabled demo\n")
    expect(output).toContain("demo\tuploaded\ton except a, b\t")
    expect(output).toContain('"dryRun": true')
    expect(NodeFS.readFileSync(NodePath.join(home, ".agents/AGENTS.md"), "utf8")).toBe("hello\n\nlaptop\n")
    expect(NodeFS.readFileSync(NodePath.join(home, ".agents/skills/demo/SKILL.md"), "utf8")).toContain("cli")
    const overview = await get(Overview, "")
    expect(overview.skills).toHaveLength(1)
    expect(overview.skills[0]?.disabledOn).toEqual(["b"])
    const laptop = overview.machines.find((m) => m.machineId === "a")
    expect(laptop?.lastSync?.fingerprint).toBe(laptop?.fingerprint)
    expect(laptop?.lastSync?.problems).toEqual([])
  } finally {
    await server.stop(true)
  }
})

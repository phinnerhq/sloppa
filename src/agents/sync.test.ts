import { afterEach, expect, test } from "bun:test"
import * as NodeAssert from "node:assert/strict"
import * as NodeFS from "node:fs"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"

import * as BunServices from "@effect/platform-bun/BunServices"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"

import { ApiError } from "../contract/error.ts"
import { readSkill } from "./files.ts"
import type { Plan } from "./model.ts"
import { inspect } from "./skill.ts"
import { sync } from "./sync.ts"

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true })
})
function temporary() {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sloppa-test-sync-"))
  homes.push(home)
  return home
}

function runSync(plan: Plan, options: Parameters<typeof sync>[1], signal?: AbortSignal) {
  return Effect.runPromise(sync(plan, options).pipe(Effect.provide(BunServices.layer)), signal ? { signal } : undefined)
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
const skill = { name: "demo", hash, files }
const plan = { machineId: "a", fingerprint: "a".repeat(64), instructions: "hello\n", skills: [{ name: "demo", hash }] }

test("dry run is read-only, tampered downloads leave local data intact, replacements and retirements are backed up", async () => {
  const home = temporary()
  const root = NodePath.join(home, ".agents")
  const local = NodePath.join(root, "skills/demo/SKILL.md")
  const claude = NodePath.join(home, ".claude")
  NodeFS.mkdirSync(claude)
  NodeFS.writeFileSync(NodePath.join(claude, "CLAUDE.md"), "mine")
  let downloads = 0
  const opts = {
    home,
    dryRun: false,
    fetchSkill: () =>
      Effect.sync(() => {
        downloads++
        return skill
      })
  }
  const preview = await runSync(plan, { ...opts, dryRun: true })
  expect(preview.changes.length).toBeGreaterThan(0)
  expect(NodeFS.existsSync(root)).toBe(false)
  expect(downloads).toBe(0)
  const applied = await runSync(plan, opts)
  expect(applied.problems).toEqual([])
  expect(applied.changes).toEqual(preview.changes)
  expect(NodeFS.readFileSync(NodePath.join(applied.backup, ".claude/CLAUDE.md"), "utf8")).toBe("mine")
  expect(NodeFS.readFileSync(NodePath.join(claude, "CLAUDE.md"), "utf8")).toBe("hello\n")
  expect(NodeFS.lstatSync(NodePath.join(claude, "skills/demo")).isSymbolicLink()).toBe(true)
  expect(NodeFS.readFileSync(NodePath.join(claude, "skills/demo/SKILL.md"), "utf8")).toContain("name: demo")
  const script = NodePath.join(root, "skills/demo/scripts/run.sh")
  expect(NodeFS.readFileSync(script, "utf8")).toBe("test")
  if (process.platform !== "win32") expect(NodeFS.lstatSync(script).mode & 0o100).toBe(0o100)
  expect((await runSync(plan, opts)).changes).toEqual([])
  expect(downloads).toBe(1)
  NodeFS.writeFileSync(local, "local edit")
  const broken = await runSync(plan, {
    ...opts,
    fetchSkill: () => Effect.succeed({ ...skill, files: [file("SKILL.md", "changed")] })
  })
  expect(broken.problems).toHaveLength(1)
  expect(NodeFS.readFileSync(local, "utf8")).toBe("local edit")
  const repaired = await runSync(plan, opts)
  expect(NodeFS.readFileSync(NodePath.join(repaired.backup, ".agents/skills/demo/SKILL.md"), "utf8")).toBe("local edit")
  NodeFS.writeFileSync(NodePath.join(root, "skills/unmanaged"), "mine")
  const retired = await runSync({ ...plan, instructions: "", skills: [] }, opts)
  expect(retired.problems).toEqual([])
  expect(NodeFS.existsSync(NodePath.join(retired.backup, ".agents/skills/demo/SKILL.md"))).toBe(true)
  expect(NodeFS.readdirSync(NodePath.join(root, "skills"))).toEqual(["unmanaged"])
  expect(NodeFS.readdirSync(NodePath.join(claude, "skills"))).toEqual([])
})

test("a fresh machine gets every harness folder and link, and retiring only removes the links", async () => {
  const home = temporary()
  const target = NodePath.join(home, ".agents/AGENTS.md")
  const links = [".claude/CLAUDE.md", ".codex/AGENTS.md", ".config/opencode/AGENTS.md", ".gemini/AGENTS.md"]
  // T3 Code sets this for its Antigravity agents, which may run a sync.
  const env = { GEMINI_HOME: NodePath.join(home, "profile") }
  const opts = { home, env, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  const preview = await runSync(plan, { ...opts, dryRun: true })
  expect(NodeFS.readdirSync(home)).toEqual([])
  const applied = await runSync(plan, opts)
  expect(applied.problems).toEqual([])
  expect(applied.changes).toEqual(preview.changes)
  for (const link of links) {
    const path = NodePath.join(home, link)
    expect(NodeFS.lstatSync(path).isSymbolicLink()).toBe(true)
    // Windows can spell the temporary folder with a short 8.3 name.
    expect(NodeFS.realpathSync.native(path)).toBe(NodeFS.realpathSync.native(target))
  }
  expect(NodeFS.lstatSync(NodePath.join(home, ".claude/skills/demo")).isSymbolicLink()).toBe(true)
  expect(NodeFS.existsSync(env.GEMINI_HOME)).toBe(false)
  expect((await runSync(plan, opts)).changes).toEqual([])
  expect((await runSync({ ...plan, instructions: "", skills: [] }, opts)).problems).toEqual([])
  for (const link of links) {
    expect(NodeFS.existsSync(NodePath.join(home, link))).toBe(false)
    expect(NodeFS.existsSync(NodePath.dirname(NodePath.join(home, link)))).toBe(true)
  }
})

test("skills alone create the Claude folder they are linked from", async () => {
  const home = temporary()
  const opts = { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  const result = await runSync({ ...plan, instructions: "" }, opts)
  expect(result.problems).toEqual([])
  expect(NodeFS.lstatSync(NodePath.join(home, ".claude/skills/demo")).isSymbolicLink()).toBe(true)
  expect(NodeFS.readdirSync(home).sort()).toEqual([".agents", ".claude"])
})

test("only one real sync can replace files at a time", async () => {
  const home = temporary()
  const held = Promise.withResolvers<typeof skill>()
  const started = Promise.withResolvers<void>()
  const options = {
    home,
    dryRun: false,
    fetchSkill: () =>
      Effect.promise(() => {
        started.resolve()
        return held.promise
      })
  }
  const pending = runSync(plan, options)
  await started.promise
  try {
    const other = await runSync(plan, { ...options, fetchSkill: () => Effect.succeed(skill) })
    expect(other.problems[0]).toContain("Another sync")
  } finally {
    held.resolve(skill)
    expect((await pending).problems).toEqual([])
  }
  expect((await runSync(plan, options)).changes).toEqual([])
})

test("sync refuses redirected skill directories and invalid local state", async () => {
  const home = temporary()
  const root = NodePath.join(home, ".agents")
  const elsewhere = temporary()
  NodeFS.mkdirSync(root)
  NodeFS.symlinkSync(elsewhere, NodePath.join(root, "skills"), "dir")
  const opts = { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  expect((await runSync(plan, opts)).problems).toHaveLength(1)
  expect(NodeFS.readdirSync(elsewhere)).toEqual([])
  NodeFS.rmSync(NodePath.join(root, "skills"))
  NodeFS.writeFileSync(NodePath.join(root, ".sloppa-v2-sync.json"), "invalid")
  expect((await runSync(plan, opts)).problems).toHaveLength(1)
  expect(NodeFS.readdirSync(root).sort()).toEqual([".sloppa-v2-sync.json", ".sloppa-v2-sync.lock.sqlite"])
})

test("an empty v2 plan cannot retire the old server's managed files", async () => {
  const home = temporary()
  const root = NodePath.join(home, ".agents")
  NodeFS.mkdirSync(NodePath.join(root, "skills/demo"), { recursive: true })
  const state = JSON.stringify({ instructions: true, skills: { demo: { hash, local: hash } } })
  NodeFS.writeFileSync(NodePath.join(root, ".sloppa-sync.json"), state)
  NodeFS.writeFileSync(NodePath.join(root, "AGENTS.md"), "existing")
  NodeFS.writeFileSync(NodePath.join(root, "skills/demo/SKILL.md"), "existing")
  const result = await runSync(
    { ...plan, instructions: "", skills: [] },
    { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  )
  expect(result.changes).toEqual([])
  expect(NodeFS.readFileSync(NodePath.join(root, ".sloppa-sync.json"), "utf8")).toBe(state)
  expect(NodeFS.readFileSync(NodePath.join(root, "AGENTS.md"), "utf8")).toBe("existing")
  expect(NodeFS.readFileSync(NodePath.join(root, "skills/demo/SKILL.md"), "utf8")).toBe("existing")
})

test("an interrupted sync releases the OS lock without manual cleanup", async () => {
  const home = temporary()
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
    import {sync} from "${import.meta.resolve("./sync.ts")}"
    import * as Effect from "${import.meta.resolve("effect/Effect")}"
    import * as BunServices from "${import.meta.resolve("@effect/platform-bun/BunServices")}"
    await Effect.runPromise(sync(${JSON.stringify(plan)}, {
      home:process.cwd(),dryRun:false,
      fetchSkill:() => Effect.gen(function* () {
        console.log("downloading")
        yield* Effect.sleep("30 seconds")
        return yield* Effect.die("not interrupted")
      })
    }).pipe(Effect.provide(BunServices.layer)))`
    ],
    { cwd: home, env: { HOME: home, USERPROFILE: home }, stdout: "pipe", stderr: "pipe" }
  )
  const opts = { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  try {
    const { value } = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(value)).toContain("downloading")
    expect((await runSync(plan, opts)).problems[0]).toContain("Another sync")
  } finally {
    child.kill("SIGINT")
    await child.exited
  }
  expect((await runSync(plan, opts)).problems).toEqual([])
})

test("Claude can link through a symlinked config and skill folder, including an alias of the managed directory", async () => {
  const home = temporary()
  const config = NodePath.join(home, "config")
  const skills = NodePath.join(home, ".agents/skills")
  const links = NodePath.join(home, "links")
  const opts = { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  NodeFS.mkdirSync(config)
  NodeFS.mkdirSync(links)
  NodeFS.symlinkSync("config", NodePath.join(home, ".claude"), "dir")
  NodeFS.symlinkSync("../links", NodePath.join(config, "skills"), "dir")
  expect((await runSync(plan, opts)).problems).toEqual([])
  expect(NodeFS.readFileSync(NodePath.join(config, "CLAUDE.md"), "utf8")).toBe(plan.instructions)
  expect(NodeFS.lstatSync(NodePath.join(links, "demo")).isSymbolicLink()).toBe(true)
  expect((await runSync(plan, opts)).changes).toEqual([])
  NodeFS.rmSync(NodePath.join(config, "skills"))
  NodeFS.symlinkSync(skills, NodePath.join(config, "skills"), "dir")
  const result = await runSync(plan, opts)
  expect(result.problems).toEqual([])
  expect(result.changes).toEqual([])
  expect(NodeFS.lstatSync(NodePath.join(skills, "demo")).isDirectory()).toBe(true)
  expect((await runSync({ ...plan, skills: [] }, opts)).problems).toEqual([])
  expect(NodeFS.lstatSync(NodePath.join(config, "skills")).isSymbolicLink()).toBe(true)
})

test("a first dry run recognizes a Claude alias before its target exists", async () => {
  const home = temporary()
  NodeFS.mkdirSync(NodePath.join(home, ".claude"))
  NodeFS.symlinkSync("../.agents/skills", NodePath.join(home, ".claude/skills"), "dir")
  const opts = { home, dryRun: true, fetchSkill: () => Effect.succeed(skill) }
  const result = await runSync(plan, opts)
  expect(result.problems).toEqual([])
  expect(NodeFS.existsSync(NodePath.join(home, ".agents"))).toBe(false)
  const applied = await runSync(plan, { ...opts, dryRun: false })
  expect(applied.problems).toEqual([])
  expect(applied.changes).toEqual(result.changes)
})

test("an unexpected link inside an installed skill is backed up and repaired without following its target", async () => {
  const home = temporary()
  const opts = { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  await runSync(plan, opts)
  const folder = NodePath.join(home, ".agents/skills/demo")
  const external = NodePath.join(home, "private")
  NodeFS.writeFileSync(external, "keep")
  NodeFS.symlinkSync(external, NodePath.join(folder, "extra"))
  await NodeAssert.rejects(Effect.runPromise(readSkill(folder, true).pipe(Effect.provide(BunServices.layer))), /link/)
  const repaired = await runSync(plan, opts)
  expect(repaired.problems).toEqual([])
  expect(NodeFS.lstatSync(NodePath.join(repaired.backup, ".agents/skills/demo/extra")).isSymbolicLink()).toBe(true)
  expect(NodeFS.existsSync(NodePath.join(folder, "extra"))).toBe(false)
  expect(NodeFS.readFileSync(external, "utf8")).toBe("keep")
})

test("interrupting a sync fiber cancels the download and releases its lock", async () => {
  const home = temporary()
  const started = Promise.withResolvers<void>()
  const controller = new AbortController()
  let cancelled = false
  const pending = runSync(
    plan,
    {
      home,
      dryRun: false,
      fetchSkill: () =>
        Effect.sync(started.resolve).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              cancelled = true
            })
          )
        )
    },
    controller.signal
  )
  await started.promise
  controller.abort()
  await NodeAssert.rejects(pending)
  expect(cancelled).toBe(true)
  expect((await runSync(plan, { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) })).problems).toEqual([])
})

test("a failed download allows later skills to install and only records successful installations", async () => {
  const home = temporary()
  const opts = {
    home,
    dryRun: false,
    fetchSkill: (name: string) => (name === "broken" ? new ApiError(503, "offline") : Effect.succeed(skill))
  }
  const result = await runSync({ ...plan, skills: [{ name: "broken", hash }, ...plan.skills] }, opts)
  expect(result.problems).toEqual(["offline"])
  const state = await Bun.file(NodePath.join(home, ".agents/.sloppa-v2-sync.json")).json()
  const local = inspect(files.map((entry) => ({ ...entry, executable: false }))).hash
  const demo = process.platform === "win32" ? { hash, local } : { hash }
  expect(state).toEqual({ machineId: plan.machineId, instructions: true, skills: { demo } })
  expect((await runSync(plan, opts)).changes).toEqual([])
})

test("a failed final rename restores the backup and removes the staged item", async () => {
  const home = temporary()
  const root = NodePath.join(home, ".agents")
  const target = NodePath.join(root, "AGENTS.md")
  NodeFS.mkdirSync(root)
  NodeFS.writeFileSync(target, "mine")
  const result = await sync(
    { ...plan, skills: [] },
    { home, dryRun: false, fetchSkill: () => Effect.succeed(skill) }
  ).pipe(
    Effect.updateService(FileSystem.FileSystem, (fs) => ({
      ...fs,
      rename: (from, to) => fs.rename(NodePath.basename(from) === "item" ? from + "-missing" : from, to)
    })),
    Effect.provide(BunServices.layer),
    Effect.runPromise
  )
  expect(result.problems).toEqual(["FileSystem.rename: NotFound (ENOENT)"])
  expect(NodeFS.readFileSync(target, "utf8")).toBe("mine")
  expect(NodeFS.readdirSync(root).sort()).toEqual([
    ".sloppa-backups",
    ".sloppa-v2-sync.json",
    ".sloppa-v2-sync.lock.sqlite",
    "AGENTS.md"
  ])
})

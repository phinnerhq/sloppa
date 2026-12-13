import * as NodePath from "node:path"

import * as Effect from "effect/Effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { Parser, type ReadEntry } from "tar"

import { ApiError, validate } from "../contract/error.ts"
import type { Files, Skill } from "./model.ts"
import { header, limit } from "./skill.ts"
import type { Store } from "./store.ts"

const mib = 1024 * 1024
export type Download = (source: string) => Effect.Effect<Buffer, ApiError>

export function github(token?: string): Download {
  return Effect.fn("Agents.github")(
    function* (source: string) {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient)
      const headers = { "user-agent": "sloppa", ...(token ? { authorization: `Bearer ${token}` } : {}) }
      let response = yield* client.get(`https://api.github.com/repos/${source}/tarball`, { headers })
      const location = response.headers.location
      if (response.status === 302 && location && URL.parse(location)?.origin === "https://codeload.github.com") {
        // Only the API request may carry a token. Never follow another redirect.
        response = yield* client
          .get(location)
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }))
      }
      if (response.status < 200 || response.status >= 300 || response.status === 204 || response.status === 205)
        return yield* new ApiError(502, `GitHub returned ${response.status} for ${source}`)
      const chunks: Uint8Array[] = []
      let size = 0
      yield* Stream.runForEach(response.stream, (chunk) => {
        size += chunk.byteLength
        if (size > 64 * mib) return Effect.fail(new ApiError(413, "Repository archive exceeds 64 MiB"))
        chunks.push(chunk)
        return Effect.void
      })
      return Buffer.concat(chunks, size)
    },
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provide(FetchHttpClient.layer),
    Effect.scoped,
    Effect.timeout("2 minutes"),
    Effect.mapError((error) =>
      error instanceof ApiError ? error : new ApiError(502, "Could not download the GitHub archive")
    )
  )
}

function scan(archive: Buffer, visit: (path: string, entry: ReadEntry) => void) {
  let total = 0,
    count = 0
  let ref = ""
  const parser = new Parser({
    strict: true,
    onReadEntry(entry) {
      const commit = entry.globalExtended?.comment
      if (commit && /^[a-f0-9]{40}$/.test(commit)) ref = commit
      total += entry.size
      if (++count > 200_000 || total > 512 * mib) throw new ApiError(413, "Repository is too large to inspect")
      const parts = entry.path.split("/").slice(1)
      if (entry.type === "File" && !parts.includes(".git") && !parts.includes("node_modules"))
        visit(parts.join("/"), entry)
      entry.resume()
    }
  })
  try {
    for (let i = 0; i < archive.length; i += 65536) parser.write(archive.subarray(i, i + 65536))
    parser.end()
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(502, "Could not read the GitHub archive")
  }
  return ref
}

type Candidate = { path: string; name: string; description: string; files: Files[number][]; size: number }
function collect(entry: ReadEntry, done: (data: Buffer) => void) {
  const chunks: Buffer[] = []
  entry.on("data", (chunk: Buffer) => chunks.push(chunk))
  entry.on("end", () => done(Buffer.concat(chunks)))
}

// Find roots before collecting files. A nested skill belongs only to its own root.
// Archive members never touch disk, and only regular files participate.
export const repository = Effect.fn("Agents.repository")(function* (input: string, download: Download) {
  const source = input
    .trim()
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/\/$/, "")
    .replace(/\.git$/, "")
  if (!/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9._-]{1,100}$/.test(source) || /\/\.{1,2}$/.test(source))
    return yield* new ApiError(400, "Expected a GitHub repository, owner/repo")
  const archive = yield* download(source)
  return yield* validate(() => readRepository(source, archive))
})

function readRepository(source: string, archive: Buffer) {
  const roots = new Map<string, Candidate>()
  const ref = scan(archive, (path, entry) => {
    if (NodePath.posix.basename(path) !== "SKILL.md") return
    if (entry.size > 8 * mib || roots.size >= 2000)
      throw new ApiError(413, "Repository has too many skills or an oversized SKILL.md")
    const dir = path.slice(0, -"SKILL.md".length).replace(/\/$/, "")
    collect(entry, (bytes) => {
      const fields = header(bytes.toString("utf8", 0, 16 * 1024), NodePath.posix.basename(dir || source))
      roots.set(dir, { ...fields, path: dir, files: [], size: 0 })
    })
  })
  const skills = [...roots.values()].filter((skill) => skill.name)
  function find(name: string, path?: string) {
    if (path !== undefined && roots.has(path)) return roots.get(path)
    const matches = skills.filter((skill) => skill.name === name)
    if (matches.length > 1) throw new ApiError(409, `Several skills named ${name} in ${source}`)
    return matches[0]
  }
  function load(selected: Candidate[]) {
    const wanted = new Set(selected)
    let retained = 0
    scan(archive, (path, entry) => {
      const parts = path.split("/")
      parts.pop()
      while (!roots.has(parts.join("/")) && parts.length) parts.pop()
      const skill = roots.get(parts.join("/"))
      if (!skill || !wanted.has(skill)) return
      retained += entry.size
      if (retained > 64 * mib) throw new ApiError(413, "Selected skills exceed 64 MiB")
      skill.size += entry.size
      limit(skill.files.length + 1, skill.size)
      const relative = path.slice(skill.path ? skill.path.length + 1 : 0)
      collect(entry, (data) =>
        skill.files.push({
          path: relative,
          content: data.toString("base64"),
          executable: !!((entry.mode ?? 0) & 0o100)
        })
      )
    })
  }
  return { source, ref, skills, find, load }
}

const loadUpdates = Effect.fn("Agents.loadUpdates")(function* (source: string, items: Skill[], download: Download) {
  const repo = yield* repository(source, download)
  return yield* validate(() => {
    const pairs = items.map((item) => ({ item, found: repo.find(item.name, item.sourcePath) }))
    repo.load(pairs.flatMap((pair) => (pair.found ? [pair.found] : [])))
    return { pairs, ref: repo.ref }
  })
})

export const updates = Effect.fn("Agents.updates")(function* (
  store: Store,
  names: readonly string[],
  download: Download
) {
  const selected = names.length ? yield* Effect.forEach(new Set(names), store.skill) : yield* store.skills
  const bySource = Map.groupBy(
    selected.filter((s) => s.source),
    (s) => s.source
  )
  const updated: string[] = [],
    unchanged: string[] = [],
    failed: { name: string; message: string }[] = []
  for (const [source, items] of bySource) {
    const repo = yield* Effect.result(loadUpdates(source, items, download))
    if (Result.isFailure(repo)) {
      for (const { name } of items) failed.push({ name, message: repo.failure.message })
      continue
    }
    for (const { item, found } of repo.success.pairs) {
      const { name } = item
      if (!found) {
        failed.push({ name, message: `Skill missing from ${source}` })
        continue
      }
      const origin = { source, sourcePath: found.path, sourceRef: repo.success.ref }
      const saved = yield* Effect.result(store.save(name, found.files, origin, item))
      if (Result.isFailure(saved)) failed.push({ name, message: saved.failure.message })
      else if (saved.success.hash === item.hash) unchanged.push(name)
      else updated.push(name)
    }
  }
  return { updated, unchanged, failed }
})

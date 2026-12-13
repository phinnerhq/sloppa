import * as Effect from "effect/Effect"
import { HttpApiBuilder } from "effect/http-api"
import type { SqlClient } from "effect/sql"

import { AgentsApi, type Import, type Source } from "../contract/agents.ts"
import { ApiError, validate } from "../contract/error.ts"
import { Actor, respond } from "../server/http.ts"
import { github, repository, updates, type Download } from "./github.ts"
import { openStore } from "./store.ts"

const machineId = Effect.gen(function* () {
  const actor = yield* Actor
  if (!actor?.id) return yield* new ApiError(403, "Use a machine token to sync")
  return actor.id
})

export function agentHandlers({
  db,
  githubToken,
  download = github(githubToken)
}: {
  db: SqlClient.SqlClient
  githubToken?: string
  download?: Download
}) {
  return HttpApiBuilder.group(AgentsApi, "agents", (h) =>
    Effect.gen(function* () {
      const store = yield* openStore(db)

      const sources = Effect.fn("Agents.sources")(function* (input: typeof Source.Type) {
        const { source, ref, skills } = yield* repository(input.source, download)
        const imported = new Set((yield* store.skills).map((s) => s.name))
        return {
          source,
          ref,
          skills: skills.map(({ path, name, description }) => ({
            path,
            name,
            description,
            imported: imported.has(name)
          }))
        }
      })

      const importSkills = Effect.fn("Agents.import")(function* ({ source, names }: typeof Import.Type) {
        if (!names.length) return yield* new ApiError(400, "Select skills to import")
        const repo = yield* repository(source, download)
        const selected = yield* validate(() => {
          const items = [...new Set(names)].map((name) => {
            const item = repo.find(name)
            if (!item) throw new ApiError(404, `Skill ${name} not found in repository`)
            return item
          })
          repo.load(items)
          return items
        })
        return yield* store.saveAll(
          selected.map(({ name, files, path }) => ({
            name,
            files,
            origin: { source: repo.source, sourcePath: path, sourceRef: repo.ref }
          }))
        )
      })

      return h
        .handle("agents", () => respond(store.overview))
        .handle("plan", () => respond(Effect.flatMap(machineId, store.sync)))
        .handle("report", ({ payload }) => respond(Effect.flatMap(machineId, (id) => store.report(id, payload))))
        .handle("shared", ({ payload }) => respond(store.setInstructions(undefined, payload.content)))
        .handle("specific", ({ params, payload }) => respond(store.setInstructions(params.id, payload.content)))
        .handle("contents", ({ params }) => respond(store.files(params.id)))
        .handle("upload", ({ params, payload }) => respond(store.save(params.id, payload.files)))
        .handle("configure", ({ params, payload }) => respond(store.configure(params.id, payload)))
        .handle("remove", ({ params }) => respond(store.remove(params.id)))
        .handle("sources", ({ payload }) => respond(sources(payload)))
        .handle("import", ({ payload }) => respond(importSkills(payload)))
        .handle("update", ({ payload }) => respond(updates(store, payload.names ?? [], download)))
    })
  )
}

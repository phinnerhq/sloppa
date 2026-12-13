import { expect, test } from "bun:test"

import { BunCrypto, BunFileSystem, BunHttpServer } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import * as Layer from "effect/Layer"
import { SqlClient } from "effect/sql"

import { agentHandlers } from "../agents/index.ts"
import { ManagementApi } from "../contract/management.ts"
import { previewHandlers } from "../preview/handlers.ts"
import { createStorage } from "../storage/index.ts"
import { authentication } from "./auth.ts"
import { Actor, apiRequests } from "./http.ts"
import { publicationHandlers } from "./publications.ts"

const origin = "http://localhost"
const KiB = 1024
const MiB = KiB * KiB

function bodyLimit(group: string, endpoint: string) {
  if (group === "agents") return endpoint === "upload" ? 12 * MiB : 2 * MiB
  if (endpoint === "publish") return 64 * MiB
  if (endpoint === "missing") return 128 * KiB
  return 8 * KiB
}

test("every JSON payload rejects unknown fields and enforces its byte budget before the handler runs", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient
      const auth = yield* authentication(db, origin, { username: "demo", password: "demo" })
      const fs = yield* FileSystem.FileSystem
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "sloppa-api-" })
      const store = yield* createStorage({ dataDir })
      const app = HttpRouter.toWebHandler(
        HttpApiBuilder.layer(ManagementApi).pipe(
          Layer.provide(
            Layer.mergeAll(
              auth.handlers(origin, () => {}),
              agentHandlers({
                db,
                download: () => Effect.die(new Error("Unexpected download"))
              }),
              previewHandlers(null),
              publicationHandlers(store, origin)
            )
          ),
          Layer.provide(apiRequests),
          Layer.provide(BunHttpServer.layerHttpServices)
        ),
        { disableLogger: true }
      )
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()))
      const actor = Context.make(Actor, { id: "machine", session: null })
      for (const group of Object.values(ManagementApi.groups)) {
        for (const endpoint of Object.values(group.endpoints)) {
          if (!endpoint.payload.size) continue
          const url = origin + endpoint.path.replace(/:\w+/g, "example")
          const limit = bodyLimit(group.identifier, endpoint.identifier)
          // The declared lengths test even the largest route without allocating a 64 MiB fixture.
          for (const [size, status] of [
            [limit, 400],
            [limit + 1, 413]
          ] as const) {
            const response = yield* Effect.promise(() =>
              app.handler(
                new Request(url, {
                  method: endpoint.method,
                  headers: { "content-length": String(size), "content-type": "application/json" },
                  body: '{"unexpected":true}'
                }),
                actor
              )
            )
            expect(response.status, endpoint.method + " " + url + " at " + size).toBe(status)
            expect(yield* Effect.promise(() => response.json())).toEqual({
              error: status === 413 ? "Request too large" : "Invalid request body"
            })
          }
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide([
        SqliteClient.layer({ filename: ":memory:" }),
        BunFileSystem.layer,
        BunCrypto.layerDigest,
        BunCrypto.layerSecureRandom
      ])
    )
  )
})

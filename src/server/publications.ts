import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { HttpApiBuilder } from "effect/http-api"
import * as Layer from "effect/Layer"

import { Api, PageSize } from "../schema.ts"
import { createStorage } from "../storage/index.ts"
import { respond } from "./http.ts"

type Shape = Effect.Success<ReturnType<typeof createStorage>>
export class Publications extends Context.Service<Publications, Shape>()("sloppa/server/Publications") {}

const make = createStorage
export const layer = (options: Parameters<typeof make>[0]) => Layer.effect(Publications, make(options))

export function publicationHandlers(store: Shape, origin: string) {
  return HttpApiBuilder.group(Api, "publications", (h) =>
    h
      .handle("stats", () => respond(store.stats()))
      .handle("mosaic", ({ query }) => respond(store.mosaic(query.cursor, query.at)))
      .handle("list", ({ query }) => respond(store.list(query.q, query.cursor, PageSize, query.at, query.collection)))
      .handle("history", ({ params }) => respond(store.history(params.name)))
      .handle("manifest", ({ params }) => respond(store.manifest(params.name, params.revision)))
      .handle("rollback", ({ params, payload }) => respond(store.rollback(params.name, payload.base, payload.revision)))
      .handle("missing", ({ payload }) =>
        respond(Effect.map(store.missing(payload.hashes), (missing) => ({ missing })))
      )
      .handle("publish", ({ params, payload }) =>
        respond(
          Effect.map(store.publish(params.name, payload.base, payload.collection, payload.entries), (revision) => ({
            revision,
            origin
          }))
        )
      )
      .handle("unpublish", ({ params, payload }) => respond(store.unpublish(params.name, payload.base)))
  )
}

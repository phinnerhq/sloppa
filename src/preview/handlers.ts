import * as Effect from "effect/Effect"
import { HttpApiBuilder } from "effect/http-api"

import { ApiError } from "../contract/error.ts"
import { PreviewsApi } from "../contract/previews.ts"
import { Actor, respond } from "../server/http.ts"
import type { Gateway } from "./index.ts"

export function previewHandlers(gateway: Gateway | null) {
  return HttpApiBuilder.group(PreviewsApi, "previews", (handlers) =>
    handlers
      .handle("previews", () => Effect.sync(() => ({ previews: gateway?.list() ?? [] })))
      .handle("start", ({ payload }) =>
        respond(
          Effect.gen(function* () {
            if (!gateway) return yield* new ApiError(503, "Previews are disabled")
            const actor = yield* Actor
            return yield* gateway.start(payload, actor?.id ?? null)
          })
        )
      )
      .handle("stop", ({ params }) =>
        respond(gateway ? gateway.stop(params.id) : Effect.fail(new ApiError(503, "Previews are disabled")))
      )
  )
}

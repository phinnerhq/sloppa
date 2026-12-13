import * as ByteSize from "effect/ByteSize"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { Headers, HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiError } from "effect/http-api"

import { AgentsApi } from "../contract/agents.ts"
import type { ApiError } from "../contract/error.ts"
import { Api } from "../schema.ts"

export const Actor = Context.Reference<{ id: string | null; session: string | null } | null>("sloppa/server/Actor", {
  defaultValue: () => null
})

export function problem(status: number, error: string) {
  return Response.json({ error }, { status })
}

const agents = AgentsApi.groups.agents.endpoints
const publications = Api.groups.publications.endpoints
function routeKey({ method, path }: { method: string; path: string }) {
  return method + " " + path
}
const limits = new Map<string, ByteSize.ByteSize>()
for (const endpoint of Object.values(agents)) limits.set(routeKey(endpoint), ByteSize.mebibytes(2))
limits.set(routeKey(agents.upload), ByteSize.mebibytes(12))
limits.set(routeKey(publications.publish), ByteSize.mebibytes(64))
limits.set(routeKey(publications.missing), ByteSize.kibibytes(128))
const defaultLimit = ByteSize.kibibytes(8)

// HttpApi raises decoding failures as defects. Keep them separate from defects in
// handlers and response encoders. Schema errors can include the submitted data.
export const apiRequests = HttpRouter.middleware((app) =>
  Effect.gen(function* () {
    const { route } = yield* HttpRouter.RouteContext
    const request = yield* HttpServerRequest.HttpServerRequest
    if (routeKey(route) === routeKey(agents.report) && !(yield* Actor)?.id)
      return HttpServerResponse.jsonUnsafe({ error: "Use a machine token to sync" }, { status: 403 })

    // The management API has always parsed these bodies as JSON regardless of the client's content type.
    const normalized =
      request.headers["content-type"] !== "application/json"
        ? request.modify({ headers: Headers.set(request.headers, "content-type", "application/json") })
        : request
    return yield* app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, normalized),
      Effect.provideService(HttpServerRequest.MaxBodySize, limits.get(routeKey(route)) ?? defaultLimit)
    )
  }).pipe(
    Effect.catchDefect((error) => {
      if (HttpApiError.HttpApiSchemaError.is(error) && error.kind === "Payload")
        return Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Invalid request body" }, { status: 400 }))
      if (HttpApiError.HttpApiSchemaError.is(error) && error.kind !== "Body" && error.kind !== "ResponseHeaders")
        return Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Invalid request" }, { status: 400 }))
      if (
        HttpApiError.HttpApiPayloadTooLarge.is(error) ||
        (HttpServerError.isHttpServerError(error) &&
          error.reason._tag === "RequestParseError" &&
          error.reason.reason === "BodyTooLarge")
      )
        return Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Request too large" }, { status: 413 }))
      const name = error instanceof Error ? error.name : "Unexpected defect"
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined
      const location =
        error instanceof Error ? error.stack?.split("\n").find((line) => line.trimStart().startsWith("at ")) : undefined
      return Effect.gen(function* () {
        const { route } = yield* HttpRouter.RouteContext
        yield* Effect.logError("Sloppa request failed", {
          method: route.method,
          path: route.path,
          name,
          code,
          location
        })
        return HttpServerResponse.jsonUnsafe({ error: "Internal server error" }, { status: 500 })
      })
    })
  )
).layer

export function respond<A, R>(operation: Effect.Effect<A, ApiError, R>) {
  return Effect.catchTag(operation, "ApiError", (error) =>
    Effect.succeed(HttpServerResponse.jsonUnsafe({ error: error.message }, { status: error.status }))
  )
}

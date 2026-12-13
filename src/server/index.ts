import * as NodePath from "node:path"

import { BunHttpServer } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import * as Effect from "effect/Effect"
import * as FiberSet from "effect/FiberSet"
import type * as FileSystem from "effect/FileSystem"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, OpenApi } from "effect/http-api"
import * as Layer from "effect/Layer"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Schema from "effect/Schema"

import { agentHandlers } from "../agents/index.ts"
import { AuthApi } from "../contract/auth.ts"
import { ApiError, ErrorResponse } from "../contract/error.ts"
import { BlobPrefix, ManagementApi } from "../contract/management.ts"
import { version } from "../contract/version.ts"
import { legacy } from "../legacy/index.ts"
import { previewHandlers } from "../preview/handlers.ts"
import { createPreviews } from "../preview/index.ts"
import { MaxBlobBytes } from "../schema.ts"
import { dashboard } from "./assets.ts"
import { authentication } from "./auth.ts"
import { config } from "./config.ts"
import { Actor, apiRequests, problem } from "./http.ts"
import * as Publications from "./publications.ts"
import { site } from "./sites.ts"

type Options = ReturnType<typeof config>
type Store = typeof Publications.Publications.Service
const Management = ManagementApi.annotate(OpenApi.Title, "Sloppa")
  .annotate(OpenApi.Version, version)
  .annotate(
    OpenApi.Description,
    `Management requests require a dashboard session or machine token, except for login and pairing. Upload blob bytes separately with PUT ${BlobPrefix}{sha256}.`
  )

function apiDocument() {
  const spec = OpenApi.fromApi(Management)
  const { schema } = Schema.toJsonSchemaDocument(ErrorResponse)
  const failure = {
    description: "Request failed. HTTP 409 indicates a stale revision or conflict. HTTP 429 indicates throttling.",
    content: { "application/json": { schema } }
  }
  for (const item of Object.values(spec.paths)) {
    for (const method of ["get", "post", "put", "patch", "delete"] as const) {
      const operation = item[method]
      // OpenAPI supports a default response. Effect types only numeric status keys.
      if (operation) Object.assign(operation.responses, { default: failure })
    }
  }
  return spec
}

const { login, exchange } = AuthApi.groups.auth.endpoints

const management = Effect.fn("Server.management")(function* (options: Options, store: Store) {
  const { app, sites, dataDir } = options
  const origin = sites?.origin ?? app.origin + "/p"
  const db = yield* SqliteClient.make({ filename: NodePath.join(dataDir, "v2", "dashboard.sqlite") }).pipe(
    Effect.provide(Reactivity.layer)
  )
  const auth = yield* authentication(db, app.origin, options.bootstrap)
  const previews = options.previews
    ? yield* createPreviews({
        db,
        host: options.host,
        port: options.previewPort,
        origin: options.previews.origin,
        trustProxy: options.trustProxy
      })
    : null
  const handlers = Layer.mergeAll(
    auth.handlers(origin, (id) => previews?.revoke(id)),
    agentHandlers({ db, ...options.github }),
    previewHandlers(previews),
    Publications.publicationHandlers(store, origin)
  )
  const api = yield* HttpRouter.toHttpEffect(
    HttpApiBuilder.layer(Management).pipe(
      Layer.provide(handlers),
      Layer.provide(apiRequests),
      Layer.provide(BunHttpServer.layerHttpServices)
    )
  )
  function dispatch(request: Request) {
    return api.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
      Effect.map((response) => HttpServerResponse.toWeb(response, { withoutBody: request.method === "HEAD" })),
      Effect.catchReason("HttpServerError", "RouteNotFound", () => Effect.succeed(problem(404, "Unknown endpoint"))),
      Effect.orDie,
      Effect.scoped
    )
  }

  return Effect.fn("Server.manage")(function* (request: Request, path: string) {
    const { method, headers } = request
    const source = headers.get("origin")
    if (source !== null && source !== app.origin) return problem(403, "Unexpected origin")
    if ((method === login.method && path === login.path) || (method === exchange.method && path === exchange.path))
      return yield* dispatch(request)
    const actor = yield* auth.authorize(request)
    if (!actor) return problem(401, "Sign in to Sloppa")
    if (actor.session && method !== "GET" && source !== app.origin) return problem(403, "Expected dashboard origin")
    const hash = method === "PUT" && path.startsWith(BlobPrefix) && path.slice(BlobPrefix.length)
    if (hash && !hash.includes("/")) {
      yield* store.put(hash, request.body ?? new Blob([]).stream())
      return new Response(null, { status: 204 })
    }
    return yield* dispatch(request).pipe(Effect.provideService(Actor, actor))
  })
})

const listener = Effect.fn("Server.listen")(function* (
  options: Options,
  store: Store,
  manage: Effect.Success<ReturnType<typeof management>>
) {
  const respond = yield* FiberSet.makeRuntimePromise<FileSystem.FileSystem, Response, ApiError>()
  const { app, sites, host, port } = options
  const openapi = apiDocument()
  const old = options.legacy ? legacy({ dataDir: options.legacy, publicUrl: app.origin, ...options.storage }) : null
  const route = Effect.fn("Server.route")(function* (request: Request) {
    const { pathname: path } = new URL(request.url)
    const target = request.headers.get("host")?.toLowerCase()
    if (sites && target?.endsWith("." + sites.host))
      return yield* site(store, request, target.slice(0, -sites.host.length - 1), path.slice(1), false)
    if (path === "/healthz" && request.method === "GET") return new Response("OK")
    if (target !== app.host) return problem(421, "Unknown host")
    if (!sites && path.startsWith("/p/")) {
      const end = path.indexOf("/", 3)
      if (end !== -1) return yield* site(store, request, path.slice(3, end), path.slice(end + 1), true)
    }
    if (old && /^\/(a|f|t|api\/artifacts)\//.test(path)) return yield* old(request)
    if (path === "/api/openapi.json" && request.method === "GET") return Response.json(openapi)
    if (!path.startsWith("/api/")) return dashboard(request, path)
    const response = yield* manage(request, path)
    response.headers.set("cache-control", "no-store")
    return response
  })
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: host,
        port,
        maxRequestBodySize: MaxBlobBytes,
        idleTimeout: 120,
        fetch(request) {
          return respond(route(request), { signal: request.signal })
        },
        error(error) {
          if (error instanceof ApiError) return problem(error.status, error.message)
          console.error("Sloppa request failed", error.name, error.message)
          return problem(500, "Internal server error")
        }
      })
    ),
    (server) => Effect.promise(() => server.stop(true))
  )
})

const run = Effect.fn("Server.run")(function* (options: Options) {
  const store = yield* Publications.Publications
  const manage = yield* management(options, store)
  yield* listener(options, store, manage)
  yield* Effect.log("Sloppa listening at " + options.app.origin)
  return yield* Effect.never
})

export function serve(env: NodeJS.ProcessEnv) {
  const options = config(env)
  return run(options).pipe(
    Effect.scoped,
    Effect.provide(Publications.layer({ dataDir: options.dataDir, ...options.storage }))
  )
}

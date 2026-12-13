import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"

import { ApiError, ErrorResponse } from "./contract/error.ts"
import { ManagementApi } from "./contract/management.ts"

const isErrorResponse = Schema.is(ErrorResponse)

export interface Client {
  url: string
  token: string
  request(path: string, init?: RequestInit): Promise<Response>
}

class TransportError extends Data.TaggedError("TransportError")<{ message: string; cause?: unknown }> {}
const Transport = Context.Service<Pick<Client, "request">>("sloppa/cli/Transport")

// HttpApiClient owns the URLs and codecs. The transport adds credentials, rejects
// redirects and preserves the server's status and error for CLI retry decisions.
export const request = Effect.fn("Client.request")(function* (
  client: Pick<Client, "request">,
  path: string,
  init?: RequestInit
) {
  // fetch resolves at headers. Keep the signal alive until the response codec finishes.
  const signal = yield* Effect.abortSignal
  return yield* Effect.tryPromise({
    try: () => client.request(path, { ...init, signal }),
    catch: (cause) =>
      cause instanceof ApiError
        ? cause
        : new TransportError({ message: cause instanceof Error ? cause.message : "Request failed", cause })
  })
})

const httpClient = HttpClient.makeWith<never, never, ApiError | TransportError, typeof Transport.Service | Scope.Scope>(
  (operation) =>
    Effect.gen(function* () {
      const client = yield* Transport
      const req = yield* operation
      const query = UrlParams.toString(req.urlParams)
      const path = query ? req.url + "?" + query : req.url
      if (req.body._tag !== "Empty" && req.body._tag !== "Uint8Array")
        return yield* new TransportError({ message: "Expected a JSON request" })
      const body = req.body._tag === "Empty" ? null : new Uint8Array(req.body.body)
      const response = yield* request(client, path, { method: req.method, headers: req.headers, body })
      return HttpClientResponse.fromWeb(req, response)
    }),
  Effect.succeed
)
export const routes = Effect.runSync(HttpApiClient.makeWith(ManagementApi, { httpClient }))

export function call<A, E>(
  client: Pick<Client, "request">,
  operation: Effect.Effect<A, E, typeof Transport.Service | Scope.Scope>
) {
  return Effect.scoped(Effect.provideService(operation, Transport, client))
}

export function getSession(client: Client) {
  return call(client, routes.auth.session({}))
}

export function createClient(url: string, token: string): Client {
  return {
    url,
    token,
    async request(path, init = {}) {
      if (!token) throw new Error("Run sloppa setup with a link from Machines or set SLOPPA_TOKEN.")
      const headers = new Headers(init.headers)
      headers.set("authorization", "Bearer " + token)
      const response = await fetch(url + path, { ...init, headers, redirect: "error" })
      if (!response.ok) {
        const detail: unknown = await response.json().catch(() => null)
        throw new ApiError(response.status, isErrorResponse(detail) ? detail.error : "HTTP " + response.status)
      }
      return response
    }
  }
}

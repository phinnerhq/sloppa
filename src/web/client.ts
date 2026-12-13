import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { HttpApiClient } from "effect/http-api"
import * as Layer from "effect/Layer"
import { UiHttpApi } from "effect/ui"

import { Api } from "../schema.ts"

class Client extends Context.Service<Client, HttpApiClient.ForApi<typeof Api>>()("Dashboard/Api") {}

export class Stats extends UiHttpApi.QueryService<Stats>()("Dashboard/Stats", {
  api: Api,
  client: Client,
  group: "publications",
  endpoint: "stats",
  staleTime: "30 seconds"
}) {}
export class Mosaic extends UiHttpApi.QueryService<Mosaic>()("Dashboard/Mosaic", {
  api: Api,
  client: Client,
  group: "publications",
  endpoint: "mosaic",
  staleTime: "30 seconds"
}) {}
export class Page extends UiHttpApi.QueryService<Page>()("Dashboard/Page", {
  api: Api,
  client: Client,
  group: "publications",
  endpoint: "list",
  staleTime: "30 seconds"
}) {}

export class History extends UiHttpApi.QueryService<History>()("Dashboard/History", {
  api: Api,
  client: Client,
  group: "publications",
  endpoint: "history",
  staleTime: 0
}) {}

export class Manifest extends UiHttpApi.QueryService<Manifest>()("Dashboard/Manifest", {
  api: Api,
  client: Client,
  group: "publications",
  endpoint: "manifest",
  idleTimeToLive: "1 minute",
  staleTime: "Infinity"
}) {}

export class Rollback extends UiHttpApi.CommandService<Rollback>()("Dashboard/Rollback", {
  api: Api,
  client: Client,
  group: "publications",
  endpoint: "rollback",
  invalidates: () => [Stats, Mosaic, Page, History]
}) {}

export const publicationApi = Layer.mergeAll(
  Stats.layer,
  Mosaic.layer,
  Page.layer,
  History.layer,
  Manifest.layer,
  Rollback.layer
).pipe(
  Layer.provide(
    Layer.effect(
      Client,
      Effect.suspend(() => HttpApiClient.make(Api, { baseUrl: location.origin }))
    )
  )
)

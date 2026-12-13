import * as Context from "effect/Context"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import * as Layer from "effect/Layer"
import { UiHttpApi } from "effect/ui"

import { AgentsApi } from "../contract/agents.ts"
import { AuthApi } from "../contract/auth.ts"
import { PreviewsApi } from "../contract/previews.ts"

const Api = AgentsApi.addHttpApi(AuthApi).addHttpApi(PreviewsApi)
class Client extends Context.Service<Client, HttpApiClient.ForApi<typeof Api>>()("Settings/Api") {}
const agents = { api: Api, client: Client, group: "agents" } as const
const auth = { api: Api, client: Client, group: "auth" } as const
const previews = { api: Api, client: Client, group: "previews" } as const
export class Live extends UiHttpApi.QueryService<Live>()("Settings/Live", {
  ...previews,
  endpoint: "previews",
  staleTime: 0,
  refetchInterval: "5 seconds"
}) {}
export class Machines extends UiHttpApi.QueryService<Machines>()("Settings/Machines", {
  ...auth,
  endpoint: "machines",
  staleTime: 0,
  refetchInterval: "15 seconds"
}) {}
export class Agents extends UiHttpApi.QueryService<Agents>()("Settings/Agents", {
  ...agents,
  endpoint: "agents",
  staleTime: 0
}) {}
export class Contents extends UiHttpApi.QueryService<Contents>()("Settings/Contents", {
  ...agents,
  endpoint: "contents",
  staleTime: 0,
  idleTimeToLive: 0
}) {}
export class Stop extends UiHttpApi.CommandService<Stop>()("Settings/Stop", {
  ...previews,
  endpoint: "stop",
  invalidates: () => [Live]
}) {}
export class Revoke extends UiHttpApi.CommandService<Revoke>()("Settings/Revoke", {
  ...auth,
  endpoint: "revoke",
  invalidates: () => [Machines]
}) {}
export class Setup extends UiHttpApi.CommandService<Setup>()("Settings/Setup", { ...auth, endpoint: "setup" }) {}
const change = { ...agents, invalidates: () => [Agents] }
export class SaveShared extends UiHttpApi.CommandService<SaveShared>()("Settings/Shared", {
  ...change,
  endpoint: "shared"
}) {}
export class SaveMachine extends UiHttpApi.CommandService<SaveMachine>()("Settings/Specific", {
  ...change,
  endpoint: "specific"
}) {}
export class Configure extends UiHttpApi.CommandService<Configure>()("Settings/Configure", {
  ...change,
  endpoint: "configure"
}) {}
export class Remove extends UiHttpApi.CommandService<Remove>()("Settings/Remove", { ...change, endpoint: "remove" }) {}
export class Sources extends UiHttpApi.CommandService<Sources>()("Settings/Sources", {
  ...agents,
  endpoint: "sources"
}) {}
export class Import extends UiHttpApi.CommandService<Import>()("Settings/Import", { ...change, endpoint: "import" }) {}
export class Update extends UiHttpApi.CommandService<Update>()("Settings/Update", { ...change, endpoint: "update" }) {}

export const services = Layer.mergeAll(
  Live.layer,
  Stop.layer,
  Machines.layer,
  Revoke.layer,
  Setup.layer,
  Agents.layer,
  Contents.layer,
  SaveShared.layer,
  SaveMachine.layer,
  Configure.layer,
  Remove.layer,
  Sources.layer,
  Import.layer,
  Update.layer
).pipe(Layer.provide(Layer.effect(Client, HttpApiClient.make(Api))), Layer.provide(FetchHttpClient.layer))

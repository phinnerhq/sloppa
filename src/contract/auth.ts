import { HttpApiGroup, HttpApiEndpoint } from "effect/http-api"
import * as Schema from "effect/Schema"

import { JsonApi } from "./api.ts"

export const Login = Schema.Struct({ username: Schema.String, password: Schema.String })
export const ChangePassword = Schema.Struct({ current: Schema.String, next: Schema.String })
export const Exchange = Schema.Struct({ name: Schema.String, code: Schema.String })
const ExchangeResult = Schema.Struct({ id: Schema.String, token: Schema.String })
const Session = Schema.Struct({
  username: Schema.String,
  origin: Schema.String,
  machineId: Schema.NullOr(Schema.String)
})
const Machine = Schema.Struct({ id: Schema.String, name: Schema.String, createdAt: Schema.String })
export const SetupLink = Schema.Struct({ url: Schema.String, expiresAt: Schema.String })
export const AuthApi = JsonApi.add(
  HttpApiGroup.make("auth").add(
    HttpApiEndpoint.post("login", "/api/login", { payload: Login }),
    HttpApiEndpoint.post("exchange", "/api/exchange", { payload: Exchange, success: ExchangeResult }),
    HttpApiEndpoint.get("session", "/api/session", { success: Session }),
    HttpApiEndpoint.post("password", "/api/session/password", { payload: ChangePassword }),
    HttpApiEndpoint.post("logout", "/api/logout"),
    HttpApiEndpoint.get("machines", "/api/machines", { success: Schema.Struct({ machines: Schema.Array(Machine) }) }),
    HttpApiEndpoint.delete("revoke", "/api/machines/:id", { params: { id: Schema.String } }),
    HttpApiEndpoint.post("setup", "/api/setup", { success: SetupLink })
  )
)

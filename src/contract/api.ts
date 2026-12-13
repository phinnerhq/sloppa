import { HttpApi } from "effect/http-api"

export const JsonApi = HttpApi.make("Sloppa").annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })

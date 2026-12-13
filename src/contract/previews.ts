import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import * as Schema from "effect/Schema"

import { PreviewList, StartedPreview, StartPreview } from "../preview/api.ts"
import { JsonApi } from "./api.ts"

export const PreviewsApi = JsonApi.add(
  HttpApiGroup.make("previews").add(
    HttpApiEndpoint.get("previews", "/api/previews", { success: PreviewList }),
    HttpApiEndpoint.post("start", "/api/previews", {
      payload: StartPreview,
      success: StartedPreview.pipe(HttpApiSchema.status(201))
    }),
    HttpApiEndpoint.delete("stop", "/api/previews/:id", { params: { id: Schema.String } })
  )
)

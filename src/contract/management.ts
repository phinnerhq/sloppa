import { Api } from "../schema.ts"
import { AgentsApi } from "./agents.ts"
import { AuthApi } from "./auth.ts"
import { PreviewsApi } from "./previews.ts"

export const ManagementApi = Api.addHttpApi(AuthApi).addHttpApi(AgentsApi).addHttpApi(PreviewsApi)

export const BlobPrefix = "/api/blobs/"

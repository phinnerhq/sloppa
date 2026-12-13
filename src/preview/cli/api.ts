import { type Client, call, routes } from "../../client.ts"
import type { StartPreview } from "../api.ts"

export function startPreview(client: Client, input: StartPreview) {
  return call(client, routes.previews.start({ payload: input }))
}

export function listPreviews(client: Client) {
  return call(client, routes.previews.previews({}))
}

export function stopPreview(client: Client, id: string) {
  return call(client, routes.previews.stop({ params: { id } }))
}

import { HttpApiGroup, HttpApiEndpoint } from "effect/http-api"
import * as Schema from "effect/Schema"

import { JsonApi } from "./contract/api.ts"

export const PageSize = 64
export const MaxEntries = 30_000
export const MaxBlobBytes = 1024 ** 3
export const MaxMissing = 1000
export function validName(name: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(name) && !name.startsWith("xn--") && !/^r[0-9]+--/.test(name)
}
export function validPath(path: string): boolean {
  return (
    path.isWellFormed() &&
    !path.startsWith("~") &&
    !/[\\\p{Cc}]/u.test(path) &&
    path.split("/").every((p) => p !== "" && p !== "." && p !== "..") &&
    new TextEncoder().encode(path).length <= 1024
  )
}
const Entry = Schema.Struct({ path: Schema.String, hash: Schema.String, size: Schema.Int, type: Schema.String })
export type Entry = typeof Entry.Type
export const Summary = Schema.Struct({
  name: Schema.String,
  revision: Schema.Int,
  count: Schema.Int,
  size: Schema.Int,
  updated: Schema.String,
  collection: Schema.String,
  entrypoint: Schema.String
})
export type Summary = typeof Summary.Type
export const Publish = Schema.Struct({
  base: Schema.NullOr(Schema.Int),
  collection: Schema.String,
  entries: Schema.Array(Entry)
})
const Unpublish = Schema.Struct({ base: Schema.Int })
const Missing = Schema.Struct({ hashes: Schema.Array(Schema.String) })
const params = { name: Schema.String }
const paging = { cursor: Schema.FiniteFromString, at: Schema.optionalKey(Schema.FiniteFromString) }
const Stats = Schema.Struct({
  total: Schema.Int,
  totalBytes: Schema.Int,
  last24h: Schema.Int,
  lastUploadAt: Schema.NullOr(Schema.String),
  collections: Schema.Array(Schema.Struct({ collection: Schema.String, count: Schema.Int }))
})
export const Group = Schema.Struct({
  collection: Schema.String,
  count: Schema.Int,
  lastUploadAt: Schema.String,
  preview: Schema.Array(Summary)
})
const PublicationPage = Schema.Struct({ total: Schema.Int, at: Schema.Int, rows: Schema.Array(Summary) })
const History = Schema.Array(Summary)
const Manifest = Schema.Array(Entry)
const Published = Schema.Struct({ origin: Schema.String, revision: Schema.Int })
const MissingBlobs = Schema.Struct({ missing: Schema.Array(Schema.String) })
const Rollback = Schema.Struct({ base: Schema.Int, revision: Schema.Int })
export const Api = JsonApi.add(
  HttpApiGroup.make("publications").add(
    HttpApiEndpoint.post("publish", "/api/publications/:name", { params, payload: Publish, success: Published }),
    HttpApiEndpoint.delete("unpublish", "/api/publications/:name", { params, payload: Unpublish }),
    HttpApiEndpoint.post("missing", "/api/blobs/missing", { payload: Missing, success: MissingBlobs }),
    HttpApiEndpoint.get("stats", "/api/publications/stats", { success: Stats }),
    HttpApiEndpoint.get("mosaic", "/api/publications/mosaic", {
      query: paging,
      success: Schema.Struct({ total: Schema.Int, at: Schema.Int, rows: Schema.Array(Group) })
    }),
    HttpApiEndpoint.get("list", "/api/publications", {
      query: { q: Schema.String, ...paging, collection: Schema.optionalKey(Schema.String) },
      success: PublicationPage
    }),
    HttpApiEndpoint.get("history", "/api/publications/:name/history", { params, success: History }),
    HttpApiEndpoint.get("manifest", "/api/publications/:name/manifest/:revision", {
      params: { ...params, revision: Schema.FiniteFromString },
      success: Manifest
    }),
    HttpApiEndpoint.post("rollback", "/api/publications/:name/rollback", {
      params,
      payload: Rollback
    })
  )
)

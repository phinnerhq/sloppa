import * as Schema from "effect/Schema"

export const Name = Schema.String.check(Schema.isPattern(/^(?!xn--)[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/))
export const PreviewTtl = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(60)))
export const StartPreview = Schema.Struct({
  name: Schema.optionalKey(Name),
  password: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  ttlSeconds: Schema.optionalKey(PreviewTtl)
})
export type StartPreview = typeof StartPreview.Type

const identity = {
  id: Schema.String,
  label: Schema.String,
  url: Schema.String,
  expiresAt: Schema.NullOr(Schema.String)
}

export const StartedPreview = Schema.Struct({
  ...identity,
  ticket: Schema.String,
  connectUrl: Schema.String
})
export type StartedPreview = typeof StartedPreview.Type

const Preview = Schema.Struct({
  ...identity,
  connectedAt: Schema.String,
  port: Schema.Int,
  protected: Schema.Boolean,
  requests: Schema.Int,
  connections: Schema.Int
})
export type Preview = typeof Preview.Type

export const PreviewList = Schema.Struct({ previews: Schema.Array(Preview) })

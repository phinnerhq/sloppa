import * as Schema from "effect/Schema"

export const Name = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/))
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Strings = Schema.Array(Schema.String)
export const Files = Schema.Array(
  Schema.Struct({ path: Schema.String, content: Schema.String, executable: Schema.optionalKey(Schema.Boolean) })
)
export type Files = typeof Files.Type
const Ref = Schema.Struct({ name: Name, hash: Hash })
export const SkillContent = Schema.Struct({ ...Ref.fields, files: Files })
export type SkillContent = typeof SkillContent.Type

export const Skill = Schema.Struct({
  ...Ref.fields,
  description: Schema.String,
  source: Schema.String,
  sourcePath: Schema.String,
  sourceRef: Schema.String,
  files: Schema.Int,
  size: Schema.Int,
  updatedAt: Schema.String,
  enabled: Schema.Boolean,
  disabledOn: Strings
})
export type Skill = typeof Skill.Type

export const Plan = Schema.Struct({
  machineId: Schema.String,
  fingerprint: Hash,
  instructions: Schema.String,
  skills: Schema.Array(Ref)
})
export type Plan = typeof Plan.Type
export const Report = Schema.Struct({
  fingerprint: Hash,
  problems: Strings,
  cliVersion: Schema.optionalKey(Schema.String)
})
export const LastSync = Schema.Struct({ ...Report.fields, at: Schema.String, cliVersion: Schema.String })
export const Overview = Schema.Struct({
  instructions: Schema.String,
  skills: Schema.Array(Skill),
  machines: Schema.Array(
    Schema.Struct({
      machineId: Schema.String,
      name: Schema.String,
      instructions: Schema.String,
      fingerprint: Hash,
      lastSync: Schema.optionalKey(LastSync)
    })
  )
})
export type Overview = typeof Overview.Type
export const SourceListing = Schema.Struct({
  source: Schema.String,
  ref: Schema.String,
  skills: Schema.Array(
    Schema.Struct({ name: Name, description: Schema.String, path: Schema.String, imported: Schema.Boolean })
  )
})
export const SkillUpdates = Schema.Struct({
  updated: Strings,
  unchanged: Strings,
  failed: Schema.Array(Schema.Struct({ name: Name, message: Schema.String }))
})

export const Settings = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  disabledOn: Schema.optionalKey(Strings),
  disable: Schema.optionalKey(Strings),
  enable: Schema.optionalKey(Strings)
})

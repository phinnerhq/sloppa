import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import * as Schema from "effect/Schema"

import {
  Files,
  Name,
  Overview,
  Plan,
  Report,
  Settings,
  Skill,
  SkillContent,
  SkillUpdates,
  SourceListing
} from "../agents/model.ts"
import { JsonApi } from "./api.ts"

const names = Schema.Array(Name)
const skill = { id: Name }
const Instructions = Schema.Struct({ content: Schema.String })
export const Source = Schema.Struct({ source: Schema.String })
export const Import = Schema.Struct({ source: Schema.String, names })
const Update = Schema.Struct({ names: Schema.optionalKey(names) })
const Upload = Schema.Struct({ files: Files })
export const ImportedSkills = Schema.Array(Skill)

export const AgentsApi = JsonApi.add(
  HttpApiGroup.make("agents").add(
    HttpApiEndpoint.get("agents", "/api/agents", { success: Overview }),
    HttpApiEndpoint.get("plan", "/api/agents/sync", { success: Plan }),
    HttpApiEndpoint.post("report", "/api/agents/sync", { payload: Report }),
    HttpApiEndpoint.put("shared", "/api/agents/instructions", { payload: Instructions }),
    HttpApiEndpoint.put("specific", "/api/agents/instructions/:id", {
      params: { id: Schema.String },
      payload: Instructions
    }),
    HttpApiEndpoint.get("contents", "/api/agents/skills/:id/files", { params: skill, success: SkillContent }),
    HttpApiEndpoint.put("upload", "/api/agents/skills/:id", { params: skill, payload: Upload, success: Skill }),
    HttpApiEndpoint.patch("configure", "/api/agents/skills/:id", { params: skill, payload: Settings, success: Skill }),
    HttpApiEndpoint.delete("remove", "/api/agents/skills/:id", { params: skill }),
    HttpApiEndpoint.post("sources", "/api/agents/sources", { payload: Source, success: SourceListing }),
    HttpApiEndpoint.post("import", "/api/agents/skills/import", { payload: Import, success: ImportedSkills }),
    HttpApiEndpoint.post("update", "/api/agents/skills/update", { payload: Update, success: SkillUpdates })
  )
)

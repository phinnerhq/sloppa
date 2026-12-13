import * as NodeCrypto from "node:crypto"

import { ApiError } from "../contract/error.ts"
import type { Files, Plan, Skill } from "./model.ts"

export function header(markdown: string, folder: string) {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1]
  let fields: unknown
  if (block) {
    try {
      fields = Bun.YAML.parse(block)
    } catch {
      // Invalid frontmatter is common. Keep the skill under its folder name.
    }
  }
  const metadata = typeof fields === "object" && fields !== null ? fields : {}
  const title = "name" in metadata && typeof metadata.name === "string" ? metadata.name : ""
  const description = "description" in metadata && typeof metadata.description === "string" ? metadata.description : ""
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "-")
      .replace(/^[-._]+/, "")
      .slice(0, 64)
      .replace(/[-._]+$/, "")
  return { name: slug(title) || slug(folder), description: description.trim().slice(0, 1024) }
}

export function limit(count: number, size: number) {
  if (count > 500 || size > 8 * 1024 * 1024) throw new ApiError(413, "Skills are limited to 500 files and 8 MiB each")
}

// Also validate downloaded skills on the machine, before writing or moving anything.
export function inspect(files: Files) {
  limit(files.length, 0)
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
  const paths = new Set<string>()
  const digest = NodeCrypto.createHash("sha256")
  let size = 0
  let markdown: string | undefined
  for (const file of sorted) {
    const { path } = file
    const key = path.normalize().toLowerCase()
    const parts = key.split("/")
    if (
      Buffer.byteLength(path) > 512 ||
      !path.isWellFormed() ||
      /[\p{Cc}\\:]/u.test(path) ||
      parts.some((p) => !p || p.endsWith(".") || p.endsWith(" ") || p === ".git")
    ) {
      throw new ApiError(400, "Expected plain relative file paths inside the skill")
    }
    if (paths.has(key)) throw new ApiError(400, "Duplicate skill file (ignoring case)")
    paths.add(key)
    const bytes = Buffer.from(file.content, "base64")
    if (bytes.toString("base64") !== file.content) throw new ApiError(400, "Expected base64 file content")
    size += bytes.length
    limit(files.length, size)
    digest.update(`${path}\0${file.executable ? "1" : "0"}\0${bytes.length}\0`).update(bytes)
    if (path === "SKILL.md") markdown = bytes.toString("utf8")
  }
  for (const path of paths) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (paths.has(path.slice(0, i))) throw new ApiError(400, "A path cannot be both a file and directory")
    }
  }
  if (markdown === undefined) throw new ApiError(400, "Expected SKILL.md at the root of the skill")
  return { files: sorted, hash: digest.digest("hex"), size, markdown }
}

export function compose(shared: string, own: string) {
  const parts = [shared.replace(/\n+$/, ""), own.trim()].filter(Boolean)
  return parts.length ? parts.join("\n\n") + "\n" : ""
}

export function plan(machineId: string, instructions: string, all: readonly Skill[]): Plan {
  const skills = all
    .filter((s) => s.enabled && !s.disabledOn.includes(machineId))
    .map(({ name, hash }) => ({ name, hash }))
  const hash = NodeCrypto.createHash("sha256").update(
    `instructions\0${Buffer.byteLength(instructions)}\0${instructions}`
  )
  for (const skill of skills) hash.update(`\0skill\0${skill.name}\0${skill.hash}`)
  return { machineId, instructions, skills, fingerprint: hash.digest("hex") }
}

import { Argument, Command, Flag } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

import { invalid, json, printJson, switchFlag, withClient } from "../../cli/runtime.ts"
import type { Client } from "../../client.ts"
import { ApiError } from "../../contract/error.ts"
import { Name, PreviewTtl } from "../api.ts"
import { listPreviews, stopPreview } from "./api.ts"
import { background } from "./background.ts"
import { run } from "./run.ts"

const validTtl = Schema.is(PreviewTtl)

function duration(value: string) {
  if (value === "never") return null
  const match = /^(\d+)([smhd])$/.exec(value)
  if (!match) throw new Error("Expected a duration like 90s, 30m, 2h, 7d or never")
  const unit = match[2]
  const seconds = Number(match[1]) * (unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1)
  if (!validTtl(seconds)) throw new Error("Expected a duration of at least 1m or never")
  return seconds
}

function stop(client: Client, id: string) {
  return stopPreview(client, id).pipe(
    Effect.andThen(Console.log(`stopped: ${id}`)),
    Effect.catchIf(
      (error) => error instanceof ApiError && error.status === 404,
      () => Console.log(`not running: ${id}`)
    )
  )
}

const flags = {
  name: Flag.String("name").pipe(
    Flag.filter(
      Schema.is(Name),
      () => "Expected 1–40 lowercase letters, digits and dashes, without a leading or trailing dash or xn-- prefix"
    ),
    Flag.withDefault(undefined),
    Flag.withDescription("Replace a named preview")
  ),
  port: Flag.String("port").pipe(
    Flag.filter(
      (value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535,
      () => "Expected a port between 1 and 65535"
    ),
    Flag.map(Number),
    Flag.withDefault(0),
    Flag.withDescription("Use this loopback port instead of a free port")
  ),
  ttl: Flag.String("ttl").pipe(
    Flag.mapTryCatch(duration, (error) => (error instanceof Error ? error.message : "Invalid duration")),
    Flag.withDefault(undefined),
    Flag.withDescription("Lifetime of at least 1m (default 8h), e.g. 7d or never")
  ),
  password: Flag.String("password").pipe(
    Flag.withDefault(undefined),
    Flag.withDescription("Require a password to view the preview")
  )
}

const start = Command.make(
  "run",
  {
    ...flags,
    background: switchFlag("background").pipe(
      Flag.withAlias("b"),
      Flag.withDescription("Wait up to 60 seconds for readiness, print the URL and leave the preview running")
    ),
    command: Argument.String("command").pipe(
      Argument.withDescription("Dev command and arguments after --"),
      Argument.atLeast(1)
    )
  },
  ({ name, port, password, ttl, command, background: detach }) =>
    (detach ? background : run)(
      {
        ...(name !== undefined && { name }),
        ...(password !== undefined && { password }),
        ...(ttl !== undefined && { ttlSeconds: ttl })
      },
      port,
      command
    )
).pipe(
  Command.validate(({ command, password }) => {
    if (!command[0]) return invalid("Name the dev server's command, e.g. sloppa preview run -- bun run dev")
    if (password !== undefined && (!password.length || password.length > 256))
      return invalid("--password must be 1 to 256 characters")
    return Effect.void
  }),
  Command.withShortDescription("Share a dev server"),
  Command.withDescription(
    "The command gets HOST=127.0.0.1, PORT, PREVIEW_URL and PREVIEW_ID. Its arguments can use {host}, {port}, {url} and {id}. In the foreground, wait for preview_ready on stderr. With --background, use preview list and preview stop to manage the preview."
  ),
  Command.withExamples([
    { command: "sloppa preview run -- bun run dev" },
    { command: "sloppa preview run -b --name demo --ttl never -- bun run dev" },
    { command: "sloppa preview run --name demo --ttl 30m -- vite --host {host} --port {port} --strictPort" }
  ])
)

const list = Command.make("list", { json }, (options) =>
  withClient((client) =>
    Effect.gen(function* () {
      const { previews } = yield* listPreviews(client)
      if (options.json) return yield* printJson(previews)
      for (const p of previews) yield* Console.log([p.id, p.url, p.expiresAt ?? "never", p.port].join("\t"))
    })
  )
).pipe(Command.withDescription("List previews"))

const stopCommand = Command.make(
  "stop",
  {
    ids: Argument.String("id-or-name").pipe(
      Argument.filter(
        (id) => id !== "" && id !== "." && id !== "..",
        () => "Expected a preview id or name"
      ),
      Argument.atLeast(1)
    )
  },
  ({ ids }) => withClient((client) => Effect.forEach(ids, (id) => stop(client, id), { discard: true }))
).pipe(Command.withDescription("Stop previews by id or name"))

export const previewCommand = Command.make("preview").pipe(
  Command.withDescription("Share a running dev server"),
  Command.withSubcommands([start, list, stopCommand])
)

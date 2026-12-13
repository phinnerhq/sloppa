import { CliError, Flag } from "effect/cli"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { HttpClientError } from "effect/http"
import * as Path from "effect/Path"
import * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"

import type { Client } from "../client.ts"

export function switchFlag(name: string) {
  return Flag.Boolean(name).pipe(
    Flag.withoutNegation,
    Flag.filter(
      (enabled) => enabled,
      () => "Omit the flag to turn it off"
    ),
    Flag.withDefault(false)
  )
}

export function invalid(message: string) {
  return Effect.fail(new CliError.ValidationError({ message }))
}

export const json = switchFlag("json").pipe(Flag.withDescription("Print JSON"))

export class CommandError extends Data.TaggedError("CommandError")<{ message: string; cause?: unknown }> {}

// Keep deliberate command messages intact. Only unwrap OS failures from Effect adapters.
export function diagnostic(error: unknown, target: "terminal" | "report" = "terminal") {
  if (PlatformError.isPlatformError(error) || HttpClientError.isHttpClientError(error)) {
    const cause = error.cause
    const code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined
    if (target === "report" && PlatformError.isPlatformError(error)) {
      // Sync reports leave the machine. Keep paths and raw OS messages local.
      const { _tag, module, method } = error.reason
      return `${module}.${method}: ${_tag}${code ? " (" + code + ")" : ""}`
    }
    if (code && cause instanceof Error && target === "terminal")
      return cause.message.includes(code) ? cause.message : `${code}: ${cause.message}`
  }
  return error instanceof Error ? error.message : "Sloppa failed"
}

// Resolve credentials only after parsing a command that uses the management API.
export const CliClient =
  Context.Service<Effect.Effect<Client, CommandError, FileSystem.FileSystem>>("sloppa/cli/Client")

export const writePrivate = Effect.fn("Cli.writePrivate")(
  function* (file: string, data: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const temp = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(file), prefix: ".sloppa-" })
    const staged = path.join(temp, "data")
    yield* fs.writeFileString(staged, data, { flag: "wx", mode: 0o600 })
    yield* fs.rename(staged, file)
  },
  Effect.scoped,
  Effect.uninterruptible
)

export function withClient<A, E, R>(run: (client: Client) => Effect.Effect<A, E, R>) {
  return Effect.flatMap(Effect.flatten(CliClient), run)
}

const compact = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const indented = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

export function printJson(value: unknown, pretty = false) {
  return Effect.flatMap(pretty ? indented(value) : compact(value), (line) => Console.log(line))
}

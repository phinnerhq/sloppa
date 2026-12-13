import * as NodeOS from "node:os"
import * as NodePath from "node:path"

import * as BunCrypto from "@effect/platform-bun/BunCrypto"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as Cause from "effect/Cause"
import { Argument, CliConfig, CliOutput, Command, CommandSpec, Flag, GlobalFlag } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { FetchHttpClient, HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

import { agentsCommand } from "./agents/cli.ts"
import { publications } from "./cli/index.ts"
import { CliClient, CommandError, diagnostic, invalid, withClient, writePrivate } from "./cli/runtime.ts"
import { type Client, createClient, getSession, call, routes } from "./client.ts"
import { AuthApi } from "./contract/auth.ts"
import { version } from "./contract/version.ts"
import { previewWorker, workerFlag } from "./preview/cli/background.ts"
import { previewCommand } from "./preview/cli/index.ts"
import { origin } from "./server/config.ts"
import { serve } from "./server/index.ts"

const credentials = NodePath.join(
  process.env.XDG_CONFIG_HOME || NodePath.join(NodeOS.homedir(), ".config"),
  "sloppa",
  "v2.json"
)
const saved = Schema.Struct({ url: Schema.String, token: Schema.String })
const credentialSchema = Schema.fromJsonString(saved)
const decodeSaved = Schema.decodeEffect(credentialSchema)
const encodeSaved = Schema.encodeEffect(credentialSchema)

function configuredClient(url: string, token: string) {
  return Effect.try({
    try: () => createClient(origin(url).origin, token),
    catch: () => new CommandError({ message: "Expected an HTTP(S) origin without a path" })
  })
}

const client = Effect.gen(function* () {
  const { SLOPPA_TOKEN, SLOPPA_URL } = process.env
  if (SLOPPA_TOKEN || SLOPPA_URL) {
    if (!SLOPPA_TOKEN || !SLOPPA_URL)
      return yield* new CommandError({ message: "Set SLOPPA_URL and SLOPPA_TOKEN together" })
    return yield* configuredClient(SLOPPA_URL, SLOPPA_TOKEN)
  }
  const fs = yield* FileSystem.FileSystem
  const raw = yield* fs.readFileString(credentials).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
    Effect.mapError((cause) => new CommandError({ message: "Could not read Sloppa credentials", cause }))
  )
  if (raw === undefined) return createClient("", "")
  const data = yield* decodeSaved(raw).pipe(
    Effect.mapError(() => new CommandError({ message: "Invalid Sloppa credentials. Run sloppa setup again." }))
  )
  return yield* configuredClient(data.url, data.token)
})

const setup = Effect.fn("Cli.setup")(
  function* (link: string, name: string) {
    const url = URL.parse(link)
    if (
      !url ||
      url.pathname !== "/setup" ||
      !url.hash ||
      url.username ||
      url.password ||
      !["https:", "http:"].includes(url.protocol)
    )
      return yield* new CommandError({ message: "Expected a setup link from Machines" })
    const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient)
    const api = yield* HttpApiClient.makeWith(AuthApi, { baseUrl: url.origin, httpClient })
    const { token } = yield* api.auth
      .exchange({ payload: { name, code: url.hash.slice(1) } })
      .pipe(
        Effect.mapError(() => new CommandError({ message: "Pairing failed. Get a fresh setup link from Machines." }))
      )
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(NodePath.dirname(credentials), { recursive: true, mode: 0o700 })
    yield* writePrivate(credentials, yield* encodeSaved({ url: url.origin, token }))
    yield* Console.log("Connected", name, "to", url.origin)
  },
  Effect.scoped,
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provide(FetchHttpClient.layer)
)

const pair = Command.make(
  "setup",
  {
    link: Argument.String("link"),
    name: Argument.String("name").pipe(Argument.withDefault(NodeOS.hostname()))
  },
  ({ link, name }) => setup(link, name)
).pipe(Command.withAlias("login"), Command.withDescription("Pair this machine using a link from the dashboard"))

const session = Effect.fn("Cli.session")(function* (api: Client) {
  const { username, machineId } = yield* getSession(api)
  if (!machineId) return yield* new CommandError({ message: "Expected a machine token" })
  return { username, machineId }
})

const whoami = Command.make("whoami", {}, () =>
  withClient((api) =>
    Effect.gen(function* () {
      const { username, machineId } = yield* session(api)
      yield* Console.log(username, api.url, machineId)
    })
  )
).pipe(Command.withDescription("Show the connected account and machine"))

const logout = Command.make("logout", {}, () =>
  withClient((api) =>
    Effect.gen(function* () {
      const { machineId } = yield* session(api)
      yield* call(api, routes.auth.revoke({ params: { id: machineId } }))
      if (!process.env.SLOPPA_TOKEN) {
        const fs = yield* FileSystem.FileSystem
        yield* fs.remove(credentials, { force: true })
      }
      yield* Console.log("Machine revoked")
    })
  )
).pipe(Command.withDescription("Revoke this machine"))

const healthcheck = Command.make("healthcheck", {}, () =>
  Effect.gen(function* () {
    const http = HttpClient.withScope(yield* HttpClient.HttpClient)
    const response = yield* http.get("http://127.0.0.1:" + (process.env.PORT ?? "4100") + "/healthz")
    if (response.status !== 200) return yield* new CommandError({ message: "Unhealthy" })
  }).pipe(Effect.scoped, Effect.timeout("3 seconds"), Effect.provide(FetchHttpClient.layer))
).pipe(Command.withDescription("Check the local server"))

const server = Command.make("serve", {}, () => Effect.suspend(() => serve(process.env))).pipe(
  Command.withDescription("Run the server")
)

const sloppa = Command.make("sloppa").pipe(
  Command.withDescription("Simple tools for your agentic slop."),
  Command.withSubcommands([pair, whoami, logout, ...publications, agentsCommand, previewCommand, server, healthcheck])
)

const execute = Command.runWith(sloppa, { version })
const formatter = CliOutput.defaultFormatter({ colors: false })

const builtIns = [
  { ...GlobalFlag.Help, flag: Flag.withoutNegation(GlobalFlag.Help.flag) },
  { ...GlobalFlag.Version, flag: Flag.withoutNegation(GlobalFlag.Version.flag) },
  GlobalFlag.Completions
]

function commandFlags(args: readonly string[]) {
  const path: string[] = [sloppa.name]
  let spec = Option.getOrThrow(CommandSpec.resolve(sloppa, path, { builtIns }))
  for (const word of args) {
    const next = spec.subcommands.find((sub) => sub.name === word || sub.alias === word)
    if (!next) break
    path.push(next.name)
    spec = Option.getOrThrow(CommandSpec.resolve(sloppa, path, { builtIns }))
  }
  const flags = new Map<string, CommandSpec.Flag>()
  for (const flag of spec.flags) {
    flags.set("--" + flag.name, flag)
    for (const alias of flag.aliases) {
      flags.set("-" + alias, flag)
      flags.set("--" + alias, flag)
    }
  }
  return flags
}

function normalizeFlag(flags: ReadonlyMap<string, CommandSpec.Flag>, arg: string, next: string | undefined) {
  // Preserve attached short values such as -cDocs and -mthis.
  const token = arg.replace(/^(-[cm])([^=])/, "$1=$2")
  const key = token.split("=", 1)[0] ?? token
  const flag = flags.get(key)
  if (!flag) return
  // A bare Effect boolean can consume the next positional ("yes", "1", ...).
  if (flag.type._tag === "Boolean") {
    if (token !== key && token !== key + "=true") throw new CommandError({ message: "Use " + key + " without a value" })
    return { token: key + "=true", name: flag.name, consumesNext: false }
  }
  // Global actions run before Effect reports a missing local value.
  const consumesNext = !token.includes("=")
  if (consumesNext && (next === undefined || /^-[^0-9]/.test(next)))
    throw new CommandError({ message: "Missing value for flag " + key })
  return { token, name: flag.name, consumesNext }
}

function argumentsFor(args: readonly string[]) {
  if (args[0] === "agents" && args[1] === "help") return ["agents", "--help"]
  let wantsHelp = args[0] === "help"
  const input = args.slice(wantsHelp ? 1 : 0)
  const flags = commandFlags(input)
  const preview = input[0] === "preview" && input[1] === "run"
  for (let i = preview ? 2 : 0; i < input.length; i++) {
    const arg = input[i]
    if (arg === undefined || arg === "--") break
    // Older preview callers omit --. Keep all child flags out of Effect's global actions.
    if (preview && !arg.startsWith("-")) {
      input.splice(i, 0, "--")
      break
    }
    const flag = normalizeFlag(flags, arg, input[i + 1])
    if (preview && !flag) throw new CommandError({ message: "Unrecognized preview flag " + arg.split("=")[0] })
    if (!flag) continue
    if (flag.name === "help") wantsHelp = false
    input[i] = flag.token
    if (flag.consumesNext) i++
  }
  return wantsHelp ? ["--help", ...input] : input
}

function program(args: readonly string[], api?: Client) {
  const command =
    process.send && args[0] === workerFlag ? previewWorker : Effect.suspend(() => execute(argumentsFor(args)))
  return command.pipe(
    Effect.provideService(CliClient, api ? Effect.succeed(api) : client),
    Effect.provideService(CliConfig.CliConfig, { builtIns }),
    Effect.provideService(CliOutput.Presenter, {
      present(event) {
        switch (event._tag) {
          case "Version":
            return Console.log(event.version)
          case "Help":
            return CliOutput.defaultPresenter.present(event)
          case "InvalidInvocation":
            return Effect.void
        }
      }
    }),
    Effect.catchTag("ShowHelp", (error) => {
      if (!error.errors.length) return Effect.void
      const message = error.errors.map(formatter.formatCliError).join("\n")
      return invalid(message + "\nRun " + error.commandPath.join(" ") + " --help for usage.")
    }),
    Effect.provide([BunServices.layer, BunCrypto.layerSecureRandom, BunCrypto.layerDigest])
  )
}

export function runCli(args: readonly string[], api?: Client, signal?: AbortSignal) {
  return Effect.runPromise(program(args, api), signal ? { signal } : undefined)
}

// The standalone CLI must start even when the embedded entry path differs from Bun.main.
if (Bun.isStandaloneExecutable || import.meta.main) {
  const args = process.argv.slice(2)
  // BunRuntime owns cancellation but reports both signals as the same interruption.
  let interrupted = args[0] === "serve" ? 0 : 130
  if (args[0] !== "serve" && !(args[0] === "preview" && args[1] === "run")) {
    process.once("SIGTERM", () => {
      interrupted = 143
    })
  }
  BunRuntime.runMain(program(args), {
    disableErrorReporting: true,
    teardown(exit, done) {
      if (exit._tag === "Success") return done(0)
      if (Cause.hasInterruptsOnly(exit.cause)) return done(interrupted)
      console.error(diagnostic(Cause.squash(exit.cause)))
      done(1)
    }
  })
}

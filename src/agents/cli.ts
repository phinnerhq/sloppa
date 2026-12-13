import * as NodeOS from "node:os"

import { Argument, Command, Flag } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"

import { CommandError, invalid, json, printJson, switchFlag, withClient } from "../cli/runtime.ts"
import { type Client, call, routes } from "../client.ts"
import { version } from "../contract/version.ts"
import { readSkill, skillFolders } from "./files.ts"
import { Name, type Overview } from "./model.ts"
import { compose } from "./skill.ts"
import { sync } from "./sync.ts"

const agents = routes.agents
const isName = Schema.is(Name)
const dryRun = switchFlag("dry-run").pipe(
  Flag.withAlias("n"),
  Flag.withDescription("Preview changes without applying them")
)
const machine = Flag.String("machine").pipe(Flag.withAlias("m"), Flag.withMetavar("this|name|id"))
const singleMachine = machine.pipe(
  Flag.withDescription("Select one machine instead of the shared instructions"),
  Flag.withDefault(undefined)
)
const skillName = Argument.String("name").pipe(
  Argument.withDescription("Skill name"),
  Argument.filter(isName, () => "Invalid skill name")
)
const names = skillName.pipe(Argument.atLeast(1))
const optionalNames = skillName.pipe(Argument.variadic())

function download(client: Client, id: string) {
  return call(client, agents.contents({ params: { id } }))
}

const resolveMachine = Effect.fn("Agents.resolveMachine")(function* (
  client: Client,
  overview: Overview,
  selector: string
) {
  const id = selector === "this" ? (yield* call(client, agents.plan({}))).machineId : selector
  const exact = overview.machines.find((m) => m.machineId === id)
  if (exact) return exact
  const matches = overview.machines.filter((m) => m.name === id)
  const [found] = matches
  if (!found || matches.length !== 1)
    return yield* new CommandError({ message: "Expected a unique machine name or id" })
  return found
})

function state({ lastSync, fingerprint }: Overview["machines"][number]) {
  if (!lastSync) return "never synced"
  if (lastSync.fingerprint !== fingerprint) return "needs a sync"
  return lastSync.problems.length ? lastSync.problems.join("; ") : "in sync"
}

const status = Command.make("status", { json }, ({ json }) =>
  withClient((client) =>
    Effect.gen(function* () {
      const overview = yield* call(client, agents.agents({}))
      if (json) return yield* printJson(overview, true)
      for (const m of overview.machines) yield* Console.log([m.name, state(m), m.lastSync?.at ?? ""].join("\t"))
    })
  )
).pipe(Command.withDescription("Show the sync status of each machine"))

const synchronize = Command.make("sync", { dryRun, json }, ({ dryRun, json }) =>
  withClient((client) =>
    Effect.gen(function* () {
      const plan = yield* call(client, agents.plan({}))
      const result = yield* sync(plan, {
        home: NodeOS.homedir(),
        env: process.env,
        dryRun,
        fetchSkill: (name) => download(client, name)
      })
      if (!result.dryRun) {
        const report = { fingerprint: plan.fingerprint, problems: result.problems, cliVersion: version }
        const reported = yield* Effect.isSuccess(call(client, agents.report({ payload: report })))
        if (!reported) result.problems.push("Could not report sync status to Sloppa")
      }
      if (json) yield* printJson(result, true)
      else {
        if (result.dryRun) yield* Console.log("Dry run")
        for (const change of result.changes) yield* Console.log(change)
        if (result.backup) yield* Console.log("Backup", result.backup)
        for (const problem of result.problems) yield* Console.error(problem)
        if (!result.changes.length && !result.problems.length) yield* Console.log("Already in sync")
      }
      if (result.problems.length) return yield* new CommandError({ message: "Sync incomplete" })
    })
  )
).pipe(
  Command.withShortDescription("Sync instructions and skills to this machine"),
  Command.withDescription("Write ~/.agents/AGENTS.md and ~/.agents/skills. Backups go to ~/.agents/.sloppa-backups.")
)

const showInstructions = Command.make(
  "show",
  {
    machine: singleMachine,
    composed: switchFlag("composed").pipe(
      Flag.withDescription("Include shared instructions before the machine's instructions")
    )
  },
  ({ machine, composed }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const overview = yield* call(client, agents.agents({}))
        const target = machine === undefined ? undefined : yield* resolveMachine(client, overview, machine)
        const content = composed
          ? compose(overview.instructions, target?.instructions ?? "")
          : (target?.instructions ?? overview.instructions)
        yield* Stream.run(Stream.succeed(content), (yield* Stdio.Stdio).stdout())
      })
    )
).pipe(
  Command.withDescription("Print shared or machine-specific instructions"),
  Command.validate(({ machine, composed }) =>
    composed && machine === undefined ? invalid("Use --composed with show --machine") : Effect.void
  )
)

const setInstructions = Command.make(
  "set",
  {
    file: Argument.String("file").pipe(Argument.withDescription("Read instructions from a file or - for stdin")),
    machine: singleMachine
  },
  ({ file, machine }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const target =
          machine === undefined
            ? undefined
            : yield* resolveMachine(client, yield* call(client, agents.agents({})), machine)
        const content =
          file === "-"
            ? yield* (yield* Stdio.Stdio).stdin.pipe(Stream.decodeText, Stream.mkString)
            : yield* (yield* FileSystem.FileSystem).readFileString(file)
        const payload = { content }
        yield* call(
          client,
          target ? agents.specific({ params: { id: target.machineId }, payload }) : agents.shared({ payload })
        )
        yield* Console.log("Instructions saved. Run sloppa agents sync to apply.")
      })
    )
).pipe(Command.withDescription("Replace shared or machine-specific instructions"))

const instructions = Command.make("instructions").pipe(
  Command.withDescription("Manage shared and machine-specific instructions"),
  Command.withSubcommands([showInstructions, setInstructions])
)

const listSkills = Command.make("list", { json }, ({ json }) =>
  withClient((client) =>
    Effect.gen(function* () {
      const { skills } = yield* call(client, agents.agents({}))
      if (json) return yield* printJson(skills, true)
      for (const skill of skills) {
        const enabled = !skill.enabled
          ? "off"
          : skill.disabledOn.length
            ? `on except ${skill.disabledOn.join(", ")}`
            : "on"
        yield* Console.log([skill.name, skill.source || "uploaded", enabled, skill.description].join("\t"))
      }
    })
  )
).pipe(Command.withDescription("List skills, their sources and where they are enabled"))

const showSkill = Command.make(
  "show",
  {
    name: skillName,
    file: Argument.String("file").pipe(
      Argument.withDescription("Path within the skill (default SKILL.md)"),
      Argument.withDefault("SKILL.md")
    ),
    files: switchFlag("files").pipe(Flag.withDescription("List all files in the skill"))
  },
  ({ name, file, files: list }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const { files } = yield* download(client, name)
        if (list) return yield* Console.log(files.map((f) => f.path).join("\n"))
        const selected = files.find((f) => f.path === file)
        if (!selected) return yield* new CommandError({ message: "Unknown file. Use --files to list skill files." })
        yield* Stream.run(Stream.succeed(Buffer.from(selected.content, "base64")), (yield* Stdio.Stdio).stdout())
      })
    )
).pipe(Command.withDescription("Print a skill file or list its files"))

const pushSkills = Command.make(
  "push",
  {
    folders: Argument.String("folder").pipe(
      Argument.withDescription("Skill folder or parent directory"),
      Argument.atLeast(1)
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Override the name of a single skill"),
      Flag.filter(isName, () => "Invalid skill name"),
      Flag.withDefault(undefined)
    )
  },
  ({ folders, name }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const selected = (yield* Effect.forEach(folders, skillFolders)).flat()
        if (name !== undefined && selected.length !== 1)
          return yield* new CommandError({ message: "--name requires exactly one skill" })
        for (const folder of selected) {
          const skill = yield* readSkill(folder, true)
          const id = name ?? skill.name
          if (!isName(id)) return yield* new CommandError({ message: "Invalid skill name" })
          const saved = yield* call(client, agents.upload({ params: { id }, payload: { files: skill.files } }))
          yield* Console.log("Pushed", saved.name)
        }
      })
    )
).pipe(
  Command.withShortDescription("Upload local skills"),
  Command.withDescription("Push replaces skills by name and stops tracking their GitHub source.")
)

const importSkills = Command.make(
  "import",
  {
    source: Argument.String("owner/repo").pipe(Argument.withDescription("GitHub repository")),
    names: optionalNames,
    all: switchFlag("all").pipe(Flag.withDescription("Import every skill in the repository"))
  },
  ({ source, names, all }) =>
    withClient((client) =>
      Effect.gen(function* () {
        let selected = names
        if (!names.length) {
          const listing = yield* call(client, agents.sources({ payload: { source } }))
          if (!all) {
            for (const s of listing.skills)
              yield* Console.log([s.name, s.path, s.imported ? "imported" : "", s.description].join("\t"))
            return
          }
          selected = listing.skills.map((s) => s.name)
        }
        const imported = yield* call(client, agents.import({ payload: { source, names: selected } }))
        for (const skill of imported) yield* Console.log("Imported", skill.name)
      })
    )
).pipe(
  Command.withDescription("Import skills from GitHub. Omit names to list available skills."),
  Command.validate(({ names, all }) =>
    all && names.length ? invalid("Choose --all or name specific skills") : Effect.void
  )
)

const updateSkills = Command.make("update", { names: optionalNames, json }, ({ names, json }) =>
  withClient((client) =>
    Effect.gen(function* () {
      const result = yield* call(client, agents.update({ payload: { names } }))
      if (json) yield* printJson(result, true)
      else {
        for (const name of result.updated) yield* Console.log("Updated", name)
        for (const name of result.unchanged) yield* Console.log("Unchanged", name)
        for (const { name, message } of result.failed) yield* Console.error("Failed", name, message)
      }
      if (result.failed.length) return yield* new CommandError({ message: "Some skills failed to update" })
    })
  )
).pipe(Command.withDescription("Refresh imported skills from GitHub. Omit names to update all."))

function configureSkills(action: "enable" | "disable") {
  const verb = action === "enable" ? "Enable" : "Disable"
  return Command.make(
    action,
    {
      names,
      machines: machine.pipe(
        Flag.withDescription("Limit the change to this machine. Repeat to select more."),
        Flag.atLeast(0)
      )
    },
    ({ names, machines }) =>
      withClient((client) =>
        Effect.gen(function* () {
          const ids: string[] = []
          if (machines.length) {
            const overview = yield* call(client, agents.agents({}))
            for (const selector of machines) ids.push((yield* resolveMachine(client, overview, selector)).machineId)
          }
          const payload = ids.length ? { [action]: ids } : { enabled: action === "enable" }
          for (const id of names) {
            yield* call(client, agents.configure({ params: { id }, payload }))
            yield* Console.log(verb + "d", id)
          }
        })
      )
  ).pipe(Command.withDescription(verb + " skills globally or use --machine to select specific machines"))
}

const removeSkills = Command.make(
  "remove",
  {
    names,
    dryRun,
    yes: switchFlag("yes").pipe(Flag.withDescription("Confirm removal on all machines"))
  },
  ({ names, dryRun }) =>
    withClient((client) =>
      Effect.gen(function* () {
        for (const id of names) {
          if (!dryRun) yield* call(client, agents.remove({ params: { id } }))
          yield* Console.log(dryRun ? "Would remove" : "Removed", id)
        }
      })
    )
).pipe(
  Command.withDescription("Remove skills from all machines. Preview with --dry-run or confirm with --yes."),
  Command.validate(({ dryRun, yes }) =>
    dryRun || yes ? Effect.void : invalid("Use --yes to remove skills on all machines, or --dry-run")
  )
)

const skill = Command.make("skill").pipe(
  Command.withDescription("Manage uploaded and imported skills"),
  Command.withSubcommands([
    listSkills,
    showSkill,
    pushSkills,
    importSkills,
    updateSkills,
    configureSkills("enable"),
    configureSkills("disable"),
    removeSkills
  ])
)

export const agentsCommand = Command.make("agents").pipe(
  Command.withDescription("Manage instructions and skills"),
  Command.withSubcommands([status, synchronize, instructions, skill])
)

import { expect, test } from "bun:test"
import * as NodeFS from "node:fs"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"

import * as Schema from "effect/Schema"

import config from "../.oxlintrc.json"

const decode = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostics: Schema.Array(Schema.Struct({ code: Schema.String, filename: Schema.String, message: Schema.String }))
    })
  )
)

const schema = 'import * as Schema from "effect/Schema"'
const effect = 'import * as Effect from "effect/Effect"'
const service = 'export class Store extends Context.Service<Store, Shape>()("sloppa/server/Store") {}'
const fixtures = {
  "server/ok.test": `
    ${schema}
    ${effect}
    import * as NodeFSP from "node:fs/promises"
    import * as NodePath from "node:path"
    import { HttpApi } from "effect/http-api"
    import { pipe } from "effect/Function"
    import { test } from "bun:test"
    import { Database } from "bun:sqlite"
    import { file } from "bun"
    import { WebSocket } from "ws"
    import { fetch } from "undici"
    import type { Other } from "./other.ts"
    type Shape = { readonly path: string }
    ${service}
    const make = Effect.fn("Store.make")(function* (path) { return { path } })
    export const layer = (config) => Layer.effect(Store, make(config.path))
    const decode = Schema.decodeSync(Schema.String)
    const parse = (input, schema) => Schema.decodeSync(schema)(input)
    const list = (item) => Schema.decodeSync(Schema.Array(item))([])
    const dynamic = (value) => Schema.is(selectSchema())(value)
    const parseWith = (opts) => Schema.decodeSync(Schema.String, opts)
    const elsewhere = (Schema) => Schema.is(Other)(123)
    const task = Effect.gen(function* () {})
    run(() => Effect.gen(function* () {}))
    // oxlint-disable-next-line no-debugger -- The debugger statement is a lint fixture.
    debugger
    // @ts-expect-error The argument intentionally violates the signature.
    parse(null)
  `,
  "web/ok": 'class Client extends Context.Service<Client, Api>()("Dashboard/Api") {}',
  "contract/platform": 'import * as NodePath from "node:path"',
  "tools/imports": `
    import { join } from "node:path"
    import * as FS from "node:fs"
    import * as NodeOS from "os"
    import { Effect } from "effect"
    import * as S from "effect/Schema"
    import * as Ui from "effect/ui"
    export * from "effect"
    export { readFile } from "node:fs"
    const fs = import("node:fs")
  `,
  "cli/detached": `
    ${effect}
    function send(operation) { return Effect.runPromise(operation) }
    const start = Effect.runFork
    import { Database } from "bun:sqlite"
    import * as NodeFSP from "node:fs/promises"
  `,
  "server/compile": `
    ${schema}
    const Item = Schema.String
    const parse = (input) => Schema.decodeUnknownSync(Item)(input)
    function check(x) { return Schema.is(Schema.Array(Item))(x) }
    function parseName(input) {
      const read = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))
      return read(input)
    }
  `,
  "server/generators": `
    ${effect}
    const unnamed = Effect.fn(function* () {})
    const hidden = Effect.fnUntraced(function* () {})
    const get = () => Effect.gen(function* () {})
    function run() { return Effect.gen(function* () {}).pipe(Effect.orDie) }
  `,
  "agents/badService": 'class Store extends Context.Service<Store, Api>()("Store") {}',
  "agents/modes.test": `
    import { test, it as scenario, describe } from "bun:test"
    test.todo("later")
    scenario.skipIf(true)("ignored", () => {})
    test.if(false)("ignored", () => {})
    describe.only("one", () => {})
    test.skip("ignored", () => {})
    other.skip()
  `,
  "server/missing": 'class Store extends Context.Service<Store, Api>()("Store") {}',
  "server/order": `
    export const layer = Layer.effect(Store, make)
    const make = Effect.succeed({})
    ${service}
    type Shape = {}
    export class Extra extends Context.Service<Extra, Shape>()("sloppa/server/Extra") {}
  `,
  "server/suppression": "// oxlint-disable-next-line no-debugger\ndebugger",
  "server/types": 'import type { Other } from "./other"\n// @ts-expect-error\nconst value: Other = 42'
}

// Oxlint's in-process RuleTester needs V8. Run the actual CLI once and test the project overrides too.
test("Sloppa conventions distinguish reusable server operations from inline UI and dynamic schemas", () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sloppa-lint-"))
  try {
    for (const [file, contents] of Object.entries(fixtures)) {
      const path = NodePath.join(cwd, "src", file + ".ts")
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true })
      NodeFS.writeFileSync(path, contents)
    }
    const local = {
      plugins: ["typescript", "import"],
      jsPlugins: [{ name: "sloppa", specifier: NodePath.join(import.meta.dir, "plugin.ts") }],
      categories: { correctness: "off" },
      rules: Object.fromEntries(
        Object.entries(config.rules).filter(
          ([id]) =>
            id.startsWith("sloppa/") || ["no-debugger", "typescript/ban-ts-comment", "import/extensions"].includes(id)
        )
      ),
      overrides: config.overrides.filter(
        ({ rules }) =>
          "sloppa/complete-tests" in rules ||
          "sloppa/service-module-shape" in rules ||
          "no-restricted-imports" in rules ||
          "no-restricted-properties" in rules
      )
    }
    NodeFS.writeFileSync(NodePath.join(cwd, ".oxlintrc.json"), JSON.stringify(local))
    const cli = NodePath.join(import.meta.dir, "../node_modules/oxlint/bin/oxlint")
    const result = Bun.spawnSync([process.execPath, cli, "--format", "json", "src"], { cwd })
    expect(result.exitCode, result.stderr.toString()).toBe(1)
    const { diagnostics } = decode(result.stdout.toString())
    const reports = diagnostics.map(({ filename, code }) => [NodePath.basename(filename, ".ts"), code].join(" ")).sort()
    expect(reports, JSON.stringify(diagnostics)).toEqual([
      ...Array(5).fill("badService sloppa(service-module-shape)"),
      ...Array(3).fill("compile sloppa(no-inline-schema-compile)"),
      ...Array(2).fill("detached eslint(no-restricted-imports)"),
      ...Array(2).fill("detached eslint(no-restricted-properties)"),
      ...Array(4).fill("generators sloppa(prefer-effect-fn)"),
      ...Array(9).fill("imports sloppa(namespace-imports)"),
      ...Array(5).fill("missing sloppa(service-module-shape)"),
      ...Array(5).fill("modes.test sloppa(complete-tests)"),
      ...Array(4).fill("order sloppa(service-module-shape)"),
      "platform eslint(no-restricted-imports)",
      "suppression sloppa(require-suppression-reason)",
      "types import(extensions)",
      "types typescript(ban-ts-comment)"
    ])
  } finally {
    NodeFS.rmSync(cwd, { force: true, recursive: true })
  }
})

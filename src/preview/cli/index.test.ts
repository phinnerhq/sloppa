import { expect, spyOn, test } from "bun:test"
import * as NodeAssert from "node:assert/strict"

import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"

import { interruptible } from "../../../tests/signals.ts"
import type { Client } from "../../client.ts"
import { ApiError } from "../../contract/error.ts"
import { runCli } from "../../main.ts"
import { Close } from "../protocol.ts"
import { tunnel } from "./relay.ts"
import { freePort } from "./run.ts"

function previewCommand(args: string[], api: Client) {
  return runCli(["preview", ...args], api)
}

function client(request: Client["request"]): Client {
  return { url: "http://127.0.0.1", token: "test", request }
}

const identity = {
  id: "p123",
  label: "demo",
  url: "http://demo.preview.localhost/",
  expiresAt: new Date(Date.now() + 60_000).toISOString()
}

test("bad flags and a busy port fail before allocating a preview", async () => {
  using busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const api = client(() => Promise.reject(new Error("Unexpected request")))
  for (const [option, value] of [
    ["--name", "Demo"],
    ["--port", "0"],
    ["--port", "1.5"],
    ["--port", "65536"],
    ["--ttl", "30s"],
    ["--ttl", "9999999999999999999d"],
    ["--ttl", "2w"],
    ["--password", ""]
  ] as const) {
    await NodeAssert.rejects(previewCommand(["run", option, value, "--", "dev"], api), new RegExp(option))
  }
  await NodeAssert.rejects(previewCommand(["run", "--port", String(busy.port), "dev"], api), /EADDRINUSE/)
  await NodeAssert.rejects(previewCommand(["run"], api), /command/)
})

test("reject malformed previews before a global action or the first stop request", async () => {
  let requests = 0
  const api = client(async () => {
    requests++
    return new Response(null, { status: 204 })
  })
  for (const id of ["", ".", ".."]) {
    await NodeAssert.rejects(previewCommand(["stop", "demo", id], api), /Expected a preview id or name/)
  }
  for (const args of [
    ["", "--help"],
    ["-p", "3000", "vite", "--help"],
    ["--unknown", "vite", "--version"],
    ["-b", "--name", "--help", "dev"],
    ["--password", "--help", "--", "dev"],
    ["--name", "--version", "vite"]
  ])
    await NodeAssert.rejects(previewCommand(["run", ...args], api), /command|flag/)
  await NodeAssert.rejects(previewCommand(["run", "--background=false", "dev"], api), /without a value/)
  await NodeAssert.rejects(previewCommand(["run", "--ttl", "2w", "dev"], api), /Expected a duration like/)
  await NodeAssert.rejects(previewCommand(["run", "--name", "Demo", "dev"], api), /lowercase letters/)
  expect(requests).toBe(0)
})

test("list stays machine readable, stop accepts names and treats an absent preview as stopped", async () => {
  using output = spyOn(console, "log").mockImplementation(() => {})
  const preview = {
    ...identity,
    connectedAt: new Date().toISOString(),
    port: 9090,
    protected: false,
    requests: 9,
    connections: 0
  }
  const forever = { ...preview, id: "p456", expiresAt: null }
  const api = client(async (path, init) => {
    if (path === "/api/previews") return Response.json({ previews: [preview, forever] })
    expect(init?.method).toBe("DELETE")
    if (path === "/api/previews/demo") return new Response(null, { status: 204 })
    throw new ApiError(404, "already gone")
  })
  await previewCommand(["list"], api)
  await previewCommand(["list", "--json"], api)
  await previewCommand(["stop", "demo", "p123"], api)
  expect(output.mock.calls).toEqual([
    [[identity.id, identity.url, identity.expiresAt, preview.port].join("\t")],
    [[forever.id, forever.url, "never", forever.port].join("\t")],
    [JSON.stringify([preview, forever])],
    ["stopped: demo"],
    ["not running: p123"]
  ])
})

test("only explicit never disables the deadline, long durations are sent in seconds", async () => {
  const starts: unknown[] = []
  const api = client(async (_path, init) => {
    starts.push(await new Response(init?.body).json())
    throw new ApiError(400, "start captured")
  })
  for (const flags of [[], ["--ttl=never"], ["--ttl", "7d"], ["--ttl", "8760h"]])
    await NodeAssert.rejects(previewCommand(["run", ...flags, "--", "dev"], api), /start captured/)
  expect(starts).toEqual([{}, { ttlSeconds: null }, { ttlSeconds: 604800 }, { ttlSeconds: 31536000 }])
})

test("a missing dev command releases its preview", async () => {
  const calls: string[] = []
  const api = client(async (path, init) => {
    calls.push(`${init?.method} ${path}`)
    if (init?.method === "DELETE") return new Response(null, { status: 204 })
    return Response.json({ ...identity, ticket: "ticket", connectUrl: "ws://127.0.0.1/_connect" }, { status: 201 })
  })
  await NodeAssert.rejects(previewCommand(["run", "/no-such-dev-command"], api), /no-such-dev-command/)
  expect(calls).toEqual(["POST /api/previews", "DELETE /api/previews/p123"])
})

test("run shares a subprocess, reconnects at the same port, and frees it when stopped", async () => {
  using output = spyOn(console, "error").mockImplementation(() => {})
  const port = await Effect.runPromise(freePort(0))
  const hello = JSON.stringify({ type: "hello", port })
  const open = JSON.stringify({ type: "open", conn: "request" })
  const tickets: (string | null)[] = []
  let forwarded = ""
  let pong = false
  let removed = false
  let control: Bun.ServerWebSocket<string> | undefined
  using server = Bun.serve<string>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname
      if (path === "/_connect") tickets.push(request.headers.get("authorization"))
      return server.upgrade(request, { data: path }) ? undefined : new Response("expected upgrade", { status: 400 })
    },
    websocket: {
      open(socket) {
        if (socket.data === "/_data/request") {
          socket.send(Buffer.from("GET /ok HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"))
        }
      },
      message(socket, message) {
        if (socket.data === "/_data/request") {
          forwarded += message.toString()
          if (forwarded.includes("done")) control?.close(Close.Stopped)
        } else if (message === hello) {
          control = socket
          socket.send(JSON.stringify({ type: "ready", ...identity }))
          if (tickets.length === 1) socket.close(1001, "restarting")
          else socket.send(JSON.stringify({ type: "ping" }))
        } else if (message === '{"type":"pong"}') {
          pong = true
          socket.send(open)
        } else if (message.toString().includes("refuse")) {
          setTimeout(() => socket.send(open), 50)
        }
      }
    }
  })
  const api = client(async (path, init) => {
    if (init?.method === "DELETE") {
      removed = path === "/api/previews/p123"
      return new Response(null, { status: 204 })
    }
    expect(await new Response(init?.body).json()).toEqual({ name: "demo", password: "example", ttlSeconds: 7200 })
    return Response.json(
      {
        ...identity,
        ticket: "ticket",
        connectUrl: `ws://preview.localhost:${server.port}/_connect`
      },
      { status: 201 }
    )
  })
  const program = `
    const { HOST, PORT, PREVIEW_URL, PREVIEW_ID } = process.env
    Bun.serve({
      hostname: HOST, port: Number(PORT),
      fetch: () => new Response([HOST, PORT, PREVIEW_URL, PREVIEW_ID, ...Bun.argv.slice(1), "done"].join(" "))
    })
    setTimeout(() => process.exit(1), 5000)
  `
  await previewCommand(
    [
      "run",
      "--name",
      "demo",
      "--port",
      String(port),
      "--password",
      "example",
      "--ttl=2h",
      process.execPath,
      "--no-env-file",
      "-e",
      program,
      "--",
      "--port",
      "{port}",
      "{host}",
      "{url}",
      "{id}",
      "--help",
      "-cdocs",
      "--"
    ],
    api
  )
  expect(tickets).toEqual(["Bearer ticket", "Bearer ticket"])
  expect(pong).toBe(true)
  expect(forwarded).toContain(
    `127.0.0.1 ${port} ${identity.url} p123 --port ${port} 127.0.0.1 ${identity.url} p123 --help -cdocs -- done`
  )
  expect(removed).toBe(true)
  expect(output.mock.calls.flat().join("\n")).toContain(`preview_ready: ${identity.url}`)
  expect(await Effect.runPromise(freePort(port))).toBe(port)
})

test("interrupting preview creation never reports a child that did not start", async () => {
  using output = spyOn(console, "error").mockImplementation(() => {})
  const controller = new AbortController()
  const started = Promise.withResolvers<AbortSignal>()
  const api = client(
    (_path, init) =>
      new Promise((_resolve, reject) => {
        if (!init?.signal) throw new Error("Missing request signal")
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        started.resolve(init.signal)
      })
  )
  const pending = runCli(["preview", "run", "--", "unused"], api, controller.signal)
  const signal = await started.promise
  controller.abort()
  await NodeAssert.rejects(pending)
  expect(signal.aborted).toBe(true)
  expect(output.mock.calls.flat().join(" ")).not.toContain("stopped the dev server")
})

function offlineGateway(onRemove: () => void, onStarted?: () => void) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (request.method === "DELETE") {
        onRemove()
        return new Response(null, { status: 204 })
      }
      if (request.method === "POST") {
        return Response.json(
          { ...identity, ticket: "ticket", connectUrl: `ws://127.0.0.1:${server.port}/_connect` },
          { status: 201 }
        )
      }
      if (new URL(request.url).pathname === "/started") onStarted?.()
      return new Response("restarting", { status: 503 })
    }
  })
}

// Run the CLI in its own process so real signals and exit codes don't affect the test runner.
function launch(url: URL, program: string, ...flags: string[]) {
  return Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "src/main.ts",
      "preview",
      "run",
      ...flags,
      "--",
      process.execPath,
      "--no-env-file",
      "-e",
      program
    ],
    {
      env: { ...process.env, SLOPPA_URL: url.origin, SLOPPA_TOKEN: "test" },
      stdout: "pipe",
      stderr: "pipe"
    }
  )
}

test("interrupts and nonzero child exits release the preview even while the gateway is down", async () => {
  let removed = 0
  using server = offlineGateway(() => {
    removed++
  })
  const failed = launch(server.url, "process.exit(17)")
  expect(await failed.exited).toBe(17)
  expect(removed).toBe(1)
  const { child: interrupted, interrupt } = interruptible(server.url.origin, [
    "preview",
    "run",
    "--",
    process.execPath,
    "--no-env-file",
    "-e",
    `
    Bun.serve({ hostname: process.env.HOST, port: Number(process.env.PORT), fetch: () => new Response() })
    console.log(process.env.PORT)
    setTimeout(() => process.exit(1), 4000)
  `
  ])
  const reader = interrupted.stdout.getReader()
  const { value } = await reader.read()
  const port = Number(new TextDecoder().decode(value))
  expect(port).toBeGreaterThan(0)
  interrupt("SIGINT")
  expect(await interrupted.exited).toBe(130)
  expect(await new Response(interrupted.stderr).text()).toContain("interrupted; stopped the dev server")
  expect(removed).toBe(2)
  expect(await Effect.runPromise(freePort(port))).toBe(port)
})

test("a background launch fails when the dev server exits cleanly before readiness", async () => {
  let removed = false
  using server = offlineGateway(() => {
    removed = true
  })
  const early = launch(server.url, "console.log('preview_ready: fake'); process.exit(0)", "--background")
  expect(await early.exited).toBe(1)
  expect(await new Response(early.stdout).text()).toBe("")
  expect(await new Response(early.stderr).text()).toContain("before it was ready")
  expect(removed).toBe(true)
})

test("losing the launcher during startup releases the background preview", async () => {
  const started = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  using server = offlineGateway(released.resolve, started.resolve)
  const background = launch(
    server.url,
    `
    await fetch(process.env.SLOPPA_URL + "/started")
    setTimeout(() => process.exit(1), 8000)
  `,
    "-b"
  )
  await started.promise
  background.kill("SIGKILL")
  await background.exited
  await released.promise
  expect(await new Response(background.stdout).text()).toBe("")
})

test("interrupting a live tunnel closes its control and data sockets", async () => {
  using dev = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("live") })
  const controller = new AbortController()
  const closed = Promise.withResolvers<void>()
  const paths: string[] = []
  using gateway = Bun.serve<string>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const data = new URL(request.url).pathname
      return server.upgrade(request, { data }) ? undefined : new Response("expected upgrade", { status: 400 })
    },
    websocket: {
      open(socket) {
        if (socket.data === "/_data/live") socket.send(Buffer.from("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"))
      },
      message(socket) {
        if (socket.data === "/_connect") {
          socket.send(JSON.stringify({ type: "ready", ...identity }))
          socket.send(JSON.stringify({ type: "open", conn: "live" }))
        } else controller.abort()
      },
      close(socket) {
        paths.push(socket.data)
        if (paths.length === 2) closed.resolve()
      }
    }
  })
  const preview = { ...identity, ticket: "ticket", connectUrl: `ws://127.0.0.1:${gateway.port}/_connect` }
  const exit = await Effect.runPromiseExit(
    tunnel(preview, Number(dev.port), () => Effect.void),
    {
      signal: controller.signal
    }
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  await closed.promise
  expect(paths.sort()).toEqual(["/_connect", "/_data/live"])
})

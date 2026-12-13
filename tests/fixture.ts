import * as NodeAssert from "node:assert/strict"
import * as NodeChildProcess from "node:child_process"
import * as NodeEvents from "node:events"
import * as NodeFSP from "node:fs/promises"
import * as NodeNet from "node:net"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"
import * as NodeTimersPromises from "node:timers/promises"
import * as NodeUtil from "node:util"

const binary = NodePath.resolve("dist", process.platform === "win32" ? "sloppa.exe" : "sloppa")
const run = NodeUtil.promisify(NodeChildProcess.execFile)

async function freePort() {
  const listener = NodeNet.createServer().listen(0, "127.0.0.1")
  await NodeEvents.once(listener, "listening")
  const address = listener.address()
  NodeAssert.ok(address && typeof address !== "string")
  listener.close()
  await NodeEvents.once(listener, "close")
  return address.port
}

export async function binaryVersion() {
  const { stdout } = await run(binary, ["--version"])
  return stdout.trim()
}

export async function fixture(isolated = false) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sloppa-e2e-"))
  const port = await freePort()
  let previewPort = await freePort()
  while (previewPort === port) previewPort = await freePort()
  const url = "http://127.0.0.1:" + port
  const legacyId = crypto.randomUUID()
  const legacy = NodePath.join(dir, "legacy/files")
  const html = "<h1>Archive</h1>"
  await NodeFSP.mkdir(legacy, { recursive: true })
  await NodeFSP.writeFile(NodePath.join(legacy, legacyId), html)
  await NodeFSP.writeFile(
    NodePath.join(legacy, legacyId + ".json"),
    JSON.stringify({
      name: "hello.html",
      contentType: "text/html",
      size: html.length,
      createdMs: Date.now(),
      collection: "demo"
    })
  )
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: dir,
    SystemRoot: process.env.SystemRoot,
    TEMP: dir,
    TMPDIR: dir
  }
  const server = Bun.spawn([binary, "serve"], {
    cwd: dir,
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...env,
      BOOTSTRAP_USERNAME: "demo",
      BOOTSTRAP_PASSWORD: "demo",
      PORT: String(port),
      PREVIEW_PORT: String(previewPort),
      PREVIEW_ORIGIN: "http://preview.localhost:" + previewPort,
      LEGACY_DATA_DIR: NodePath.join(dir, "legacy"),
      ...(isolated ? { SITE_ORIGIN: "http://pages.localhost:" + port } : {})
    }
  })
  const cli = async (...args: string[]) => (await run(binary, args, { cwd: dir, env })).stdout.trim()
  async function checkPreview() {
    const app =
      'Bun.serve({hostname:"127.0.0.1",port:Number(process.env.PORT),fetch:()=>new Response("Sloppa preview")})'
    const live = async () => {
      const response = await fetch("http://127.0.0.1:" + previewPort + "/", {
        headers: { host: "test.preview.localhost:" + previewPort }
      })
      NodeAssert.equal(await response.text(), "Sloppa preview")
    }
    const child = NodeChildProcess.spawn(
      binary,
      ["preview", "run", "--name", "test", "--", process.execPath, "--no-env-file", "-e", app],
      { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] }
    )
    const done = NodeEvents.once(child, "exit")
    try {
      const ready = Promise.withResolvers<void>()
      child.stderr.on("data", (bytes: Buffer) => {
        if (bytes.toString().includes("preview_ready:")) ready.resolve()
      })
      const timer = setTimeout(() => ready.reject(new Error("Timed out waiting for preview")), 15000)
      try {
        await Promise.race([
          ready.promise,
          done.then(() => {
            throw new Error("Preview closed before ready")
          })
        ])
      } finally {
        clearTimeout(timer)
      }
      await live()
      await cli("preview", "stop", "test")
      await done
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await done
    }

    // The launcher must exit and close both pipes before we make the first request.
    const noisy = `
      console.log("dev output")
      console.error("preview_ready: wrong")
      process.stdin.on("end", () => process.exit(31))
      process.stdin.resume()
      setTimeout(() => { ${app} }, 250)
    `
    try {
      const { stdout, stderr } = await run(
        binary,
        ["preview", "run", "-b", "--name", "test", "--ttl=never", "--", process.execPath, "--no-env-file", "-e", noisy],
        { cwd: dir, env, timeout: 15_000 }
      )
      const link = "http://test.preview.localhost:" + previewPort + "/"
      NodeAssert.equal(stdout.trim(), link)
      NodeAssert.match(stderr, /preview_id: p_\S+\s+preview_expires_at: never\s+preview_pid: [1-9]\d*/)
      NodeAssert.doesNotMatch(stderr, /wrong/)
      NodeAssert.ok((await cli("preview", "list")).includes(link + "\tnever\t"))
      await live()
    } finally {
      await cli("preview", "stop", "test")
    }
    NodeAssert.equal(await cli("preview", "list"), "")
  }
  async function close() {
    if (!server.killed && server.exitCode === null) server.kill()
    await server.exited
    await NodeFSP.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    let response
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null || server.signalCode)
        throw new Error(`Server exited before startup (${server.signalCode ?? server.exitCode})`)
      response = await fetch(url + "/").catch(() => undefined)
      if (response) break
      await NodeTimersPromises.setTimeout(50)
    }
    NodeAssert.ok(response?.ok, "Missing embedded HTML")
    NodeAssert.ok((await (await fetch(url + "/app.js")).text()).length > 1000, "Missing embedded browser bundle")
    const login = await fetch(url + "/api/login", {
      method: "POST",
      body: JSON.stringify({ username: "demo", password: "demo" })
    })
    NodeAssert.equal(login.status, 204)
    const cookie = login.headers.get("set-cookie")?.split(";")[0]
    NodeAssert.ok(cookie)
    const headers = { cookie, origin: url }
    const setup = await fetch(url + "/api/setup", { method: "POST", headers })
    NodeAssert.equal(setup.status, 200)
    const link: unknown = await setup.json()
    NodeAssert.ok(link && typeof link === "object" && "url" in link && typeof link.url === "string")
    await cli("setup", link.url, "Studio")
    return { dir, url, legacyId, headers, cli, close, checkPreview, setup: link.url }
  } catch (error) {
    await close()
    throw error
  }
}

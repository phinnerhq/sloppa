import * as NodeAssert from "node:assert/strict"
import * as NodeFSP from "node:fs/promises"
import * as NodePath from "node:path"

import { chromium } from "playwright"

import { fixture } from "./fixture.ts"

const dir = "test-results"
await NodeFSP.mkdir(dir, { recursive: true })
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {})
try {
  const fixtureApp = await fixture(true)
  try {
    const { dir: cwd, url, legacyId, cli } = fixtureApp
    const site = NodePath.join(cwd, "site")
    await NodeFSP.mkdir(site)
    async function publish(title: string) {
      await NodeFSP.writeFile(NodePath.join(site, "index.json"), JSON.stringify({ title }))
      await NodeFSP.writeFile(
        NodePath.join(site, "index.html"),
        `<meta charset=utf-8><style>body{margin:8%;color:#284436;background:#e4eedf;font:20px Georgia}h1{font-size:clamp(28px,6vw,48px);letter-spacing:-.05em}</style><small>TRAIL NOTES / 01</small><h1>${title}</h1><p>Day hikes through the Ardennes.</p><script>fetch('/index.json').then(r=>r.json()).then(data=>document.title=data.title)</script>`
      )
      await NodeFSP.writeFile(NodePath.join(site, "notes.md"), "# Trail notes\n\nTake the **scenic** route.")
      return cli("publish", "site", "--name", "trail-notes", "-c", "Field guides")
    }

    const groups = [
      ["studio/palette #42", "hiss.webp", "data.json", "notes.md"],
      ["Design notes", "notes.md", "style.css", "about.txt", "data.json", "example.html"],
      ["Motion studies", "hiss.webp", "stare.webp"],
      ["Typography", "type.woff", "style.css"],
      ["Release notes", "notes.md"],
      ["Illustrations", "hiss.webp", "stare.webp", "loaf.webp"],
      ["Audio tests", "example.ogg", "example.wav"]
    ] as const
    let revision = 1
    for (const [collection, ...files] of groups.toReversed()) {
      for (const path of files.reverse()) {
        if (path.endsWith(".webp")) await NodeFSP.copyFile("public/floppa/" + path, NodePath.join(cwd, path))
        else await NodeFSP.writeFile(NodePath.join(cwd, path), "A sample document")
        await cli("publish", path, "-c", collection)
        revision++
      }
    }
    const address = await publish("The river trail")
    const visit = await browser.newPage()
    visit.setDefaultTimeout(5000)
    await visit.goto(address)
    await visit.waitForFunction(() => document.title === "The river trail")
    await visit.evaluate(() => localStorage.setItem("progress", "7"))
    NodeAssert.equal(await publish("The forest trail"), address)
    await visit.reload()
    await visit.waitForFunction(() => document.title === "The forest trail")
    NodeAssert.equal(await visit.evaluate(() => localStorage.getItem("progress")), "7")
    await visit.goto(address.replace("trail-notes.", "r" + revision + "--trail-notes."))
    await visit.waitForFunction(() => document.title === "The river trail")
    await visit.goto(url + "/a/" + legacyId)
    await visit.frameLocator("iframe").getByRole("heading", { name: "Archive" }).waitFor()
    await visit.close()
    const dev = `
      Bun.serve({ hostname: process.env.HOST, port: Number(process.env.PORT), fetch: () => new Response("live") })
      setTimeout(() => process.exit(), 120_000)
    `
    const command = ["--", process.execPath, "--no-env-file", "-e", dev]
    await cli("preview", "run", "-b", "--name", "trail-map", "--ttl", "never", ...command)
    await cli("preview", "run", "-b", "--name", "field-notes", "--ttl", "7d", ...command)

    const errors: string[] = []
    for (const [width, height] of [
      [1200, 850],
      [390, 844],
      [320, 640]
    ] as const) {
      const desktop = width === 1200
      const record = desktop && process.env.RECORD === "1"
      const viewport = { width, height }
      const p = await browser.newPage({ viewport, ...(record && { recordVideo: { dir, size: viewport } }) })
      p.setDefaultTimeout(6500)
      p.on("pageerror", (error) => errors.push(error.message))

      const shot = async (name: string) => {
        await p.evaluate(() => document.fonts.ready)
        if (record) await p.waitForTimeout(850)
        await p.screenshot({
          animations: record ? "allow" : "disabled",
          path: NodePath.join(dir, name + "-" + width + ".png")
        })
        NodeAssert.ok(await p.evaluate(() => document.body.scrollWidth <= innerWidth), "horizontal overflow: " + name)
      }
      const button = (name: string) => p.getByRole("button", { name, exact: true })
      try {
        await p.goto(url)
        await button("sign in").waitFor()
        await shot("login")
        await p.getByLabel("Username").fill("demo")
        await p.getByLabel("Password", { exact: true }).fill("demo")
        await button("sign in").click()

        await p.locator('[title="Field guides"]').first().waitFor()
        await p
          .locator("main .home-grid img")
          .evaluateAll((images) =>
            Promise.all(
              images.map((image) =>
                image instanceof HTMLImageElement && image.complete ? image.decode() : Promise.resolve()
              )
            )
          )
        await shot("home")
        const logo = p.locator("header img").first()
        await logo.hover()
        await p.waitForFunction(() => document.querySelector("header img")?.className.includes("animate-"))
        if (record) await p.waitForTimeout(800)
        await p.locator('[title="Field guides"]').first().click()
        await p.locator('[title="trail-notes"]').first().waitFor()
        await shot("collection")
        await p.locator("#search").fill("trail-")
        await p.locator('a[href*="item=trail-notes"]').first().click()
        await p.frameLocator("dialog iframe").getByRole("heading").waitFor()
        await shot("files")
        await p.locator(".paths button").filter({ hasText: "notes.md" }).click()
        await p.locator(".prose strong").waitFor()
        await button("History").click()
        await p.getByText("Revision history").waitFor()
        await shot("history")
        if (desktop) {
          await button("Restore v" + revision).click()
          await button("Confirm restore").click()
          await p.getByText("Restored as a new revision.").waitFor()
          NodeAssert.match(
            await (await fetch(url + "/api/publications/trail-notes/history", { headers: fixtureApp.headers })).text(),
            new RegExp('"revision":' + (revision + 2))
          )
        }
        await button("Back to publications").click()
        await button("Previews").click()
        await p.getByText(/^never expires/).waitFor()
        await p.getByText(/^expires /).waitFor()
        await shot("previews")
        if (width === 320) {
          for (const name of ["trail-map", "field-notes"]) {
            await button("Stop " + name).click()
            await button("stop preview").click()
            await button("Stop " + name).waitFor({ state: "hidden" })
          }
          await p.getByText(/nothing running/).waitFor()
        }
        await p.getByRole("link", { name: "Agents" }).click()
        const editor = p.getByLabel("Shared instructions", { exact: true })
        await editor.waitFor()
        await editor.fill("Use Bun. Run checks before handing off. " + width)
        await button("Save instructions").click()
        await p.waitForFunction(() => !document.querySelector("[data-unsaved=true]"))
        await p.reload()
        await editor.waitFor()
        NodeAssert.match(await editor.inputValue(), new RegExp(String(width) + "$"))
        await shot("agents")
        await button("Connect a machine").click()
        await p.locator("#machines").getByText("Studio", { exact: true }).waitFor()
        await shot("machines")
        if (!record) {
          await button("Add machine").click()
          await p.getByText(/sloppa setup '/).waitFor()
          await p.reload()
        }
        await p.getByRole("link", { name: "credits" }).click()
        await p.getByText("the floppas", { exact: true }).waitFor()
        await shot("credits")
        await button("Account").click()
        await shot("account")
        if (width === 320) {
          await p.getByLabel("Current password").fill("demo")
          await p.getByLabel("New password", { exact: true }).fill("new-demo")
          await p.getByLabel("New password again").fill("new-demo")
          await button("change").click()
          await p.getByText("password changed").waitFor()
        }
        await button("sign out").click()
        await button("sign in").waitFor()
        console.log(width + "px browser flow passed")
      } catch (error) {
        await p.screenshot({ path: NodePath.join(dir, "failure.png") })
        console.error((await p.locator("body").innerText()).slice(0, 400), errors)
        throw error
      } finally {
        await p.close()
        if (record) {
          await p.video()?.saveAs(NodePath.join(dir, "dashboard.webm"))
          await p.video()?.delete()
        }
      }
    }
    NodeAssert.deepEqual(errors, [])
  } finally {
    try {
      await fixtureApp.cli("preview", "stop", "trail-map", "field-notes")
    } finally {
      await fixtureApp.close()
    }
  }
} finally {
  await browser.close()
}

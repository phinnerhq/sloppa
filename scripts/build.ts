import * as NodeFSP from "node:fs/promises"
import * as NodePath from "node:path"

import { bin } from "@tailwindcss/cli/package.json"

import { packageManager } from "../package.json"
import { buildVersion } from "./version.ts"

// The standalone executable embeds the Bun runtime used to compile it.
if (packageManager !== "bun@" + Bun.version) {
  const message = `Sloppa targets ${packageManager}, but this build is using bun@${Bun.version}.`
  if (process.env.CI) throw new Error(message)
  console.warn(message)
}

const dir = "dist/web"
await NodeFSP.rm(dir, { recursive: true, force: true })
await NodeFSP.mkdir(dir, { recursive: true })
const assets = {
  "index.html": "src/browser/index.html",
  "title.woff2": "node_modules/@fontsource/lilita-one/files/lilita-one-latin-400-normal.woff2",
  "body.woff2": "node_modules/@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2",
  "mono.woff2": "node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
  "favicon.png": "public/floppa/favicon.png",
  "doodles.svg": "public/doodles.svg"
}
for (const [file, source] of Object.entries(assets)) await NodeFSP.copyFile(source, NodePath.join(dir, file))

// Phosphor Icons, MIT, Copyright (c) 2020 Phosphor Icons. Only bundle the original set.
const icons =
  "ArrowLeftIcon ArrowSquareOutIcon BroadcastIcon BrowserIcon CheckIcon CircleNotchIcon CodeIcon CopyrightIcon DownloadSimpleIcon GlobeIcon KeyIcon LinkIcon LockSimpleIcon MagnifyingGlassIcon PencilSimpleIcon PlayFillIcon RobotIcon SignOutIcon StopFillIcon TrashIcon UserCircleIcon XIcon SparkleIcon GithubLogoIcon UploadSimpleIcon ArrowsClockwiseIcon WarningIcon CaretDownIcon FloppyDiskIcon".split(
    " "
  )
await NodeFSP.mkdir(dir + "/icons")
await NodeFSP.mkdir(dir + "/floppa")
for (const image of ["loaf", "hiss", "stare"])
  await NodeFSP.copyFile("public/floppa/" + image + ".webp", dir + "/floppa/" + image + ".webp")
for (const icon of icons) {
  const weight = icon.endsWith("FillIcon") ? "fill" : "bold"
  const slug = icon
    .replace(/(Fill)?Icon$/, "")
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .toLowerCase()
  const source = await Bun.file(
    "node_modules/@phosphor-icons/core/assets/" + weight + "/" + slug + "-" + weight + ".svg"
  ).text()
  await Bun.write(dir + "/icons/" + icon + ".svg", source.replace("currentColor", "#1d2433"))
}
const tailwind = NodePath.resolve("node_modules/@tailwindcss/cli", bin.tailwindcss)
const css = Bun.spawn(
  [process.execPath, tailwind, "-i", "src/browser/style.css", "-o", dir + "/style.css", "--minify"],
  { stdout: "inherit", stderr: "inherit" }
)
if ((await css.exited) !== 0) throw new Error("Tailwind build failed")
await Bun.build({ entrypoints: ["src/browser/app.ts"], outdir: dir, target: "browser", minify: true })
if (!process.argv.includes("--web")) {
  const outfile = process.platform === "win32" ? "dist/sloppa.exe" : "dist/sloppa"
  await Bun.build({
    root: "src",
    entrypoints: ["src/main.ts", "src/storage/publish.worker.ts"],
    target: "bun",
    define: {
      SLOPPA_VERSION: JSON.stringify(buildVersion()),
      SLOPPA_PUBLISH_WORKER: JSON.stringify("./storage/publish.worker.js")
    },
    compile: { outfile, assets: [dir], autoloadDotenv: false, autoloadBunfig: false }
  })
}

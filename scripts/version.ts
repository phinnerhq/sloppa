function parse(value: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
  if (!match) throw new Error(`Invalid version: ${value}`)
  const [, major, minor, patch, prerelease] = match
  return { value, year: Number(major), month: Number(minor), build: Number(patch), prerelease }
}

// git describe prefers nearby and annotated tags, which can select an older release after a merge.
function highest(tags: readonly string[]) {
  return tags.map(parse).sort((a, b) => Bun.semver.order(b.value, a.value))[0]
}

// Use the commit's UTC month so retries and builds on opposite sides of midnight agree.
export function calver(seconds: number, reachable: readonly string[], release: boolean) {
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid commit timestamp")
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth() + 1
  const previous = highest(reachable)
  const next =
    previous && year * 12 + month <= previous.year * 12 + previous.month
      ? `${previous.year}.${previous.month}.${previous.build + (previous.prerelease ? 0 : 1)}`
      : `${year}.${month}.0`
  return release ? next : next + "-dev"
}

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args])
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim())
  return result.stdout.toString().trim()
}

function tags(filter: "--points-at" | "--merged" | "--no-merged") {
  return git("tag", "--list", "v[0-9]*", filter, "HEAD")
    .split("\n")
    .filter(Boolean)
    .map((tag) => tag.slice(1))
}

export function buildVersion() {
  const override = process.env.SLOPPA_VERSION
  if (override !== undefined) return parse(override).value
  if (!Bun.which("git") || !Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "HEAD"]).success)
    return "0.0.0-dev"
  return fromGit(false)
}

function fromGit(release: boolean) {
  if (release && git("rev-parse", "--is-shallow-repository") === "true")
    throw new Error("Release builds require complete Git history and tags")
  const exact = highest(tags("--points-at"))
  if (exact) {
    if (release) throw new Error(`HEAD is already tagged v${exact.value}`)
    return exact.value
  }
  const seconds = Number(git("show", "-s", "--no-show-signature", "--format=%ct", "HEAD"))
  const version = calver(seconds, tags("--merged"), release)
  if (release) {
    const other = highest(tags("--no-merged").filter((value) => !value.includes("-")))
    if (other && Bun.semver.order(other.value, version) >= 0)
      throw new Error(`v${other.value} already exists outside this branch`)
  }
  return version
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== "--release"))
    throw new Error("Usage: bun scripts/version.ts [--release]")
  console.log(fromGit(args[0] === "--release"))
}

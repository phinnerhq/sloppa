import * as Clock from "effect/Clock"
import { Digest, SecureRandom } from "effect/crypto"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type { SqlClient, SqlError } from "effect/sql"

import { AuthApi, type Login, type Exchange, type ChangePassword } from "../contract/auth.ts"
import { ApiError } from "../contract/error.ts"
import { Actor, respond } from "./http.ts"

const ttl = 30 * 24 * 3600
type Credentials = { username: string; password: string }
type Owner = { username: string; hash: string }
type Machine = { id: string; name: string; created_ms: number }

const ownerAccount = Effect.fn("Auth.ownerAccount")(function* (db: SqlClient.SqlClient, bootstrap?: Credentials) {
  yield* db`PRAGMA foreign_keys=ON`
  yield* db
    .batch([
      db`CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, hash TEXT NOT NULL)`,
      db`CREATE TABLE IF NOT EXISTS machines(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_ms INTEGER NOT NULL, token_hash TEXT UNIQUE NOT NULL)`,
      db`CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)`,
      db`CREATE TABLE IF NOT EXISTS codes(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)`
    ])
    .pipe(db.withTransaction)
  const [owner] = yield* db<Owner>`SELECT username,hash FROM owner`
  if (
    bootstrap &&
    (!owner ||
      owner.username !== bootstrap.username ||
      !(yield* Effect.promise(() => Bun.password.verify(bootstrap.password, owner.hash))))
  ) {
    const hash = yield* Effect.promise(() => Bun.password.hash(bootstrap.password))
    yield* db
      .batch([
        db`INSERT OR REPLACE INTO owner VALUES(1,${bootstrap.username},${hash})`,
        db`DELETE FROM sessions`,
        db`DELETE FROM codes`
      ])
      .pipe(db.withTransaction)
    return bootstrap.username
  }
  if (!owner) return yield* Effect.die(new Error("Set BOOTSTRAP_USERNAME and BOOTSTRAP_PASSWORD for the first start."))
  return owner.username
}, Effect.orDie)

const dashboardSession = Effect.gen(function* () {
  const actor = yield* Actor
  if (!actor?.session) return yield* new ApiError(403, "Use a dashboard session")
  return actor.session
})

export const authentication = Effect.fn("Auth.make")(function* (
  db: SqlClient.SqlClient,
  publicUrl: string,
  bootstrap?: Credentials
) {
  const username = yield* ownerAccount(db, bootstrap)
  const random = yield* SecureRandom.SecureRandom
  const sha = yield* Digest.Digest
  const digest = (token: string) => sha.digestHex(Digest.sha256, Buffer.from(token))
  const secret = random.randomBytes(32).pipe(Effect.map((bytes) => Buffer.from(bytes).toString("base64url")))
  const secure = publicUrl.startsWith("https:")
  const key = secure ? "__Host-sloppa" : "sloppa"
  const cookie = (value: string, seconds: number) =>
    HttpServerResponse.empty({
      status: 204,
      headers: {
        "set-cookie":
          key + "=" + value + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + seconds + (secure ? "; Secure" : "")
      }
    })
  const authorize = Effect.fn("Auth.authorize")(function* (request: Request) {
    const header = request.headers.get("authorization")
    if (header !== null) {
      const token = /^Bearer (\S+)$/i.exec(header)?.[1]
      if (!token) return null
      const [machine] = yield* db<{ id: string }>`SELECT id FROM machines WHERE token_hash=${yield* digest(token)}`
      return machine ? { id: machine.id, session: null } : null
    }
    const raw = new Bun.CookieMap(request.headers.get("cookie") ?? "").get(key)
    if (!raw) return null
    const token = yield* digest(raw)
    const [session] =
      yield* db`SELECT 1 FROM sessions WHERE hash=${token} AND expires>${yield* Clock.currentTimeMillis}`
    return session ? { id: null, session: token } : null
  }, Effect.orDie)
  const expired = (now: number) =>
    db.batch([db`DELETE FROM sessions WHERE expires<=${now}`, db`DELETE FROM codes WHERE expires<=${now}`])
  const write = <A>(operation: Effect.Effect<A, ApiError | SqlError.SqlError>) =>
    db.withTransaction(operation).pipe(Effect.catchTag("SqlError", Effect.die))
  const password = db<{ hash: string }>`SELECT hash FROM owner WHERE id=1`.pipe(
    Effect.map(([owner]) => {
      if (!owner) throw new Error("Missing owner")
      return owner.hash
    }),
    Effect.orDie
  )
  let attempts = 0
  let reset = 0
  const login = Effect.fn("Auth.login")(function* (input: typeof Login.Type) {
    const now = yield* Clock.currentTimeMillis
    if (now > reset) {
      attempts = 0
      reset = now + 60_000
    }
    if (++attempts > 10) return yield* new ApiError(429, "Try again in one minute")
    const original = yield* password
    const verified = yield* Effect.promise(() => Bun.password.verify(input.password, original))
    if (!verified || input.username !== username) return yield* new ApiError(401, "Invalid username or password")
    const token = yield* secret
    const hashed = yield* digest(token)
    yield* write(
      Effect.gen(function* () {
        // Verification ran outside the transaction. A password change invalidates that result.
        if ((yield* password) !== original) return yield* new ApiError(401, "Invalid username or password")
        const issued = yield* Clock.currentTimeMillis
        yield* expired(issued)
        yield* db`INSERT INTO sessions VALUES(${hashed},${issued + ttl * 1000})`
      })
    )
    attempts = 0
    return cookie(token, ttl)
  })
  const change = Effect.fn("Auth.password")(function* (input: typeof ChangePassword.Type) {
    const token = yield* dashboardSession
    if (input.next.length < 8) return yield* new ApiError(400, "Use at least eight characters")
    const original = yield* password
    if (!(yield* Effect.promise(() => Bun.password.verify(input.current, original))))
      return yield* new ApiError(401, "Invalid current password")
    const next = yield* Effect.promise(() => Bun.password.hash(input.next))
    yield* write(
      Effect.gen(function* () {
        const [updated] = yield* db`UPDATE owner SET hash=${next} WHERE id=1 AND hash=${original} RETURNING id`
        if (!updated) return yield* new ApiError(409, "The password has changed")
        yield* db`DELETE FROM sessions WHERE hash<>${token}`
        yield* db`DELETE FROM codes`
      })
    )
  })
  const exchange = Effect.fn("Auth.exchange")(function* ({ name, code }: typeof Exchange.Type) {
    if (!name.trim() || name.length > 100 || /\p{Cc}/u.test(name))
      return yield* new ApiError(400, "Invalid machine name")
    const id = yield* random.uuidV4()
    const token = yield* secret
    const hashed = yield* digest(token)
    const check = yield* digest(code)
    yield* write(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const [used] = yield* db`DELETE FROM codes WHERE hash=${check} AND expires>${now} RETURNING 1`
        if (!used) return yield* new ApiError(401, "Setup link expired or already used")
        yield* db`INSERT INTO machines VALUES(${id},${name},${now},${hashed})`
      })
    )
    return { id, token }
  })
  const setup = Effect.gen(function* () {
    const session = yield* dashboardSession
    const code = yield* secret
    const hashed = yield* digest(code)
    return yield* write(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const expires = now + 600_000
        yield* expired(now)
        const [issued] = yield* db`INSERT INTO codes SELECT ${hashed},${expires}
          FROM sessions WHERE hash=${session} RETURNING 1`
        if (!issued) return yield* new ApiError(401, "Sign in to Sloppa")
        return { url: publicUrl + "/setup#" + code, expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expires)) }
      })
    )
  })
  const machines = db<Machine>`SELECT id,name,created_ms FROM machines ORDER BY created_ms DESC`.pipe(
    Effect.map((rows) => ({
      machines: rows.map(({ id, name, created_ms }) => ({
        id,
        name,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(created_ms))
      }))
    })),
    Effect.orDie
  )
  const logout = Effect.gen(function* () {
    const token = yield* dashboardSession
    yield* db`DELETE FROM sessions WHERE hash=${token}`.pipe(Effect.orDie)
    return cookie("", 0)
  })
  function handlers(origin: string, revoked: (id: string) => void) {
    const revoke = Effect.fn("Auth.revoke")(function* (id: string) {
      const actor = yield* Actor
      if (!actor?.session && actor?.id !== id) return yield* new ApiError(403, "Cannot revoke another machine")
      const [removed] = yield* db`DELETE FROM machines WHERE id=${id} RETURNING id`.pipe(Effect.orDie)
      if (!removed) return yield* new ApiError(404, "Unknown machine")
      revoked(id)
    }, Effect.uninterruptible)
    return HttpApiBuilder.group(AuthApi, "auth", (h) =>
      h
        .handle("login", ({ payload }) => respond(login(payload)))
        .handle("exchange", ({ payload }) => respond(exchange(payload)))
        .handle("session", () => Effect.map(Actor, (actor) => ({ username, origin, machineId: actor?.id ?? null })))
        .handle("password", ({ payload }) => respond(change(payload)))
        .handle("logout", () => respond(logout))
        .handle("setup", () => respond(setup))
        .handle("machines", () => machines)
        .handle("revoke", ({ params }) => respond(revoke(params.id)))
    )
  }
  return { authorize, handlers }
})

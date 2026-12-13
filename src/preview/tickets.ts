import * as Clock from "effect/Clock"
import { Digest, SecureRandom } from "effect/crypto"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { Base64Url, Hex } from "effect/encoding"
import * as Option from "effect/Option"
import type { SqlClient } from "effect/sql"

import { ApiError } from "../contract/error.ts"
import type { StartPreview, StartedPreview } from "./api.ts"
import type { Lease } from "./lease.ts"
import { Close } from "./protocol.ts"

export interface Ticket {
  id: string
  label: string
  expires: number | null
  password: string | null
  machine: string | null
}

/** A restart drops the active streams, but the same CLI can reconnect until stop, replacement or expiration. */
export const tickets = Effect.fn("Previews.tickets")(function* (
  db: SqlClient.SqlClient,
  origin: URL,
  live: Map<string, Lease>
) {
  const { randomBytes } = yield* SecureRandom.SecureRandom
  const { digestHex } = yield* Digest.Digest
  const digest = (token: string) => digestHex(Digest.sha256, Buffer.from(token))
  yield* db`CREATE TABLE IF NOT EXISTS preview_tickets (
    id TEXT PRIMARY KEY, label TEXT UNIQUE NOT NULL, digest TEXT UNIQUE NOT NULL,
    machine TEXT REFERENCES machines(id) ON DELETE CASCADE, password TEXT, expires INTEGER NOT NULL
  ) STRICT`
  // Existing catalogs require an integer. Zero represents no deadline only on disk.
  const expire = (now: number) => db`DELETE FROM preview_tickets WHERE expires != 0 AND expires <= ${now}`
  yield* expire(yield* Clock.currentTimeMillis)
  const url = (label: string) => `${origin.protocol}//${label}.${origin.host}/`

  const verify = Effect.fn("Previews.verify")(function* (token: string, accept: (ticket: Ticket | undefined) => void) {
    const hash = yield* digest(token)
    // Hold the dashboard connection through registration so a revoke or replacement can't miss this lease.
    yield* db.withTransaction(
      Effect.gen(function* () {
        const [ticket] =
          yield* db<Ticket>`SELECT id, label, NULLIF(expires, 0) AS expires, password, machine FROM preview_tickets WHERE digest=${hash}`
        accept(
          ticket && (ticket.expires === null || ticket.expires > (yield* Clock.currentTimeMillis)) ? ticket : undefined
        )
      })
    )
  }, Effect.orDie)

  function retire(label: string, code: number, reason: string) {
    const lease = live.get(label)
    return lease ? db.afterCommit(Effect.sync(() => lease.end(code, reason))) : Effect.void
  }

  const start = Effect.fn("Previews.start")(
    function* (input: StartPreview, machine: string | null) {
      const { name, password, ttlSeconds = 28800 } = input
      const hash = password === undefined ? null : yield* Effect.promise(() => Bun.password.hash(password, "argon2id"))
      const id = "p_" + Base64Url.encode(yield* randomBytes(12))
      const label = name ?? Hex.encode(yield* randomBytes(10))
      const ticket = Base64Url.encode(yield* randomBytes(32))
      const tokenHash = yield* digest(ticket)
      const expires = yield* db.withTransaction(
        Effect.gen(function* () {
          // Body decoding and password hashing can outlive a machine. Check again immediately before writing.
          if (machine !== null && !(yield* db`SELECT 1 FROM machines WHERE id=${machine}`).length)
            return yield* new ApiError(403, "Machine revoked")
          const now = yield* Clock.currentTimeMillis
          const end = ttlSeconds === null ? null : now + ttlSeconds * 1000
          if (end !== null && Option.isNone(DateTime.make(end)))
            return yield* new ApiError(400, "Preview lifetime exceeds the supported date range")
          yield* expire(now)
          // Only a new run under the same name replaces a ticket. IDs never overlap DNS names.
          yield* db`
            INSERT INTO preview_tickets(id,label,digest,machine,password,expires)
            VALUES (${id},${label},${tokenHash},${machine},${hash},${end ?? 0})
            ON CONFLICT(label) DO UPDATE SET id=excluded.id,digest=excluded.digest,machine=excluded.machine,
              password=excluded.password,expires=excluded.expires
          `
          yield* retire(label, Close.Replaced, "replaced by another run")
          return end
        })
      )
      const connectUrl = new URL("/_connect", origin)
      connectUrl.protocol = origin.protocol === "https:" ? "wss:" : "ws:"
      return {
        id,
        label,
        ticket,
        url: url(label),
        expiresAt: expires === null ? null : DateTime.formatIso(DateTime.makeUnsafe(expires)),
        connectUrl: connectUrl.href
      } satisfies StartedPreview
    },
    Effect.catchTag("SqlError", Effect.die)
  )

  function revoke(machine: string) {
    // The machines foreign key has already removed the persistent tickets.
    for (const lease of live.values()) if (lease.machine === machine) lease.end(Close.Stopped, "machine revoked")
  }

  function list() {
    return Array.from(live.values(), (lease: Lease) => lease.summary)
  }

  const stop = Effect.fn("Previews.stop")(
    function* (key: string) {
      const [row] = yield* db<{ label: string }>`
        DELETE FROM preview_tickets WHERE id=${key} OR label=${key} RETURNING label
      `
      if (!row) return yield* new ApiError(404, "Preview not found")
      yield* retire(row.label, Close.Stopped, "stopped")
    },
    db.withTransaction,
    Effect.catchTag("SqlError", Effect.die)
  )

  return { verify, url, list, start, stop, revoke }
}, Effect.orDie)

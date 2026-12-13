import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const ErrorResponse = Schema.Struct({ error: Schema.String })

/** A failure whose message may be shown by the dashboard and CLI. */
export class ApiError extends Data.TaggedError("ApiError")<{ readonly status: number; readonly message: string }> {
  constructor(status: number, message: string) {
    super({ status, message })
  }
}

// Synchronous checks may throw. Only deliberate protocol failures belong in the error channel.
export function validate<A>(run: () => A) {
  return Effect.try({
    try: run,
    catch(error) {
      if (error instanceof ApiError) return error
      throw error
    }
  })
}

// Only this specific 503 guarantees that the publication transaction rolled back.
export const PublicationBusy = "Publication database is busy"

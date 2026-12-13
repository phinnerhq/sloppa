import { test } from "bun:test"

import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"

export function testScene(name: string, run: () => Generator<Effect.Effect<unknown, never, Scope.Scope>, void>) {
  test(name, () => Effect.gen(run).pipe(Effect.scoped, Effect.runSync))
}

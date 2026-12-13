import { expect, test } from "bun:test"

import { calver } from "../scripts/version.ts"

const january = Date.parse("2027-01-01T01:00:00+01:00") / 1000

test("CalVer uses the UTC commit month without moving backwards", () => {
  expect(calver(january, [], true)).toBe("2027.1.0")
  expect(calver(january, ["2.0.3"], false)).toBe("2027.1.0-dev")
  expect(calver(january - 1, ["2026.12.4"], true)).toBe("2026.12.5")
  expect(calver(january, ["2026.12.4"], true)).toBe("2027.1.0")
  expect(calver(january, ["2027.1.9"], false)).toBe("2027.1.10-dev")
  expect(calver(january, ["2027.2.0"], true)).toBe("2027.2.1")
})

test("backports and multiple tags use the highest reachable version", () => {
  expect(calver(january, ["2027.1.10", "2027.1.9", "2026.12.11"], true)).toBe("2027.1.11")
  expect(calver(january, ["2027.1.2-rc.1"], true)).toBe("2027.1.2")
  expect(calver(january, ["2027.1.2-rc.1", "2027.1.2"], true)).toBe("2027.1.3")
})

test("malformed versions never become release names", () => {
  for (const value of ["2027.bad", "2027.01.0", "2027.1.0-rc_1", "2027.1.0-.bad", "2027.1.0-rc..1"])
    expect(() => calver(january, [value], true)).toThrow("Invalid version")
})

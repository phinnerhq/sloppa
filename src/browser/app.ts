import * as Effect from "effect/Effect"
import { FetchHttpClient, HttpClientError } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

import { AuthApi, ChangePassword, Login } from "../contract/auth.ts"
import { PreviewsApi } from "../contract/previews.ts"
import { mountSettings } from "../settings/index.ts"
import { mountPublications } from "../web/app.ts"
import { get } from "./dom.ts"
import { decorate } from "./floppa.ts"

const Api = AuthApi.addHttpApi(PreviewsApi)
type Client = HttpApiClient.ForApi<typeof Api>
const decodeLogin = Schema.decodeUnknownEffect(Login)
const decodePassword = Schema.decodeUnknownEffect(ChangePassword)
const form = get<HTMLFormElement>("#login")
const password = get<HTMLFormElement>("#password")

function launch<A, E>(operation: Effect.Effect<A, E>) {
  Effect.runFork(
    operation.pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          get("#error").hidden = false
        })
      )
    )
  )
}

const login = Effect.fn("Dashboard.login")(
  function* ({ auth }: Client) {
    const button = get<HTMLButtonElement>("#login button")
    button.disabled = true
    const payload = yield* decodeLogin(Object.fromEntries(new FormData(form)))
    const response = yield* auth.login({ payload, responseMode: "response-only" })
    if (response.status === 204) return location.reload()
    get("#headline").textContent = response.status === 429 ? "too many tries" : "wrong username or password"
  },
  Effect.ensuring(
    Effect.sync(() => {
      get<HTMLButtonElement>("#login button").disabled = false
    })
  )
)

const change = Effect.fn("Dashboard.changePassword")(function* ({ auth }: Client) {
  const fields = new FormData(password)
  const status = get("#password [role=status]")
  if (fields.get("next") !== fields.get("again")) {
    status.textContent = "the new passwords differ"
    return
  }
  const payload = yield* decodePassword(Object.fromEntries(fields))
  const response = yield* auth.password({ payload, responseMode: "response-only" })
  if (response.status === 204) password.reset()
  status.textContent =
    response.status === 204
      ? "password changed"
      : response.status === 401
        ? "that's not the current password"
        : "couldn't change password"
})

function menus(client: Client, username: string) {
  get("header nav").hidden = false
  get("#username").textContent = username
  get<HTMLInputElement>("#password [name=username]").value = username
  get("#logout").onclick = () => launch(Effect.map(client.auth.logout({}), () => location.assign("/")))
  password.onsubmit = (event) => {
    event.preventDefault()
    launch(change(client))
  }
  for (const id of ["machines", "previews", "account"] as const) {
    const target = get("#" + id)
    const button = get('[popovertarget="' + id + '"]')
    const place = () => {
      const rect = button.getBoundingClientRect()
      const top = rect.bottom + 10
      target.style.top = top + "px"
      target.style.setProperty("--room", Math.max(100, innerHeight - top - 10) + "px")
      target.style.left =
        Math.max(12, Math.min(innerWidth - target.offsetWidth - 12, rect.right - target.offsetWidth)) + "px"
    }
    let unmount: (() => void) | undefined
    if (id === "account") target.addEventListener("beforetoggle", () => password.reset())
    target.addEventListener("toggle", () => {
      if (target.matches(":popover-open")) {
        if (id !== "account") unmount = mountSettings(target, id)
        place()
        window.addEventListener("resize", place)
        window.addEventListener("scroll", place)
      } else {
        window.removeEventListener("resize", place)
        window.removeEventListener("scroll", place)
        unmount?.()
      }
    })
  }
  const live = get("#live")
  const refresh = Effect.gen(function* () {
    if (document.hidden) return
    const { previews } = yield* client.previews.previews({})
    live.textContent = String(previews.length)
    live.hidden = previews.length === 0
  }).pipe(
    Effect.catch(() =>
      Effect.sync(() => {
        live.hidden = true
      })
    )
  )
  launch(Effect.repeat(refresh, Schedule.spaced("15 seconds")))
}

const start = Effect.gen(function* () {
  decorate()
  const client = yield* HttpApiClient.make(Api)
  const response = yield* Effect.result(client.auth.session({}))
  const root = get("main")
  const section = location.pathname.slice(1)
  get("footer").hidden = false
  if (response._tag === "Success") {
    const { origin, username } = response.success
    menus(client, username)
    if (section === "agents" || section === "machines" || section === "previews") {
      root.hidden = false
      root.classList.add("settings")
      mountSettings(root, section)
      return
    }
    if (section !== "credits") {
      root.id = "publications"
      root.hidden = false
      mountPublications(root, origin)
      return
    }
  }
  if (section === "credits") {
    root.append(get<HTMLTemplateElement>("#credits").content)
    root.hidden = false
  } else if (
    response._tag === "Failure" &&
    HttpClientError.isHttpClientError(response.failure) &&
    response.failure.response?.status === 401
  ) {
    form.hidden = false
    get("#login input").focus()
    form.onsubmit = (event) => {
      event.preventDefault()
      launch(login(client))
    }
  } else if (response._tag === "Failure") return yield* response.failure
})
launch(start.pipe(Effect.provide(FetchHttpClient.layer)))

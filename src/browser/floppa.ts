import { OverlayScrollbars } from "overlayscrollbars"

import { get } from "./dom.ts"

const TILE = 520
function doodles() {
  const grid = get(".doodles > div")
  const size = Math.min(innerWidth, innerHeight) >= TILE * 1.125 ? TILE : TILE / 2
  const columns = Math.ceil(innerWidth / size) + TILE / size
  const rows = Math.ceil(innerHeight / size) + TILE / size
  grid.style.gridTemplateColumns = "repeat(" + columns + ", " + size + "px)"
  grid.style.gridAutoRows = size + "px"
  while (grid.childElementCount > columns * rows) grid.lastElementChild?.remove()
  for (let i = 0; i < columns * rows; i++) {
    const cell = grid.children[i] ?? grid.appendChild(document.createElement("div"))
    if (cell instanceof HTMLElement)
      cell.style.backgroundPosition = -((i % columns) % 2) * size + "px " + -(Math.floor(i / columns) % 2) * size + "px"
  }
}

const tricks = ["animate-flop", "animate-squish", "animate-spin-flop"]
export function decorate() {
  OverlayScrollbars(document.body, {
    scrollbars: { theme: "os-theme-sloppa", autoHide: "move", autoHideDelay: 900, clickScroll: true }
  })
  doodles()
  window.addEventListener("resize", doodles)
  document.addEventListener("mouseover", ({ target }) => {
    if (!(target instanceof HTMLImageElement) || !target.matches('img[src^="/floppa/"]:not(.animate-flop-loop)')) return
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || tricks.some((t) => target.classList.contains(t)))
      return
    const pool = tricks.filter((trick) => trick !== target.dataset["last"])
    const trick = pool[Math.floor(Math.random() * pool.length)]
    if (!trick) return
    target.classList.add(trick)
    target.dataset["last"] = trick
    target.addEventListener("animationend", () => target.classList.remove(trick), { once: true })
  })
}

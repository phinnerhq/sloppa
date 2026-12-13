export function get<E extends HTMLElement = HTMLElement>(selector: string) {
  const element = document.querySelector<E>(selector)
  if (!element) throw new Error("Missing dashboard element " + selector)
  return element
}

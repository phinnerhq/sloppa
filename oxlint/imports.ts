import * as NodeModule from "node:module"

import { defineRule, type ESTree } from "@oxlint/plugins"

const aliases = new Map([
  ["assert/strict", "Assert"],
  ["fs/promises", "FSP"],
  ["fs", "FS"],
  ["ffi", "FFI"],
  ["os", "OS"],
  ["url", "URL"],
  ["vm", "VM"]
])

// Bun also reports its own modules and bundled npm packages as built-ins.
function isNodeBuiltin(path: string) {
  return path !== "bun" && !path.startsWith("bun:") && path !== "ws" && path !== "undici" && NodeModule.isBuiltin(path)
}

function nodeName(path: string) {
  const name =
    aliases.get(path) ??
    path
      .split(/[/_-]/)
      .map((part) => aliases.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1))
      .join("")
  return "Node" + name
}

function effectName(path: string) {
  // Keep the grouped APIs (effect/http, effect/ui, …) and pipe / flow named.
  return path === "effect/Function" ? undefined : /\/([A-Z]\w*)$/.exec(path)?.[1]
}

export const namespaceImports = defineRule({
  create(context) {
    function requireDirectImport(node: ESTree.Node, path: unknown) {
      if (typeof path === "string" && (isNodeBuiltin(path) || /^(?:node:|effect(?:\/|$)|@effect\/)/.test(path)))
        context.report({
          node,
          message: "Import " + path + " directly with a static import so its origin stays visible."
        })
    }

    return {
      ExportAllDeclaration(node) {
        requireDirectImport(node, node.source.value)
      },
      ExportNamedDeclaration(node) {
        requireDirectImport(node, node.source?.value)
      },
      ImportExpression(node) {
        if (node.source.type === "Literal") requireDirectImport(node, node.source.value)
      },
      ImportDeclaration(node) {
        const path = node.source.value
        if (path === "effect") {
          context.report({
            node,
            message: 'Import each Effect namespace from its own module, e.g. import * as Schema from "effect/Schema".'
          })
          return
        }
        const builtin = path.startsWith("node:") || isNodeBuiltin(path)
        if (!builtin && !/^(?:effect\/|@effect\/)/.test(path)) return
        const source = builtin && !path.startsWith("node:") ? "node:" + path : path
        const name = builtin ? nodeName(source.slice(5)) : effectName(path)
        if (!name) {
          if (node.specifiers.some((spec) => spec.type !== "ImportSpecifier")) {
            context.report({ node, message: `Use named imports from ${path}.` })
          }
          return
        }
        const [first, ...others] = node.specifiers
        if (
          source !== path ||
          first?.type !== "ImportNamespaceSpecifier" ||
          others.length ||
          first.local.name !== name
        ) {
          context.report({ node, message: `Use import * as ${name} from "${source}".` })
        }
      }
    }
  }
})

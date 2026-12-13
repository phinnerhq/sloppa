import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins"

function effectMember(source: SourceCode, node: ESTree.Node, module: string) {
  if (node.type !== "MemberExpression" || node.computed || node.object.type !== "Identifier") return
  const ref = source.getScope(node).references.find(({ identifier }) => identifier === node.object)
  const imported = ref?.resolved?.defs[0]?.parent
  if (imported?.type === "ImportDeclaration" && imported.source.value === "effect/" + module) {
    return node.property.name
  }
  return undefined
}

const compiler = /^(is|asserts|(?:decode|encode)(?:Unknown)?(?:Effect|Exit|Option|Promise|Result|Sync))$/

// Only lift module bindings, literals and Schema constructors. A caller may select
// a codec or parse options at runtime, even inside a Schema.Struct or Schema.Array.
function isStatic(source: SourceCode, node: ESTree.Node): boolean {
  if (node.type === "Literal") return true
  if (node.type === "Identifier") {
    return source
      .getScope(node)
      .references.some(({ identifier, resolved }) => identifier === node && resolved?.scope.type === "module")
  }
  if (node.type === "MemberExpression") return !node.computed && isStatic(source, node.object)
  if (node.type === "CallExpression") {
    return !!effectMember(source, node.callee, "Schema") && node.arguments.every((arg) => isStatic(source, arg))
  }
  if (node.type === "ObjectExpression") {
    return node.properties.every((prop) => prop.type === "Property" && !prop.computed && isStatic(source, prop.value))
  }
  if (node.type === "ArrayExpression") return node.elements.every((elem) => elem !== null && isStatic(source, elem))
  return false
}

export const noInlineSchemaCompile = defineRule({
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node
        if (callee.type !== "MemberExpression" || callee.computed || !compiler.test(callee.property.name)) return
        const method = effectMember(context.sourceCode, callee, "Schema")
        if (!method || context.sourceCode.getScope(node).variableScope.type !== "function") return
        if (!node.arguments.every((arg) => isStatic(context.sourceCode, arg))) return
        context.report({ node, message: `Compile Schema.${method} once at module scope and reuse the result.` })
      }
    }
  }
})

export const preferEffectFn = defineRule({
  create(context) {
    function check(node: ESTree.Function | ESTree.ArrowFunctionExpression) {
      if (node.async || node.generator || !node.body) return
      const { parent } = node
      if (
        node.type !== "FunctionDeclaration" &&
        parent.type !== "VariableDeclarator" &&
        parent.type !== "MethodDefinition" &&
        parent.type !== "PropertyDefinition" &&
        !(parent.type === "Property" && parent.parent.parent?.type !== "CallExpression")
      )
        return

      let value: ESTree.Expression | null
      if (node.body.type === "BlockStatement") {
        const [first, ...rest] = node.body.body
        if (first?.type !== "ReturnStatement" || rest.length) return
        value = first.argument
      } else {
        value = node.body
      }
      while (
        value?.type === "CallExpression" &&
        value.callee.type === "MemberExpression" &&
        !value.callee.computed &&
        value.callee.property.name === "pipe"
      )
        value = value.callee.object
      if (value?.type === "CallExpression" && effectMember(context.sourceCode, value.callee, "Effect") === "gen") {
        context.report({
          node,
          message: 'Use Effect.fn("Service.operation") for reusable generators. Reserve Effect.gen for inline programs.'
        })
      }
    }
    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
      CallExpression(node) {
        const name = effectMember(context.sourceCode, node.callee, "Effect")
        if (name !== "fn" && name !== "fnUntraced") return
        const first = node.arguments[0]
        if (name === "fn" && first?.type === "Literal" && typeof first.value === "string" && first.value.trim()) return
        context.report({ node, message: 'Name this operation with Effect.fn("Service.operation").' })
      }
    }
  }
})

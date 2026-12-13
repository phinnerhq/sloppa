import { defineRule, type ESTree } from "@oxlint/plugins"

function declaration(node: ESTree.Statement) {
  return node.type === "ExportNamedDeclaration" ? node.declaration : node
}

function definesConst(node: ESTree.Statement, name: string) {
  const decl = declaration(node)
  return (
    decl?.type === "VariableDeclaration" &&
    decl.kind === "const" &&
    decl.declarations.some(({ id }) => id.type === "Identifier" && id.name === name)
  )
}

function service(node: ESTree.Statement) {
  const decl = declaration(node)
  if (decl?.type !== "ClassDeclaration" || !decl.id) return
  const base = decl.superClass
  if (base?.type !== "CallExpression" || base.callee.type !== "CallExpression") return
  const { callee, typeArguments } = base.callee
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.object.type !== "Identifier" ||
    callee.object.name !== "Context" ||
    callee.property.name !== "Service"
  )
    return
  return { name: decl.id.name, id: base.arguments[0], shape: typeArguments?.params[1] }
}

export const serviceModuleShape = defineRule({
  create(context) {
    return {
      Program({ body }) {
        const services = body.flatMap((node, index) => {
          const info = service(node)
          return info ? [{ ...info, node, index }] : []
        })
        const [first, ...rest] = services
        if (!first) return
        for (const { node } of rest) context.report({ node, message: "Put each service in its own module." })
        const { name, id, index, shape, node } = first
        const expected = "sloppa/server/" + name
        if (node.type !== "ExportNamedDeclaration") context.report({ node, message: `Export ${name}.` })
        if (id?.type !== "Literal" || id.value !== expected) {
          context.report({ node: id ?? node, message: `Give this service the literal ID "${expected}".` })
        }
        const hasShape = body.slice(0, index).some((item) => {
          const decl = declaration(item)
          return (
            (decl?.type === "TSInterfaceDeclaration" || decl?.type === "TSTypeAliasDeclaration") &&
            decl.id.name === "Shape"
          )
        })
        if (
          !hasShape ||
          shape?.type !== "TSTypeReference" ||
          shape.typeName.type !== "Identifier" ||
          shape.typeName.name !== "Shape"
        ) {
          context.report({ node, message: `Declare Shape above the class and extend Context.Service<${name}, Shape>.` })
        }
        const make = body.findIndex((item) => {
          const decl = declaration(item)
          return definesConst(item, "make") || (decl?.type === "FunctionDeclaration" && decl.id?.name === "make")
        })
        if (make < index) context.report({ node, message: `Define make below ${name}.` })
        const layer = body.findIndex((item) => item.type === "ExportNamedDeclaration" && definesConst(item, "layer"))
        if (layer < Math.max(index, make)) context.report({ node, message: "Declare export const layer after make." })
      }
    }
  }
})

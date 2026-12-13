import { definePlugin, defineRule } from "@oxlint/plugins"

import { noInlineSchemaCompile, preferEffectFn } from "./effect.ts"
import { namespaceImports } from "./imports.ts"
import { serviceModuleShape } from "./service.ts"

const requireSuppressionReason = defineRule({
  create(context) {
    return {
      Program() {
        for (const directive of context.sourceCode.getDisableDirectives().directives) {
          if (directive.type === "enable" || directive.justification.trim()) continue
          context.report({
            loc: directive.node.loc,
            message: 'Explain the false positive after " -- " on the suppression.'
          })
        }
      }
    }
  }
})

const completeTests = defineRule({
  create(context) {
    return {
      MemberExpression(node) {
        if (node.computed || node.object.type !== "Identifier") return
        if (!["skip", "only", "todo", "skipIf", "if"].includes(node.property.name)) return
        const ref = context.sourceCode.getScope(node).references.find(({ identifier }) => identifier === node.object)
        const binding = ref?.resolved?.defs[0]
        if (binding?.parent?.type !== "ImportDeclaration" || binding.parent.source.value !== "bun:test") return
        if (binding.node.type !== "ImportSpecifier" || binding.node.imported.type !== "Identifier") return
        if (["it", "test", "describe"].includes(binding.node.imported.name))
          context.report({ node, message: "Run the complete Bun suite in CI." })
      }
    }
  }
})

export default definePlugin({
  meta: { name: "sloppa" },
  rules: {
    "complete-tests": completeTests,
    "namespace-imports": namespaceImports,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "prefer-effect-fn": preferEffectFn,
    "require-suppression-reason": requireSuppressionReason,
    "service-module-shape": serviceModuleShape
  }
})

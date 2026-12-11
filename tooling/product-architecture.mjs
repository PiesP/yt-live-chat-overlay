import { definePlugin, defineRule } from 'vite-plus/lint/plugins';

const useComposition = defineRule({
  meta: {
    messages: {
      compose: 'Use composition for product behavior. Direct native Error subclasses are allowed.',
    },
  },
  create(context) {
    function checkClass({ superClass }) {
      if (!superClass) return;
      if (
        superClass.type === 'Identifier' &&
        superClass.name === 'Error' &&
        context.sourceCode.isGlobalReference(superClass)
      )
        return;
      context.report({ node: superClass, messageId: 'compose' });
    }

    return { ClassDeclaration: checkClass, ClassExpression: checkClass };
  },
});

export default definePlugin({
  meta: { name: 'product-architecture' },
  rules: { 'use-composition': useComposition },
});

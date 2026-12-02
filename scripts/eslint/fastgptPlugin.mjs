// @ts-check

import ts from 'typescript';
import { findBlockedPrivateDalImportsInSource } from '../../packages/dal/privateBoundary.mjs';
import { createNoParallelTxSessionRule } from './noParallelTxSession.mjs';

const DAL_PRIVATE_BOUNDARY_MESSAGE =
  '禁止越界导入 DAL 私有实现（repos/*/mongo|oceanbase|_catalog 或业务层直连 db/mongo|oceanbase），请改用公开的 .../repo 或 .../repo.type。';

const NATIVE_TITLE_BLOCKED_ELEMENTS = new Set([
  'Box',
  'Text',
  'Flex',
  'Td',
  'Th',
  'span',
  'div',
  'p'
]);

const DAL_UNKNOWN_WRAPPER_METHODS = new Set([
  'optional',
  'nullable',
  'nullish',
  'meta',
  'describe',
  'readonly',
  'brand'
]);

/**
 * 判断 AST 节点是否为 `z.unknown()`（允许外层套 `.optional()` / `.nullable()` / `.meta(...)` 等修饰链），
 * 但不包含 `z.array(z.unknown())` 或 `z.record(..., z.unknown())` 等元素级容器。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isDirectZodUnknownExpr = (node) => {
  let current = node;
  while (
    current &&
    current.type === 'CallExpression' &&
    current.callee?.type === 'MemberExpression' &&
    !current.callee.computed &&
    current.callee.property?.type === 'Identifier'
  ) {
    const methodName = current.callee.property.name;
    if (
      methodName === 'unknown' &&
      current.callee.object?.type === 'Identifier' &&
      current.callee.object.name === 'z'
    ) {
      return true;
    }
    if (DAL_UNKNOWN_WRAPPER_METHODS.has(methodName)) {
      current = current.callee.object;
      continue;
    }
    return false;
  }
  return false;
};

/**
 * 提取对象字面量属性的静态键名（支持标识符与字符串字面量）。
 *
 * @param {any} prop
 * @returns {string | undefined}
 */
const getStaticPropertyName = (prop) => {
  if (!prop || prop.type !== 'Property' || prop.computed) {
    return undefined;
  }
  if (prop.key?.type === 'Identifier') {
    return prop.key.name;
  }
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') {
    return prop.key.value;
  }
  return undefined;
};

/**
 * 复用 `privateBoundary.mjs` 的 TypeScript AST 提取器精确校验静态/类型/动态导入与重导出，
 * 确保 ESLint 规则与 CI 静态扫描保持完全一致的语法覆盖与作用域边界。
 *
 * @type {import('eslint').Rule.RuleModule}
 */
const noPrivateDalRepoImportsRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow importing private DAL repository mongo/oceanbase implementations'
    },
    schema: []
  },
  create: (context) => ({
    Program: () => {
      const content = context.sourceCode?.text ?? context.getSourceCode().text;
      const violations = findBlockedPrivateDalImportsInSource({
        filePath: context.filename,
        content,
        ts
      });
      for (const violation of violations) {
        context.report({
          loc: violation.loc,
          message: DAL_PRIVATE_BOUNDARY_MESSAGE
        });
      }
    }
  })
};

/** @type {import('eslint').Rule.RuleModule} */
const noZodCoerceNumberRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow z.coerce.number() in favor of NumSchema / IntSchema'
    },
    schema: []
  },
  create: (context) => ({
    'CallExpression[callee.type="MemberExpression"][callee.computed=false][callee.property.name="number"][callee.object.type="MemberExpression"][callee.object.computed=false][callee.object.property.name="coerce"][callee.object.object.type="Identifier"][callee.object.object.name="z"]'(
      node
    ) {
      context.report({
        node,
        message:
          "禁止直接使用 z.coerce.number()（会把 ''、null、false 静默转为 0），请改用 @fastgpt/global/common/zod 中的 NumSchema 或 IntSchema。"
      });
    }
  })
};

/** @type {import('eslint').Rule.RuleModule} */
const noDalRootZodUnknownRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow top-level z.unknown() bypassing DAL repository read/write schema validation'
    },
    schema: []
  },
  create: (context) => ({
    VariableDeclarator(node) {
      if (isDirectZodUnknownExpr(node.init)) {
        context.report({
          node: node.init,
          message:
            'DAL 仓储 Schema 禁止使用顶层 z.unknown() 绕过读写归一化校验，请声明具体字段契约。'
        });
      }
    },
    Property(node) {
      const keyName = getStaticPropertyName(node);
      if (
        (keyName === 'readSchema' || keyName === 'writeSchema' || keyName === 'schema') &&
        isDirectZodUnknownExpr(node.value)
      ) {
        context.report({
          node: node.value,
          message: 'DAL 仓储读写契约禁止传入顶层 z.unknown() 绕过出口校验，请声明具体字段 Schema。'
        });
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      const isParseCall =
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property?.type === 'Identifier' &&
        (callee.property.name === 'parseRow' || callee.property.name === 'parseList');
      if (!isParseCall) return;

      for (const arg of node.arguments) {
        if (isDirectZodUnknownExpr(arg)) {
          context.report({
            node: arg,
            message:
              'DAL 仓储 parseRow/parseList 禁止使用顶层 z.unknown() 绕过出口校验，请声明具体字段 Schema。'
          });
        }
      }
    }
  })
};

/** @type {import('eslint').Rule.RuleModule} */
const noMongoLookupMixedRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow mixing localField/foreignField with pipeline in MongoDB $lookup (FCV 4.4 incompatible)'
    },
    schema: []
  },
  create: (context) => ({
    Property(node) {
      if (getStaticPropertyName(node) !== '$lookup') return;
      if (node.value?.type !== 'ObjectExpression') return;

      /** @type {any[]} */
      const pipelineProps = [];
      /** @type {any[]} */
      const localOrForeignProps = [];

      for (const prop of node.value.properties) {
        const key = getStaticPropertyName(prop);
        if (key === 'pipeline') pipelineProps.push(prop);
        if (key === 'localField' || key === 'foreignField') localOrForeignProps.push(prop);
      }

      if (pipelineProps.length > 0 && localOrForeignProps.length > 0) {
        // 报告在参与冲突的每个属性节点上，确保多行 $lookup 按任意顺序增量新增冲突字段时均命中 diff 行级门禁。
        for (const conflictProp of [...localOrForeignProps, ...pipelineProps]) {
          context.report({
            node: conflictProp,
            message:
              'MongoDB 4.4 / FCV=4.4 禁止在同一个 $lookup 中混用 localField/foreignField 与 pipeline，请改用 let + pipeline + $match($expr)。'
          });
        }
      }
    }
  })
};

/**
 * 剥离 TypeScript 类型断言 / satisfies / 非空断言包装，还原底层运行时表达式。
 *
 * @param {any} node
 * @returns {any}
 */
const unwrapTsExpression = (node) => {
  let current = node;
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSNonNullExpression')
  ) {
    current = current.expression;
  }
  return current;
};

/**
 * 判断 AST 节点是否为静态字符串字面量（普通字符串或无插值模板字符串）。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isStaticStringExpr = (node) =>
  (node?.type === 'Literal' && typeof node.value === 'string') ||
  (node?.type === 'TemplateLiteral' && node.expressions.length === 0);

/**
 * 判断类型断言节点是否为 `as const` / `<const>`。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isConstAssertion = (node) =>
  node?.typeAnnotation?.type === 'TSTypeReference' &&
  node.typeAnnotation.typeName?.type === 'Identifier' &&
  node.typeAnnotation.typeName.name === 'const';

/**
 * 判断文件是否为环境声明文件（`.d.ts` / `.d.mts` / `.d.cts`）。
 *
 * @param {string} filename
 * @returns {boolean}
 */
const isAmbientDeclarationFile = (filename) => /\.d\.[cm]?ts$/i.test(filename);

/**
 * 判断接口声明是否位于必须通过 `interface` 实现声明合并的 `declare global` / `declare module` / `declare namespace` 块内。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isInsideDeclarationMergingBlock = (node) => {
  let parent = node.parent;
  while (parent) {
    if (
      parent.type === 'TSModuleDeclaration' &&
      (parent.kind === 'global' || parent.global === true || parent.declare === true)
    ) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
};

/** @type {import('eslint').Rule.RuleModule} */
const noDynamicImportAsStringRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow widening static dynamic import specifiers via type casts'
    },
    schema: []
  },
  create: (context) => ({
    ImportExpression(node) {
      let current = node.source;
      let hasWideningCast = false;

      while (
        current &&
        (current.type === 'TSAsExpression' ||
          current.type === 'TSTypeAssertion' ||
          current.type === 'TSSatisfiesExpression' ||
          current.type === 'TSNonNullExpression')
      ) {
        if (
          (current.type === 'TSAsExpression' || current.type === 'TSTypeAssertion') &&
          !isConstAssertion(current)
        ) {
          hasWideningCast = true;
        }
        current = current.expression;
      }

      if (hasWideningCast && isStaticStringExpr(current)) {
        context.report({
          node: node.source,
          message:
            '禁止通过 import("pkg" as string) 等类型强转绕过模块类型检查，请直接引入目标模块并保留完整类型契约。'
        });
      }
    }
  })
};

/** @type {import('eslint').Rule.RuleModule} */
const preferTypeOverInterfaceRule = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Prefer `type` aliases over `interface` outside TypeScript declaration merging'
    },
    schema: []
  },
  create: (context) => {
    if (isAmbientDeclarationFile(context.filename)) {
      return {};
    }

    return {
      TSInterfaceDeclaration(node) {
        if (isInsideDeclarationMergingBlock(node)) return;

        context.report({
          node: node.id ?? node,
          message:
            '统一使用 type 替代 interface 声明类型（仅 declare global / declare module / .d.ts 声明合并场景除外）。'
        });
      }
    };
  }
};

/** @type {import('eslint').Rule.RuleModule} */
const noDynamicI18nKeyRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow template interpolation, string concatenation, or ternary expressions in i18n keys'
    },
    schema: []
  },
  create: (context) => ({
    CallExpression(node) {
      const callee = node.callee;
      const isTranslateCall =
        (callee?.type === 'Identifier' && (callee.name === 't' || callee.name === 'i18nT')) ||
        (callee?.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object?.type === 'Identifier' &&
          callee.object.name === 'i18n' &&
          callee.property?.type === 'Identifier' &&
          callee.property.name === 't');

      if (!isTranslateCall || node.arguments.length === 0) return;

      const firstArg = unwrapTsExpression(node.arguments[0]);
      const isInterpolatedTemplate =
        firstArg?.type === 'TemplateLiteral' && firstArg.expressions.length > 0;
      const isStringConcat = firstArg?.type === 'BinaryExpression' && firstArg.operator === '+';
      const isConditional = firstArg?.type === 'ConditionalExpression';

      if (isInterpolatedTemplate || isStringConcat || isConditional) {
        context.report({
          node: firstArg,
          message:
            'i18n key 必须以完整静态字面量注册，禁止使用模板插值、字符串拼接或三元表达式构造 key（三元场景请改写为 cond ? t("a") : t("b")）。'
        });
      }
    }
  })
};

/** @type {import('eslint').Rule.RuleModule} */
const noNativeTitleTooltipRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow native title attribute on text/layout elements in favor of MyTooltip'
    },
    schema: []
  },
  create: (context) => ({
    JSXAttribute(node) {
      if (node.name?.type !== 'JSXIdentifier' || node.name.name !== 'title') return;
      const openingEl = node.parent;
      if (openingEl?.type !== 'JSXOpeningElement') return;
      if (openingEl.name?.type !== 'JSXIdentifier') return;
      if (!NATIVE_TITLE_BLOCKED_ELEMENTS.has(openingEl.name.name)) return;

      context.report({
        node,
        message:
          '禁止在文本或布局元素上使用原生 title 替代提示组件：单行截断文案请使用 <MyTooltip label={...} showOnlyWhenOverflow>，常规提示请使用 <MyTooltip label={...}>。'
      });
    }
  })
};

/** @type {import('eslint').ESLint.Plugin} */
export const fastgptEslintPlugin = {
  rules: {
    'no-private-dal-repo-imports': noPrivateDalRepoImportsRule,
    'no-parallel-tx-session': createNoParallelTxSessionRule(ts),
    'no-zod-coerce-number': noZodCoerceNumberRule,
    'no-dal-root-zod-unknown': noDalRootZodUnknownRule,
    'no-mongo-lookup-mixed': noMongoLookupMixedRule,
    'no-dynamic-import-as-string': noDynamicImportAsStringRule,
    'prefer-type-over-interface': preferTypeOverInterfaceRule,
    'no-dynamic-i18n-key': noDynamicI18nKeyRule,
    'no-native-title-tooltip': noNativeTitleTooltipRule
  }
};

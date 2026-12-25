// @ts-check

import fs from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import {
  findBlockedLegacyCommonMongoImportsInSource,
  findBlockedPrivateDalImportsInSource
} from '../../packages/dal/privateBoundary.mjs';
import { findDalContractPurityViolationsInSource } from '../../packages/dal/contractPurity.mjs';
import { createNoParallelTxSessionRule } from './noParallelTxSession.mjs';
import { noDirectS3DeleteRule } from './noDirectS3Delete.mjs';
import { noS3IoInTransactionRule } from './noS3IoInTransaction.mjs';
import { noRawZodEnumRule } from './noRawZodEnum.mjs';
import { noObNullSentinelColumnsRule } from './noObNullSentinelColumns.mjs';

const repoRequire = createRequire(import.meta.url);
const eslintRequire = createRequire(fs.realpathSync(repoRequire.resolve('eslint/package.json')));
const { ConfigCommentParser } = eslintRequire('@eslint/plugin-kit');
const eslintCommentParser = new ConfigCommentParser();

/** @type {{ parseForESLint: (code: string, options?: Record<string, unknown>) => { ast?: { comments?: any[] } } } | null} */
let cachedTsParser = null;
const getTsParser = () => {
  if (cachedTsParser) return cachedTsParser;
  const nextTsConfigs = repoRequire('eslint-config-next/typescript');
  const tsConfig = Array.isArray(nextTsConfigs)
    ? nextTsConfigs.find(
        (entry) => typeof entry?.languageOptions?.parser?.parseForESLint === 'function'
      )
    : null;
  cachedTsParser = tsConfig?.languageOptions?.parser ?? null;
  return cachedTsParser;
};

const DAL_PRIVATE_BOUNDARY_MESSAGE =
  '禁止越界导入 DAL 私有实现（repos/*/mongo|oceanbase|_catalog|_shared、业务层直连 db/mongo|oceanbase 或生产代码导入 testing/*），请改用公开的 .../repo 或 .../repo.type。';
const LEGACY_COMMON_MONGO_BOUNDARY_MESSAGE =
  '生产代码禁止新增或回流导入存量 @fastgpt/service/common/mongo，请改用 @fastgpt/dal（runInTransaction / DbSession / Repository）或 @fastgpt/global/common/string/entityId。';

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
 * @param {{
 *   description: string;
 *   message: string;
 *   findViolations: (params: {
 *     filePath: string;
 *     content: string;
 *     ts: typeof ts;
 *     repoRoot?: string;
 *   }) => Array<{ loc: any }>;
 * }} options
 * @returns {import('eslint').Rule.RuleModule}
 */
const createStaticImportBoundaryRule = ({ description, message, findViolations }) => ({
  meta: {
    type: 'problem',
    docs: { description },
    schema: []
  },
  create: (context) => ({
    Program: () => {
      const content = context.sourceCode?.text ?? context.getSourceCode().text;
      const violations = findViolations({
        filePath: context.filename,
        content,
        ts,
        repoRoot: context.cwd
      });
      for (const violation of violations) {
        context.report({
          loc: violation.loc,
          message
        });
      }
    }
  })
});

const noPrivateDalRepoImportsRule = createStaticImportBoundaryRule({
  description: 'Disallow importing private DAL repository mongo/oceanbase implementations',
  message: DAL_PRIVATE_BOUNDARY_MESSAGE,
  findViolations: findBlockedPrivateDalImportsInSource
});

const noLegacyCommonMongoImportsRule = createStaticImportBoundaryRule({
  description: 'Disallow importing legacy @fastgpt/service/common/mongo from production modules',
  message: LEGACY_COMMON_MONGO_BOUNDARY_MESSAGE,
  findViolations: findBlockedLegacyCommonMongoImportsInSource
});

/**
 * 复用 `contractPurity.mjs` 的单一 TypeScript AST 校验器，在 ESLint / IDE 实时拦截
 * DAL 契约文件（`repo.type.ts` / `_shared/*.ts`）中的驱动包导入、驱动类型标识符与 Mongo `$` 操作符。
 *
 * @type {import('eslint').Rule.RuleModule}
 */
const dalContractPurityRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Enforce database-driver agnostic purity on DAL repo.type.ts and _shared modules'
    },
    schema: []
  },
  create: (context) => ({
    Program: () => {
      const content = context.sourceCode?.text ?? context.getSourceCode().text;
      const violations = findDalContractPurityViolationsInSource({
        filePath: context.filename,
        content,
        ts
      });
      for (const violation of violations) {
        context.report({
          loc: violation.loc,
          message: violation.message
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
      description:
        'Disallow wrapping static dynamic import specifiers with TypeScript type expressions'
    },
    schema: []
  },
  create: (context) => ({
    ImportExpression(node) {
      const unwrapped = unwrapTsExpression(node.source);
      if (unwrapped !== node.source && isStaticStringExpr(unwrapped)) {
        context.report({
          node: node.source,
          message:
            '禁止对静态模块名添加 as / satisfies / ! 等 TypeScript 包装（会导致 import() 退化为 Promise<any> 绕过类型检查），请直接书写静态字面量。'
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

const REQUIRE_DISABLE_REASON_RULE_ID = 'fastgpt/require-eslint-disable-reason';
const NO_UNSAFE_TYPE_ASSERTION_RULE_ID = 'fastgpt/no-unsafe-type-assertion';
const MIN_DISABLE_REASON_LENGTH = 3;
const VALID_ESLINT_RULE_ID_RE = /^(?:@?[a-z0-9_.-]+\/)*[a-z0-9_.-]+$/i;
const INLINE_ESLINT_CONFIG_RE = /\/\*\s*eslint(?=\s)/;

/** @type {Map<string, string>} */
const pendingInlineConfigSourceByFile = new Map();

/**
 * 为多段离散触发的诊断（如跨行 `<unknown> JSON.parse(...) as Payload` 或 `JSON.parse(...) as T`）
 * 记录仅包含构成违规 token 所在行的离散行号集合，供 `lint:diff` 与变更行精确求交集，
 * 避免中间未改动实参行误报，也避免仅修改调用行/内层断言行时漏报。
 *
 * @type {Map<string, Map<string, number[]>>}
 */
const pendingTriggerLinesByFile = new Map();

/**
 * @param {{
 *   ruleId: string | null | undefined;
 *   line: number;
 *   column: number;
 *   endLine?: number;
 *   endColumn?: number;
 *   message: string;
 * }} info
 */
const buildMessageTriggerKey = ({ ruleId, line, column, endLine, endColumn, message }) =>
  `${ruleId ?? ''}:${line}:${column}:${endLine ?? ''}:${endColumn ?? ''}:${message}`;

/**
 * @param {{ start: { line: number; column: number }; end: { line: number; column: number } }[]} locs
 * @returns {number[]}
 */
const collectDiscreteLines = (locs) => {
  /** @type {Set<number>} */
  const lines = new Set();
  for (const loc of locs) {
    if (!loc?.start || !loc?.end) continue;
    for (let line = loc.start.line; line <= loc.end.line; line += 1) {
      lines.add(line);
    }
  }
  return [...lines].sort((a, b) => a - b);
};

/**
 * @param {string} filename
 * @param {{
 *   ruleId: string;
 *   loc: { start: { line: number; column: number }; end: { line: number; column: number } };
 *   message: string;
 *   triggerLines: number[];
 * }} entry
 */
const recordMessageTriggerLines = (filename, { ruleId, loc, message, triggerLines }) => {
  let fileMap = pendingTriggerLinesByFile.get(filename);
  if (!fileMap) {
    fileMap = new Map();
    pendingTriggerLinesByFile.set(filename, fileMap);
  }
  const key = buildMessageTriggerKey({
    ruleId,
    line: loc.start.line,
    column: loc.start.column + 1,
    endLine: loc.end.line,
    endColumn: loc.end.column + 1,
    message
  });
  fileMap.set(key, triggerLines);
};

/**
 * 复用 ESLint `ConfigCommentParser.parseListConfig` 语义校验单条禁用指令，返回违规提示或 `null`。
 *
 * @param {{ value: string; justification: string }} directive
 * @returns {string | null}
 */
const validateDisableDirective = ({ value, justification }) => {
  const parsedRuleIds = Object.keys(eslintCommentParser.parseListConfig(value));
  const validRules = parsedRuleIds.filter((item) => VALID_ESLINT_RULE_ID_RE.test(item));

  if (validRules.length === 0) {
    return '禁止无规则名的通配 eslint-disable，必须指定具体规则名并附带 "-- 原因说明"（至少 3 个字符）。';
  }
  if (validRules.includes(REQUIRE_DISABLE_REASON_RULE_ID)) {
    return `禁止通过行内注释禁用 ${REQUIRE_DISABLE_REASON_RULE_ID} 规则本身。`;
  }
  if (justification.trim().length < MIN_DISABLE_REASON_LENGTH) {
    return 'eslint-disable 必须在规则名后使用 "-- 原因说明"（至少 3 个字符）说明豁免理由。';
  }
  return null;
};

/**
 * 判断行内 `/* eslint ... *\/` 规则配置是否试图关闭或降级目标规则（非 error / 2）。
 *
 * @param {unknown} ruleConfig
 * @returns {boolean}
 */
const isDisablingOrDowngradingRule = (ruleConfig) => {
  const severity = Array.isArray(ruleConfig) ? ruleConfig[0] : ruleConfig;
  const normalized = typeof severity === 'string' ? severity.toLowerCase() : severity;
  return normalized !== 2 && normalized !== 'error';
};

/**
 * 仅在检测到 `/* eslint ... *\/` 行内配置注释时解析源码注释，用于阻断行内开关绕过。
 *
 * @param {string} sourceText
 * @param {string} filename
 * @returns {any[]}
 */
const parseCommentsForInlineGuard = (sourceText, filename) => {
  const parser = getTsParser();
  if (!parser) return [];

  const isJsxFile = /\.[cm]?[jt]sx$/i.test(filename);
  const parseWithJsx = (jsx) =>
    parser.parseForESLint(sourceText, {
      filePath: filename,
      jsx,
      comment: true,
      loc: true,
      range: true
    }).ast?.comments ?? [];

  try {
    return parseWithJsx(isJsxFile);
  } catch {
    // 匿名 `<input>` 可能包含 JSX，按需回退一次；若存在真实语法错误则由 ESLint 主流程报错。
    if (!isJsxFile && filename === '<input>') {
      try {
        return parseWithJsx(true);
      } catch {
        return [];
      }
    }
    return [];
  }
};

/**
 * 将 ESTree 注释位置转为 ESLint `LintMessage`（列号从 1 开始）。
 *
 * @param {{ start: { line: number; column: number }; end: { line: number; column: number } }} loc
 * @param {string} message
 */
const toGuardLintMessage = (loc, message) => ({
  ruleId: REQUIRE_DISABLE_REASON_RULE_ID,
  severity: /** @type {2} */ (2),
  message,
  line: loc.start.line,
  column: loc.start.column + 1,
  endLine: loc.end.line,
  endColumn: loc.end.column + 1
});

/** @type {import('eslint').Rule.RuleModule} */
const requireEslintDisableReasonRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require explicit rule names and a `-- reason` justification on all eslint-disable directives'
    },
    schema: []
  },
  create: (context) => ({
    Program() {
      const { directives } = context.sourceCode.getDisableDirectives();
      for (const directive of directives) {
        if (directive.type === 'enable' || !directive.node?.loc) continue;
        const message = validateDisableDirective(directive);
        if (message) {
          context.report({
            loc: directive.node.loc,
            message
          });
        }
      }
    }
  })
};

/**
 * 防止行内禁用指令（`/* eslint-disable *\/`、`// eslint-disable-line` 等）或行内规则开关
 * （`/* eslint fastgpt/require-eslint-disable-reason: off *\/`）绕过豁免理由门禁；
 * 仅拦截文件内篡改，不干扰 `eslint.config.mjs` 根配置对规则的显式开关控制。
 *
 * @type {import('eslint').Linter.Processor}
 */
const disableReasonGuardProcessor = {
  meta: {
    name: 'fastgpt/disable-reason-guard'
  },
  supportsAutofix: true,
  preprocess: (text, filename) => {
    pendingTriggerLinesByFile.delete(filename);
    if (INLINE_ESLINT_CONFIG_RE.test(text)) {
      pendingInlineConfigSourceByFile.set(filename, text);
    } else {
      pendingInlineConfigSourceByFile.delete(filename);
    }
    return [text];
  },
  postprocess: (messageLists, filename) => {
    const sourceText = pendingInlineConfigSourceByFile.get(filename);
    pendingInlineConfigSourceByFile.delete(filename);
    const triggerLinesMap = pendingTriggerLinesByFile.get(filename);
    pendingTriggerLinesByFile.delete(filename);

    const messages = (messageLists[0] ?? []).map((message) => {
      let nextMessage = message;
      if (
        nextMessage.ruleId === REQUIRE_DISABLE_REASON_RULE_ID &&
        Array.isArray(nextMessage.suppressions) &&
        nextMessage.suppressions.length > 0
      ) {
        const { suppressions: _suppressions, ...unsuppressed } = nextMessage;
        nextMessage = unsuppressed;
      }
      if (triggerLinesMap) {
        const triggerLines = triggerLinesMap.get(buildMessageTriggerKey(nextMessage));
        if (triggerLines && triggerLines.length > 0) {
          nextMessage = Object.assign({}, nextMessage, { triggerLines });
        }
      }
      return nextMessage;
    });

    if (!sourceText) return messages;

    const comments = parseCommentsForInlineGuard(sourceText, filename);
    if (comments.length === 0) return messages;

    const existingKeys = new Set(
      messages
        .filter(
          (message) => message.ruleId === REQUIRE_DISABLE_REASON_RULE_ID && message.severity === 2
        )
        .map((message) => `${message.line}:${message.column}:${message.message}`)
    );

    let hasInlineRuleTampering = false;
    for (const comment of comments) {
      if (comment.type !== 'Block' || !comment.loc) continue;
      const parsed = eslintCommentParser.parseDirective(comment.value);
      if (!parsed || parsed.label !== 'eslint') continue;

      const jsonConfig = eslintCommentParser.parseJSONLikeConfig(parsed.value);
      if (!jsonConfig.ok || !Object.hasOwn(jsonConfig.config, REQUIRE_DISABLE_REASON_RULE_ID)) {
        continue;
      }
      if (!isDisablingOrDowngradingRule(jsonConfig.config[REQUIRE_DISABLE_REASON_RULE_ID])) {
        continue;
      }

      hasInlineRuleTampering = true;
      const message = `禁止通过行内 /* eslint ... */ 配置关闭或降级 ${REQUIRE_DISABLE_REASON_RULE_ID} 规则。`;
      const key = `${comment.loc.start.line}:${comment.loc.start.column + 1}:${message}`;
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        messages.push(toGuardLintMessage(comment.loc, message));
      }
    }

    // 文件内 /* eslint ... */ 关闭或降级该规则时，规则本体会被跳过或降为 warn，此处以 error 级别补全校验。
    if (hasInlineRuleTampering) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].ruleId === REQUIRE_DISABLE_REASON_RULE_ID && messages[i].severity !== 2) {
          messages.splice(i, 1);
        }
      }
      for (const comment of comments) {
        if (comment.type === 'Shebang' || !comment.loc) continue;
        const parsed = eslintCommentParser.parseDirective(comment.value);
        if (!parsed) continue;

        const isDisableDirective =
          parsed.label === 'eslint-disable' ||
          parsed.label === 'eslint-disable-next-line' ||
          parsed.label === 'eslint-disable-line';
        if (!isDisableDirective) continue;
        if (comment.type === 'Line' && parsed.label === 'eslint-disable') continue;

        const violation = validateDisableDirective(parsed);
        if (!violation) continue;
        const key = `${comment.loc.start.line}:${comment.loc.start.column + 1}:${violation}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          messages.push(toGuardLintMessage(comment.loc, violation));
        }
      }
    }

    return messages;
  }
};

/**
 * 判断导入声明本身是否为声明级 `import type`（不含 `import { type X }`）。
 * 在 `verbatimModuleSyntax: true` 下，`import { type X }` 仍会产出 `import {} from '...'` 以保留模块加载副作用，
 * 因此不能与 `import type` 归为同组或改写为 `import type`。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isTypeOnlyImportDeclaration = (node) => node.importKind === 'type';

/**
 * 判断导入声明是否为「仅含内联 `type` 具名绑定」的声明（如 `import { type A } from '...'`）。
 * 在默认类型擦除模式下该语句会被整条擦除，若与后方含运行时值的 `import` 合并到前一条位置，会提前触发模块初始化；
 * 在 `verbatimModuleSyntax: true` 下它又会保留 `import {}`，因此需单独分组，仅同组内合并。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isInlineTypeOnlyNamedImportDeclaration = (node) =>
  node.importKind !== 'type' &&
  node.specifiers.length > 0 &&
  node.specifiers.every((spec) => spec.type === 'ImportSpecifier' && spec.importKind === 'type');

/**
 * 为导入声明计算去重分组键：
 * - 区分运行期值导入、仅内联 `type` 具名导入、声明级类型导入（默认/具名/命名空间）、运行期命名空间导入与纯副作用导入，
 *   同时保证在 `verbatimModuleSyntax: true` 与默认类型擦除两种编译模式下均不丢失模块加载副作用或改变模块首次初始化顺序，
 *   并避免 `TS1361` / `TS1363` 编译错误。
 *
 * @param {any} node
 * @returns {string | null}
 */
const getDuplicateImportGroupKey = (node) => {
  if ((node.attributes?.length ?? 0) > 0 || (node.assertions?.length ?? 0) > 0) {
    return null;
  }
  const source = node.source?.value;
  if (typeof source !== 'string') return null;

  if (node.specifiers.length === 0) {
    return `side-effect::${source}`;
  }
  if (isTypeOnlyImportDeclaration(node)) {
    if (node.specifiers.some((spec) => spec.type === 'ImportNamespaceSpecifier')) {
      return `type-namespace::${source}`;
    }
    const hasDefault = node.specifiers.some((spec) => spec.type === 'ImportDefaultSpecifier');
    return `${hasDefault ? 'type-default' : 'type-named'}::${source}`;
  }
  if (node.specifiers.some((spec) => spec.type === 'ImportNamespaceSpecifier')) {
    return `namespace::${source}`;
  }
  if (isInlineTypeOnlyNamedImportDeclaration(node)) {
    return `inline-type-named::${source}`;
  }
  return `value::${source}`;
};

/**
 * 提取具名导入项文本，自动去除冗余内联 `type` 修饰符以适配 `import type { ... }`。
 *
 * @param {any} spec
 * @param {boolean} stripInlineType
 * @returns {{ key: string; isType: boolean; text: string }}
 */
const formatNamedImportSpecifier = (spec, stripInlineType) => {
  const imported = spec.imported.type === 'Literal' ? spec.imported.raw : spec.imported.name;
  const local = spec.local.name;
  const isType = !stripInlineType && spec.importKind === 'type';
  const binding = imported === local ? local : `${imported} as ${local}`;
  return {
    key: `${imported}->${local}`,
    isType,
    text: isType ? `type ${binding}` : binding
  };
};

/**
 * 构建安全合并相邻两条同组重复 import 的 ESLint fixer；若存在内部注释或不可合并默认绑定则返回 `undefined`。
 *
 * @param {{
 *   sourceCode: import('eslint').SourceCode;
 *   first: any;
 *   second: any;
 *   groupKind: string;
 * }} params
 * @returns {import('eslint').Rule.ReportFixer | undefined}
 */
const createMergeDuplicateImportFixer = ({ sourceCode, first, second, groupKind }) => {
  if (
    sourceCode.getCommentsInside(first).length > 0 ||
    sourceCode.getCommentsInside(second).length > 0
  ) {
    return undefined;
  }

  const removeRangeFor = (node) => {
    const [start, end] = node.range;
    const text = sourceCode.text;
    let removeStart = start;
    let removeEnd = end;
    // 若该 import 独占一行，连同尾部换行一并移除，避免留下多余空行。
    while (removeStart > 0 && (text[removeStart - 1] === ' ' || text[removeStart - 1] === '\t')) {
      removeStart -= 1;
    }
    const atLineStart = removeStart === 0 || text[removeStart - 1] === '\n';
    if (atLineStart) {
      if (text[removeEnd] === '\r' && text[removeEnd + 1] === '\n') {
        removeEnd += 2;
      } else if (text[removeEnd] === '\n') {
        removeEnd += 1;
      }
    }
    return /** @type {[number, number]} */ ([removeStart, removeEnd]);
  };

  if (groupKind === 'side-effect') {
    return (fixer) => fixer.removeRange(removeRangeFor(second));
  }

  if (groupKind !== 'value' && groupKind !== 'type-named' && groupKind !== 'inline-type-named') {
    return undefined;
  }

  const firstDefault = first.specifiers.find((s) => s.type === 'ImportDefaultSpecifier');
  const secondDefault = second.specifiers.find((s) => s.type === 'ImportDefaultSpecifier');
  if (firstDefault && secondDefault && firstDefault.local.name !== secondDefault.local.name) {
    return undefined;
  }

  const isTypeNamed = groupKind === 'type-named';
  const mergedDefault = firstDefault?.local.name ?? secondDefault?.local.name;
  /** @type {Map<string, { isType: boolean; text: string }>} */
  const namedMap = new Map();
  for (const decl of [first, second]) {
    for (const spec of decl.specifiers) {
      if (spec.type !== 'ImportSpecifier') continue;
      const formatted = formatNamedImportSpecifier(spec, isTypeNamed);
      const existing = namedMap.get(formatted.key);
      // 同一符号若同时出现值导入与内联 type 导入，保留值导入避免丢失运行时绑定。
      if (!existing || (existing.isType && !formatted.isType)) {
        namedMap.set(formatted.key, { isType: formatted.isType, text: formatted.text });
      }
    }
  }

  const namedList = [...namedMap.values()].map((item) => item.text);
  const parts = [];
  if (mergedDefault) parts.push(mergedDefault);
  if (namedList.length > 0) parts.push(`{ ${namedList.join(', ')} }`);
  const semi = sourceCode.getText(first).trimEnd().endsWith(';') ? ';' : '';
  const mergedDecl = `${isTypeNamed ? 'import type' : 'import'} ${parts.join(', ')} from ${first.source.raw}${semi}`;

  return (fixer) => [
    fixer.replaceText(first, mergedDecl),
    fixer.removeRange(removeRangeFor(second))
  ];
};

/** @type {import('eslint').Rule.RuleModule} */
const noDuplicateImportsRule = {
  meta: {
    type: 'problem',
    fixable: 'code',
    docs: {
      description: 'Disallow duplicate imports from the same module with TypeScript-safe autofix'
    },
    schema: []
  },
  create: (context) => ({
    Program(programNode) {
      const sourceCode = context.sourceCode;
      /** @type {Map<string, any[]>} */
      const groups = new Map();

      for (const stmt of programNode.body) {
        if (stmt.type !== 'ImportDeclaration') continue;
        const key = getDuplicateImportGroupKey(stmt);
        if (!key) continue;
        const list = groups.get(key) ?? [];
        list.push(stmt);
        groups.set(key, list);
      }

      for (const [key, decls] of groups.entries()) {
        if (decls.length <= 1) continue;
        const groupKind = key.slice(0, key.indexOf('::'));
        const source = decls[0].source.value;
        const fix = createMergeDuplicateImportFixer({
          sourceCode,
          first: decls[0],
          second: decls[1],
          groupKind
        });

        for (let i = 0; i < decls.length; i += 1) {
          context.report({
            node: decls[i],
            message: `禁止重复导入同一模块 "${source}"，请合并为单条 import 语句。`,
            ...(i === 0 && fix ? { fix } : {})
          });
        }
      }
    }
  })
};

const EXPORTED_MAX_PARAMS = 2;

/**
 * 提取形参的规范化基础标识符名称（去除前导下划线并转小写），解构或 rest 形参返回 `null`。
 *
 * @param {any} param
 * @returns {string | null}
 */
const getNormalizedParamName = (param) => {
  const target = param?.type === 'AssignmentPattern' ? param.left : param;
  if (target?.type !== 'Identifier') return null;
  return target.name.replace(/^_+/, '').toLowerCase();
};

/**
 * 提取函数签名中计入上限的形参列表（剔除 TypeScript 编译期 `this` 伪参数）。
 *
 * @param {any} fnNode
 * @returns {any[]}
 */
const getCountedFunctionParams = (fnNode) => {
  const params = fnNode?.params ?? [];
  if (params.length > 0 && params[0]?.type === 'Identifier' && params[0].name === 'this') {
    return params.slice(1);
  }
  return params;
};

/**
 * 识别由 Express / Connect 框架强制位置参数约定的中间件签名：
 * `(req, res, next)` 与 4 参数错误处理中间件 `(err, req, res, next)`。
 *
 * @param {any[]} countedParams
 * @returns {boolean}
 */
const isFrameworkMiddlewareSignature = (countedParams) => {
  if (countedParams.length === 3) {
    const [p0, p1, p2] = countedParams.map(getNormalizedParamName);
    return (
      (p0 === 'req' || p0 === 'request') && (p1 === 'res' || p1 === 'response') && p2 === 'next'
    );
  }
  if (countedParams.length === 4) {
    const [p0, p1, p2, p3] = countedParams.map(getNormalizedParamName);
    return (
      (p0 === 'err' || p0 === 'error') &&
      (p1 === 'req' || p1 === 'request') &&
      (p2 === 'res' || p2 === 'response') &&
      p3 === 'next'
    );
  }
  return false;
};

/**
 * 定位函数参数列表 `(...)` 的源码区间，确保报错仅覆盖签名行而非整个函数体，
 * 避免修改存量多参函数内部实现时触发无关 diff 阻塞。
 *
 * @param {import('eslint').SourceCode} sourceCode
 * @param {any} fnNode
 */
const getFunctionParamsLoc = (sourceCode, fnNode) => {
  const params = fnNode.params;
  const firstParam = params[0];
  const lastParam = params[params.length - 1];
  const openParen = sourceCode.getTokenBefore(firstParam, (token) => token.value === '(');
  const closeParen = sourceCode.getTokenAfter(lastParam, (token) => token.value === ')');
  return {
    start: openParen?.loc.start ?? firstParam.loc.start,
    end: closeParen?.loc.end ?? lastParam.loc.end
  };
};

/**
 * 合并两个源码位置区间为其最小包围区间。
 *
 * @param {{ start: { line: number; column: number }; end: { line: number; column: number } }} locA
 * @param {{ start: { line: number; column: number }; end: { line: number; column: number } }} locB
 */
const mergeSourceLocs = (locA, locB) => {
  const isBefore = (a, b) => a.line < b.line || (a.line === b.line && a.column < b.column);
  return {
    start: isBefore(locA.start, locB.start) ? locA.start : locB.start,
    end: isBefore(locA.end, locB.end) ? locB.end : locA.end
  };
};

/**
 * 提取变量声明初始化表达式中的函数节点（支持外层 `as` / `satisfies` / `!` 包装）。
 *
 * @param {any} initNode
 * @returns {any | null}
 */
const extractFunctionInitializer = (initNode) => {
  const unwrapped = unwrapTsExpression(initNode);
  if (
    unwrapped &&
    (unwrapped.type === 'ArrowFunctionExpression' || unwrapped.type === 'FunctionExpression')
  ) {
    return unwrapped;
  }
  return null;
};

/** @type {import('eslint').Rule.RuleModule} */
const exportedMaxParamsRule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Require object parameter when an exported function declares more than 2 parameters'
    },
    schema: []
  },
  create: (context) => {
    if (isAmbientDeclarationFile(context.filename)) {
      return {};
    }

    const sourceCode = context.sourceCode;

    return {
      Program(programNode) {
        /** @type {Set<string>} */
        const overloadedFnNames = new Set();
        /** @type {Map<string, any[]>} */
        const topLevelFnsByName = new Map();
        /** @type {Map<string, { targetName: string; decl: any }>} */
        const topLevelAliasesByName = new Map();

        const registerTopLevelFn = (name, fnNode) => {
          if (!name) return;
          const list = topLevelFnsByName.get(name) ?? [];
          list.push(fnNode);
          topLevelFnsByName.set(name, list);
        };

        const registerVariableDeclarators = (varDeclStmt) => {
          for (const decl of varDeclStmt.declarations) {
            if (decl.id?.type !== 'Identifier') continue;
            const fnInit = extractFunctionInitializer(decl.init);
            if (fnInit) {
              registerTopLevelFn(decl.id.name, fnInit);
              continue;
            }
            const unwrappedInit = unwrapTsExpression(decl.init);
            if (unwrappedInit?.type === 'Identifier' && unwrappedInit.name !== decl.id.name) {
              topLevelAliasesByName.set(decl.id.name, { targetName: unwrappedInit.name, decl });
            }
          }
        };

        const resolveLocalFnBinding = (localName) => {
          /** @type {Set<string>} */
          const visited = new Set();
          /** @type {any[]} */
          const aliasDecls = [];
          let current = localName;
          while (current && !visited.has(current)) {
            visited.add(current);
            const candidates = topLevelFnsByName.get(current);
            if (candidates && candidates.length > 0) {
              return { targetName: current, candidates, aliasDecls };
            }
            const aliasEntry = topLevelAliasesByName.get(current);
            if (!aliasEntry) break;
            aliasDecls.push(aliasEntry.decl);
            current = aliasEntry.targetName;
          }
          return null;
        };

        // 1. 收集模块顶层函数声明、重载签名、函数变量及变量别名，供重载去重与间接/别名导出解析。
        for (const stmt of programNode.body) {
          if (stmt.type === 'TSDeclareFunction' && stmt.id?.name) {
            overloadedFnNames.add(stmt.id.name);
            registerTopLevelFn(stmt.id.name, stmt);
          } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
            registerTopLevelFn(stmt.id.name, stmt);
          } else if (stmt.type === 'VariableDeclaration') {
            registerVariableDeclarators(stmt);
          } else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
            const decl = stmt.declaration;
            if (decl.type === 'TSDeclareFunction' && decl.id?.name) {
              overloadedFnNames.add(decl.id.name);
              registerTopLevelFn(decl.id.name, decl);
            } else if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
              registerTopLevelFn(decl.id.name, decl);
            } else if (decl.type === 'VariableDeclaration') {
              registerVariableDeclarators(decl);
            }
          } else if (stmt.type === 'ExportDefaultDeclaration' && stmt.declaration) {
            const decl = stmt.declaration;
            if (decl.type === 'TSDeclareFunction' && decl.id?.name) {
              overloadedFnNames.add(decl.id.name);
              registerTopLevelFn(decl.id.name, decl);
            } else if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
              registerTopLevelFn(decl.id.name, decl);
            }
          }
        }

        /** @type {Set<any>} */
        const reportedFnNodes = new Set();
        /** @type {Set<any>} */
        const reportedAliasDecls = new Set();

        const formatMessage = (count) =>
          `导出函数独立参数数量为 ${count}（超过 ${EXPORTED_MAX_PARAMS} 个），请改用对象参数传递以方便扩展且避免依赖位置顺序。`;

        /**
         * 校验单个导出函数节点的参数数量。
         * 对跨行直接导出（如 `export const format =\n  (a, b, c) => ...`），将报错区间从导出声明头覆盖至参数列表末尾，
         * 确保仅在首行新增 `export` 时命中 `lint:diff`，同时不覆盖函数体避免修改旧函数内部时误报。
         *
         * @param {any} fnNode
         * @param {{ headerLoc?: any; separateExportTokenLoc?: any }} [directExportInfo]
         */
        const checkFnNode = (fnNode, directExportInfo) => {
          const counted = getCountedFunctionParams(fnNode);
          if (counted.length <= EXPORTED_MAX_PARAMS) return 0;
          if (isFrameworkMiddlewareSignature(counted)) return 0;

          if (!reportedFnNodes.has(fnNode)) {
            reportedFnNodes.add(fnNode);
            const paramsLoc = getFunctionParamsLoc(sourceCode, fnNode);
            const headerLoc = directExportInfo?.headerLoc;
            const reportLoc =
              headerLoc && headerLoc.start.line !== paramsLoc.start.line
                ? mergeSourceLocs(headerLoc, paramsLoc)
                : paramsLoc;

            context.report({
              loc: reportLoc,
              message: formatMessage(counted.length)
            });

            // 多变量声明 `export const a = 1,\n  fn =\n  (x, y, z) => ...` 单独在 `export` 关键字处补报，
            // 避免报告区间跨过无关的兄弟变量声明。
            const exportTokenLoc = directExportInfo?.separateExportTokenLoc;
            if (exportTokenLoc && exportTokenLoc.start.line < reportLoc.start.line) {
              context.report({
                loc: exportTokenLoc,
                message: formatMessage(counted.length)
              });
            }
          }
          return counted.length;
        };

        /**
         * 校验间接导出（`export { fn }` / `export default fn`）与变量别名导出（`export const alias = fn`）。
         * 同步在导出位置、中间别名绑定位置与原函数签名处报错，确保仅新增导出/别名行或修改本地别名指向时均命中 `lint:diff`。
         *
         * @param {string} localName
         * @param {any} exportLoc
         * @param {any} [separateExportTokenLoc]
         * @param {any} [currentExportDecl]
         */
        const checkIndirectExportedName = (
          localName,
          exportLoc,
          separateExportTokenLoc,
          currentExportDecl
        ) => {
          const resolved = resolveLocalFnBinding(localName);
          if (!resolved) return;

          const hasOverloads = overloadedFnNames.has(resolved.targetName);
          let maxViolationCount = 0;
          for (const candidate of resolved.candidates) {
            if (hasOverloads && candidate.type === 'FunctionDeclaration') continue;
            const count = checkFnNode(candidate);
            if (count > maxViolationCount) {
              maxViolationCount = count;
            }
          }

          if (maxViolationCount > 0) {
            if (currentExportDecl) {
              reportedAliasDecls.add(currentExportDecl);
            }
            context.report({
              loc: exportLoc,
              message: formatMessage(maxViolationCount)
            });
            if (
              separateExportTokenLoc &&
              separateExportTokenLoc.start.line < exportLoc.start.line
            ) {
              context.report({
                loc: separateExportTokenLoc,
                message: formatMessage(maxViolationCount)
              });
            }
            // 上报解析链上每个中间本地别名声明位置，避免仅把 `const normalize = pair` 改为 `format` 时 lint:diff 漏报。
            for (const aliasDecl of resolved.aliasDecls) {
              if (reportedAliasDecls.has(aliasDecl)) continue;
              reportedAliasDecls.add(aliasDecl);
              context.report({
                loc: aliasDecl.loc,
                message: formatMessage(maxViolationCount)
              });
            }
          }
        };

        // 2. 遍历模块导出语句并校验直接导出、别名导出与间接导出函数。
        for (const stmt of programNode.body) {
          if (stmt.type === 'ExportNamedDeclaration') {
            if (stmt.exportKind === 'type') continue;

            if (stmt.declaration) {
              const exportTokenLoc = sourceCode.getFirstToken(stmt)?.loc ?? {
                start: stmt.loc.start,
                end: stmt.loc.start
              };
              const decl = stmt.declaration;
              if (decl.type === 'TSDeclareFunction') {
                checkFnNode(decl, { headerLoc: exportTokenLoc });
              } else if (decl.type === 'FunctionDeclaration') {
                if (!decl.id?.name || !overloadedFnNames.has(decl.id.name)) {
                  checkFnNode(decl, { headerLoc: exportTokenLoc });
                }
              } else if (decl.type === 'VariableDeclaration') {
                const isMultiDeclarator = decl.declarations.length > 1;
                for (const varDecl of decl.declarations) {
                  if (varDecl.id?.type !== 'Identifier') continue;
                  const fnInit = extractFunctionInitializer(varDecl.init);
                  if (fnInit) {
                    checkFnNode(
                      fnInit,
                      isMultiDeclarator
                        ? { headerLoc: varDecl.id.loc, separateExportTokenLoc: exportTokenLoc }
                        : { headerLoc: exportTokenLoc }
                    );
                    continue;
                  }
                  const aliasInit = unwrapTsExpression(varDecl.init);
                  if (aliasInit?.type === 'Identifier') {
                    const aliasLoc = isMultiDeclarator
                      ? varDecl.loc
                      : mergeSourceLocs(exportTokenLoc, varDecl.loc);
                    checkIndirectExportedName(
                      aliasInit.name,
                      aliasLoc,
                      isMultiDeclarator ? exportTokenLoc : undefined,
                      varDecl
                    );
                  }
                }
              }
            } else if (!stmt.source) {
              for (const spec of stmt.specifiers) {
                if (spec.type !== 'ExportSpecifier' || spec.exportKind === 'type') continue;
                if (spec.local?.type === 'Identifier') {
                  checkIndirectExportedName(spec.local.name, spec.loc);
                }
              }
            }
          } else if (stmt.type === 'ExportDefaultDeclaration') {
            const exportTokenLoc = sourceCode.getFirstToken(stmt)?.loc ?? {
              start: stmt.loc.start,
              end: stmt.loc.start
            };
            const decl = stmt.declaration;
            if (decl.type === 'TSDeclareFunction') {
              checkFnNode(decl, { headerLoc: exportTokenLoc });
            } else if (decl.type === 'FunctionDeclaration') {
              if (!decl.id?.name || !overloadedFnNames.has(decl.id.name)) {
                checkFnNode(decl, { headerLoc: exportTokenLoc });
              }
            } else {
              const directFn = extractFunctionInitializer(decl);
              if (directFn) {
                checkFnNode(directFn, { headerLoc: exportTokenLoc });
              } else {
                const unwrapped = unwrapTsExpression(decl);
                if (unwrapped?.type === 'Identifier') {
                  checkIndirectExportedName(
                    unwrapped.name,
                    mergeSourceLocs(exportTokenLoc, unwrapped.loc)
                  );
                }
              }
            }
          }
        }
      }
    };
  }
};

/**
 * @typedef {import('@typescript-eslint/types').TSESTree.Node} TsNode
 * @typedef {import('@typescript-eslint/types').TSESTree.CallExpression} TsCallExpression
 * @typedef {import('@typescript-eslint/types').TSESTree.MemberExpression} TsMemberExpression
 * @typedef {import('@typescript-eslint/types').TSESTree.TypeNode} TsTypeNode
 * @typedef {import('@typescript-eslint/types').TSESTree.SourceLocation} TsSourceLocation
 * @typedef {import('@typescript-eslint/types').TSESTree.TSAsExpression | import('@typescript-eslint/types').TSESTree.TSTypeAssertion} TsCastNode
 * @typedef {Parameters<import('eslint').SourceCode['getTokenAfter']>[0]} SourceCodeCursorNode
 */

/**
 * 判断 AST 节点是否为 TypeScript 类型断言（`as T` 或 `<T>expr`）。
 *
 * @param {TsNode | null | undefined} node
 * @returns {node is TsCastNode}
 */
const isTypeCastNode = (node) =>
  Boolean(node && (node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion'));

/**
 * 判断类型注解节点是否为 `any` 或 `unknown`。
 *
 * @param {TsTypeNode | null | undefined} typeNode
 * @returns {boolean}
 */
const isAnyOrUnknownType = (typeNode) =>
  typeNode?.type === 'TSUnknownKeyword' || typeNode?.type === 'TSAnyKeyword';

/**
 * 仅剥离非类型断言的 TypeScript 包装（`!`、`satisfies`），保留内层 `as` / `<T>` 断言以便检测链式强转。
 *
 * @param {TsNode | null | undefined} node
 * @returns {TsNode | null | undefined}
 */
const unwrapNonCastTsWrappers = (node) => {
  let current = node;
  while (
    current &&
    (current.type === 'TSNonNullExpression' || current.type === 'TSSatisfiesExpression')
  ) {
    current = current.expression;
  }
  return current;
};

/**
 * 沿父链剥离非类型断言包装，查找直接包裹当前节点的上层类型断言节点。
 *
 * @param {TsNode} node
 * @returns {TsCastNode | null}
 */
const getEnclosingCastNode = (node) => {
  /** @type {TsNode} */
  let current = node;
  /** @type {TsNode | undefined} */
  let parent = node.parent;
  while (
    parent &&
    ((parent.type === 'TSNonNullExpression' && parent.expression === current) ||
      (parent.type === 'TSSatisfiesExpression' && parent.expression === current))
  ) {
    current = parent;
    parent = parent.parent;
  }
  return isTypeCastNode(parent) && parent.expression === current ? parent : null;
};

/**
 * 提取类型断言关键字与目标类型的源码位置（`as T` 或 `<T>`），
 * 让多行表达式上新增/修改断言精确命中 diff 行级门禁，同时避免编辑存量多行表达式内部时被无关旧断言阻塞。
 *
 * @param {import('eslint').SourceCode} sourceCode
 * @param {TsCastNode} castNode
 * @returns {import('@typescript-eslint/types').TSESTree.SourceLocation}
 */
const getCastAnnotationLoc = (sourceCode, castNode) => {
  if (castNode.type === 'TSAsExpression') {
    const asToken = sourceCode.getTokenAfter(
      /** @type {SourceCodeCursorNode} */ (/** @type {unknown} */ (castNode.expression)),
      (token) => token.value === 'as'
    );
    return {
      start: asToken?.loc.start ?? castNode.typeAnnotation.loc.start,
      end: castNode.typeAnnotation.loc.end
    };
  }
  const closeAngle = sourceCode.getTokenAfter(
    /** @type {SourceCodeCursorNode} */ (/** @type {unknown} */ (castNode.typeAnnotation)),
    (token) => token.value === '>'
  );
  return {
    start: castNode.loc.start,
    end: closeAngle?.loc.end ?? castNode.typeAnnotation.loc.end
  };
};

/**
 * 判断成员表达式的属性名是否静态匹配给定名称（支持 `.prop` 与 `['prop']`）。
 *
 * @param {TsNode | null | undefined} memberExpr
 * @param {string} name
 * @returns {memberExpr is TsMemberExpression}
 */
const isStaticMemberProperty = (memberExpr, name) => {
  if (!memberExpr || memberExpr.type !== 'MemberExpression') return false;
  if (!memberExpr.computed) {
    return memberExpr.property.type === 'Identifier' && memberExpr.property.name === name;
  }
  return memberExpr.property.type === 'Literal' && memberExpr.property.value === name;
};

/**
 * 判断类型断言目标是否为禁止用于 i18n key 的逃逸类型（`any`、`never` 或 `ParseKeys` / `*.ParseKeys`）。
 *
 * @param {TsTypeNode | null | undefined} typeNode
 * @returns {boolean}
 */
const isForbiddenI18nCastType = (typeNode) => {
  if (!typeNode) return false;
  if (typeNode.type === 'TSAnyKeyword' || typeNode.type === 'TSNeverKeyword') {
    return true;
  }
  if (typeNode.type === 'TSTypeReference') {
    const typeName = typeNode.typeName;
    if (typeName.type === 'Identifier' && typeName.name === 'ParseKeys') {
      return true;
    }
    if (typeName.type === 'TSQualifiedName' && typeName.right.name === 'ParseKeys') {
      return true;
    }
  }
  return false;
};

/**
 * 判断调用目标是否为 i18n 翻译函数（`t(...)`、`i18nT(...)` 或 `*.t(...)` / `*?.t(...)`）。
 *
 * @param {TsNode | null | undefined} callee
 * @returns {boolean}
 */
const isTranslateCallee = (callee) => {
  const unwrapped = unwrapNonCastTsWrappers(callee);
  const target = unwrapped?.type === 'ChainExpression' ? unwrapped.expression : unwrapped;
  if (target?.type === 'Identifier') {
    return target.name === 't' || target.name === 'i18nT';
  }
  return isStaticMemberProperty(target, 't');
};

/**
 * 收集表达式外层 TypeScript 包装链（`as` / `<T>` / `!` / `satisfies`）上所有违规的 i18n key 类型断言节点。
 * 不在首个违规处提前返回，确保多行链式强转中任一新增/修改断言行都能命中 `lint:diff`。
 *
 * @param {TsNode | null | undefined} node
 * @returns {TsCastNode[]}
 */
const collectForbiddenI18nCasts = (node) => {
  /** @type {TsCastNode[]} */
  const forbiddenCasts = [];
  let current = node;
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSSatisfiesExpression')
  ) {
    if (
      (current.type === 'TSAsExpression' || current.type === 'TSTypeAssertion') &&
      isForbiddenI18nCastType(current.typeAnnotation)
    ) {
      forbiddenCasts.push(current);
    }
    current = current.expression;
  }
  return forbiddenCasts;
};

/** @type {import('eslint').Rule.RuleModule} */
const noTAsAnyRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow casting the first argument of t()/i18nT()/*.t() to any, ParseKeys, or never'
    },
    schema: []
  },
  create: (context) => {
    const sourceCode = context.sourceCode;

    return {
      CallExpression(estreeNode) {
        const node = /** @type {TsCallExpression} */ (/** @type {unknown} */ (estreeNode));
        if (!isTranslateCallee(node.callee) || node.arguments.length === 0) return;

        for (const castNode of collectForbiddenI18nCasts(node.arguments[0])) {
          context.report({
            loc: getCastAnnotationLoc(sourceCode, castNode),
            message:
              '禁止在 t()/i18nT() 首参使用 as any / as ParseKeys / as never 强转（会触发全量 i18n key 重载实例化或绕过校验），React 组件/Hook 请改用 useSafeTranslation()，静态映射请保留字面量联合类型（as const）。'
          });
        }
      }
    };
  }
};

const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'window', 'self']);

/**
 * 若表达式为 `JSON.parse(...)` 调用（含可选链及 `globalThis`/`window`/`self` 前缀与非空断言包装），
 * 返回其 `callee` 节点（用于精确提取调用 token 行号，不包含实参行）；否则返回 `null`。
 *
 * @param {TsNode | null | undefined} node
 * @returns {TsMemberExpression | null}
 */
const getJsonParseCallee = (node) => {
  let current = unwrapNonCastTsWrappers(node);
  if (current?.type === 'ChainExpression') {
    current = current.expression;
  }
  if (current?.type !== 'CallExpression') return null;

  let callee = unwrapNonCastTsWrappers(current.callee);
  if (callee?.type === 'ChainExpression') {
    callee = callee.expression;
  }
  if (!isStaticMemberProperty(callee, 'parse')) return null;

  const targetObj = unwrapNonCastTsWrappers(callee.object);
  if (targetObj?.type === 'Identifier' && targetObj.name === 'JSON') {
    return callee;
  }
  if (
    isStaticMemberProperty(targetObj, 'JSON') &&
    targetObj.object.type === 'Identifier' &&
    GLOBAL_OBJECT_NAMES.has(targetObj.object.name)
  ) {
    return callee;
  }
  return null;
};

/** @type {import('eslint').Rule.RuleModule} */
const noUnsafeTypeAssertionRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow high-risk TypeScript type assertions (as never, double casts via unknown/any, and direct JSON.parse casts)'
    },
    schema: []
  },
  create: (context) => {
    const sourceCode = context.sourceCode;

    /**
     * @param {{
     *   loc: TsSourceLocation;
     *   message: string;
     *   triggerLocs: TsSourceLocation[];
     * }} params
     */
    const reportWithDiscreteTriggers = ({ loc, message, triggerLocs }) => {
      const triggerLines = collectDiscreteLines(triggerLocs);
      recordMessageTriggerLines(context.filename, {
        ruleId: NO_UNSAFE_TYPE_ASSERTION_RULE_ID,
        loc,
        message,
        triggerLines
      });
      context.report({ loc, message });
    };

    /** @param {unknown} estreeNode */
    const checkCast = (estreeNode) => {
      const node = /** @type {TsCastNode} */ (estreeNode);
      const targetType = node.typeAnnotation;

      // 宽化为 unknown（例如 JSON.parse(raw) as unknown）是安全收窄起点，始终放行。
      if (targetType.type === 'TSUnknownKeyword') {
        return;
      }

      // 若当前节点是链式强转中的中间 `as any`（例如 `JSON.parse(raw) as any as Item`），
      // 且外层仍存在非 unknown 类型断言，则交由外层断言一次性合并上报，避免同条强转链重复报错。
      if (targetType.type === 'TSAnyKeyword') {
        const enclosingCast = getEnclosingCastNode(node);
        if (enclosingCast && enclosingCast.typeAnnotation.type !== 'TSUnknownKeyword') {
          return;
        }
      }

      /** @type {TsSourceLocation[]} */
      const bypassCastLocs = [];
      let cursor = unwrapNonCastTsWrappers(node.expression);
      while (isTypeCastNode(cursor) && isAnyOrUnknownType(cursor.typeAnnotation)) {
        bypassCastLocs.push(getCastAnnotationLoc(sourceCode, cursor));
        cursor = unwrapNonCastTsWrappers(cursor.expression);
      }

      const outerLoc = getCastAnnotationLoc(sourceCode, node);
      const jsonParseCallee = getJsonParseCallee(cursor);
      const jsonParseLocs = jsonParseCallee?.loc ? [jsonParseCallee.loc] : [];

      if (targetType.type === 'TSNeverKeyword') {
        reportWithDiscreteTriggers({
          loc: outerLoc,
          triggerLocs: [...bypassCastLocs, outerLoc, ...jsonParseLocs],
          message:
            '禁止使用 as never / <never> 强转绕过类型检查，请补齐真实类型约束、使用类型守卫或收窄测试替身契约。'
        });
        return;
      }

      if (bypassCastLocs.length > 0) {
        reportWithDiscreteTriggers({
          loc: outerLoc,
          triggerLocs: [...bypassCastLocs, outerLoc, ...jsonParseLocs],
          message:
            '禁止使用 as unknown as T / as any as T 双重强转绕过类型检查，请通过 Zod Schema、类型守卫或收窄接口契约处理。'
        });
        return;
      }

      if (jsonParseCallee) {
        reportWithDiscreteTriggers({
          loc: outerLoc,
          triggerLocs: [...jsonParseLocs, outerLoc],
          message:
            '禁止直接对 JSON.parse(...) 使用类型断言，请先收窄为 unknown（JSON.parse(...) as unknown）再经 Zod Schema 或类型守卫校验。'
        });
      }
    };

    return {
      TSAsExpression: checkCast,
      TSTypeAssertion: checkCast
    };
  }
};

/** @type {import('eslint').ESLint.Plugin} */
export const fastgptEslintPlugin = {
  processors: {
    'disable-reason-guard': disableReasonGuardProcessor
  },
  rules: {
    'no-private-dal-repo-imports': noPrivateDalRepoImportsRule,
    'no-legacy-common-mongo-imports': noLegacyCommonMongoImportsRule,
    'dal-contract-purity': dalContractPurityRule,
    'no-parallel-tx-session': createNoParallelTxSessionRule(ts),
    'no-direct-s3-delete': noDirectS3DeleteRule,
    'no-s3-io-in-transaction': noS3IoInTransactionRule,
    'no-zod-coerce-number': noZodCoerceNumberRule,
    'no-dal-root-zod-unknown': noDalRootZodUnknownRule,
    'no-mongo-lookup-mixed': noMongoLookupMixedRule,
    'no-dynamic-import-as-string': noDynamicImportAsStringRule,
    'prefer-type-over-interface': preferTypeOverInterfaceRule,
    'no-dynamic-i18n-key': noDynamicI18nKeyRule,
    'no-native-title-tooltip': noNativeTitleTooltipRule,
    'require-eslint-disable-reason': requireEslintDisableReasonRule,
    'no-duplicate-imports': noDuplicateImportsRule,
    'exported-max-params': exportedMaxParamsRule,
    'no-t-as-any': noTAsAnyRule,
    'no-unsafe-type-assertion': noUnsafeTypeAssertionRule,
    'no-raw-zod-enum': noRawZodEnumRule,
    'no-ob-null-sentinel-columns': noObNullSentinelColumnsRule
  }
};

// @ts-check

import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import ts from 'typescript';
import { findBlockedPrivateDalImportsInSource } from './packages/dal/privateBoundary.mjs';
import { createNoParallelTxSessionRule } from './scripts/eslint/noParallelTxSession.mjs';

const DAL_PRIVATE_BOUNDARY_MESSAGE =
  '禁止越界导入 DAL 私有实现（repos/*/mongo|oceanbase|_catalog 或业务层直连 db/mongo|oceanbase），请改用公开的 .../repo 或 .../repo.type。';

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

const fastgptPlugin = {
  rules: {
    'no-private-dal-repo-imports': noPrivateDalRepoImportsRule,
    'no-parallel-tx-session': createNoParallelTxSessionRule(ts)
  }
};

// 枚举分组规则集中在来源分类模块；业务代码只消费语义化判断。
const groupedChatSourceComparisonsSelector =
  'LogicalExpression' +
  ':matches([left.left.object.name="ChatSourceTypeEnum"], [left.right.object.name="ChatSourceTypeEnum"])' +
  ':matches([right.left.object.name="ChatSourceTypeEnum"], [right.right.object.name="ChatSourceTypeEnum"])';

const groupedChatSourceComparisonRule = {
  selector: groupedChatSourceComparisonsSelector,
  message:
    '多个 ChatSourceTypeEnum 的组合判断必须使用 @fastgpt/global/common/chat/source 中的语义化函数。'
};

const DAL_FORBIDDEN_UPSTREAM_IMPORT_PATTERNS = [
  {
    group: ['@fastgpt-sdk/otel', '@fastgpt-sdk/otel/*'],
    message: '@fastgpt/dal 禁止反向依赖 @fastgpt-sdk/otel，日志请通过最小 Logger 接口注入。'
  },
  {
    group: ['@fastgpt/service', '@fastgpt/service/*'],
    message: '@fastgpt/dal 禁止反向依赖上层 @fastgpt/service。'
  },
  {
    group: ['@fastgpt/web', '@fastgpt/web/*'],
    message: '@fastgpt/dal 禁止反向依赖上层 @fastgpt/web。'
  },
  {
    group: ['@fastgpt/global/common/i18n/utils'],
    message: '@fastgpt/dal 禁止调用 i18nT 拼接文案，请输出结构化标记交由 Service 层映射。'
  }
];

const DAL_REPO_TYPE_FORBIDDEN_DRIVER_PATTERNS = [
  {
    group: ['mongoose', 'mongoose/*', 'mongodb', 'mongodb/*', 'bson', 'kysely', 'mysql2', 'mysql2/*'],
    message: 'repo.type.ts 必须保持 100% 数据库驱动无关，禁止引入底层驱动包。'
  }
];

const MONGO_SCHEMA_IMPLICIT_INDEX_REDLINES = [
  {
    selector:
      'CallExpression[callee.property.name="index"][arguments.length>=1][arguments.0.type="ObjectExpression"]',
    message:
      '禁止直接调用 schema.index()，DAL 集合须使用 defineMongoCollection({ indexes })，存量旧集合须使用 defineIndex。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="index"][value.type="Literal"][value.value!=false][value.value!=null]',
    message: '禁止字段级隐式索引 index，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="index"] > ObjectExpression.value:not(:has(> Property[key.name="type"]))',
    message: '禁止字段级隐式索引 index: {...}，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="index"] > ObjectExpression.value:has(> Property[key.name="type"][value.type="Literal"])',
    message: '禁止字段级隐式索引 index: { type: "..." }，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector: 'NewExpression[callee.name="Schema"] Property[key.name="unique"][value.value=true]',
    message: '禁止字段级隐式唯一索引 unique: true，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector: 'NewExpression[callee.name="Schema"] Property[key.name="sparse"][value.value=true]',
    message: '禁止字段级隐式索引 sparse: true，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector: 'NewExpression[callee.name="Schema"] Property[key.name="text"][value.value=true]',
    message: '禁止字段级隐式文本索引 text: true，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="expires"][value.type="Literal"][value.value!=null]',
    message: '禁止字段级隐式 TTL 索引 expires，请通过 defineMongoCollection({ indexes }) 的 expireAfterSeconds 显式声明。'
  },
  {
    selector: 'Property[key.name="deprecated"][value.value=true]',
    message: '严禁在 Schema 中新增 deprecated: true 索引墓碑，淘汰索引走两版本 Expand-Contract 迁移任务。'
  }
];

const DAL_DB_REPO_SYNTAX_REDLINES = [
  groupedChatSourceComparisonRule,
  ...MONGO_SCHEMA_IMPLICIT_INDEX_REDLINES,
  {
    selector:
      'CallExpression[callee.property.name="date"][callee.object.property.name="coerce"]',
    message:
      '持久化日期禁止使用 z.coerce.date()（会静默把 null/0/字符串转成日期），请复用 @fastgpt/dal/db/parse 的 PersistedDateSchema。'
  },
  {
    selector: 'ExportAllDeclaration',
    message: 'DAL 仓储禁止使用 export * from 重导出，请直接从源模块导入。'
  },
  {
    selector: 'ExportNamedDeclaration[source!=null]',
    message: 'DAL 仓储禁止使用 export { ... } from 重导出，请直接从源模块导入。'
  },
  {
    selector:
      'CallExpression[callee.property.name=/^(findOneAndUpdate|findByIdAndUpdate)$/] Property[key.name="new"][value.value=true]',
    message: 'Mongoose findOneAndUpdate 禁止使用 { new: true }，请统一使用 { returnDocument: "after" }。'
  },
  {
    selector:
      'CallExpression[callee.object.property.name="model"][callee.property.name=/^(find|findOne|findById)$/][arguments.1.type="Literal"][arguments.1.raw=/^[\'"`]/]',
    message: 'DAL 仓储禁止向 Mongoose 查询传字符串投影，请使用显式对象投影（如 { _id: 1, name: 1 }）。'
  },
  {
    selector: 'TSAsExpression > TSTypeReference[typeName.name="Record"]',
    message: 'DAL 仓储禁止使用 as Record<...> 宽化类型，请使用最小类型守卫（typeof + in）或 Zod Schema。'
  }
];

const DAL_TESTING_SYNTAX_REDLINES = [
  {
    selector:
      'CallExpression[callee.property.name="catch"][callee.object.callee.property.name="createIndexes"]',
    message: '测试夹具禁止吞掉 createIndexes() 异常，以免掩盖非法索引声明。'
  },
  {
    selector:
      'TSAsExpression[expression.type="ObjectExpression"] > TSTypeReference[typeName.name="ClientSession"]',
    message: '禁止使用 {} as ClientSession 伪造会话，请使用真实 MongoDB 副本集会话或 createManagedDbSession。'
  }
];

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    name: 'fastgpt/next-settings',
    settings: {
      next: {
        rootDir: ['projects/app/', 'pro/admin/']
      }
    }
  },
  {
    name: 'fastgpt/rules',
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          ignoreRestSiblings: true
        }
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          disallowTypeAnnotations: false
        }
      ],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': false,
          'ts-nocheck': true,
          'ts-check': false,
          minimumDescriptionLength: 3
        }
      ],

      '@next/next/no-html-link-for-pages': 'off',
      'react-hooks/rules-of-hooks': 'off'
    }
  },
  {
    name: 'fastgpt/chat-source-semantics',
    files: ['packages/**/*.{ts,tsx}', 'projects/**/*.{ts,tsx}', 'pro/**/*.{ts,tsx}'],
    ignores: [
      'packages/global/common/chat/source.ts',
      '**/test/**',
      '**/tests/**',
      '**/*.test.ts',
      '**/*.spec.ts'
    ],
    rules: {
      'no-restricted-syntax': ['error', groupedChatSourceComparisonRule]
    }
  },
  {
    name: 'fastgpt/dal-package-purity',
    files: ['packages/dal/**/*.{ts,tsx}', 'pro/admin/src/dal/**/*.{ts,tsx}'],
    ignores: ['**/test/**', '**/*.test.ts'],
    rules: {
      'no-console': 'error',
      'no-restricted-imports': ['error', { patterns: DAL_FORBIDDEN_UPSTREAM_IMPORT_PATTERNS }]
    }
  },
  {
    name: 'fastgpt/dal-repo-type-purity',
    files: [
      'packages/dal/db/repos/**/repo.type.ts',
      'pro/admin/src/dal/db/repos/**/repo.type.ts'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...DAL_FORBIDDEN_UPSTREAM_IMPORT_PATTERNS,
            ...DAL_REPO_TYPE_FORBIDDEN_DRIVER_PATTERNS
          ]
        }
      ]
    }
  },
  {
    name: 'fastgpt/no-parallel-tx-session',
    files: [
      'packages/dal/db/**/*.{ts,tsx}',
      'packages/service/**/*.{ts,tsx}',
      'projects/app/src/pages/api/**/*.{ts,tsx}',
      'projects/app/src/service/**/*.{ts,tsx}',
      'projects/app/src/migration/**/*.{ts,tsx}',
      'pro/admin/src/dal/db/**/*.{ts,tsx}'
    ],
    ignores: ['**/test/**', '**/tests/**', '**/*.test.ts', '**/*.spec.ts'],
    plugins: {
      fastgpt: fastgptPlugin
    },
    rules: {
      'fastgpt/no-parallel-tx-session': 'error'
    }
  },
  {
    name: 'fastgpt/mongo-schema-no-implicit-indexes',
    files: [
      'packages/service/**/*schema*.ts',
      'packages/service/**/*Schema*.ts',
      'pro/admin/src/**/*schema*.ts',
      'pro/admin/src/**/*Schema*.ts'
    ],
    ignores: [
      'packages/service/common/mongo/schemaIndexes.ts',
      'pro/admin/src/dal/**',
      '**/test/**',
      '**/*.test.ts'
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        groupedChatSourceComparisonRule,
        ...MONGO_SCHEMA_IMPLICIT_INDEX_REDLINES
      ]
    }
  },
  {
    name: 'fastgpt/dal-db-repo-redlines',
    files: [
      'packages/dal/db/repos/**/*.{ts,tsx}',
      'pro/admin/src/dal/db/repos/**/*.{ts,tsx}'
    ],
    rules: {
      'no-restricted-syntax': ['error', ...DAL_DB_REPO_SYNTAX_REDLINES]
    }
  },
  {
    name: 'fastgpt/dal-testing-redlines',
    files: [
      'packages/dal/db/testing.ts',
      'packages/dal/test/**/*.{ts,tsx}',
      'pro/admin/test/dal/**/*.{ts,tsx}'
    ],
    rules: {
      'no-restricted-syntax': ['error', ...DAL_TESTING_SYNTAX_REDLINES]
    }
  },
  {
    name: 'fastgpt/dal-private-boundary',
    files: [
      'packages/**/*.{ts,tsx}',
      'projects/**/*.{ts,tsx}',
      'pro/**/*.{ts,tsx}',
      'test/**/*.{ts,tsx}'
    ],
    plugins: {
      fastgpt: fastgptPlugin
    },
    rules: {
      'fastgpt/no-private-dal-repo-imports': 'error'
    }
  },
  {
    name: 'fastgpt/vector-provider-boundary',
    files: ['packages/service/common/vectorDB/*/**/*.ts'],
    ignores: ['packages/service/common/vectorDB/fullText/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../controller',
                '../fullText/controller',
                '@fastgpt/service/common/vectorDB/controller',
                '@fastgpt/service/common/vectorDB/fullText/controller'
              ],
              message: '向量库 Provider 禁止反向依赖控制层，请直接调用同级模块。'
            }
          ]
        }
      ]
    }
  },
  {
    name: 'fastgpt/global-no-db-drivers',
    files: ['packages/global/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'mongoose',
                'mongoose/*',
                'kysely',
                'kysely/*',
                'pg',
                'pg/*',
                'mysql2',
                'mysql2/*',
                '@zilliz/milvus2-sdk-node',
                '@zilliz/milvus2-sdk-node/*'
              ],
              message: 'packages/global 保持 browser-safe，严禁引入服务端数据库驱动或 SDK。'
            }
          ]
        }
      ]
    }
  },
  globalIgnores(
    [
      '**/node_modules/',
      '**/dist/',
      '**/build/',
      '**/.next/',
      '**/.tsc-out/',
      '**/out/',
      '**/local/',
      '**/coverage/',
      '**/.coverage/',
      '**/.nyc_output/',
      '**/*.log',
      '**/*.min.js',
      '**/*.config.js',
      '**/vitest.config.mts',
      '**/next-env.d.ts',
      '**/bin/',
      '**/scripts/',
      'deploy/',
      'document/',
      'projects/marketplace/',

      'lint-staged.config.mjs'
    ],
    'fastgpt/global-ignores'
  )
]);

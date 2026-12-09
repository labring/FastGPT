// @ts-check

import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import { fastgptEslintPlugin } from './scripts/eslint/fastgptPlugin.mjs';
import { legacyZodEnumFiles } from './scripts/eslint/zodEnumBaseline.mjs';
import { DAL_REPO_TYPE_FORBIDDEN_DRIVER_IMPORT_GROUPS } from './packages/dal/privateBoundary.mjs';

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
    message:
      '禁止字段级隐式索引 index，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="index"] > ObjectExpression.value:not(:has(> Property[key.name="type"]))',
    message:
      '禁止字段级隐式索引 index: {...}，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="index"] > ObjectExpression.value:has(> Property[key.name="type"][value.type="Literal"])',
    message:
      '禁止字段级隐式索引 index: { type: "..." }，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector: 'NewExpression[callee.name="Schema"] Property[key.name="unique"][value.value=true]',
    message:
      '禁止字段级隐式唯一索引 unique: true，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector: 'NewExpression[callee.name="Schema"] Property[key.name="sparse"][value.value=true]',
    message:
      '禁止字段级隐式索引 sparse: true，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector: 'NewExpression[callee.name="Schema"] Property[key.name="text"][value.value=true]',
    message:
      '禁止字段级隐式文本索引 text: true，所有索引必须通过 defineMongoCollection({ indexes }) 或 defineIndex 显式声明。'
  },
  {
    selector:
      'NewExpression[callee.name="Schema"] Property[key.name="expires"][value.type="Literal"][value.value!=null]',
    message:
      '禁止字段级隐式 TTL 索引 expires，请通过 defineMongoCollection({ indexes }) 的 expireAfterSeconds 显式声明。'
  },
  {
    selector: 'Property[key.name="deprecated"][value.value=true]',
    message:
      '严禁在 Schema 中新增 deprecated: true 索引墓碑，淘汰索引走两版本 Expand-Contract 迁移任务。'
  }
];

const DAL_DB_SHARED_SYNTAX_REDLINES = [
  groupedChatSourceComparisonRule,
  {
    selector: 'CallExpression[callee.property.name="date"][callee.object.property.name="coerce"]',
    message:
      '持久化日期禁止使用 z.coerce.date()（会静默把 null/0/字符串转成日期），请复用 @fastgpt/dal/db/parse 的 PersistedDateSchema。'
  },
  {
    selector: 'ExportAllDeclaration',
    message: 'DAL 禁止使用 export * from 重导出，请直接从源模块导入。'
  },
  {
    selector: 'ExportNamedDeclaration[source!=null]',
    message: 'DAL 禁止使用 export { ... } from 重导出，请直接从源模块导入。'
  },
  {
    selector: 'ExportNamedDeclaration[declaration=null][source=null]',
    message: 'DAL 禁止使用 export { ... } 间接导出或重导出已导入符号，请在声明处直接 export。'
  },
  {
    selector:
      'CallExpression[callee.property.name=/^(findOneAndUpdate|findByIdAndUpdate)$/] Property[key.name="new"][value.value=true]',
    message:
      'Mongoose findOneAndUpdate 禁止使用 { new: true }，请统一使用 { returnDocument: "after" }。'
  },
  {
    selector:
      'CallExpression[callee.object.property.name="model"][callee.property.name=/^(find|findOne|findById)$/][arguments.1.type="Literal"][arguments.1.raw=/^[\'"`]/]',
    message:
      'DAL 仓储禁止向 Mongoose 查询传字符串投影，请使用显式对象投影（如 { _id: 1, name: 1 }）。'
  },
  {
    selector:
      'CallExpression[callee.property.name="insertMany"]:not([callee.object.property.name="collection"]) > ObjectExpression.arguments:has(> Property[key.name="ordered"][value.type="Literal"][value.value=false]):not(:has(> Property[key.name="throwOnValidationError"][value.type="Literal"][value.value=true]))',
    message:
      'Mongoose insertMany({ ordered: false }) 必须显式传入 throwOnValidationError: true，避免预校验失败被静默跳过。'
  },
  {
    selector:
      'ExpressionStatement > CallExpression[callee.object.type="ThisExpression"][callee.property.name=/^(txOpts|readOpts|db|readDb)$/], ExpressionStatement > UnaryExpression[operator="void"] > CallExpression[callee.object.type="ThisExpression"][callee.property.name=/^(txOpts|readOpts|db|readDb)$/]',
    message:
      '禁止丢弃 this.txOpts / this.readOpts / this.db / this.readDb 的返回值，请用局部变量接收并在当前方法透传给底层调用。'
  }
];

const DAL_DB_REPO_SYNTAX_REDLINES = [
  ...DAL_DB_SHARED_SYNTAX_REDLINES,
  ...MONGO_SCHEMA_IMPLICIT_INDEX_REDLINES,
  {
    selector: 'TSAsExpression > TSTypeReference[typeName.name="Record"]',
    message:
      'DAL 仓储禁止使用 as Record<...> 宽化类型，请使用最小类型守卫（typeof + in）或 Zod Schema。'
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
    message:
      '禁止使用 {} as ClientSession 伪造会话，请使用真实 MongoDB 副本集会话或 createManagedDbSession。'
  }
];

const MARKETPLACE_IGNORE = 'projects/marketplace/**';
const marketplaceTsParser = nextTs.find(
  (entry) => typeof entry?.languageOptions?.parser?.parseForESLint === 'function'
)?.languageOptions?.parser;

/**
 * 为既有全局/仓库规则块排除 `projects/marketplace/**`，使市场源码仅进入 `fastgpt/no-raw-zod-enum` 门禁，
 * 避免同时激活无关的旧规则。
 *
 * @param {import('eslint').Linter.Config[]} configs
 * @returns {import('eslint').Linter.Config[]}
 */
const excludeMarketplace = (configs) =>
  configs.map((entry) => {
    const nonIgnoreKeys = Object.keys(entry).filter((key) => key !== 'name' && key !== 'ignores');
    // Flat Config 中仅含 ignores 的对象是全局忽略，不可向其追加 scoped ignore。
    if (nonIgnoreKeys.length === 0) {
      return entry;
    }
    return {
      ...entry,
      ignores: [...(entry.ignores ?? []), MARKETPLACE_IGNORE]
    };
  });

export default defineConfig([
  ...excludeMarketplace(nextVitals),
  ...excludeMarketplace(nextTs),
  {
    name: 'fastgpt/linter-options',
    linterOptions: {
      reportUnusedDisableDirectives: 'error'
    }
  },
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
    files: ['**/*.{ts,tsx,mts,cts}'],
    ignores: [MARKETPLACE_IGNORE],
    plugins: {
      fastgpt: fastgptEslintPlugin
    },
    processor: 'fastgpt/disable-reason-guard',
    rules: {
      'no-var': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'always'],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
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
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
          minimumDescriptionLength: 3
        }
      ],

      'jsx-a11y/aria-props': 'error',
      'jsx-a11y/aria-proptypes': 'error',
      'jsx-a11y/aria-unsupported-elements': 'error',
      'jsx-a11y/role-has-required-aria-props': 'error',
      'jsx-a11y/role-supports-aria-props': 'error',

      'fastgpt/no-zod-coerce-number': 'error',
      'fastgpt/no-mongo-lookup-mixed': 'error',
      'fastgpt/no-dynamic-import-as-string': 'error',
      'fastgpt/prefer-type-over-interface': 'error',
      'fastgpt/no-dynamic-i18n-key': 'error',
      'fastgpt/no-native-title-tooltip': 'error',
      'fastgpt/require-eslint-disable-reason': 'error',
      'fastgpt/no-duplicate-imports': 'error',
      'fastgpt/exported-max-params': 'error',
      'fastgpt/no-t-as-any': 'error',
      'fastgpt/no-unsafe-type-assertion': 'error',

      '@next/next/no-html-link-for-pages': 'off',
      'react-hooks/rules-of-hooks': 'off'
    }
  },
  {
    // NumSchema 自身定义文件除外
    name: 'fastgpt/zod-primitive-definition-exemption',
    files: ['packages/global/common/zod/index.ts'],
    rules: {
      'fastgpt/no-zod-coerce-number': 'off'
    }
  },
  {
    // 插件市场未接入仓库全量旧规则，仅挂载 TS/JSX 解析器与枚举门禁，避免误开启无关旧规则。
    name: 'fastgpt/zod-enum-fallback-marketplace-parser',
    files: ['projects/marketplace/**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      ...(marketplaceTsParser ? { parser: marketplaceTsParser } : {}),
      parserOptions: {
        ecmaFeatures: { jsx: true }
      }
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'off'
    },
    plugins: {
      fastgpt: fastgptEslintPlugin
    }
  },
  {
    name: 'fastgpt/zod-enum-fallback',
    files: [
      'packages/**/*.{ts,tsx,mts,cts}',
      'projects/**/*.{ts,tsx,mts,cts}',
      'cli/**/*.{ts,tsx,mts,cts}',
      'sdk/**/*.{ts,tsx,mts,cts}'
    ],
    ignores: [
      'packages/global/common/zod/enum.ts',
      '**/test/**',
      '**/tests/**',
      '**/__tests__/**',
      '**/*.test.{ts,tsx}',
      '**/*.spec.{ts,tsx}'
    ],
    rules: {
      'fastgpt/no-raw-zod-enum': 'error'
    }
  },
  {
    // pro/ 子模块尚未生成存量基线，先以 warn 提示不阻断 CI；补齐 pro 基线后合并进上方 error 门禁。
    name: 'fastgpt/zod-enum-fallback-pro',
    files: ['pro/**/*.{ts,tsx,mts,cts}'],
    ignores: [
      '**/test/**',
      '**/tests/**',
      '**/__tests__/**',
      '**/*.test.{ts,tsx}',
      '**/*.spec.{ts,tsx}'
    ],
    rules: {
      'fastgpt/no-raw-zod-enum': 'warn'
    }
  },
  ...(legacyZodEnumFiles.length > 0
    ? [
        {
          name: 'fastgpt/zod-enum-fallback-baseline',
          files: legacyZodEnumFiles,
          rules: {
            'fastgpt/no-raw-zod-enum': 'warn'
          }
        }
      ]
    : []),
  {
    name: 'fastgpt/chat-source-semantics',
    files: ['packages/**/*.{ts,tsx}', 'projects/**/*.{ts,tsx}', 'pro/**/*.{ts,tsx}'],
    ignores: [
      MARKETPLACE_IGNORE,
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
    files: ['packages/dal/**/*.{ts,tsx,mts,cts}', 'pro/admin/src/dal/**/*.{ts,tsx,mts,cts}'],
    rules: {
      'no-console': 'error',
      'no-restricted-imports': ['error', { patterns: DAL_FORBIDDEN_UPSTREAM_IMPORT_PATTERNS }]
    }
  },
  {
    name: 'fastgpt/dal-repo-type-purity',
    files: [
      'packages/dal/db/repos/**/repo.type.ts',
      'packages/dal/db/repos/_shared/**/*.ts',
      'pro/admin/src/dal/db/repos/**/repo.type.ts',
      'pro/admin/src/dal/db/repos/_shared/**/*.ts'
    ],
    rules: {
      'fastgpt/dal-contract-purity': 'error'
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
      'pro/admin/src/dal/db/**/*.{ts,tsx}',
      'pro/admin/src/service/**/*.{ts,tsx}',
      'pro/admin/src/pages/api/**/*.{ts,tsx}'
    ],
    ignores: ['**/test/**', '**/tests/**', '**/*.test.ts', '**/*.spec.ts'],
    rules: {
      'fastgpt/no-parallel-tx-session': 'error'
    }
  },
  {
    name: 'fastgpt/no-s3-io-in-transaction',
    files: [
      'packages/dal/db/**/*.{ts,tsx}',
      'packages/service/**/*.{ts,tsx}',
      'projects/app/src/pages/api/**/*.{ts,tsx}',
      'projects/app/src/service/**/*.{ts,tsx}',
      'projects/app/src/migration/**/*.{ts,tsx}',
      'pro/admin/src/**/*.{ts,tsx}'
    ],
    ignores: ['**/test/**', '**/tests/**', '**/*.test.ts', '**/*.spec.ts'],
    rules: {
      'fastgpt/no-s3-io-in-transaction': 'error'
    }
  },
  {
    name: 'fastgpt/no-direct-s3-delete',
    files: [
      'packages/dal/db/**/*.{ts,tsx}',
      'packages/service/**/*.{ts,tsx}',
      'projects/app/src/pages/api/**/*.{ts,tsx}',
      'projects/app/src/service/**/*.{ts,tsx}',
      'projects/app/src/migration/**/*.{ts,tsx}',
      'pro/admin/src/**/*.{ts,tsx}'
    ],
    ignores: [
      // S3 删除单出口（Outbox 调度器、队列 worker 与底层基类/探针）
      'packages/service/common/s3/lifecycle/dispatcher.ts',
      'packages/service/common/s3/queue/delete.ts',
      'packages/service/common/s3/buckets/base.ts',
      'packages/service/common/system/systemInstanceConfig/probe.ts',
      // 历史数据升级迁移任务（如 4.18.0 旧归档清理）
      'projects/app/src/migration/tasks/**',
      '**/test/**',
      '**/tests/**',
      '**/*.test.ts',
      '**/*.spec.ts'
    ],
    rules: {
      'fastgpt/no-direct-s3-delete': 'error'
    }
  },
  {
    name: 'fastgpt/mongo-schema-no-implicit-indexes',
    files: [
      'packages/service/**/*schema*.ts',
      'packages/service/**/*Schema*.ts',
      'projects/**/*schema*.ts',
      'projects/**/*Schema*.ts',
      'pro/admin/src/**/*schema*.ts',
      'pro/admin/src/**/*Schema*.ts'
    ],
    ignores: [
      MARKETPLACE_IGNORE,
      'packages/service/common/mongo/schemaIndexes.ts',
      'packages/service/test/common/mongo/schemaIndexes.test.ts',
      'pro/admin/src/dal/**'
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
    name: 'fastgpt/dal-db-kernel-redlines',
    files: [
      'packages/dal/db/*.{ts,tsx,mts,cts}',
      'packages/dal/db/mongo/**/*.{ts,tsx,mts,cts}',
      'packages/dal/db/oceanbase/**/*.{ts,tsx,mts,cts}',
      'pro/admin/src/dal/db/*.{ts,tsx,mts,cts}'
    ],
    ignores: ['packages/dal/testing/**'],
    rules: {
      'no-restricted-syntax': ['error', ...DAL_DB_SHARED_SYNTAX_REDLINES]
    }
  },
  {
    name: 'fastgpt/dal-db-repo-redlines',
    files: [
      'packages/dal/db/repos/**/*.{ts,tsx,mts,cts}',
      'pro/admin/src/dal/db/repos/**/*.{ts,tsx,mts,cts}'
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'fastgpt/no-dal-root-zod-unknown': 'error',
      'no-restricted-syntax': ['error', ...DAL_DB_REPO_SYNTAX_REDLINES]
    }
  },
  {
    name: 'fastgpt/dal-testing-redlines',
    files: [
      'packages/dal/testing/**/*.{ts,tsx,mts,cts}',
      'packages/dal/test/**/*.{ts,tsx,mts,cts}',
      'pro/admin/test/dal/**/*.{ts,tsx,mts,cts}'
    ],
    rules: {
      'no-restricted-syntax': ['error', ...DAL_TESTING_SYNTAX_REDLINES]
    }
  },
  {
    name: 'fastgpt/dal-private-boundary',
    files: [
      'packages/**/*.{ts,tsx,mts,cts}',
      'projects/**/*.{ts,tsx,mts,cts}',
      'pro/**/*.{ts,tsx,mts,cts}',
      'cli/**/*.{ts,tsx,mts,cts}',
      'sdk/**/*.{ts,tsx,mts,cts}',
      'test/**/*.{ts,tsx,mts,cts}'
    ],
    ignores: [MARKETPLACE_IGNORE],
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
    name: 'fastgpt/global-layer-boundary',
    files: ['packages/global/**/*.{ts,tsx,mts,cts}'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                ...DAL_REPO_TYPE_FORBIDDEN_DRIVER_IMPORT_GROUPS,
                '@zilliz/milvus2-sdk-node',
                '@zilliz/milvus2-sdk-node/*'
              ],
              message: 'packages/global 保持 browser-safe，严禁引入服务端数据库驱动或 SDK。'
            },
            {
              group: [
                '@fastgpt/dal',
                '@fastgpt/dal/*',
                '@fastgpt/web',
                '@fastgpt/web/*',
                '@fastgpt/service',
                '@fastgpt/service/*'
              ],
              message:
                'packages/global 为最底层共享原子包，禁止反向依赖 @fastgpt/dal、@fastgpt/web 或 @fastgpt/service（含 import type）。'
            }
          ]
        }
      ]
    }
  },
  {
    name: 'fastgpt/frontend-no-server-imports',
    files: [
      'packages/web/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/pageComponents/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/components/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/web/**/*.{ts,tsx,mts,cts}'
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@fastgpt/service', '@fastgpt/service/*', '@fastgpt/dal', '@fastgpt/dal/*'],
              message:
                '前端包与页面组件禁止引入 @fastgpt/service 或 @fastgpt/dal（含 import type），共享契约请下沉至 @fastgpt/global。'
            }
          ]
        }
      ]
    }
  },
  {
    name: 'fastgpt/worker-no-direct-otel-logger',
    files: [
      'packages/service/worker/readFile/**/*.{ts,tsx,mts,cts}',
      'packages/service/worker/htmlStr2Md/**/*.{ts,tsx,mts,cts}',
      'packages/service/worker/countGptMessagesTokens/**/*.{ts,tsx,mts,cts}',
      'packages/service/worker/text2Chunks/**/*.{ts,tsx,mts,cts}',
      'packages/service/worker/utils/**/*.{ts,tsx,mts,cts}'
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/common/logger',
                '**/common/logger/*',
                '@fastgpt/service/common/logger',
                '@fastgpt/service/common/logger/*',
                '@fastgpt-sdk/otel',
                '@fastgpt-sdk/otel/*'
              ],
              message:
                'worker 线程未初始化 OTel/LogTape，禁止直接引入 common/logger 或 @fastgpt-sdk/otel，请使用 worker/utils/logger 的 getWorkerLogger()（经主线程 WorkerPool 统一采集）。'
            }
          ]
        }
      ]
    }
  },
  {
    name: 'fastgpt/server-no-console',
    files: [
      'packages/service/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/pages/api/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/service/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/migration/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/dal/**/*.{ts,tsx,mts,cts}',
      'projects/app/src/instrumentation*.ts'
    ],
    ignores: [
      // 进程启动阶段运行于 configureLogger 之前，或在 logger 初始化失败时兜底输出
      'packages/service/common/proxy/index.ts',
      'packages/service/common/system/initError.ts',
      'projects/app/src/instrumentation-node.ts',
      // 独立命令行压测脚本输出汇总表格
      '**/*.benchmark.ts'
    ],
    rules: {
      'no-console': 'error'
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
      'vitest.eslint.config.mts',
      '**/next-env.d.ts',
      '**/bin/',
      '**/scripts/',
      'deploy/',
      'document/',
      'projects/marketplace/**/*.{js,jsx,mjs,cjs}',

      'lint-staged.config.mjs'
    ],
    'fastgpt/global-ignores'
  )
]);

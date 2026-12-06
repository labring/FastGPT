import path from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const eslint = new ESLint({ cwd: REPO_ROOT });

const lintSnippet = async ({ filePath, code }: { filePath: string; code: string }) => {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(REPO_ROOT, filePath)
  });
  return result.messages;
};

describe('FastGPT root ESLint governance rules', () => {
  it('blocks every governed forbidden pattern across production and test files', async () => {
    const forbiddenCases = [
      {
        name: 'z.coerce.number() in service file',
        filePath: 'packages/service/core/demo/env.ts',
        code: "import z from 'zod';\nexport const s = z.coerce.number();\n",
        ruleId: 'fastgpt/no-zod-coerce-number'
      },
      {
        name: 'z.coerce.number() in test file (unified test rules)',
        filePath: 'packages/global/test/demo/schema.test.ts',
        code: "import z from 'zod';\nexport const s = z.coerce.number();\n",
        ruleId: 'fastgpt/no-zod-coerce-number'
      },
      {
        name: 'top-level z.unknown() in DAL repo.type.ts',
        filePath: 'packages/dal/db/repos/demo/repo.type.ts',
        code: "import z from 'zod';\nexport const DemoReadSchema = z.unknown();\n",
        ruleId: 'fastgpt/no-dal-root-zod-unknown'
      },
      {
        name: 'parseRow(..., z.unknown()) in DAL mongo repo',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: "import z from 'zod';\nexport const run = (repo: { parseRow: (d: unknown, s: unknown) => unknown }) => repo.parseRow({}, z.unknown());\n",
        ruleId: 'fastgpt/no-dal-root-zod-unknown'
      },
      {
        name: 'explicit any in DAL repo',
        filePath: 'packages/dal/db/repos/demo/repo.ts',
        code: 'export const x: any = 1;\n',
        ruleId: '@typescript-eslint/no-explicit-any'
      },
      {
        name: 'MongoDB 4.4 incompatible $lookup mixing localField and pipeline',
        filePath: 'packages/service/core/demo/list.ts',
        code: "export const stage = { $lookup: { from: 'users', localField: 'uid', foreignField: '_id', pipeline: [], as: 'u' } };\n",
        ruleId: 'fastgpt/no-mongo-lookup-mixed'
      },
      {
        name: 'template literal dynamic i18n key in prod',
        filePath: 'projects/app/src/pageComponents/demo/Card.tsx',
        code: 'export const run = (t: (k: string) => string, s: string) => t(`common:status_${s}`);\n',
        ruleId: 'fastgpt/no-dynamic-i18n-key'
      },
      {
        name: 'string concat dynamic i18nT key in test',
        filePath: 'packages/web/test/demo/i18n.test.ts',
        code: "export const run = (i18nT: (k: string) => string, s: string) => i18nT('common:' + s);\n",
        ruleId: 'fastgpt/no-dynamic-i18n-key'
      },
      {
        name: 'ternary dynamic i18n key',
        filePath: 'projects/app/src/pageComponents/demo/Card.tsx',
        code: "export const run = (t: (k: string) => string, ok: boolean) => t(ok ? 'common:yes' : 'common:no');\n",
        ruleId: 'fastgpt/no-dynamic-i18n-key'
      },
      {
        name: 'type-cast wrapped ternary dynamic i18n key',
        filePath: 'projects/app/src/pageComponents/demo/Card.tsx',
        code: "export const run = (i18n: { t: (k: string) => string }, ok: boolean) => i18n.t((ok ? 'common:yes' : 'common:no') as string);\n",
        ruleId: 'fastgpt/no-dynamic-i18n-key'
      },
      {
        name: 'type-cast wrapped template dynamic i18n key',
        filePath: 'projects/app/src/pageComponents/demo/Card.tsx',
        code: 'export const run = (t: (k: string) => string, s: string) => t(`common:${s}` as string);\n',
        ruleId: 'fastgpt/no-dynamic-i18n-key'
      },
      {
        name: 'dynamic import with as string cast',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import('pdf-parse' as string);\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with chained as unknown as string cast',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import('pdf-parse' as unknown as string);\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with template literal cast as any',
        filePath: 'packages/service/core/demo/loader.ts',
        code: 'export const load = () => import(`pdf-parse` as any);\n',
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with angle-bracket cast',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import(<string>'pdf-parse');\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with satisfies wrapper (degrades to Promise<any>)',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import('./mod' satisfies string);\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with non-null assertion wrapper (degrades to Promise<any>)',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import('./mod'!);\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with as const wrapper (degrades to Promise<any>)',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import('./mod' as const);\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'dynamic import with widening cast wrapped by satisfies',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const load = () => import(('pdf-parse' as string) satisfies string);\n",
        ruleId: 'fastgpt/no-dynamic-import-as-string'
      },
      {
        name: 'non-null assertion after optional chain property access',
        filePath: 'packages/service/core/demo/user.ts',
        code: 'export const getTeamId = (u?: { team?: { id: string } }) => u?.team?.id!;\n',
        ruleId: '@typescript-eslint/no-non-null-asserted-optional-chain'
      },
      {
        name: 'non-null assertion after optional chain call',
        filePath: 'packages/service/core/demo/user.ts',
        code: 'export const run = (fn?: () => string) => fn?.()!;\n',
        ruleId: '@typescript-eslint/no-non-null-asserted-optional-chain'
      },
      {
        name: 'interface declaration in production file',
        filePath: 'packages/global/core/demo/type.ts',
        code: 'export interface DemoItem { id: string; }\n',
        ruleId: 'fastgpt/prefer-type-over-interface'
      },
      {
        name: 'interface declaration in test file (unified test rules)',
        filePath: 'packages/global/test/demo/type.test.ts',
        code: 'interface MockRow { id: string; }\nexport const row: MockRow = { id: "1" };\n',
        ruleId: 'fastgpt/prefer-type-over-interface'
      },
      {
        name: 'native title on Box',
        filePath: 'projects/app/src/pageComponents/demo/Cell.tsx',
        code: 'export const Cell = ({ name }: { name: string }) => <Box title={name}>{name}</Box>;\n',
        ruleId: 'fastgpt/no-native-title-tooltip'
      },
      {
        name: 'native title on span',
        filePath: 'packages/web/components/demo/Cell.tsx',
        code: 'export const Cell = ({ name }: { name: string }) => <span title={name}>{name}</span>;\n',
        ruleId: 'fastgpt/no-native-title-tooltip'
      },
      {
        name: 'packages/global importing @fastgpt/service',
        filePath: 'packages/global/core/demo/type.ts',
        code: "import type { Foo } from '@fastgpt/service/core/demo/type';\nexport type Bar = Foo;\n",
        ruleId: '@typescript-eslint/no-restricted-imports'
      },
      {
        name: 'packages/global test importing @fastgpt/dal',
        filePath: 'packages/global/test/demo/boundary.test.ts',
        code: "import type { DbSession } from '@fastgpt/dal/db/types';\nexport type T = DbSession;\n",
        ruleId: '@typescript-eslint/no-restricted-imports'
      },
      {
        name: 'frontend component importing @fastgpt/service',
        filePath: 'projects/app/src/pageComponents/demo/Modal.tsx',
        code: "import type { Foo } from '@fastgpt/service/core/demo/type';\nexport type Bar = Foo;\n",
        ruleId: '@typescript-eslint/no-restricted-imports'
      },
      {
        name: 'packages/web test importing @fastgpt/dal',
        filePath: 'packages/web/test/demo/boundary.test.ts',
        code: "import type { DbSession } from '@fastgpt/dal/db/types';\nexport type T = DbSession;\n",
        ruleId: '@typescript-eslint/no-restricted-imports'
      },
      {
        name: 'server code calling console.log',
        filePath: 'packages/service/core/demo/service.ts',
        code: "export const run = () => { console.log('hi'); };\n",
        ruleId: 'no-console'
      },
      {
        name: 'server test calling console.warn (unified test rules)',
        filePath: 'packages/service/test/core/demo/service.test.ts',
        code: "export const run = () => { console.warn('hi'); };\n",
        ruleId: 'no-console'
      },
      {
        name: 'API route calling console.error',
        filePath: 'projects/app/src/pages/api/demo/test.ts',
        code: "export const run = () => { console.error('boom'); };\n",
        ruleId: 'no-console'
      },
      {
        name: 'app service calling console.log',
        filePath: 'projects/app/src/service/common/system/demo.ts',
        code: "export const run = () => { console.log('boom'); };\n",
        ruleId: 'no-console'
      },
      {
        name: 'app migration calling console.warn',
        filePath: 'projects/app/src/migration/tasks/demo/run.ts',
        code: "export const run = () => { console.warn('boom'); };\n",
        ruleId: 'no-console'
      },
      {
        name: 'app dal calling console.error',
        filePath: 'projects/app/src/dal/redis/demo.ts',
        code: "export const run = () => { console.error('boom'); };\n",
        ruleId: 'no-console'
      },
      {
        name: 'worker thread importing common/logger directly',
        filePath: 'packages/service/worker/readFile/extension/demo.ts',
        code: "import { getLogger } from '../../../common/logger';\nexport const run = () => getLogger();\n",
        ruleId: '@typescript-eslint/no-restricted-imports'
      },
      {
        name: 'worker thread importing @fastgpt-sdk/otel directly',
        filePath: 'packages/service/worker/htmlStr2Md/demo.ts',
        code: "import { getLogger } from '@fastgpt-sdk/otel/logger';\nexport const run = () => getLogger();\n",
        ruleId: '@typescript-eslint/no-restricted-imports'
      },
      {
        name: 'z.coerce.number() in .mts file',
        filePath: 'packages/next/demo.mts',
        code: "import z from 'zod';\nexport const s = z.coerce.number();\n",
        ruleId: 'fastgpt/no-zod-coerce-number'
      },
      {
        name: 'z.coerce.number() in mcp_server .ts file',
        filePath: 'projects/mcp_server/src/env.ts',
        code: "import z from 'zod';\nexport const s = z.coerce.number();\n",
        ruleId: 'fastgpt/no-zod-coerce-number'
      },
      {
        name: 'loose equality ==',
        filePath: 'packages/global/core/demo/eq.ts',
        code: 'export const check = (a: number, b: number) => a == b;\n',
        ruleId: 'eqeqeq'
      },
      {
        name: 'loose null inequality != null',
        filePath: 'packages/service/core/demo/eq.ts',
        code: 'export const check = (v: unknown) => v != null;\n',
        ruleId: 'eqeqeq'
      },
      {
        name: 'var declaration',
        filePath: 'packages/global/core/demo/var.ts',
        code: 'export const run = () => { var x = 1; return x; };\n',
        ruleId: 'no-var'
      },
      {
        name: 'reassigned-never let declaration',
        filePath: 'packages/global/core/demo/let.ts',
        code: 'export const run = () => { let x = 1; return x; };\n',
        ruleId: 'prefer-const'
      },
      {
        name: 'invalid aria attribute is error',
        filePath: 'packages/web/components/demo/Btn.tsx',
        code: 'export const Btn = () => <button aria-not-a-prop="true">ok</button>;\n',
        ruleId: 'jsx-a11y/aria-props'
      },
      {
        name: '@ts-ignore without description',
        filePath: 'packages/service/core/demo/ignore.ts',
        code: '// @ts-ignore\nexport const x: number = "1";\n',
        ruleId: '@typescript-eslint/ban-ts-comment'
      },
      {
        name: '@ts-ignore even with description is rejected',
        filePath: 'packages/service/core/demo/ignoreDesc.ts',
        code: '// @ts-ignore -- legacy bypass\nexport const x: number = "1";\n',
        ruleId: '@typescript-eslint/ban-ts-comment'
      },
      {
        name: '@ts-expect-error without description',
        filePath: 'packages/service/core/demo/expectNoDesc.ts',
        code: '// @ts-expect-error\nexport const x: number = "1";\n',
        ruleId: '@typescript-eslint/ban-ts-comment'
      },
      {
        name: 'blanket block /* eslint-disable */ cannot bypass guard',
        filePath: 'packages/service/core/demo/blanketBlock.ts',
        code: '/* eslint-disable */\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'blanket block /* eslint-disable -- reason */ without rule name',
        filePath: 'packages/service/core/demo/blanketReason.ts',
        code: '/* eslint-disable -- 试图全文件关闭 */\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'same-line blanket // eslint-disable-line cannot bypass guard',
        filePath: 'packages/service/core/demo/blanketLine.ts',
        code: 'export const run = () => { var x = 1; return x; }; // eslint-disable-line\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'next-line eslint-disable without -- reason',
        filePath: 'packages/service/core/demo/noReason.ts',
        code: '// eslint-disable-next-line no-var\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'next-line eslint-disable with too-short reason',
        filePath: 'packages/service/core/demo/shortReason.ts',
        code: '// eslint-disable-next-line no-var -- ok\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'self-disable of require-eslint-disable-reason is rejected',
        filePath: 'packages/service/core/demo/selfDisable.ts',
        code: '/* eslint-disable fastgpt/require-eslint-disable-reason -- bypass */\nexport const ok = 1;\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'quoted self-disable of require-eslint-disable-reason is rejected',
        filePath: 'packages/service/core/demo/quotedSelfDisable.ts',
        code: '// eslint-disable-next-line "fastgpt/require-eslint-disable-reason" -- bypass\nexport const ok = 1;\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'file-inline /* eslint ...: off */ cannot bypass disable-reason guard',
        filePath: 'packages/service/core/demo/inlineConfigOff.ts',
        code: '/* eslint fastgpt/require-eslint-disable-reason: "off" */\n/* eslint-disable */\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'file-inline /* eslint ...: 0 */ with unicode escape cannot bypass guard',
        filePath: 'packages/service/core/demo/inlineConfigUnicode.ts',
        code: '/* eslint "fastgpt/require-eslint-disable-\\u0072eason": [0] */\n/* eslint-disable */\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'file-inline /* eslint ...: warn */ cannot downgrade guard to warning',
        filePath: 'packages/service/core/demo/inlineConfigWarn.ts',
        code: '/* eslint fastgpt/require-eslint-disable-reason: "warn" */\n// eslint-disable-next-line no-var\nexport const run = () => { var x = 1; return x; };\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'JSX comment eslint-disable without -- reason',
        filePath: 'packages/web/components/demo/JsxDisable.tsx',
        code: 'export const Comp = () => (\n  <div>\n    {/* eslint-disable-next-line jsx-a11y/aria-props */}\n    <button aria-not-a-prop="true">ok</button>\n  </div>\n);\n',
        ruleId: 'fastgpt/require-eslint-disable-reason'
      },
      {
        name: 'duplicate value imports from same module',
        filePath: 'packages/global/core/demo/dup.ts',
        code: "import { a } from './x';\nimport { b } from './x';\nexport const r = [a, b];\n",
        ruleId: 'fastgpt/no-duplicate-imports'
      },
      {
        name: 'duplicate declaration-level type imports from same module',
        filePath: 'packages/global/core/demo/dupType.ts',
        code: "import type { A } from './x';\nimport type { B } from './x';\nexport type T = A & B;\n",
        ruleId: 'fastgpt/no-duplicate-imports'
      },
      {
        name: 'duplicate inline-type value imports from same module',
        filePath: 'packages/global/core/demo/dupInlineType.ts',
        code: "import { type A } from './x';\nimport { type B } from './x';\nexport type T = A & B;\n",
        ruleId: 'fastgpt/no-duplicate-imports'
      },
      {
        name: 'indirect local re-export in DAL mongo kernel',
        filePath: 'packages/dal/db/mongo/demo.ts',
        code: "import { foo } from './errors';\nexport { foo };\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'indirect type re-export in DAL repo',
        filePath: 'packages/dal/db/repos/demo/repo.type.ts',
        code: "import type { Foo } from './other';\nexport type { Foo };\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 're-export from in DAL oceanbase kernel',
        filePath: 'packages/dal/db/oceanbase/demo.ts',
        code: "export { foo } from './base';\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'z.coerce.date() in DAL mongo kernel',
        filePath: 'packages/dal/db/mongo/demo.ts',
        code: "import z from 'zod';\nexport const s = z.coerce.date();\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'unordered Mongoose insertMany without throwOnValidationError in DAL repo',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: 'export class R { model = { insertMany: async (_docs: unknown[], _opts: unknown) => [] }; async run(txOpts: Record<string, unknown>) { return this.model.insertMany([], { ...txOpts, ordered: false }); } }\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'unordered Mongoose insertMany with throwOnValidationError false in DAL kernel',
        filePath: 'packages/dal/db/mongo/demo.ts',
        code: 'export class R { model = { insertMany: async (_docs: unknown[], _opts: unknown) => [] }; async run() { return this.model.insertMany([], { ordered: false, throwOnValidationError: false }); } }\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'dangling this.txOpts(tx) statement in DAL repo',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: 'export class R { txOpts(_tx?: unknown) { return {}; } run(tx?: unknown) { this.txOpts(tx); return 1; } }\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'void-discarded this.readOpts(...) statement in DAL repo',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: 'export class R { readOpts(_opts?: unknown) { return {}; } run(tx?: unknown) { void this.readOpts({ tx }); return 1; } }\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'dangling this.db(tx) statement in OceanBase DAL repo',
        filePath: 'packages/dal/db/repos/demo/oceanbase/repo.ts',
        code: 'export class R { db(_tx?: unknown) { return {}; } run(tx?: unknown) { this.db(tx); return 1; } }\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'dangling this.readDb(...) statement in OceanBase DAL repo',
        filePath: 'packages/dal/db/repos/demo/oceanbase/repo.ts',
        code: 'export class R { readDb(_opts?: unknown) { return {}; } run(tx?: unknown) { this.readDb({ tx }); return 1; } }\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'exported function declaration with 3 params',
        filePath: 'packages/service/core/demo/params.ts',
        code: 'export function createItem(a: string, b: number, c: boolean) { return [a, b, c]; }\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'exported arrow function with default/optional 3rd param',
        filePath: 'packages/service/core/demo/paramsArrow.ts',
        code: 'export const createItem = (a: string, b?: number, c = true) => [a, b, c];\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'exported arrow function with rest param as 3rd slot',
        filePath: 'packages/service/core/demo/paramsRest.ts',
        code: 'export const joinPath = (base: string, seg: string, ...rest: string[]) => [base, seg, ...rest].join("/");\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'export default anonymous function with 3 params',
        filePath: 'packages/service/core/demo/paramsDefault.ts',
        code: 'export default function (a: string, b: number, c: boolean) { return [a, b, c]; }\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'export default arrow function with 3 params',
        filePath: 'packages/service/core/demo/paramsDefaultArrow.ts',
        code: 'export default (a: string, b: number, c: boolean) => [a, b, c];\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'indirect export { fn } referencing top-level 3-param function',
        filePath: 'packages/service/core/demo/paramsIndirect.ts',
        code: 'function createItem(a: string, b: number, c: boolean) { return [a, b, c]; }\nexport { createItem };\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'indirect export default fn referencing top-level 3-param arrow',
        filePath: 'packages/service/core/demo/paramsIndirectDefault.ts',
        code: 'const createItem = (a: string, b: number, c: boolean) => [a, b, c];\nexport default createItem;\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'variable alias export referencing top-level 3-param arrow',
        filePath: 'packages/service/core/demo/paramsAliasExport.ts',
        code: 'const format = (a: string, b: number, c: boolean) => [a, b, c];\nexport const normalize = format;\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'chained variable alias export referencing top-level 3-param function',
        filePath: 'packages/service/core/demo/paramsChainedAliasExport.ts',
        code: 'function format(a: string, b: number, c: boolean) { return [a, b, c]; }\nconst alias = format;\nexport const normalize = alias;\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'exported function with this pseudo-param plus 3 real params',
        filePath: 'packages/service/core/demo/paramsThis.ts',
        code: 'export function run(this: { id: string }, a: string, b: number, c: boolean) { return [this.id, a, b, c]; }\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 'business handler (req, res, body, options?) is not exempt as Express middleware',
        filePath: 'packages/service/core/demo/handler.ts',
        code: 'export function handleDebug(req: unknown, res: unknown, body: unknown, options?: unknown) { return [req, res, body, options]; }\n',
        ruleId: 'fastgpt/exported-max-params'
      },
      {
        name: 't(key as any) in production file',
        filePath: 'projects/app/src/pageComponents/demo/Label.tsx',
        code: 'export const run = (t: (k: string) => string, k: string) => t(k as any);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 'i18n.t(key as any) in test file (unified test rules)',
        filePath: 'projects/app/test/web/demo/i18n.test.ts',
        code: 'export const run = (i18n: { t: (k: string) => string }, k: string) => i18n.t(k as any);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(<any>key) angle-bracket cast',
        filePath: 'packages/web/components/demo/label.ts',
        code: 'export const run = (t: (k: string) => string, k: string) => t(<any>k);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(key as ParseKeys) and generic ParseKeys',
        filePath: 'projects/app/src/pageComponents/demo/Label.tsx',
        code: "type ParseKeys<Ns = string> = Ns;\nexport const run = (t: (k: ParseKeys) => string, k: string) => t(k as ParseKeys<'common'>);\n",
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(<ParseKeys<...>>key) angle-bracket generic cast',
        filePath: 'packages/web/components/demo/label.ts',
        code: "type ParseKeys<Ns = string> = Ns;\nexport const run = (t: (k: ParseKeys) => string, k: string) => t(<ParseKeys<'common'>>k);\n",
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(key as i18next.ParseKeys)',
        filePath: 'projects/app/src/pageComponents/demo/Label.tsx',
        code: 'export const run = (t: (k: string) => string, k: string) => t(k as i18next.ParseKeys);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(key as unknown as ParseKeys)',
        filePath: 'projects/app/src/pageComponents/demo/Label.tsx',
        code: 'type ParseKeys = string;\nexport const run = (t: (k: ParseKeys) => string, k: unknown) => t(k as unknown as ParseKeys);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(key as any as string) inner forbidden cast in chain',
        filePath: 'projects/app/src/pageComponents/demo/Label.tsx',
        code: 'export const run = (t: (k: string) => string, k: unknown) => t(k as any as string);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 't(key as never)',
        filePath: 'projects/app/src/pageComponents/demo/Label.tsx',
        code: 'export const run = (t: (k: string) => string, k: string) => t(k as never);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 'i18nT(key as any)',
        filePath: 'packages/global/core/demo/i18n.ts',
        code: 'export const run = (i18nT: (k: string) => string, k: string) => i18nT(k as any);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 'member translator flow.t?.(key as any)',
        filePath: 'projects/app/src/pageComponents/demo/FlowLabel.tsx',
        code: 'export const run = (flow: { t?: (k: string) => string }, k: string) => flow.t?.(k as any);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 'optional-chained i18n?.t(key as any)',
        filePath: 'projects/app/src/pageComponents/demo/OptLabel.tsx',
        code: 'export const run = (i18n: { t: (k: string) => string } | undefined, k: string) => i18n?.t(k as any);\n',
        ruleId: 'fastgpt/no-t-as-any'
      },
      {
        name: 'as never cast in production file',
        filePath: 'packages/service/core/demo/castNever.ts',
        code: 'export const run = (v: unknown) => v as never;\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'angle-bracket never cast in test file',
        filePath: 'packages/service/test/core/demo/castNever.test.ts',
        code: 'export const run = (v: unknown) => <never>v;\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'as unknown as T double cast',
        filePath: 'packages/service/core/demo/doubleUnknown.ts',
        code: 'export const run = (v: string) => v as unknown as number;\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'as any as T double cast',
        filePath: 'packages/service/core/demo/doubleAny.ts',
        code: 'export const run = (v: string) => v as any as number;\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'angle-bracket double cast via unknown',
        filePath: 'packages/service/core/demo/angleDouble.ts',
        code: 'export const run = (v: string) => <number><unknown>v;\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'direct JSON.parse(...) as T cast',
        filePath: 'packages/service/core/demo/jsonParseCast.ts',
        code: 'export const parse = (raw: string) => JSON.parse(raw) as { id: string };\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'globalThis.JSON.parse(...) as T cast',
        filePath: 'packages/service/core/demo/globalJsonParseCast.ts',
        code: 'export const parse = (raw: string) => globalThis.JSON.parse(raw) as { id: string };\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      },
      {
        name: 'JSON.parse(...) as any as unknown bypass',
        filePath: 'packages/service/core/demo/jsonParseAnyUnknown.ts',
        code: 'export const parse = (raw: string) => JSON.parse(raw) as any as unknown;\n',
        ruleId: 'fastgpt/no-unsafe-type-assertion'
      }
    ];

    for (const testCase of forbiddenCases) {
      const messages = await lintSnippet(testCase);
      const hits = messages.filter(
        (message) => message.severity === 2 && message.ruleId === testCase.ruleId
      );
      expect(
        hits.length,
        `Expected rule ${testCase.ruleId} to reject: ${testCase.name}`
      ).toBeGreaterThan(0);
    }
  });

  it('reports multi-line $lookup conflicts on each conflicting property line', async () => {
    const messages = await lintSnippet({
      filePath: 'packages/service/core/demo/lookup.ts',
      code: [
        'export const stage = {',
        '  $lookup: {',
        "    from: 'users',",
        "    localField: 'uid',",
        "    foreignField: '_id',",
        '    pipeline: [],',
        "    as: 'u'",
        '  }',
        '};',
        ''
      ].join('\n')
    });
    const hits = messages.filter(
      (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-mongo-lookup-mixed'
    );
    expect(hits.map((message) => message.line)).toEqual([4, 5, 6]);
  });

  it('reports unused eslint-disable directives as errors', async () => {
    const messages = await lintSnippet({
      filePath: 'packages/global/core/demo/unusedDisable.ts',
      code: '// eslint-disable-next-line no-var -- 历史遗留豁免\nexport const ok = 1;\n'
    });
    const unused = messages.filter(
      (message) => message.severity === 2 && message.message.includes('Unused eslint-disable')
    );
    expect(unused.length).toBe(1);
  });

  it('preserves autofix behavior while the disable-reason-guard processor is active', async () => {
    const fixEslint = new ESLint({ cwd: REPO_ROOT, fix: true });
    const [result] = await fixEslint.lintText(
      'export const run = () => {\n  let x = 1;\n  return x;\n};\n',
      {
        filePath: path.join(REPO_ROOT, 'packages/global/core/demo/autofix.ts')
      }
    );
    expect(result.output).toBe('export const run = () => {\n  const x = 1;\n  return x;\n};\n');

    const [dupResult] = await fixEslint.lintText(
      "import { a } from './x';\nimport { b } from './x';\nexport const r = [a, b];\n",
      {
        filePath: path.join(REPO_ROOT, 'packages/global/core/demo/dupFix.ts')
      }
    );
    expect(dupResult.output).toBe("import { a, b } from './x';\nexport const r = [a, b];\n");
    expect(dupResult.messages.filter((m) => m.severity === 2)).toEqual([]);

    // 合并两条 import type 时生成单条 import type
    const [dupTypeResult] = await fixEslint.lintText(
      "import type { A } from './x';\nimport type { B } from './x';\nexport type T = A & B;\n",
      {
        filePath: path.join(REPO_ROOT, 'packages/global/core/demo/dupTypeFix.ts')
      }
    );
    expect(dupTypeResult.output).toBe("import type { A, B } from './x';\nexport type T = A & B;\n");
    expect(dupTypeResult.messages.filter((m) => m.severity === 2)).toEqual([]);

    // 合并两条运行期 import { type ... } 时保留 import（不降级成 import type），以维持 verbatimModuleSyntax 副作用加载
    const [dupInlineTypeResult] = await fixEslint.lintText(
      "import { type A } from './register.js';\nimport { type B } from './register.js';\nexport type T = A & B;\n",
      {
        filePath: path.join(REPO_ROOT, 'sdk/client/src/dupInlineTypeFix.ts')
      }
    );
    expect(dupInlineTypeResult.output).toBe(
      "import { type A, type B } from './register.js';\nexport type T = A & B;\n"
    );
    expect(dupInlineTypeResult.messages.filter((m) => m.severity === 2)).toEqual([]);
  });

  it('preserves verbatimModuleSyntax runtime module load when import type and import { type } coexist', async () => {
    const fixEslint = new ESLint({ cwd: REPO_ROOT, fix: true });
    const source = [
      "import type { A } from './register.js';",
      "import { type B } from './register.js';",
      'export type T = A & B;',
      ''
    ].join('\n');

    const [result] = await fixEslint.lintText(source, {
      filePath: path.join(REPO_ROOT, 'sdk/client/src/verbatimDemo.ts')
    });
    expect(result.messages.filter((m) => m.severity === 2)).toEqual([]);
    expect(result.output).toBeUndefined();

    const transpile = (code: string) =>
      ts.transpileModule(code, {
        fileName: 'verbatimDemo.ts',
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          verbatimModuleSyntax: true
        }
      }).outputText;

    const beforeJs = transpile(source);
    const afterJs = transpile(result.output ?? source);
    expect(beforeJs).toContain("import {} from './register.js';");
    expect(afterJs).toBe(beforeJs);
  });

  it('preserves module initialization order under default type erasure when inline-type and runtime value imports surround a side-effect import', async () => {
    const fixEslint = new ESLint({ cwd: REPO_ROOT, fix: true });
    const source = [
      "import { type Label } from './register.mjs';",
      "import './init.mjs';",
      "import { readLabel } from './register.mjs';",
      'export const out: Label = readLabel();',
      ''
    ].join('\n');

    const [result] = await fixEslint.lintText(source, {
      filePath: path.join(REPO_ROOT, 'packages/global/core/demo/initOrder.ts')
    });
    expect(result.messages.filter((m) => m.severity === 2)).toEqual([]);
    expect(result.output).toBeUndefined();

    const transpile = (code: string) =>
      ts.transpileModule(code, {
        fileName: 'initOrder.ts',
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          verbatimModuleSyntax: false
        }
      }).outputText;

    const beforeJs = transpile(source);
    const afterJs = transpile(result.output ?? source);
    expect(beforeJs.indexOf("import './init.mjs';")).toBeLessThan(
      beforeJs.indexOf("import { readLabel } from './register.mjs';")
    );
    expect(afterJs).toBe(beforeJs);
  });

  it('skips autofix when either the first or second duplicate import contains inner comments', async () => {
    const fixEslint = new ESLint({ cwd: REPO_ROOT, fix: true });

    const firstWithComment = [
      'import {',
      '  // 保留首条导入内部绑定说明',
      '  a',
      "} from './x';",
      "import { b } from './x';",
      'export const r = [a, b];',
      ''
    ].join('\n');
    const [firstResult] = await fixEslint.lintText(firstWithComment, {
      filePath: path.join(REPO_ROOT, 'packages/global/core/demo/firstCommentDup.ts')
    });
    expect(firstResult.output).toBeUndefined();
    expect(
      firstResult.messages.filter(
        (m) => m.severity === 2 && m.ruleId === 'fastgpt/no-duplicate-imports'
      ).length
    ).toBe(2);

    const secondWithComment = [
      "import { a } from './x';",
      'import {',
      '  // 保留第二条导入内部绑定说明',
      '  b',
      "} from './x';",
      'export const r = [a, b];',
      ''
    ].join('\n');
    const [secondResult] = await fixEslint.lintText(secondWithComment, {
      filePath: path.join(REPO_ROOT, 'packages/global/core/demo/secondCommentDup.ts')
    });
    expect(secondResult.output).toBeUndefined();
    expect(
      secondResult.messages.filter(
        (m) => m.severity === 2 && m.ruleId === 'fastgpt/no-duplicate-imports'
      ).length
    ).toBe(2);
  });

  it('preserves root-config control over require-eslint-disable-reason while blocking inline tampering', async () => {
    const disabledByRootConfig = new ESLint({
      cwd: REPO_ROOT,
      overrideConfig: [
        {
          rules: {
            'fastgpt/require-eslint-disable-reason': 'off'
          }
        }
      ]
    });

    const [result] = await disabledByRootConfig.lintText(
      '/* eslint-disable */\nexport const run = () => { var x = 1; return x; };\n',
      {
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/rootConfigOff.ts')
      }
    );
    expect(result.messages.filter((m) => m.severity === 2)).toEqual([]);
  });

  it('reports overloaded exported functions once per violating overload and only on parameter lines', async () => {
    const messages = await lintSnippet({
      filePath: 'packages/service/core/demo/overloads.ts',
      code: [
        'export function format(a: string): string;',
        'export function format(',
        '  a: string,',
        '  b: number,',
        '  c: boolean',
        '): string;',
        'export function format(a: string, b?: number, c?: boolean): string {',
        '  return `${a}-${b ?? 0}-${String(c ?? false)}`;',
        '}',
        ''
      ].join('\n')
    });
    const hits = messages.filter(
      (message) => message.severity === 2 && message.ruleId === 'fastgpt/exported-max-params'
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(2);
    expect(hits[0]?.endLine).toBe(6);
  });

  it('covers export header through params for cross-line direct exports without spanning function body', async () => {
    const messages = await lintSnippet({
      filePath: 'packages/service/core/demo/crossLineExport.ts',
      code: [
        'export const format =',
        '  (a: string, b: number, c: boolean) => {',
        '    return `${a}-${b}-${String(c)}`;',
        '  };',
        ''
      ].join('\n')
    });
    const hits = messages.filter(
      (message) => message.severity === 2 && message.ruleId === 'fastgpt/exported-max-params'
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(1);
    expect(hits[0]?.endLine).toBe(2);
  });

  it('allows valid replacements and documented bootstrap exemptions without false positives', async () => {
    const allowedCases = [
      {
        name: 'NumSchema definition in packages/global/common/zod/index.ts',
        filePath: 'packages/global/common/zod/index.ts',
        code: "import z from 'zod';\nexport const NumSchema = z.coerce.number<number>();\n"
      },
      {
        name: 'element-level z.array(z.unknown()) inside DAL read schema',
        filePath: 'packages/dal/db/repos/demo/repo.type.ts',
        code: "import z from 'zod';\nexport const ReadSchema = z.object({ items: z.array(z.unknown()), meta: z.record(z.string(), z.unknown()) });\n"
      },
      {
        name: 'MongoDB 4.4 compatible $lookup with let + pipeline',
        filePath: 'packages/service/core/demo/list.ts',
        code: "export const stage = { $lookup: { from: 'users', let: { uid: '$uid' }, pipeline: [], as: 'u' } };\n"
      },
      {
        name: 'static i18n key lookup via map',
        filePath: 'projects/app/src/pageComponents/demo/Card.tsx',
        code: "const keys = { ok: 'common:ok' } as const;\nexport const run = (t: (k: string) => string) => t(keys.ok);\n"
      },
      {
        name: 'ternary outside t() with static i18n literals',
        filePath: 'projects/app/src/pageComponents/demo/Card.tsx',
        code: "export const run = (t: (k: string) => string, ok: boolean) => (ok ? t('common:yes') : t('common:no'));\n"
      },
      {
        name: 'plain static and runtime variable dynamic imports',
        filePath: 'packages/service/core/demo/loader.ts',
        code: "export const loadStatic = () => import('node:fs');\nexport const loadRuntime = (pkg: string) => import(pkg);\n"
      },
      {
        name: 'interface inside declare global augmentation',
        filePath: 'projects/app/src/types/demo.ts',
        code: 'declare global {\n  interface Window {\n    __DEMO__?: boolean;\n  }\n}\nexport {};\n'
      },
      {
        name: 'interface inside declare module augmentation',
        filePath: 'packages/web/i18n/demo.ts',
        code: "declare module 'i18next' {\n  interface CustomTypeOptions {\n    returnNull: false;\n  }\n}\nexport {};\n"
      },
      {
        name: 'interface inside ambient .d.ts file',
        filePath: 'packages/service/types/demo.d.ts',
        code: 'export interface ThirdPartyOption {\n  limit?: number;\n}\n'
      },
      {
        name: 'strict equality with explicit null and undefined checks',
        filePath: 'packages/global/core/demo/eq.ts',
        code: 'export const isMissing = (v: unknown) => v === null || v === undefined;\n'
      },
      {
        name: 'separate runtime value (with inline type) and type imports from the same module',
        filePath: 'packages/global/core/demo/sepTypeValue.ts',
        code: "import type { Bar } from './x';\nimport { foo, type Baz } from './x';\nexport const fn = (bar: Bar, baz: Baz) => foo(bar, baz);\n"
      },
      {
        name: 'separate default type import and named type import from the same module (TS1363)',
        filePath: 'packages/global/core/demo/sepDefaultType.ts',
        code: "import type Foo from './x';\nimport type { Bar } from './x';\nexport type T = Foo & Bar;\n"
      },
      {
        name: 'type alias declaration',
        filePath: 'packages/global/core/demo/type.ts',
        code: 'export type DemoItem = { id: string };\n'
      },
      {
        name: '@ts-expect-error with description and @ts-check',
        filePath: 'packages/service/core/demo/tsCommentOk.ts',
        code: '// @ts-check\n// @ts-expect-error -- upstream type omits internal field\nexport const x: number = 1;\n'
      },
      {
        name: 'eslint-disable-next-line with explicit rule and -- reason',
        filePath: 'packages/service/core/demo/disableWithReason.ts',
        code: 'export const run = () => {\n  // eslint-disable-next-line no-var -- 第三方协议演示需保留 var\n  var x = 1;\n  return x;\n};\n'
      },
      {
        name: 'eslint-disable-next-line with quoted rule name and -- reason',
        filePath: 'packages/service/core/demo/disableQuotedRule.ts',
        code: 'export const run = () => {\n  // eslint-disable-next-line "no-var" -- 带引号规则名的合法豁免\n  var x = 1;\n  return x;\n};\n'
      },
      {
        name: 'eslint-disable-next-line with triple-dash separator reason',
        filePath: 'packages/service/core/demo/disableTripleDash.ts',
        code: 'export const run = () => {\n  // eslint-disable-next-line no-var --- 三连字符分隔的合法豁免\n  var x = 1;\n  return x;\n};\n'
      },
      {
        name: 'block eslint-disable with explicit rule and -- reason',
        filePath: 'packages/service/core/demo/blockDisableWithReason.ts',
        code: '/* eslint-disable no-var -- 第三方协议演示需保留 var */\nexport const run = () => {\n  var x = 1;\n  return x;\n};\n/* eslint-enable no-var */\n'
      },
      {
        name: 'string literal resembling inline eslint config is not treated as comment tampering',
        filePath: 'packages/service/core/demo/inlineStringLiteral.ts',
        code: 'export const doc = \'/* eslint fastgpt/require-eslint-disable-reason: "off" */\';\n'
      },
      {
        name: 'non-directive comment text in JSX, regex, template literal, and plain // eslint-disable',
        filePath: 'packages/web/components/demo/SafeText.tsx',
        code: [
          '// eslint-disable',
          'export const re = /https?:\\/\\/ eslint-disable-next-line no-var/;',
          'export const tpl = (s: string) => `${s} // eslint-disable-next-line no-var`;',
          "export const Comp = () => <div>{'// eslint-disable-next-line no-var'}</div>;",
          ''
        ].join('\n')
      },
      {
        name: 'iframe title attribute is not blocked',
        filePath: 'projects/app/src/pageComponents/demo/Frame.tsx',
        code: 'export const Frame = () => <iframe title="preview" />;\n'
      },
      {
        name: 'pre-logger bootstrap file proxy/index.ts may use console',
        filePath: 'packages/service/common/proxy/index.ts',
        code: "console.info('HTTP_PROXY', process.env.HTTP_PROXY);\n"
      },
      {
        name: 'pre-logger bootstrap file instrumentation-node.ts may use console',
        filePath: 'projects/app/src/instrumentation-node.ts',
        code: "console.error('System initialization failed');\n"
      },
      {
        name: 'main-thread worker pool utils.ts may use common/logger',
        filePath: 'packages/service/worker/utils.ts',
        code: "import { getLogger } from '../common/logger';\nexport const logger = getLogger();\n"
      },
      {
        name: 'benchmark script may use console',
        filePath: 'packages/service/test/core/demo/perf.benchmark.ts',
        code: "console.log('benchmark summary');\n"
      },
      {
        name: 'unordered Mongoose insertMany with throwOnValidationError true is allowed in DAL repo',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: 'export class R { model = { insertMany: async (_docs: unknown[], _opts: unknown) => [] }; async run(txOpts: Record<string, unknown>) { return this.model.insertMany([], { ...txOpts, ordered: false, throwOnValidationError: true }); } }\n'
      },
      {
        name: 'ordered Mongoose insertMany is allowed without throwOnValidationError in DAL repo',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: 'export class R { model = { insertMany: async (_docs: unknown[], _opts: unknown) => [] }; async run(txOpts: Record<string, unknown>) { return this.model.insertMany([], { ...txOpts, ordered: true }); } }\n'
      },
      {
        name: 'native driver collection.insertMany with ordered false is allowed in DAL kernel',
        filePath: 'packages/dal/db/mongo/demo.ts',
        code: 'export class R { model = { collection: { insertMany: async (_docs: unknown[], _opts: unknown) => ({ insertedCount: 0 }) } }; async run() { return this.model.collection.insertMany([], { ordered: false }); } }\n'
      },
      {
        name: 'capturing and forwarding this.txOpts / this.readOpts / this.db / this.readDb is allowed',
        filePath: 'packages/dal/db/repos/demo/mongo/repo.ts',
        code: 'export class R { txOpts(_tx?: unknown) { return {}; } readOpts(_opts?: unknown) { return {}; } run(tx?: unknown) { const txOpts = this.txOpts(tx); const readOpts = this.readOpts({ tx }); return { txOpts, readOpts }; } }\n'
      },
      {
        name: 'direct named export in DAL kernel is allowed',
        filePath: 'packages/dal/db/mongo/demo.ts',
        code: 'export const helper = (x: number) => x + 1;\n'
      },
      {
        name: 'exported functions with <=2 params, this pseudo-param, or 1 fixed + rest param',
        filePath: 'packages/service/core/demo/validParams.ts',
        code: [
          'export function pair(a: string, b: number) { return [a, b]; }',
          'export function withThis(this: { id: string }, a: string, b: number) { return [this.id, a, b]; }',
          'export const withRest = (base: string, ...parts: string[]) => [base, ...parts].join("/");',
          ''
        ].join('\n')
      },
      {
        name: 'overloaded exported function where all public overloads have <=2 params',
        filePath: 'packages/service/core/demo/validOverload.ts',
        code: [
          'export function parse(a: string): string;',
          'export function parse(a: string, b: number): string;',
          'export function parse(a: string, b?: number, _internalDepth?: number): string {',
          '  return `${a}:${b ?? 0}:${_internalDepth ?? 0}`;',
          '}',
          ''
        ].join('\n')
      },
      {
        name: 'Express/Connect middleware (req, res, next) and error middleware (err, req, res, next)',
        filePath: 'packages/service/common/middle/demo.ts',
        code: [
          'export function authMiddleware(req: unknown, res: unknown, next: () => void) { void req; void res; next(); }',
          'export const errorMiddleware = (err: unknown, req: unknown, res: unknown, next: () => void) => { void err; void req; void res; next(); };',
          ''
        ].join('\n')
      },
      {
        name: 'unexported internal helper, inline array callback, exported class method, and curried factory',
        filePath: 'packages/service/core/demo/nonExported.ts',
        code: [
          'function internalHelper(a: number, b: number, c: number) { return a + b + c; }',
          'export const sum = (items: number[]) => items.map((item, idx, arr) => internalHelper(item, idx, arr.length));',
          'export const makeReducer = (init: number) => (acc: number, item: number, idx: number) => acc + item + idx + init;',
          'export class Cache { set(key: string, val: string, ttl?: number) { return [key, val, ttl]; } }',
          ''
        ].join('\n')
      },
      {
        name: 'ambient .d.ts exported function with >2 params is exempt',
        filePath: 'packages/service/types/thirdParty.d.ts',
        code: 'export function thirdPartyCall(a: string, b: number, c: boolean): void;\n'
      },
      {
        name: 'useSafeTranslation and static as const map keys without casting key as any',
        filePath: 'projects/app/src/pageComponents/demo/SafeTranslate.tsx',
        code: [
          "import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';",
          "const STAGE_MAP = { ok: 'common:ok', err: 'common:err' } as const;",
          'export const useLabel = (stage: keyof typeof STAGE_MAP, dynamicKey: string) => {',
          '  const { t } = useSafeTranslation();',
          '  return `${t(STAGE_MAP[stage])}:${t(dynamicKey)}`;',
          '};',
          ''
        ].join('\n')
      },
      {
        name: 'cast on inner helper argument inside t(...) is not treated as t(key as any)',
        filePath: 'projects/app/src/pageComponents/demo/NestedCall.tsx',
        code: "export const run = ({ t, getErr, e }: { t: (k: string) => string; getErr: (err: unknown, d: unknown) => string; e: unknown }) => t(getErr(e, t('common:err') as any));\n"
      },
      {
        name: 'narrowing key to concrete literal union inside t(...) is allowed',
        filePath: 'projects/app/src/pageComponents/demo/LiteralCast.tsx',
        code: "export const run = (t: (k: 'common:ok') => string, k: string) => t(k as 'common:ok');\n"
      },
      {
        name: 'JSON.parse(...) as unknown narrowing entry point is allowed',
        filePath: 'packages/service/core/demo/jsonUnknown.ts',
        code: 'export const parse = (raw: string) => JSON.parse(raw) as unknown;\n'
      },
      {
        name: 'satisfies never exhaustiveness check is allowed',
        filePath: 'packages/service/core/demo/satisfiesNever.ts',
        code: 'export const assertNever = (value: never) => value satisfies never;\n'
      },
      {
        name: 'const raw: unknown = JSON.parse(...) without cast is allowed',
        filePath: 'packages/service/core/demo/jsonTypedUnknown.ts',
        code: 'export const parse = (raw: string) => {\n  const parsed: unknown = JSON.parse(raw);\n  return parsed;\n};\n'
      }
    ];

    for (const testCase of allowedCases) {
      const messages = await lintSnippet(testCase);
      const errors = messages.filter((message) => message.severity === 2);
      expect(errors, `Unexpected ESLint false positive for: ${testCase.name}`).toEqual([]);
    }
  });

  it('reports fastgpt/no-t-as-any strictly on the cast annotation span decoupled from multi-line input expressions', async () => {
    const asAnyMessages = await lintSnippet({
      filePath: 'projects/app/src/pageComponents/demo/MultiLineAs.tsx',
      code: [
        'export const run = (t: (k: string) => string, getKey: (v: string) => string, foo: string) =>',
        '  t(',
        '    getKey(',
        '      foo',
        '    ) as any',
        '  );',
        ''
      ].join('\n')
    });
    const asAnyHits = asAnyMessages.filter(
      (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-t-as-any'
    );
    expect(asAnyHits).toEqual([
      expect.objectContaining({
        line: 5,
        endLine: 5,
        column: 7,
        endColumn: 13
      })
    ]);

    const angleMessages = await lintSnippet({
      filePath: 'packages/web/components/demo/multiLineAngle.ts',
      code: [
        'type ParseKeys<Ns = string> = Ns;',
        'export const run = (t: (k: ParseKeys) => string, getKey: (v: string) => string, foo: string) =>',
        '  t(',
        "    <ParseKeys<'common'>>getKey(",
        '      foo',
        '    )',
        '  );',
        ''
      ].join('\n')
    });
    const angleHits = angleMessages.filter(
      (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-t-as-any'
    );
    expect(angleHits).toEqual([
      expect.objectContaining({
        line: 4,
        endLine: 4,
        column: 5,
        endColumn: 26
      })
    ]);

    const chainedMessages = await lintSnippet({
      filePath: 'packages/web/components/demo/multiLineChainedCast.ts',
      code: [
        'type ParseKeys = string;',
        'export const run = (t: (k: ParseKeys) => string, key: string) =>',
        '  t(',
        '    <ParseKeys>(',
        '      key as any',
        '    )',
        '  );',
        ''
      ].join('\n')
    });
    const chainedHits = chainedMessages.filter(
      (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-t-as-any'
    );
    expect(chainedHits).toEqual([
      expect.objectContaining({
        line: 4,
        endLine: 4,
        column: 5,
        endColumn: 16
      }),
      expect.objectContaining({
        line: 5,
        endLine: 5,
        column: 11,
        endColumn: 17
      })
    ]);
  });

  it('deduplicates chained unsafe casts (e.g. JSON.parse(raw) as any as Item) into a single report', async () => {
    const dedupeCases = [
      {
        name: 'JSON.parse(raw) as any as Item',
        code: 'type Item = { id: string };\nexport const parse = (raw: string) => JSON.parse(raw) as any as Item;\n'
      },
      {
        name: 'JSON.parse(raw) as unknown as Item',
        code: 'type Item = { id: string };\nexport const parse = (raw: string) => JSON.parse(raw) as unknown as Item;\n'
      },
      {
        name: 'JSON.parse(raw) as any as never',
        code: 'export const parse = (raw: string) => JSON.parse(raw) as any as never;\n'
      },
      {
        name: 'chained as any as any as Item',
        code: 'type Item = { id: string };\nexport const cast = (v: string) => v as any as any as Item;\n'
      },
      {
        name: 'angle-bracket <Item><any>JSON.parse(raw)',
        code: 'type Item = { id: string };\nexport const parse = (raw: string) => <Item><any>JSON.parse(raw);\n'
      }
    ];

    for (const testCase of dedupeCases) {
      const messages = await lintSnippet({
        filePath: 'packages/service/core/demo/dedupe.ts',
        code: testCase.code
      });
      const hits = messages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-unsafe-type-assertion'
      );
      expect(hits, `Expected exactly 1 report for: ${testCase.name}`).toHaveLength(1);
    }
  });

  it('enforces fastgpt/no-s3-io-in-transaction for S3 physical I/O inside DB transactions', async () => {
    const forbiddenCases = [
      {
        name: 'getS3AvatarSource().copyAvatar inside mongoSessionRun',
        code: [
          'export const run = async () => {',
          '  await mongoSessionRun(async (session) => {',
          '    await getS3AvatarSource().copyAvatar({ teamId: "t1", imageUrl: "/a.png" });',
          '    return session;',
          '  });',
          '};',
          ''
        ].join('\n')
      },
      {
        name: 'new S3PrivateBucket().copy and uploadFileByBody inside mongoSessionRun',
        code: [
          'export const run = async () => {',
          '  const bucket = new S3PrivateBucket();',
          '  await mongoSessionRun(async () => {',
          '    await bucket.copy({ from: "a", to: "b" });',
          '    await bucket.uploadFileByBody({ key: "dataset/1/a.txt", body: Buffer.from("x") });',
          '  });',
          '};',
          ''
        ].join('\n'),
        expectedCount: 2
      },
      {
        name: 'bucket.client.deleteObject inside runInTransaction',
        code: [
          'export const run = async () => {',
          '  const bucket = getS3SkillSource();',
          '  await runInTransaction(async () => {',
          '    await bucket.client.deleteObject({ key: "skill/1.zip" });',
          '  });',
          '};',
          ''
        ].join('\n')
      },
      {
        name: 'standalone S3 upload/copy/delete helpers inside withTransaction',
        code: [
          'export const run = async (session: { withTransaction: (fn: () => Promise<void>) => Promise<void> }) => {',
          '  await session.withTransaction(async () => {',
          '    await copySkillPackage("a", {});',
          '    await uploadSkillPackageStream({});',
          '    await uploadImage2S3Bucket("private", {});',
          '    await prepareS3AvatarCopy({ teamId: "t1", imageUrl: "/a.png" });',
          '    await addS3DelJob({ bucketName: "private", prefix: "dataset/1/" });',
          '  });',
          '};',
          ''
        ].join('\n'),
        expectedCount: 5
      },
      {
        name: 'removeObject and deleteObjectsByPrefix inside mongoSessionRun',
        code: [
          'export const run = async (ids: string[]) => {',
          '  await mongoSessionRun(async () => {',
          '    await getS3DatasetSource().removeObject("dataset/1/a.txt");',
          '    await Promise.all(ids.map((id) => getS3DatasetSource().client.deleteObjectsByPrefix({ prefix: `dataset/${id}/` })));',
          '  });',
          '};',
          ''
        ].join('\n'),
        expectedCount: 2
      }
    ];

    for (const testCase of forbiddenCases) {
      const messages = await lintSnippet({
        filePath: 'packages/service/core/demo/s3TxForbidden.ts',
        code: testCase.code
      });
      const hits = messages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-s3-io-in-transaction'
      );
      expect(hits, `Expected violation for: ${testCase.name}`).toHaveLength(
        testCase.expectedCount ?? 1
      );
    }

    const extraForbiddenTxCases = [
      {
        name: 'flushS3TtlRecords / dispatchS3TtlRecord (direct and aliased) inside transaction',
        code: [
          'import { flushS3TtlRecords as flushNow, dispatchS3TtlRecord } from "@fastgpt/service/common/s3/lifecycle/dispatcher";',
          'export const run = async (records: any[]) => {',
          '  await runInTransaction(async () => {',
          '    await flushNow(records);',
          '    await dispatchS3TtlRecord(records[0], async () => undefined);',
          '  });',
          '};',
          ''
        ].join('\n'),
        expectedCount: 2
      },
      {
        name: 'S3 Outbox/TTL write calls missing tx/session inside transaction callback',
        code: [
          'export const run = async () => {',
          '  await runInTransaction(async (tx) => {',
          '    await scheduleS3Deletion({ key: "dataset/1/c.txt", bucketName: "private", delayMs: 0 });',
          '    await removeS3TTL({ key: "dataset/1/d.txt", bucketName: "private" });',
          '    await getS3AvatarSource().scheduleAvatarDeletion({ avatar: "/api/system/img/avatar/t1/a.png" });',
          '    await getS3AvatarSource().deleteAvatar("/api/system/img/avatar/t1/a.png");',
          '    await getS3AvatarSource().removeAvatarTTL("/api/system/img/avatar/t1/a.png");',
          '    await getS3AvatarSource().refreshAvatar("/api/system/img/avatar/t1/a.png", "/api/system/img/avatar/t1/b.png");',
          '    await getS3ChatSource().scheduleChatFilesDeletionByPrefix({ sourceType: "app", sourceId: "a1" });',
          '    await getS3ChatSource().scheduleChatFilesDeletionByPrefixes({ items: [] });',
          '    void tx;',
          '  });',
          '};',
          ''
        ].join('\n'),
        expectedCount: 8
      }
    ];

    for (const testCase of extraForbiddenTxCases) {
      const messages = await lintSnippet({
        filePath: 'packages/service/core/demo/s3TxForbiddenExtra.ts',
        code: testCase.code
      });
      const hits = messages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-s3-io-in-transaction'
      );
      expect(hits, `Expected violation for: ${testCase.name}`).toHaveLength(testCase.expectedCount);
    }

    const allowedCases = [
      {
        name: 'copy before mongoSessionRun and TTL Outbox / legacy Mongo avatar ops with tx/session inside transaction',
        code: [
          'export const run = async () => {',
          '  const prepared = await prepareS3AvatarCopy({ teamId: "t1", imageUrl: "/api/system/img/avatar/t1/a.png" });',
          '  await mongoSessionRun(async (session) => {',
          '    const tx = bridgeClientSessionToDbSession(session, "main");',
          '    const avatar = await copyLegacyMongoAvatar({ teamId: "t1", imageUrl: prepared, session });',
          '    await getS3AvatarSource().refreshAvatar(avatar, undefined, session);',
          '    await getS3AvatarSource().deleteAvatar(avatar ?? "", session);',
          '    await getS3AvatarSource().removeAvatarTTL(avatar ?? "", session);',
          '    await getS3AvatarSource().scheduleAvatarDeletion({ avatar: avatar ?? "", session });',
          '    await removeS3TTL({ key: "dataset/1/b.txt", bucketName: "private", session });',
          '    await scheduleS3Deletion({ key: "dataset/1/c.txt", bucketName: "private", tx });',
          '    await scheduleS3Deletion({ prefixes: ["dataset/1/"], bucketName: "private", delayMs: 0, tx });',
          '    await getS3ChatSource().scheduleChatFilesDeletionByPrefix({ sourceType: "app", sourceId: "a1", tx });',
          '    await getS3ChatSource().scheduleChatFilesDeletionByPrefixes({ items: [], tx });',
          '  });',
          '};',
          ''
        ].join('\n')
      },
      {
        name: 'S3 upload inside tx.afterCommit and afterMongoCommit',
        code: [
          'export const run = async () => {',
          '  await runInTransaction(async (tx) => {',
          '    tx.afterCommit(async () => {',
          '      await getS3DatasetSource().uploadFileByBody({ key: "dataset/1/a.txt", body: Buffer.from("x") });',
          '    });',
          '  });',
          '  await mongoSessionRun(async (session) => {',
          '    afterMongoCommit(session, async () => {',
          '      await uploadImage2S3Bucket("private", {});',
          '    });',
          '  });',
          '};',
          ''
        ].join('\n')
      },
      {
        name: 'non-S3 Buffer.copy and shadowed non-S3 variable inside mongoSessionRun',
        code: [
          'export const run = async (src: Buffer, dst: Buffer) => {',
          '  const bucket = new S3PrivateBucket();',
          '  await mongoSessionRun(async () => {',
          '    src.copy(dst);',
          '    const shadow = (bucket: { copy: () => void }) => bucket.copy();',
          '    shadow({ copy: () => undefined });',
          '  });',
          '  return bucket;',
          '};',
          ''
        ].join('\n')
      }
    ];

    for (const testCase of allowedCases) {
      const messages = await lintSnippet({
        filePath: 'packages/service/core/demo/s3TxAllowed.ts',
        code: testCase.code
      });
      const hits = messages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-s3-io-in-transaction'
      );
      expect(hits, `Expected no violation for: ${testCase.name}`).toEqual([]);
    }
  });

  it('enforces fastgpt/no-direct-s3-delete in business code while exempting outbox dispatcher/worker and migrations', async () => {
    const forbiddenCases = [
      {
        name: 'direct addS3DelJob, aliased imports, s3FileDeleteMQService queue, and dispatcher flush calls',
        code: [
          'import { addS3DelJob as enqueueDel } from "@fastgpt/service/common/s3/queue/delete";',
          'import { s3FileDeleteMQService as delMq } from "@fastgpt/dal/redis/bullmq/services/s3FileDelete";',
          'import { flushS3TtlRecords as flushNow, dispatchS3TtlRecord } from "@fastgpt/service/common/s3/lifecycle/dispatcher";',
          'export const run = async (record: any) => {',
          '  await addS3DelJob({ bucketName: "fastgpt-private", key: "dataset/1/a.txt" });',
          '  await enqueueDel({ bucketName: "fastgpt-private", key: "dataset/1/b.txt" });',
          '  await s3FileDeleteMQService.addJob({ bucketName: "fastgpt-private", prefix: "dataset/1/" });',
          '  await delMq.getQueue().add("del", { bucketName: "fastgpt-private", key: "dataset/1/c.txt" });',
          '  const q = delMq.getQueue();',
          '  await q.addBulk([]);',
          '  await flushNow([record]);',
          '  await dispatchS3TtlRecord(record, async () => undefined);',
          '};',
          ''
        ].join('\n'),
        expectedCount: 7
      },
      {
        name: 'direct S3 source/bucket physical delete methods, class fields, and destructured typed params',
        code: [
          'export const run = async (bucket: S3PrivateBucket, { priv }: { priv: S3PrivateBucket }) => {',
          '  const ds = getS3DatasetSource();',
          '  await ds.removeObject("dataset/1/a.txt");',
          '  await bucket.client.deleteObject({ key: "dataset/1/b.txt" });',
          '  await priv.removeObject("dataset/1/p.txt");',
          '  await new S3PrivateBucket().client.deleteObjects({ keys: ["dataset/1/c.txt"] });',
          '  await ds.client.deleteObjectsByMultiKeys({ keys: ["dataset/1/d.txt"] });',
          '  await ds.client.deleteObjectsByRawKeys({ keys: ["dataset/1/e.txt"] });',
          '  await ds.client.deleteObjectsByPrefix({ prefix: "dataset/1/" });',
          '};',
          'export class DemoService {',
          '  private readonly bucket: S3PrivateBucket;',
          '  constructor(private readonly storage: IStorage) {',
          '    this.bucket = new S3PrivateBucket();',
          '  }',
          '  async drop(key: string) {',
          '    await this.bucket.removeObject(key);',
          '    await this.storage.deleteObject({ key });',
          '  }',
          '}',
          ''
        ].join('\n'),
        expectedCount: 9
      },
      {
        name: 'this.removeObject and this.client.deleteObject inside S3 source subclass',
        code: [
          'export class S3DemoSource extends S3PrivateBucket {',
          '  async drop(key: string) {',
          '    await this.removeObject(key);',
          '    await this.client.deleteObject({ key });',
          '  }',
          '}',
          ''
        ].join('\n'),
        expectedCount: 2
      },
      {
        name: 'createStorage imported from @fastgpt-sdk/storage (direct, aliased, and namespace)',
        code: [
          'import { createStorage, createStorage as makeStorage } from "@fastgpt-sdk/storage";',
          'import * as storageSdk from "@fastgpt-sdk/storage";',
          'export const run = async (options: any) => {',
          '  const s1 = createStorage(options);',
          '  const s2 = makeStorage(options);',
          '  const s3 = storageSdk.createStorage(options);',
          '  await s1.deleteObject({ key: "a" });',
          '  await s2.deleteObjects({ keys: ["b"] });',
          '  await s3.deleteObject({ key: "c" });',
          '};',
          ''
        ].join('\n'),
        expectedCount: 3
      }
    ];

    for (const testCase of forbiddenCases) {
      const messages = await lintSnippet({
        filePath: 'packages/service/core/demo/directDeleteForbidden.ts',
        code: testCase.code
      });
      const hits = messages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-direct-s3-delete'
      );
      expect(hits, `Expected violation for: ${testCase.name}`).toHaveLength(
        testCase.expectedCount ?? 1
      );
    }

    const allowedBusinessCode = [
      'const createStorage = () => ({ deleteObject: (_k: string) => undefined });',
      'export const run = async (cache: { removeObject: (k: string) => void; deleteObject: (k: string) => void }, queue: { addJob: (d: unknown) => void }) => {',
      '  await scheduleS3Deletion({ bucketName: "private", key: "dataset/1/a.txt", delayMs: 60_000 });',
      '  await scheduleS3Deletion({ bucketName: "private", keys: ["dataset/1/b.txt"], delayMs: 0 });',
      '  await scheduleS3Deletion({ bucketName: "private", prefix: "dataset/1/", delayMs: 0 });',
      '  await getS3AvatarSource().deleteAvatar("/api/system/img/avatar/t1/a.png");',
      '  await getS3ChatSource().scheduleChatFilesDeletionByPrefix({ appId: "a1" });',
      '  const localStorage = createStorage();',
      '  localStorage.deleteObject("local-k");',
      '  cache.removeObject("k");',
      '  cache.deleteObject("k");',
      '  queue.addJob({ id: 1 });',
      '};',
      ''
    ].join('\n');

    const businessMessages = await lintSnippet({
      filePath: 'packages/service/core/demo/directDeleteAllowed.ts',
      code: allowedBusinessCode
    });
    expect(
      businessMessages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-direct-s3-delete'
      )
    ).toEqual([]);

    const exemptedFiles = [
      'packages/service/common/s3/lifecycle/dispatcher.ts',
      'packages/service/common/s3/queue/delete.ts',
      'packages/service/common/s3/buckets/base.ts',
      'packages/service/common/system/systemInstanceConfig/probe.ts',
      'projects/app/src/migration/tasks/4180/demo/index.ts'
    ];
    for (const filePath of exemptedFiles) {
      const messages = await lintSnippet({
        filePath,
        code: [
          'export const run = async () => {',
          '  await addS3DelJob({ bucketName: "fastgpt-private", key: "a" });',
          '  await getS3SandboxSource().removeObject("b");',
          '};',
          ''
        ].join('\n')
      });
      expect(
        messages.filter(
          (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-direct-s3-delete'
        ),
        `Expected exemption for ${filePath}`
      ).toEqual([]);
    }

    // utils.ts 仅允许 flushS3TtlRecords，cleanup.ts 仅允许 dispatchS3TtlRecord，二者仍禁止直删或直投队列；
    // sources/sandbox/index.ts 已移除整文件豁免。
    const utilsMessages = await lintSnippet({
      filePath: 'packages/service/common/s3/utils.ts',
      code: [
        'export const run = async (records: any[]) => {',
        '  await flushS3TtlRecords(records);',
        '  await addS3DelJob({ bucketName: "fastgpt-private", key: "a" });',
        '};',
        ''
      ].join('\n')
    });
    expect(
      utilsMessages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-direct-s3-delete'
      )
    ).toHaveLength(1);

    const cleanupMessages = await lintSnippet({
      filePath: 'packages/service/common/s3/lifecycle/cleanup.ts',
      code: [
        'export const run = async (record: any) => {',
        '  await dispatchS3TtlRecord(record, async () => undefined);',
        '  await addS3DelJob({ bucketName: "fastgpt-private", key: "a" });',
        '};',
        ''
      ].join('\n')
    });
    expect(
      cleanupMessages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-direct-s3-delete'
      )
    ).toHaveLength(1);

    const sandboxSourceMessages = await lintSnippet({
      filePath: 'packages/service/common/s3/sources/sandbox/index.ts',
      code: [
        'export class S3SandboxSource extends S3PrivateBucket {',
        '  async drop(key: string) {',
        '    await this.removeObject(key);',
        '  }',
        '}',
        ''
      ].join('\n')
    });
    expect(
      sandboxSourceMessages.filter(
        (message) => message.severity === 2 && message.ruleId === 'fastgpt/no-direct-s3-delete'
      )
    ).toHaveLength(1);
  });
});

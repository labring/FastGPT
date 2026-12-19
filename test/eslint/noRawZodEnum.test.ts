import fs from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import lintStagedConfig from '../../lint-staged.config.mjs';
import { filterLintResultsByChangedLines } from '../../scripts/eslint/diff.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const eslint = new ESLint({ cwd: REPO_ROOT });

const lintText = async (code: string, relativePath: string) => {
  const [result] = await eslint.lintText(code, {
    filePath: path.resolve(REPO_ROOT, relativePath)
  });
  return result.messages;
};

describe('fastgpt/no-raw-zod-enum ESLint gate', () => {
  it('blocks raw z.enum(), zod.enum(), z.nativeEnum(), aliased/computed/destructured bypasses, string literal unions, and non-inline/blank strictEnum reasons', async () => {
    const messages = await lintText(
      [
        "import z, { enum as zEnum, literal as zLiteral, nativeEnum as zNativeEnum, union as zUnion, z as zAlias } from 'zod';",
        "import * as zodNs from 'zod';",
        "import { strictEnum } from '@fastgpt/global/common/zod/enum';",
        'const { enum: destructuredEnum, union: destructuredUnion, literal: destructuredLiteral } = z;',
        'const zCopy = z;',
        "const emptyOpts = { reason: '' };",
        "const validOpts = { reason: '写路径校验' };",
        "const dynamicReason = '写路径校验';",
        'const ns = { strictEnum };',
        "export const a = z.enum(['x', 'y']);",
        "export const b = zodNs.enum(['x', 'y']);",
        "export const c = z.nativeEnum({ x: 'x' });",
        "export const d = strictEnum(['x', 'y'], { reason: '   ' });",
        "export const e = strictEnum(['x', 'y'], { reason: ` ` });",
        "export const f = strictEnum(['x', 'y']);",
        "export const g = strictEnum(['x', 'y'], emptyOpts);",
        "export const h = strictEnum(['x', 'y'], { ...validOpts });",
        "export const i = strictEnum(['x', 'y'], { reason: '写路径校验', ...validOpts });",
        "export const j = strictEnum(['x', 'y'], { reason: dynamicReason });",
        "export const k = ns.strictEnum(['x', 'y'], emptyOpts);",
        "export const l = zAlias.enum(['x', 'y']);",
        "export const m = z['enum'](['x', 'y']);",
        "export const n = zEnum(['x', 'y']);",
        "export const o = zNativeEnum({ x: 'x' });",
        "export const p = destructuredEnum(['x', 'y']);",
        "export const q = zCopy['nativeEnum']({ x: 'x' });",
        "export const r = z.union([z.literal('system'), z.literal('team')]);",
        "export const s = z.union([z.literal('a', { error: 'expected a' }), z.literal('b')]);",
        'export const t = zodNs.union([zodNs.literal(`a`), zodNs.literal(`b`)]);',
        "export const u = zUnion([zLiteral('a', { error: 'bad' }), zLiteral('b')]);",
        "export const v = destructuredUnion([destructuredLiteral('x'), destructuredLiteral('y')]);"
      ].join('\n'),
      'packages/global/core/demo/newEnum.ts'
    );

    const ruleHits = messages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(ruleHits).toHaveLength(22);
    expect(ruleHits.every((m) => m.severity === 2)).toBe(true);
  });

  it('resolves dynamic import, named default import, require, and hoisted imports regardless of declaration order while respecting local shadowing', async () => {
    const messages = await lintText(
      [
        "export const hoistedCall = () => lateZ.enum(['a', 'b']);",
        'export async function dynamicLoad() {',
        "  const { z } = await import('zod');",
        "  const { union, literal } = await import('zod');",
        "  const reqZ = require('zod').default;",
        "  return [z.enum(['a', 'b']), union([literal('x'), literal('y')]), reqZ.enum(['a', 'b'])];",
        '}',
        "export const namedDefaultCall = () => defaultZ.enum(['a', 'b']);",
        'export const shadowedParam = (',
        '  lateZ: { enum: (v: string[]) => string[] },',
        '  defaultZ: { enum: (v: string[]) => string[] }',
        ") => [lateZ.enum(['a', 'b']), defaultZ.enum(['a', 'b'])];",
        "import lateZ, { default as defaultZ } from 'zod';"
      ].join('\n'),
      'packages/global/core/demo/orderIndependent.ts'
    );

    const ruleHits = messages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(ruleHits.map((m) => m.line)).toEqual([1, 6, 6, 6, 8]);
    expect(ruleHits.every((m) => m.severity === 2)).toBe(true);
  });

  it('allows enum primitives, numeric/heterogeneous unions, lexically shadowed locals, and inline non-empty static strictEnum reason', async () => {
    const messages = await lintText(
      [
        "import z, { enum as zEnum, literal as zLiteral, union as zUnion } from 'zod';",
        "import { fallbackEnum, fallbackNumericEnum, optionalFallbackEnum, requiredFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';",
        'enum DemoNum { zero = 0, one = 1 }',
        'const extra = {};',
        "export const a = fallbackEnum(['x', 'y']);",
        'export const b = fallbackNumericEnum(DemoNum, DemoNum.zero);',
        "export const c = optionalFallbackEnum(['x', 'y']);",
        "export const d = requiredFallbackEnum(['x', 'y']);",
        "export const e = strictEnum(['x', 'y'], { reason: '写路径变更强校验' });",
        "export const f = strictEnum(['x', 'y'], { ...extra, reason: `判别联合键` });",
        "export const g = z.union([z.literal(0, { error: 'zero' }), z.literal(1)]);",
        "export const h = z.union([z.literal('auto'), z.number()]);",
        'export const i = zUnion([zLiteral(1), zLiteral(2)]);',
        'export const shadowed = (',
        '  z: { enum: (v: string[]) => string[] },',
        '  zEnum: (v: string[]) => string[],',
        '  zUnion: (v: unknown[]) => unknown',
        ") => [z.enum(['a', 'b']), zEnum(['a', 'b']), zUnion([zLiteral('a'), zLiteral('b')])];",
        'export const keepImports = [z, zEnum, zUnion, zLiteral];'
      ].join('\n'),
      'packages/global/core/demo/validEnum.ts'
    );

    const ruleHits = messages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(ruleHits).toHaveLength(0);
  });

  it('exempts test files and packages/global/common/zod/enum.ts implementation', async () => {
    const testHits = (
      await lintText(
        "import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n",
        'packages/global/test/demo.test.ts'
      )
    ).filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(testHits).toHaveLength(0);

    const implHits = (
      await lintText(
        "import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n",
        'packages/global/common/zod/enum.ts'
      )
    ).filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(implHits).toHaveLength(0);
  });

  it('applies unified repository ESLint rules and enum gate to projects/marketplace', async () => {
    const newApiMessages = await lintText(
      [
        "import z from 'zod';",
        'export interface MarketplaceShape { a: number }',
        'export var legacyVar = 1;',
        "export const s = z.enum(['a', 'b']);"
      ].join('\n'),
      'projects/marketplace/src/pages/api/demo/newRoute.ts'
    );

    // 市场源码与主仓遵守同一套 ESLint 规则：枚举门禁与全仓通用规则均按 error 生效。
    expect(newApiMessages.map((m) => m.ruleId).sort()).toEqual([
      'fastgpt/no-raw-zod-enum',
      'fastgpt/prefer-type-over-interface',
      'no-var'
    ]);
    expect(newApiMessages.every((m) => m.severity === 2)).toBe(true);

    for (const migratedFile of [
      'projects/marketplace/src/env.ts',
      'projects/marketplace/src/global/admin/type.ts'
    ]) {
      const migratedMessages = await lintText(
        "import z from 'zod';\nexport const s = z.enum(['tool', 'moderation']);\n",
        migratedFile
      );
      expect(migratedMessages).toHaveLength(1);
      expect(migratedMessages[0].ruleId).toBe('fastgpt/no-raw-zod-enum');
      expect(migratedMessages[0].severity).toBe(2);
    }

    const testMessages = await lintText(
      "import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n",
      'projects/marketplace/test/demo.test.ts'
    );
    expect(testMessages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum')).toHaveLength(0);

    // 验证仅新增单个市场 API 文件或 .mts/.cts 文件时，提交钩子、lint:diff 过滤与双轨 CI 触发入口均覆盖该路径。
    const newMarketplaceRoute = 'projects/marketplace/src/pages/api/demo/newRoute.ts';
    const newMtsFile = 'packages/global/core/demo/newModule.mts';
    const stagedCommands = lintStagedConfig['**/*.{ts,tsx,mts,cts}']([
      path.resolve(REPO_ROOT, newMarketplaceRoute),
      path.resolve(REPO_ROOT, newMtsFile)
    ]);
    expect(stagedCommands.some((cmd: string) => cmd.includes('eslint --fix'))).toBe(true);
    expect(stagedCommands.some((cmd: string) => cmd.includes(newMarketplaceRoute))).toBe(true);
    expect(stagedCommands.some((cmd: string) => cmd.includes(newMtsFile))).toBe(true);

    const rawDiffResults = await eslint.lintText(
      "import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n",
      { filePath: path.resolve(REPO_ROOT, newMarketplaceRoute) }
    );
    const filteredDiffResults = filterLintResultsByChangedLines({
      results: rawDiffResults,
      changedLinesByFile: new Map([[newMarketplaceRoute, new Set([1, 2])]]),
      repoRoot: REPO_ROOT
    });
    expect(filteredDiffResults[0].errorCount).toBe(1);
    expect(filteredDiffResults[0].messages[0].ruleId).toBe('fastgpt/no-raw-zod-enum');

    for (const wf of [
      '.github/workflows/test-fastgpt.yaml',
      '.forgejo/workflows/test-fastgpt.yaml'
    ]) {
      const wfText = fs.readFileSync(path.resolve(REPO_ROOT, wf), 'utf8');
      expect(wfText).not.toContain('!projects/marketplace/**');
    }
  });

  it('enforces error across cleared main files and all pro workspaces while preserving chat-source-semantics error and test exemptions', async () => {
    expect(fs.existsSync(path.resolve(REPO_ROOT, 'scripts/eslint/zodEnumBaseline.mjs'))).toBe(
      false
    );

    const messages = await lintText(
      [
        "import z from 'zod';",
        "import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';",
        "export const legacy = z.enum(['a', 'b']);",
        'export const badGroup = (x: ChatSourceTypeEnum) => x === ChatSourceTypeEnum.app || x === ChatSourceTypeEnum.skillEdit;'
      ].join('\n'),
      'packages/global/support/wallet/usage/filter.ts'
    );

    const enumHits = messages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(enumHits).toHaveLength(1);
    expect(enumHits[0].severity).toBe(2);

    const chatSourceHits = messages.filter((m) => m.ruleId === 'no-restricted-syntax');
    expect(chatSourceHits).toHaveLength(1);
    expect(chatSourceHits[0].severity).toBe(2);

    for (const proFile of [
      'pro/admin/src/demo.ts',
      'pro/browser-sandbox/src/demo.ts',
      'pro/license-server/src/demo.ts',
      'pro/volume-manager/src/demo.ts'
    ]) {
      const proHits = (
        await lintText("import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n", proFile)
      ).filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
      expect(proHits).toHaveLength(1);
      expect(proHits[0].severity).toBe(2);
    }

    const proTestHits = (
      await lintText(
        "import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n",
        'pro/admin/test/demo.test.ts'
      )
    ).filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(proTestHits).toHaveLength(0);
  });
});

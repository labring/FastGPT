import path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { legacyZodEnumFiles } from '../../scripts/eslint/zodEnumBaseline.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const eslint = new ESLint({ cwd: REPO_ROOT });

const lintText = async (code: string, relativePath: string) => {
  const [result] = await eslint.lintText(code, {
    filePath: path.resolve(REPO_ROOT, relativePath)
  });
  return result.messages;
};

describe('fastgpt/no-raw-zod-enum ESLint gate', () => {
  it('blocks raw z.enum(), zod.enum(), z.nativeEnum(), and blank strictEnum reason in new files', async () => {
    const messages = await lintText(
      [
        "import z from 'zod';",
        "import zod from 'zod';",
        "import { strictEnum } from '@fastgpt/global/common/zod/enum';",
        "export const a = z.enum(['x', 'y']);",
        "export const b = zod.enum(['x', 'y']);",
        "export const c = z.nativeEnum({ x: 'x' });",
        "export const d = strictEnum(['x', 'y'], { reason: '   ' });",
        "export const e = strictEnum(['x', 'y']);"
      ].join('\n'),
      'packages/global/core/demo/newEnum.ts'
    );

    const ruleHits = messages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(ruleHits).toHaveLength(5);
    expect(ruleHits.every((m) => m.severity === 2)).toBe(true);
  });

  it('allows enum primitives with explicit fallback or non-empty strictEnum reason', async () => {
    const messages = await lintText(
      [
        "import { fallbackEnum, fallbackNumericEnum, optionalFallbackEnum, requiredFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';",
        'enum DemoNum { zero = 0, one = 1 }',
        "export const a = fallbackEnum(['x', 'y']);",
        'export const b = fallbackNumericEnum(DemoNum, DemoNum.zero);',
        "export const c = optionalFallbackEnum(['x', 'y']);",
        "export const d = requiredFallbackEnum(['x', 'y']);",
        "export const e = strictEnum(['x', 'y'], { reason: '写路径变更强校验' });"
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

  it('downgrades legacy baseline and pro files to warn while preserving chat-source-semantics error', async () => {
    const baselineFile = legacyZodEnumFiles.find((file) => file.startsWith('packages/'));
    expect(baselineFile).toBeTruthy();

    const messages = await lintText(
      [
        "import z from 'zod';",
        "import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';",
        "export const legacy = z.enum(['a', 'b']);",
        'export const badGroup = (x: ChatSourceTypeEnum) => x === ChatSourceTypeEnum.app || x === ChatSourceTypeEnum.skillEdit;'
      ].join('\n'),
      baselineFile!
    );

    const enumHits = messages.filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(enumHits).toHaveLength(1);
    expect(enumHits[0].severity).toBe(1);

    const chatSourceHits = messages.filter((m) => m.ruleId === 'no-restricted-syntax');
    expect(chatSourceHits).toHaveLength(1);
    expect(chatSourceHits[0].severity).toBe(2);

    const proHits = (
      await lintText(
        "import z from 'zod';\nexport const s = z.enum(['a', 'b']);\n",
        'pro/admin/src/demo.ts'
      )
    ).filter((m) => m.ruleId === 'fastgpt/no-raw-zod-enum');
    expect(proHits).toHaveLength(1);
    expect(proHits[0].severity).toBe(1);
  });
});

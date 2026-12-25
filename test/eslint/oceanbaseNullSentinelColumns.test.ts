import path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { OCEANBASE_NULL_SENTINEL_ALLOWLIST } from '../../packages/dal/oceanbaseNullSentinelAllowlist.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const eslint = new ESLint({ cwd: REPO_ROOT });
const RULE_ID = 'fastgpt/no-ob-null-sentinel-columns';

/** CS-0 落盘时的只缩不扩基线快照：后续 CS-1~CS-7 只能从中删除，严禁新增或替换。 */
const FROZEN_CS0_BASELINE = new Set([
  'packages/dal/db/repos/aiModel/oceanbase/table.ts',
  'packages/dal/db/repos/app/oceanbase/table.ts',
  'packages/dal/db/repos/chat/oceanbase/table.ts',
  'packages/dal/db/repos/chatItem/oceanbase/table.ts',
  'packages/dal/db/repos/datasetData/oceanbase/table.ts',
  'packages/dal/db/repos/resourcePermission/oceanbase/table.ts',
  'packages/dal/db/repos/team/oceanbase/table.ts',
  'packages/dal/db/repos/teamMember/oceanbase/table.ts',
  'packages/dal/db/repos/teamSubCoupon/oceanbase/table.ts',
  'packages/dal/db/repos/teamSubscription/oceanbase/table.ts',
  'packages/dal/db/repos/usage/oceanbase/table.ts',
  'packages/dal/db/repos/user/oceanbase/table.ts',
  'pro/admin/src/dal/db/repos/modelDeprecationInform/oceanbase/table.ts'
]);

const lintText = async (code: string, relativePath: string) => {
  const [result] = await eslint.lintText(code, {
    filePath: path.resolve(REPO_ROOT, relativePath)
  });
  return result.messages.filter((m) => m.ruleId === RULE_ID);
};

describe('fastgpt/no-ob-null-sentinel-columns ESLint gate', () => {
  it('blocks all 5 sentinel column patterns in DDL and row types for non-allowlisted core and Pro table.ts', async () => {
    const sample = [
      'export type DemoOceanBaseRow = {',
      '  _id: string;',
      '  title_is_null: number;',
      '  explicit_null_mask: string | number;',
      '  null_fields: unknown;',
      '  upper_team_id_set: number | boolean;',
      "  'indexes_state': number;",
      '};',
      '',
      'export const DEMO_DDL = `CREATE TABLE IF NOT EXISTS \\`demos\\` (',
      '  \\`_id\\` VARCHAR(24) NOT NULL,',
      '  -- sql comment with fake_is_null ignored',
      '  \\`title_is_null\\` TINYINT(1) NOT NULL DEFAULT 0,',
      "  \\`amount\\` DECIMAL(10, 2) NULL COMMENT 'legacy a_is_null, explicit_null_mask',",
      '  \\`explicit_null_mask\\` BIGINT NOT NULL DEFAULT 0,',
      '  /* block comment null_fields */ \\`null_fields\\` JSON NULL,',
      '  \\`upper_team_id_set\\` TINYINT(1) NOT NULL DEFAULT 0,',
      '  \\`indexes_state\\` TINYINT NOT NULL DEFAULT 2,',
      '  PRIMARY KEY (\\`_id\\`),',
      '  KEY \\`fg_demo_bar_set\\` (\\`_id\\`)',
      ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
      ''
    ].join('\n');

    for (const targetFile of [
      'packages/dal/db/repos/openApi/oceanbase/table.ts',
      'pro/admin/src/dal/db/repos/bill/oceanbase/table.ts'
    ]) {
      const hits = await lintText(sample, targetFile);
      expect(
        hits.every((m) => m.severity === 2),
        targetFile
      ).toBe(true);
      expect(
        hits.map((m) => m.line),
        targetFile
      ).toEqual([3, 4, 5, 6, 7, 13, 15, 16, 17, 18]);
    }
  });

  it('catches unquoted single-line DDL, escaped-newline strings, and template literals with interpolated table names', async () => {
    const code = [
      'export const DDL_SINGLE = "CREATE TABLE demos (_id VARCHAR(24), note_is_null TINYINT(1), explicit_null_mask BIGINT)";',
      "export const DDL_ESCAPED = 'CREATE TABLE demos (\\n  _id VARCHAR(24),\\n  null_fields JSON NULL\\n)';",
      "const tableName = 'demos';",
      'export const DDL_INTERP = `CREATE TABLE IF NOT EXISTS \\`${tableName}\\` (',
      '  \\`_id\\` VARCHAR(24) NOT NULL,',
      '  \\`cursor_set\\` TINYINT(1) NOT NULL DEFAULT 0,',
      '  \\`indexes_state\\` TINYINT NOT NULL DEFAULT 2',
      ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
      ''
    ].join('\n');

    const hits = await lintText(code, 'packages/dal/db/repos/demo/oceanbase/table.ts');
    expect(hits.every((m) => m.severity === 2)).toBe(true);
    expect(hits.map((m) => m.line)).toEqual([1, 1, 2, 6, 7]);
  });

  it('keeps scanning columns before and after escaped quotes inside SQL COMMENT strings', async () => {
    const code = [
      'export const DDL_ESCAPED_COMMENT = `CREATE TABLE IF NOT EXISTS \\`demos\\` (',
      '  \\`_id\\` VARCHAR(24) NOT NULL,',
      '  \\`before_is_null\\` TINYINT(1) NOT NULL DEFAULT 0,',
      "  \\`note\\` VARCHAR(64) NULL COMMENT 'user\\'s info (legacy), fake_is_null',",
      '  \\`after_is_null\\` TINYINT(1) NOT NULL DEFAULT 0',
      ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
      "export const DDL_SINGLE_DOUBLED = 'CREATE TABLE demos (_id VARCHAR(24), note VARCHAR(64) COMMENT \\'it\\'\\'s ok (x)\\', tail_is_null TINYINT(1))';",
      ''
    ].join('\n');

    const hits = await lintText(code, 'packages/dal/db/repos/demo/oceanbase/table.ts');
    expect(hits.every((m) => m.severity === 2)).toBe(true);
    expect(hits.map((m) => m.line)).toEqual([3, 5, 7]);
  });

  it('does not false-positive on legitimate column names, SQL keywords, comments, or index names', async () => {
    const valid = [
      'export type CleanOceanBaseRow = {',
      '  _id: string;',
      '  deleted_at: Date | null;',
      '  is_deleted: number;',
      '  asset_id: string | null;',
      '  dataset_id: string;',
      '  offset: number;',
      '  charset: string;',
      '  reset_at: Date | null;',
      '  is_set_member_name: number | null;',
      '  chunk_setting_mode: string | null;',
      '  chunk_settings_json: unknown;',
      '  setting_id: string;',
      '  null_fields_count: number;',
      '  indexes_state_label: string;',
      '  explicit_null_mask_v2: number;',
      '};',
      '',
      'export const CLEAN_DDL = `CREATE TABLE IF NOT EXISTS \\`clean_table\\` (',
      '  \\`_id\\` VARCHAR(24) NOT NULL,',
      '  \\`deleted_at\\` DATETIME(3) NULL,',
      '  \\`is_deleted\\` TINYINT(1) NOT NULL DEFAULT 0,',
      '  \\`asset_id\\` VARCHAR(24) NULL,',
      '  \\`dataset_id\\` VARCHAR(24) NOT NULL,',
      '  \\`offset\\` INT NOT NULL DEFAULT 0,',
      "  \\`charset\\` VARCHAR(32) NULL COMMENT 'replaces legacy foo_is_null and bar_set',",
      '  \\`reset_at\\` DATETIME(3) NULL,',
      '  \\`is_set_member_name\\` TINYINT(1) NULL,',
      '  \\`chunk_setting_mode\\` VARCHAR(64) NULL,',
      '  \\`chunk_settings_json\\` JSON NULL,',
      '  \\`setting_id\\` VARCHAR(24) NOT NULL,',
      '  PRIMARY KEY (\\`_id\\`),',
      '  KEY \\`fg_clean_bar_set\\` (\\`dataset_id\\`, \\`offset\\`),',
      '  UNIQUE KEY \\`fg_clean_explicit_null_mask\\` (\\`setting_id\\`)',
      ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
      ''
    ].join('\n');

    const hits = await lintText(valid, 'packages/dal/db/repos/clean/oceanbase/table.ts');
    expect(hits).toEqual([]);
  });

  it('maintains a shrink-only sorted allowlist of the 13 legacy table.ts files and scopes the rule to oceanbase/table.ts', async () => {
    expect(OCEANBASE_NULL_SENTINEL_ALLOWLIST.length).toBeLessThanOrEqual(FROZEN_CS0_BASELINE.size);
    expect(new Set(OCEANBASE_NULL_SENTINEL_ALLOWLIST).size).toBe(
      OCEANBASE_NULL_SENTINEL_ALLOWLIST.length
    );
    expect([...OCEANBASE_NULL_SENTINEL_ALLOWLIST].sort()).toEqual([
      ...OCEANBASE_NULL_SENTINEL_ALLOWLIST
    ]);

    for (const filePath of OCEANBASE_NULL_SENTINEL_ALLOWLIST) {
      expect(filePath).toMatch(
        /^(?:packages\/dal|pro\/admin\/src\/dal)\/db\/repos\/.+\/oceanbase\/table\.ts$/
      );
      expect(FROZEN_CS0_BASELINE.has(filePath), `unexpected expansion: ${filePath}`).toBe(true);

      const hits = await lintText(
        'export type LegacyRow = { foo_is_null: number; explicit_null_mask: number; };\n',
        filePath
      );
      expect(hits, filePath).toEqual([]);
    }

    const nonTableHits = await lintText(
      'export type HelperRow = { foo_is_null: number; indexes_state: number; };\n',
      'packages/dal/db/repos/demo/oceanbase/repo.ts'
    );
    expect(nonTableHits).toEqual([]);
  });
});

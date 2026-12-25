import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESLint } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';
import { OCEANBASE_NULL_SENTINEL_ALLOWLIST } from '../../packages/dal/oceanbaseNullSentinelAllowlist.mjs';
import { runDiffLint } from '../../scripts/eslint/diff.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const ROOT_ESLINT_CONFIG = path.join(REPO_ROOT, 'eslint.config.mjs');
const eslint = new ESLint({ cwd: REPO_ROOT });
const RULE_ID = 'fastgpt/no-ob-null-sentinel-columns';
const ALLOWLIST_REL_PATH = 'packages/dal/oceanbaseNullSentinelAllowlist.mjs';
const TEAM_MEMBER_TABLE_REL = 'packages/dal/db/repos/teamMember/oceanbase/table.ts';
const USAGE_TABLE_REL = 'packages/dal/db/repos/usage/oceanbase/table.ts';
const PRO_TABLE_REL = 'pro/admin/src/dal/db/repos/modelDeprecationInform/oceanbase/table.ts';

const runGit = (args: string[], cwd: string) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }).trim();

const writeRepoFile = (repoDir: string, relPath: string, content: string) => {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
};

const renderAllowlist = (entries: string[]) =>
  [
    'export const OCEANBASE_NULL_SENTINEL_ALLOWLIST = Object.freeze([',
    ...entries.map((entry) => `  '${entry}',`),
    ']);',
    ''
  ].join('\n');

const initTempRepo = (prefix = 'fastgpt-ob-sentinel-ratchet-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  runGit(['init', '-q'], dir);
  runGit(['config', 'user.name', 'Test'], dir);
  runGit(['config', 'user.email', 'test@example.com'], dir);
  runGit(['config', 'commit.gpgSign', 'false'], dir);
  return dir;
};

const commitAll = (repoDir: string, message: string) => {
  runGit(['add', '-A'], repoDir);
  runGit(['commit', '-q', '-m', message], repoDir);
  return runGit(['rev-parse', 'HEAD'], repoDir);
};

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

  it('catches unquoted single-line DDL, escaped-newline headers/strings, and template literals with interpolated table names', async () => {
    const code = [
      'export const DDL_SINGLE = "CREATE TABLE demos (_id VARCHAR(24), note_is_null TINYINT(1), explicit_null_mask BIGINT)";',
      "export const DDL_ESCAPED = 'CREATE TABLE demos (\\n  _id VARCHAR(24),\\n  null_fields JSON NULL\\n)';",
      "export const DDL_ESCAPED_HEADER = 'CREATE\\nTABLE IF NOT EXISTS demo (memo_is_null INT)';",
      "export const DDL_LEADING_ESCAPED = '\\nCREATE\\tTEMPORARY\\nTABLE IF NOT EXISTS demo (flag_is_null INT)';",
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
    expect(hits.map((m) => m.line)).toEqual([1, 1, 2, 3, 4, 8, 9]);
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

describe('oceanbase null sentinel allowlist ratchet in lint:diff', () => {
  const tempDirs: string[] = [];

  const createRepo = () => {
    const dir = initTempRepo();
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const LEGACY_TABLE_WITH_TWO_SENTINELS = [
    'export type TeamMemberOceanBaseRow = {',
    '  _id: string;',
    '  status_is_null: number;',
    '  role_is_null: number;',
    '};',
    'export const TEAM_MEMBER_DDL = `CREATE TABLE IF NOT EXISTS \\`team_members\\` (',
    '  \\`_id\\` VARCHAR(24) NOT NULL,',
    '  \\`status_is_null\\` TINYINT(1) NOT NULL DEFAULT 0,',
    '  \\`role_is_null\\` TINYINT(1) NOT NULL DEFAULT 0,',
    '  PRIMARY KEY (\\`_id\\`)',
    ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
    ''
  ].join('\n');

  const PARTIALLY_CLEANED_TABLE = [
    'export type TeamMemberOceanBaseRow = {',
    '  _id: string;',
    '  role_is_null: number;',
    '};',
    'export const TEAM_MEMBER_DDL = `CREATE TABLE IF NOT EXISTS \\`team_members\\` (',
    '  \\`_id\\` VARCHAR(24) NOT NULL,',
    '  \\`role_is_null\\` TINYINT(1) NOT NULL DEFAULT 0,',
    '  PRIMARY KEY (\\`_id\\`)',
    ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
    ''
  ].join('\n');

  const FULLY_CLEANED_TABLE = [
    'export type TeamMemberOceanBaseRow = {',
    '  _id: string;',
    '};',
    'export const TEAM_MEMBER_DDL = `CREATE TABLE IF NOT EXISTS \\`team_members\\` (',
    '  \\`_id\\` VARCHAR(24) NOT NULL,',
    '  PRIMARY KEY (\\`_id\\`)',
    ') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;',
    ''
  ].join('\n');

  it('rejects re-adding a previously removed allowlist entry even without touching .ts files', async () => {
    const repoDir = createRepo();
    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      renderAllowlist([TEAM_MEMBER_TABLE_REL, USAGE_TABLE_REL])
    );
    writeRepoFile(repoDir, TEAM_MEMBER_TABLE_REL, FULLY_CLEANED_TABLE);
    commitAll(repoDir, 'seed allowlist');

    writeRepoFile(repoDir, ALLOWLIST_REL_PATH, renderAllowlist([USAGE_TABLE_REL]));
    const cleanedSha = commitAll(repoDir, 'remove cleaned teamMember');

    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      renderAllowlist([TEAM_MEMBER_TABLE_REL, USAGE_TABLE_REL])
    );
    const readdedSha = commitAll(repoDir, 're-add teamMember');

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: cleanedSha,
      head: readdedSha
    });

    expect(result.errorCount).toBe(1);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: RULE_ID,
        severity: 2,
        line: 2
      })
    ]);
    expect(result.filteredResults[0]?.messages[0]?.message).toContain(TEAM_MEMBER_TABLE_REL);

    // 验证 CLI 入口在仅改 .mjs 白名单时同样返回非零退出码（不被“No changed TypeScript files”放行）。
    const cliRun = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/eslint/diff.mjs'), '--base', cleanedSha, '--head', readdedSha],
      { cwd: repoDir, encoding: 'utf8' }
    );
    expect(cliRun.status).toBe(1);
    expect(cliRun.stdout).toContain(RULE_ID);
  });

  it('fails full-file check when an entry is removed from the allowlist with untouched residual sentinel columns', async () => {
    const repoDir = createRepo();
    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      renderAllowlist([TEAM_MEMBER_TABLE_REL, USAGE_TABLE_REL])
    );
    writeRepoFile(repoDir, TEAM_MEMBER_TABLE_REL, LEGACY_TABLE_WITH_TWO_SENTINELS);
    const baseSha = commitAll(repoDir, 'seed legacy table');

    // 仅删除 status_is_null 并移出白名单；未改动的 role_is_null 仍须在行类型和 DDL 两处被完整检出。
    writeRepoFile(repoDir, ALLOWLIST_REL_PATH, renderAllowlist([USAGE_TABLE_REL]));
    writeRepoFile(repoDir, TEAM_MEMBER_TABLE_REL, PARTIALLY_CLEANED_TABLE);
    const partialSha = commitAll(repoDir, 'partially clean and exit allowlist');

    const partialResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: partialSha
    });
    expect(partialResult.errorCount).toBe(2);
    const teamMemberResult = partialResult.filteredResults.find((item) =>
      item.filePath.endsWith(TEAM_MEMBER_TABLE_REL)
    );
    expect(teamMemberResult?.messages.map((m) => m.line)).toEqual([3, 7]);
    expect(teamMemberResult?.messages.every((m) => m.ruleId === RULE_ID)).toBe(true);

    // 完全不改动 table.ts 直接移出白名单，也必须检出全部 4 处哨兵列。
    const onlyExitRepo = createRepo();
    writeRepoFile(onlyExitRepo, ALLOWLIST_REL_PATH, renderAllowlist([TEAM_MEMBER_TABLE_REL]));
    writeRepoFile(onlyExitRepo, TEAM_MEMBER_TABLE_REL, LEGACY_TABLE_WITH_TWO_SENTINELS);
    const onlyExitBase = commitAll(onlyExitRepo, 'seed legacy table');

    writeRepoFile(onlyExitRepo, ALLOWLIST_REL_PATH, renderAllowlist([]));
    const onlyExitHead = commitAll(onlyExitRepo, 'remove allowlist entry without cleaning file');

    const onlyExitResult = await runDiffLint({
      repoRoot: onlyExitRepo,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: onlyExitBase,
      head: onlyExitHead
    });
    expect(onlyExitResult.errorCount).toBe(4);
    expect(onlyExitResult.filteredResults[0]?.messages.map((m) => m.line)).toEqual([3, 4, 8, 9]);
  });

  it('passes when a removed allowlist entry is completely cleaned', async () => {
    const repoDir = createRepo();
    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      renderAllowlist([TEAM_MEMBER_TABLE_REL, USAGE_TABLE_REL])
    );
    writeRepoFile(repoDir, TEAM_MEMBER_TABLE_REL, LEGACY_TABLE_WITH_TWO_SENTINELS);
    const baseSha = commitAll(repoDir, 'seed legacy table');

    writeRepoFile(repoDir, ALLOWLIST_REL_PATH, renderAllowlist([USAGE_TABLE_REL]));
    writeRepoFile(repoDir, TEAM_MEMBER_TABLE_REL, FULLY_CLEANED_TABLE);
    const cleanedSha = commitAll(repoDir, 'clean and exit allowlist');

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: cleanedSha
    });
    expect(result.errorCount).toBe(0);
  });

  it('rejects malformed or duplicate allowlist edits and handles Pro submodule removal safely', async () => {
    const repoDir = createRepo();
    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      renderAllowlist([TEAM_MEMBER_TABLE_REL, PRO_TABLE_REL])
    );
    writeRepoFile(repoDir, TEAM_MEMBER_TABLE_REL, LEGACY_TABLE_WITH_TWO_SENTINELS);
    const baseSha = commitAll(repoDir, 'seed allowlist with pro entry');

    // 非静态展开写法 + 未清理文件：必须报错且仍对基线条目做整文件检查。
    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      `const extra = ['${TEAM_MEMBER_TABLE_REL}'];\nexport const OCEANBASE_NULL_SENTINEL_ALLOWLIST = [...extra];\n`
    );
    const dynamicSha = commitAll(repoDir, 'rewrite allowlist dynamically');
    const dynamicResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: dynamicSha
    });
    expect(dynamicResult.errorCount).toBe(5);
    expect(dynamicResult.skippedSubmoduleFiles).toEqual([PRO_TABLE_REL]);

    // 重复条目同样拒绝。
    writeRepoFile(
      repoDir,
      ALLOWLIST_REL_PATH,
      renderAllowlist([TEAM_MEMBER_TABLE_REL, TEAM_MEMBER_TABLE_REL, PRO_TABLE_REL])
    );
    const dupSha = commitAll(repoDir, 'duplicate allowlist entry');
    const dupResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: dupSha
    });
    expect(dupResult.errorCount).toBe(1);
    expect(dupResult.filteredResults[0]?.messages[0]?.message).toContain('重复条目');

    // 干净移出未初始化的 Pro 条目时跳过而不崩溃，同时记录跳过路径。
    writeRepoFile(repoDir, ALLOWLIST_REL_PATH, renderAllowlist([TEAM_MEMBER_TABLE_REL]));
    const proExitSha = commitAll(repoDir, 'remove pro entry while submodule absent');
    const proExitResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: proExitSha
    });
    expect(proExitResult.errorCount).toBe(0);
    expect(proExitResult.skippedSubmoduleFiles).toEqual([PRO_TABLE_REL]);
  });

  it('checks removed Pro allowlist entries full-file when the pro submodule is initialized', async () => {
    const repoDir = createRepo();
    const proDir = initTempRepo('fastgpt-ob-sentinel-pro-');
    tempDirs.push(proDir);
    const proSubPath = PRO_TABLE_REL.slice('pro/'.length);

    writeRepoFile(proDir, proSubPath, LEGACY_TABLE_WITH_TWO_SENTINELS);
    commitAll(proDir, 'seed pro legacy table');

    runGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', proDir, 'pro'], repoDir);
    writeRepoFile(repoDir, ALLOWLIST_REL_PATH, renderAllowlist([PRO_TABLE_REL]));
    const baseSha = commitAll(repoDir, 'seed main with pro submodule');

    writeRepoFile(repoDir, ALLOWLIST_REL_PATH, renderAllowlist([]));
    const exitSha = commitAll(repoDir, 'remove pro entry without cleaning submodule');

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: exitSha
    });
    expect(result.errorCount).toBe(4);
    expect(result.skippedSubmoduleFiles).toEqual([]);
    expect(result.filteredResults[0]?.messages.map((m) => m.line)).toEqual([3, 4, 8, 9]);
  });
});

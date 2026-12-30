import { DbError, DbRecordCorruptedError } from '../../errors';
import { DbRuntime } from '../../runtime';
import { createOceanBaseRuntimeDeps, normalizeOceanBaseTopologyUrls } from '../runtime';
import { inspectOceanBaseDdlMigrations } from './inspect';
import { coreOceanBaseDdlMigrations } from './registry';
import {
  OceanBaseMigrationError,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationInspectReport,
  type OceanBaseMigrationScope
} from './types';

export type OceanBaseInspectScopeFilter = OceanBaseMigrationScope | 'all';

export type ParsedOceanBaseInspectCliArgs = {
  help: boolean;
  json: boolean;
  gaps: boolean;
  scope: OceanBaseInspectScopeFilter;
};

export type CliTextWriter = {
  write: (chunk: string) => unknown;
};

export type OceanBaseInspectGapsResult = {
  report: unknown;
  formattedText: string;
};

export type RunOceanBaseMigrationInspectCliOptions = {
  argv: readonly string[];
  env?: Record<string, string | undefined>;
  stdout: CliTextWriter;
  stderr: CliTextWriter;
  /** 加载对应作用域迁移注册表；默认 `core` 读 `coreOceanBaseDdlMigrations`，`pro` 需由调用入口按需注入。 */
  loadScopeMigrations?: (
    scope: OceanBaseMigrationScope
  ) => Promise<readonly OceanBaseDdlMigration[] | undefined>;
  /** 仅 `--gaps` 离线静态缺口扫描时调用，由 CLI 入口按需注入（避免生产模块反向依赖 testing/typescript）。 */
  inspectGaps?: (params: {
    scopes: readonly OceanBaseMigrationScope[];
    requestedScope: OceanBaseInspectScopeFilter;
  }) => Promise<OceanBaseInspectGapsResult | undefined> | OceanBaseInspectGapsResult | undefined;
  /** 仅用于单测注入隔离 `DbRuntime`；生产默认基于 `OCEANBASE_DB_URI` 建立只读临时连接并在 `finally` 关闭。 */
  createRuntime?: (params: {
    mainWriteUrl: string;
    logWriteUrl?: string;
  }) => Promise<DbRuntime> | DbRuntime;
};

const HELP_TEXT = `Usage:
  OCEANBASE_DB_URI="mysql://..." pnpm --silent db:ob:inspect -- [options]
  pnpm --silent db:ob:inspect -- --gaps [--scope <core|pro|all>] [--json]
  OCEANBASE_DB_URI="mysql://..." node ./scripts/db/inspect-oceanbase-migrations.mjs [options]

Read-only inspection of OceanBase _fg_migrations ledger state (no DDL writes, no locks),
or offline static AST scan of pending OceanBase adaptation gaps (--gaps).

Environment:
  OCEANBASE_DB_URI         Main OceanBase mysql:// URI (required unless --gaps; never falls back to vector DB URIs)
  OCEANBASE_LOG_DB_URI     Optional separate OceanBase log mysql:// URI

Options:
  --gaps                   Offline AST scan (no DB required). Check complete and scopes before closing tasks
  --scope <core|pro|all>   Scope to inspect (default: core; with --gaps defaults to all)
  --json                   Output machine-readable JSON (use \`pnpm --silent\` or \`node\` directly for clean stdout)
  -h, --help               Show this help message
`;

const SAFE_CLI_FLAG_RE = /^--?[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_SQL_STATE_RE = /^[A-Za-z0-9]{5}$/;

type FilteredDbErrorFields = {
  code?: string;
  errno?: number;
  sqlState?: string;
};

/**
 * 仅从驱动异常及其有界 `cause` / `AggregateError.errors` 链提取安全白名单字段，
 * 绝不输出原始 `message` / `sqlMessage`（防止回显数据库账号、密码、客户端 IP 或连接串）。
 */
const extractFilteredDbErrorFields = ({
  error,
  depth = 0,
  seen = new Set<object>()
}: {
  error: unknown;
  depth?: number;
  seen?: Set<object>;
}): FilteredDbErrorFields => {
  if (depth > 4 || error === null || error === undefined || typeof error !== 'object') {
    return {};
  }
  if (seen.has(error)) {
    return {};
  }
  seen.add(error);

  const found: FilteredDbErrorFields = {};
  if ('code' in error && typeof error.code === 'string' && SAFE_ERROR_CODE_RE.test(error.code)) {
    found.code = error.code;
  }
  if ('errno' in error && typeof error.errno === 'number' && Number.isSafeInteger(error.errno)) {
    found.errno = error.errno;
  }
  if (
    'sqlState' in error &&
    typeof error.sqlState === 'string' &&
    SAFE_SQL_STATE_RE.test(error.sqlState)
  ) {
    found.sqlState = error.sqlState;
  }

  const mergeFrom = (nested: unknown) => {
    const sub = extractFilteredDbErrorFields({ error: nested, depth: depth + 1, seen });
    found.code ??= sub.code;
    found.errno ??= sub.errno;
    found.sqlState ??= sub.sqlState;
  };

  if ('cause' in error && error.cause !== undefined) {
    mergeFrom(error.cause);
  }
  if ('errors' in error && Array.isArray(error.errors)) {
    for (const item of error.errors) {
      mergeFrom(item);
      if (found.code !== undefined && found.errno !== undefined && found.sqlState !== undefined) {
        break;
      }
    }
  }

  return found;
};

/** 将巡检期异常格式化为严格经过白名单筛选的安全元数据摘要。 */
const formatSafeInspectError = (error: unknown): string => {
  const parts: string[] = [];
  const pushDriverFields = (fields: FilteredDbErrorFields, includeCode: boolean) => {
    if (includeCode && fields.code !== undefined) {
      parts.push(`code=${fields.code}`);
    }
    if (fields.errno !== undefined) {
      parts.push(`errno=${fields.errno}`);
    }
    if (fields.sqlState !== undefined) {
      parts.push(`sqlState=${fields.sqlState}`);
    }
  };

  if (error instanceof OceanBaseMigrationError) {
    parts.push(`reason=${error.reason}`);
    if (error.scope !== undefined) {
      parts.push(`scope=${error.scope}`);
    }
    if (error.datasource !== undefined) {
      parts.push(`datasource=${error.datasource}`);
    }
    if (error.migrationId !== undefined) {
      parts.push(`migrationId=${error.migrationId}`);
    }
    pushDriverFields(extractFilteredDbErrorFields({ error: error.cause }), true);
  } else if (error instanceof DbRecordCorruptedError) {
    parts.push(`code=${error.code}`, `table=${error.table}`, `recordId=${error.recordId}`);
  } else if (error instanceof DbError) {
    parts.push(`code=${error.code}`);
    const causeFields = extractFilteredDbErrorFields({ error: error.cause });
    if (causeFields.code !== undefined && causeFields.code !== error.code) {
      parts.push(`driverCode=${causeFields.code}`);
    }
    pushDriverFields(causeFields, false);
  } else {
    pushDriverFields(extractFilteredDbErrorFields({ error }), true);
  }

  return parts.join(', ');
};

/** 脱敏 OceanBase 连接串用于 CLI 展示，绝不打印账号、密码或查询参数。 */
export const sanitizeOceanBaseUriForDisplay = (rawUri: string): string => {
  try {
    const parsed = new URL(rawUri);
    const portSuffix = parsed.port.length > 0 ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname}${portSuffix}${parsed.pathname}`;
  } catch {
    return '<invalid-uri>';
  }
};

const assertValidMysqlCliUri = ({ name, value }: { name: string; value: string }): void => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid mysql:// URL`);
  }
  if (parsed.protocol !== 'mysql:' || parsed.hostname.length === 0) {
    throw new Error(`${name} must be a valid mysql:// URL`);
  }
};

/**
 * 解析只读 `inspect` CLI 命令行参数（兼容 `pnpm --` 透传分隔符与 `--flag=value`，
 * 仅允许通过环境变量传入数据库 URI，报错绝不回显原始值）。
 */
export const parseOceanBaseInspectCliArgs = (
  argv: readonly string[]
): ParsedOceanBaseInspectCliArgs => {
  let help = false;
  let json = false;
  let gaps = false;
  let scope: OceanBaseInspectScopeFilter = 'core';
  let scopeExplicit = false;

  const readOptionValue = ({
    index,
    flag,
    inlineValue
  }: {
    index: number;
    flag: string;
    inlineValue?: string;
  }): { value: string; nextIndex: number } => {
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) {
        throw new Error(`Missing value for ${flag}`);
      }
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    // pnpm 10 会把 `pnpm --silent db:ob:inspect -- --scope all` 中的 `--` 原样透传给子脚本。
    if (arg === '--') {
      continue;
    }
    if (!arg.startsWith('-')) {
      // 拒绝位置参数时绝不回显原始值，避免误传 mysql://user:pass@... 时泄露凭据。
      throw new Error(
        'Unexpected positional argument (configure connections via OCEANBASE_DB_URI / OCEANBASE_LOG_DB_URI)'
      );
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;

    if (flag === '-h' || flag === '--help') {
      if (inlineValue !== undefined) {
        throw new Error(`Option ${flag} does not accept a value`);
      }
      help = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineValue !== undefined) {
        throw new Error(`Option ${flag} does not accept a value`);
      }
      json = true;
      continue;
    }
    if (flag === '--gaps') {
      if (inlineValue !== undefined) {
        throw new Error(`Option ${flag} does not accept a value`);
      }
      gaps = true;
      continue;
    }
    if (flag === '--scope') {
      const resolved = readOptionValue({ index: i, flag: '--scope', inlineValue });
      if (resolved.value !== 'core' && resolved.value !== 'pro' && resolved.value !== 'all') {
        throw new Error('Invalid --scope value (expected core, pro, or all)');
      }
      scope = resolved.value;
      scopeExplicit = true;
      i = resolved.nextIndex;
      continue;
    }
    // 仅打印符合合法选项格式的旗标名，严禁回显 `=` 后的值或含凭据畸形参数。
    if (SAFE_CLI_FLAG_RE.test(flag)) {
      throw new Error(`Unknown option: ${flag}`);
    }
    throw new Error('Unknown option');
  }

  if (gaps && !scopeExplicit) {
    scope = 'all';
  }

  return { help, json, gaps, scope };
};

/** 将只读巡检报告格式化为面向运维人员的可读文本输出。 */
export const formatOceanBaseMigrationInspectReport = ({
  reports,
  mainTarget,
  logTarget
}: {
  reports: readonly OceanBaseMigrationInspectReport[];
  mainTarget: string;
  logTarget?: string;
}): string => {
  const lines: string[] = [
    `OceanBase DDL Migration Inspect`,
    `  main: ${mainTarget}`,
    `  log:  ${logTarget ?? '(shared with main)'}`
  ];

  for (const report of reports) {
    const status = !report.healthy
      ? 'UNHEALTHY (checksum mismatch)'
      : report.upToDate
        ? 'UP_TO_DATE'
        : 'PENDING';
    lines.push(``);
    lines.push(`Scope: ${report.scope} | logMode=${report.logMode} | status=${status}`);

    for (const ds of report.datasources) {
      lines.push(
        `  [${ds.datasource}] ledger=${ds.ledgerExists ? 'present' : 'missing'} applied=${ds.applied.length} pending=${ds.pending.length} rolledBack=${ds.rolledBack.length} checksumMismatches=${ds.checksumMismatches.length} unknownFuture=${ds.unknownFuture.length}`
      );
      for (const item of ds.pending) {
        lines.push(`    - pending: ${item.id} (${item.description})`);
      }
      for (const item of ds.rolledBack) {
        lines.push(
          `    - rolled_back: ${item.id} (rolledBackAt=${item.rolledBackAt.toISOString()})`
        );
      }
      for (const item of ds.checksumMismatches) {
        lines.push(
          `    - checksum_mismatch: ${item.id} expected=${item.expectedChecksum} actual=${item.actualChecksum}`
        );
      }
      for (const item of ds.unknownFuture) {
        lines.push(`    - unknown_future: ${item.id} (appliedAt=${item.appliedAt.toISOString()})`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
};

const defaultCreateIsolatedOceanBaseRuntime = ({
  mainWriteUrl,
  logWriteUrl
}: {
  mainWriteUrl: string;
  logWriteUrl?: string;
}): DbRuntime => {
  const deps = createOceanBaseRuntimeDeps({
    mainWriteUrl,
    logWriteUrl,
    maxConnections: 2
  });
  return new DbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl,
    ...(logWriteUrl !== undefined ? { logWriteUrl } : {}),
    maxConnections: 2,
    oceanBaseExecutorResolver: deps.oceanBaseExecutorResolver,
    transactionRunner: deps.transactionRunner,
    closeHandler: deps.closeHandler
  });
};

/**
 * 执行只读 OceanBase DDL 迁移巡检 CLI 并返回进程退出码：
 * - `0`：巡检完成且零校验和漂移（或 `--help`）；
 * - `1`：参数非法、缺少连接配置、连库失败或存在校验和漂移。
 */
export const runOceanBaseMigrationInspectCli = async ({
  argv,
  env = process.env,
  stdout,
  stderr,
  loadScopeMigrations,
  inspectGaps,
  createRuntime = defaultCreateIsolatedOceanBaseRuntime
}: RunOceanBaseMigrationInspectCliOptions): Promise<number> => {
  let parsed: ParsedOceanBaseInspectCliArgs;
  try {
    parsed = parseOceanBaseInspectCliArgs(argv);
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    stderr.write(HELP_TEXT);
    return 1;
  }

  if (parsed.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (parsed.gaps) {
    if (inspectGaps === undefined) {
      stderr.write('Error: OceanBase gap inspection handler is not configured\n');
      return 1;
    }
    const requestedGapScopes: OceanBaseMigrationScope[] =
      parsed.scope === 'all' ? ['core', 'pro'] : [parsed.scope];
    try {
      const gapResult = await inspectGaps({
        scopes: requestedGapScopes,
        requestedScope: parsed.scope
      });
      if (gapResult === undefined) {
        stderr.write(
          'Error: Pro OceanBase repository directory is not available in this workspace\n'
        );
        return 1;
      }
      if (parsed.json) {
        stdout.write(`${JSON.stringify(gapResult.report, null, 2)}\n`);
      } else {
        stdout.write(gapResult.formattedText);
      }
      return 0;
    } catch (error) {
      const fields = extractFilteredDbErrorFields({ error });
      const suffix = fields.code !== undefined ? ` (code=${fields.code})` : '';
      stderr.write(`Error: Failed to inspect OceanBase adaptation gaps${suffix}\n`);
      return 1;
    }
  }

  // 严格只读环境变量 OCEANBASE_DB_URI / OCEANBASE_LOG_DB_URI，避免 CLI 参数泄露密码且绝不回退向量库 URI。
  const rawMainUri = (env.OCEANBASE_DB_URI ?? '').trim();
  if (rawMainUri.length === 0) {
    stderr.write(
      'Error: OCEANBASE_DB_URI is required (vector DB OCEANBASE_URL / SEEKDB_URL is never used as fallback)\n'
    );
    return 1;
  }
  const rawLogUri = (env.OCEANBASE_LOG_DB_URI ?? '').trim();

  try {
    assertValidMysqlCliUri({ name: 'OCEANBASE_DB_URI', value: rawMainUri });
    if (rawLogUri.length > 0) {
      assertValidMysqlCliUri({ name: 'OCEANBASE_LOG_DB_URI', value: rawLogUri });
    }
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const topology = normalizeOceanBaseTopologyUrls({
    mainWriteUrl: rawMainUri,
    logWriteUrl: rawLogUri.length > 0 ? rawLogUri : undefined
  });

  const requestedScopes: OceanBaseMigrationScope[] =
    parsed.scope === 'all' ? ['core', 'pro'] : [parsed.scope];

  const resolveMigrations =
    loadScopeMigrations ??
    (async (scope: OceanBaseMigrationScope) =>
      scope === 'core' ? coreOceanBaseDdlMigrations : undefined);

  let runtime: DbRuntime | undefined;
  try {
    const scopeEntries: Array<{
      scope: OceanBaseMigrationScope;
      migrations: readonly OceanBaseDdlMigration[];
    }> = [];

    for (const scope of requestedScopes) {
      let loaded: readonly OceanBaseDdlMigration[] | undefined;
      try {
        loaded = await resolveMigrations(scope);
      } catch (error) {
        const fields = extractFilteredDbErrorFields({ error });
        const suffix = fields.code !== undefined ? ` (code=${fields.code})` : '';
        stderr.write(
          `Error: Failed to load OceanBase migration registry for scope "${scope}"${suffix}\n`
        );
        return 1;
      }

      if (loaded === undefined) {
        if (parsed.scope === 'pro') {
          stderr.write(
            'Error: Pro OceanBase migration registry is not available in this workspace\n'
          );
          return 1;
        }
        continue;
      }
      scopeEntries.push({ scope, migrations: loaded });
    }

    runtime = await createRuntime({
      mainWriteUrl: topology.mainWriteUrl,
      logWriteUrl: topology.logWriteUrl
    });

    const reports: OceanBaseMigrationInspectReport[] = [];
    for (const entry of scopeEntries) {
      reports.push(
        await inspectOceanBaseDdlMigrations({
          scope: entry.scope,
          migrations: entry.migrations,
          runtime
        })
      );
    }

    const mainTarget = sanitizeOceanBaseUriForDisplay(topology.mainWriteUrl);
    const logTarget =
      topology.logWriteUrl !== undefined
        ? sanitizeOceanBaseUriForDisplay(topology.logWriteUrl)
        : undefined;
    const healthy = reports.every((report) => report.healthy);

    if (parsed.json) {
      stdout.write(
        `${JSON.stringify(
          {
            healthy,
            upToDate: reports.every((report) => report.upToDate),
            targets: {
              main: mainTarget,
              ...(logTarget !== undefined ? { log: logTarget } : {})
            },
            reports
          },
          null,
          2
        )}\n`
      );
    } else {
      stdout.write(
        formatOceanBaseMigrationInspectReport({
          reports,
          mainTarget,
          logTarget
        })
      );
    }

    return healthy ? 0 : 1;
  } catch (error) {
    const details = formatSafeInspectError(error);
    stderr.write(
      details.length > 0
        ? `Error: Failed to inspect OceanBase migrations (${details})\n`
        : 'Error: Failed to inspect OceanBase migrations (unexpected error)\n'
    );
    return 1;
  } finally {
    await runtime?.close().catch(() => undefined);
  }
};

import { assertStorageDownloadConfig } from '../../s3/config/utils';
import { SitePublicUrlSchema } from '@fastgpt/global/common/system/config/schemas/site';
import { clampLlmTraceRetentionHours } from '@fastgpt/global/common/system/config/schemas/performance';
import {
  normalizeDocumentParseUrl,
  resolveSomarkBaseUrl
} from '@fastgpt/global/common/system/config/schemas/providers';
import { isValidAgentSandboxProxyUrl } from '@fastgpt/global/common/system/config/schemas/subservice';
import {
  type SystemInstanceConfigDomainKey,
  type SystemInstanceConfigDomainMap,
  getDomainDefaultConfig,
  parseAdminDomainOverrides,
  parseDomainOverrides,
  resolveDomainEffectiveConfig,
  resolveSystemInstanceConfig,
  type SystemInstanceConfig
} from '@fastgpt/global/common/system/config/schema';
import {
  markDomainSecrets,
  stripDomainSecretMarkers,
  getSystemEdition,
  getDomainSecretKeys,
  getDomainAllowedKeys,
  filterDomainDataByEdition
} from '@fastgpt/global/common/system/config/permission';
import {
  collectPrunedLeafPaths,
  deepMergeConfig,
  hasOverridePath,
  pruneDefaultOverrides
} from '@fastgpt/global/common/system/config/merge';
import type { SystemInstanceConfigEdition } from '@fastgpt/global/common/system/config/registry';
import type {
  DeepPartial,
  SystemInstanceConfigUpdatedByReadType,
  SystemInstanceConfigUpdatedByType
} from '@fastgpt/global/common/system/config/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { SubPlanInputSchema, type SubPlanType } from '@fastgpt/global/support/wallet/sub/type';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { ZodError } from 'zod';
import { ApiRequestInputParseError } from '../../zod/requestParseError';
import { serviceEnv } from '../../../env';
import { ApiHttpError } from '../../http/apiError';
import { decryptDomainSecrets, encryptDomainSecrets } from './secrets';
import { validateSystemInstanceConfigOverrides } from './validation';

export type GetDomainConfigResult<T extends SystemInstanceConfigDomainKey> = {
  domain: T;
  revision: number;
  overrides: DeepPartial<SystemInstanceConfigDomainMap[T]>;
  effectiveConfig: SystemInstanceConfigDomainMap[T];
  updatedAt?: Date;
  updatedBy?: SystemInstanceConfigUpdatedByReadType;
};

/** Admin API 读取结果：按部署版本过滤，密钥叶子只返回已配置标记。 */
export type AdminDomainConfigResult<T extends SystemInstanceConfigDomainKey> = {
  domain: T;
  revision: number;
  overrides: Record<string, unknown>;
  effectiveConfig: Record<string, unknown>;
  updatedAt?: Date;
  updatedBy?: SystemInstanceConfigUpdatedByReadType;
};

/**
 * 服务端权威部署版本判定。
 * 与前端 feConfigs.isProService 同源：PRO_URL 存在即商业版，否则为开源社区版。
 */
export const getServiceEdition = (): SystemInstanceConfigEdition =>
  getSystemEdition(!!serviceEnv.PRO_URL);

/**
 * 列出提交 payload 中不属于当前部署版本的叶子路径，用于 Admin 写入边界的显式拒绝。
 * 开源版通过手工请求写入商业字段属于越权尝试，应报错而非静默丢弃，保证版本边界可审计
 * （设计文档 §6 规则 2）。
 * @param edition 缺省取服务端权威部署版本（PRO_URL 判定）
 */
export const findOverridesNotAllowedByEdition = ({
  domain,
  submittedOverrides,
  edition = getServiceEdition()
}: {
  domain: SystemInstanceConfigDomainKey;
  submittedOverrides: Record<string, unknown>;
  edition?: SystemInstanceConfigEdition;
}): string[] => {
  if (edition === 'pro') {
    return [];
  }

  const allowedKeys = getDomainAllowedKeys(domain, edition);
  const secretKeys = getDomainSecretKeys(domain);
  const offenders: string[] = [];

  const walk = (obj: Record<string, unknown>, currentPath = '') => {
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined) continue;
      const path = currentPath ? `${currentPath}.${key}` : key;
      // 与 filterDomainDataByEdition 一致：仅对普通对象下钻，数组和标量按叶子处理
      if (secretKeys.has(path)) {
        if (!allowedKeys.has(path)) offenders.push(path);
      } else if (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        !(value instanceof RegExp)
      ) {
        walk(value as Record<string, unknown>, path);
      } else if (!allowedKeys.has(path)) {
        offenders.push(path);
      }
    }
  };

  if (submittedOverrides && typeof submittedOverrides === 'object') {
    walk(submittedOverrides);
  }

  return offenders;
};

/**
 * Admin API 专用的 Domain 配置读取：在 getDomainConfig 基础上按部署版本过滤。
 * - effectiveConfig / overrides 剔除当前版本不允许的字段（防止社区版通过手工请求读取商业配置）
 * - 密钥状态标记同样按版本过滤，避免泄露商业字段路径
 * 版本边界必须由后端强制，不能只依赖前端隐藏（设计文档 §6 规则 2、§12 第 6 条）。
 * @param edition 缺省取服务端权威部署版本（PRO_URL 判定）
 */
export const getDomainConfigForAdmin = async <T extends SystemInstanceConfigDomainKey>(
  domain: T,
  edition: SystemInstanceConfigEdition = getServiceEdition()
): Promise<AdminDomainConfigResult<T>> => {
  return formatDomainConfigForAdmin(await getDomainConfig(domain), edition);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp);

/** 归一化库中历史残留的小数或 < 1 GiB 沙盒存储上限。 */
const normalizeSubserviceLimits = (
  domain: SystemInstanceConfigDomainKey,
  data: Record<string, unknown>
): Record<string, unknown> => {
  const sb = domain === 'subservice' ? data.agentSandbox : undefined;
  if (!isRecord(sb) || !isRecord(sb.common)) return data;
  const next = { ...sb.common };
  for (const k of ['storageSizeGi', 'devStorageSizeGi'] as const) {
    const v = next[k];
    if (typeof v === 'number' && Number.isFinite(v)) next[k] = Math.max(1, Math.ceil(v));
  }
  return { ...data, agentSandbox: { ...sb, common: next } };
};

/** 将已读取或已提交的配置按版本过滤并脱敏；不再读库，保证保存响应对应本次 revision。 */
export const formatDomainConfigForAdmin = <T extends SystemInstanceConfigDomainKey>(
  result: GetDomainConfigResult<T>,
  edition: SystemInstanceConfigEdition
): AdminDomainConfigResult<T> => {
  const { domain } = result;

  // 根值损坏时运行期快照仍保留异常形态以触发安全拒绝；管理读取降级为可编辑空对象供管理员覆盖修复。
  const overrides = isRecord(result.overrides) ? markDomainSecrets(domain, result.overrides) : {};
  const effectiveConfig = isRecord(result.effectiveConfig)
    ? markDomainSecrets(domain, result.effectiveConfig)
    : markDomainSecrets(domain, getDomainDefaultConfig(domain));
  const norm = (d: Record<string, unknown>) => normalizeSubserviceLimits(domain, d);

  // Pro 也只暴露注册字段，避免已退役的兼容字段重新进入管理表单。
  return {
    domain: result.domain,
    revision: result.revision,
    overrides: filterDomainDataByEdition({ domain, data: norm(overrides), edition }),
    effectiveConfig: filterDomainDataByEdition({ domain, data: norm(effectiveConfig), edition }),
    updatedAt: result.updatedAt,
    updatedBy: result.updatedBy
  };
};

export type UpdateDomainConfigParams<T extends SystemInstanceConfigDomainKey> = {
  domain: T;
  expectedRevision: number;
  submittedOverrides: DeepPartial<SystemInstanceConfigDomainMap[T]>;
  actor: SystemInstanceConfigUpdatedByType;
};

/**
 * 计算保存后要持久化的「显式默认值」路径集合。
 *
 * 稀疏 overrides 里缺一个键有两种含义：从未配置，或使用方明确清空/设回默认值。
 * 默认值剪枝会把后者也变成"缺键"（例如保存 scripts: [] 后 overrides 为空对象），
 * 因此必须把被剪掉的叶子路径单独记下来，迁移回填才能跳过使用方已经表达过意图的字段。
 *
 * - 提交了非默认值的路径：已回到 overrides，从集合中移除；
 * - 本次未提交的路径：保留原有意图，避免部分提交误删别人的记录；
 * - 新增路径已受严格域 Schema 约束（单域叶子数固定有限），不做头部截断，防止历史标记占满后丢弃新意图。
 */
const resolveExplicitDefaultPaths = ({
  previousPaths,
  parsedOverrides,
  cleanOverrides
}: {
  previousPaths: string[];
  parsedOverrides: unknown;
  cleanOverrides: Record<string, unknown>;
}): string[] => {
  const next = new Set(previousPaths.filter((path) => !hasOverridePath(cleanOverrides, path)));

  for (const path of collectPrunedLeafPaths({
    submitted: parsedOverrides,
    pruned: cleanOverrides
  })) {
    next.add(path);
  }

  return [...next];
};

const readExplicitDefaultPaths = (
  existing?: { explicitDefaultPaths?: string[] } | null
): string[] => (Array.isArray(existing?.explicitDefaultPaths) ? existing.explicitDefaultPaths : []);

/**
 * 将本次提交的稀疏 overrides 合并到数据库已有值上。
 *
 * Admin API 的 overrides 是“局部补丁”而不是整域快照：未提交的字段必须保留库中现值。
 * 已有值先按宽松模式归一化，避免历史废弃字段阻断保存，也不会把未知字段重新写回；
 * 数组、标量和 null 由提交值整体覆盖，普通对象递归合并，undefined 视为未提交。
 */
const mergeSubmittedOverrides = <T extends SystemInstanceConfigDomainKey>({
  domain,
  existingOverrides,
  submittedOverrides
}: {
  domain: T;
  existingOverrides: unknown;
  submittedOverrides: DeepPartial<SystemInstanceConfigDomainMap[T]>;
}): DeepPartial<SystemInstanceConfigDomainMap[T]> => {
  const normalizedExisting = parseDomainOverrides({
    domain,
    overrides: existingOverrides ?? {},
    options: {
      strict: false
    }
  });

  return deepMergeConfig(normalizedExisting, submittedOverrides);
};

/**
 * 获取指定 Domain 的配置。
 * 若数据库中不存在记录，则返回内置默认配置及 revision: 0。
 * @param domain 配置域标识
 */
export const getDomainConfig = async <T extends SystemInstanceConfigDomainKey>(
  domain: T
): Promise<GetDomainConfigResult<T>> => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findByDomain({ domain });

  const revision = doc?.revision ?? 0;
  const overrides = decryptDomainSecrets(domain, doc ? doc.overrides : {}) as DeepPartial<
    SystemInstanceConfigDomainMap[T]
  >;
  const effectiveConfig = resolveDomainEffectiveConfig({
    domain,
    overrides,
    options: { strict: false }
  });

  return {
    domain,
    revision,
    overrides,
    effectiveConfig,
    updatedAt: doc?.updatedAt,
    updatedBy: doc?.updatedBy
  };
};

/**
 * 保存并更新指定 Domain 的稀疏覆盖配置。
 *
 * 单域保存只是批量事务引擎的薄适配层，避免单域与批量各维护一套合并、校验、
 * 剪枝和乐观锁规则。这样两处入口在并发控制、敏感字段恢复和默认值处理上始终一致。
 */
export const updateDomainConfig = async <T extends SystemInstanceConfigDomainKey>({
  domain,
  expectedRevision,
  submittedOverrides,
  actor
}: UpdateDomainConfigParams<T>): Promise<GetDomainConfigResult<T>> => {
  const [result] = await batchUpdateDomainConfigs({
    items: [
      {
        domain,
        expectedRevision,
        overrides: submittedOverrides as Record<string, unknown>
      }
    ],
    actor
  });

  return result as GetDomainConfigResult<T>;
};

type DocumentParseCredentialGroupRule = {
  path: [string, string, string];
  getGroup: (
    docParse?: DeepPartial<SystemInstanceConfigDomainMap['providers']['documentParse']>
  ) => Record<string, unknown> | undefined;
  urlKey: string;
  secretKey: string;
  normalizeUrl: (value?: string) => string;
  requireNonEmptySubmittedUrl: boolean;
  message: string;
};

const DOCUMENT_PARSE_CREDENTIAL_GROUP_RULES: readonly DocumentParseCredentialGroupRule[] = [
  {
    path: ['documentParse', 'customPdf', 'somarkApiKey'],
    getGroup: (docParse) => docParse?.customPdf as Record<string, unknown> | undefined,
    urlKey: 'somarkBaseUrl',
    secretKey: 'somarkApiKey',
    normalizeUrl: resolveSomarkBaseUrl,
    requireNonEmptySubmittedUrl: false,
    message: 'Changing SoMark base URL requires explicitly replacing or clearing Somark API Key'
  },
  {
    path: ['documentParse', 'customPdf', 'key'],
    getGroup: (docParse) => docParse?.customPdf as Record<string, unknown> | undefined,
    urlKey: 'url',
    secretKey: 'key',
    normalizeUrl: normalizeDocumentParseUrl,
    requireNonEmptySubmittedUrl: true,
    message:
      'Changing custom PDF parser URL requires explicitly replacing or clearing Custom PDF parser key'
  },
  {
    path: ['documentParse', 'sangfor', 'key'],
    getGroup: (docParse) => docParse?.sangfor as Record<string, unknown> | undefined,
    urlKey: 'url',
    secretKey: 'key',
    normalizeUrl: normalizeDocumentParseUrl,
    requireNonEmptySubmittedUrl: true,
    message: 'Changing Sangfor parser URL requires explicitly replacing or clearing Sangfor key'
  }
];

/**
 * 校验文档增强解析的可配置地址与对应密钥是否成组变更：
 * 若库中已有密钥且本次实质变更了目标服务地址，必须显式替换或清空该密钥，
 * 避免保存后把旧服务凭据发往新目标，并与测试接口的凭据组规则保持一致。
 */
const assertDocumentParseCredentialGroups = ({
  existingOverrides,
  submittedOverrides
}: {
  existingOverrides: DeepPartial<SystemInstanceConfigDomainMap['providers']>;
  submittedOverrides: DeepPartial<SystemInstanceConfigDomainMap['providers']>;
}) => {
  const existingDocParse = existingOverrides?.documentParse;
  const submittedDocParse = submittedOverrides?.documentParse;
  if (!submittedDocParse) return;

  for (const rule of DOCUMENT_PARSE_CREDENTIAL_GROUP_RULES) {
    const existingGroup = rule.getGroup(existingDocParse);
    const submittedGroup = rule.getGroup(submittedDocParse);
    if (!submittedGroup) continue;

    const rawExistingSecret = existingGroup?.[rule.secretKey];
    const existingSecret = typeof rawExistingSecret === 'string' ? rawExistingSecret.trim() : '';
    if (!existingSecret || submittedGroup[rule.secretKey] !== undefined) continue;

    const rawSubmittedUrl = submittedGroup[rule.urlKey];
    if (typeof rawSubmittedUrl !== 'string') continue;

    const normalizedSubmittedUrl = rule.normalizeUrl(rawSubmittedUrl);
    if (rule.requireNonEmptySubmittedUrl && !normalizedSubmittedUrl) continue;

    const rawExistingUrl = existingGroup?.[rule.urlKey];
    const normalizedExistingUrl = rule.normalizeUrl(
      typeof rawExistingUrl === 'string' ? rawExistingUrl : undefined
    );
    if (normalizedSubmittedUrl !== normalizedExistingUrl) {
      throw new ZodError([{ code: 'custom', path: rule.path, message: rule.message }]);
    }
  }
};

/** 校验 Agent Sandbox 代理写入边界：保留未改动存量旧地址，对新增/变更非空地址禁止账密、query 与 hash。 */
const assertAgentSandboxProxyUrls = (
  existingOverrides: Record<string, unknown>,
  submittedOverrides: Record<string, unknown>
) => {
  const readUrl = (src: Record<string, unknown>, field: 'wsUrl' | 'previewUrl') => {
    const proxy = isRecord(src.agentSandbox) ? src.agentSandbox.proxy : undefined;
    return isRecord(proxy) && typeof proxy[field] === 'string' ? proxy[field] : undefined;
  };
  const issues = (['wsUrl', 'previewUrl'] as const).flatMap((field) => {
    const submitted = readUrl(submittedOverrides, field);
    const unchanged = submitted?.trim() === (readUrl(existingOverrides, field) ?? '').trim();
    if (submitted === undefined || unchanged || isValidAgentSandboxProxyUrl(field, submitted)) {
      return [];
    }
    return [
      {
        code: 'custom' as const,
        path: ['agentSandbox', 'proxy', field],
        message: `Expected a valid ${field === 'wsUrl' ? 'WS(S)' : 'HTTP(S)'} base URL without credentials, query or fragment`
      }
    ];
  });
  if (issues.length > 0) throw new ZodError(issues);
};

export type BatchUpdateItemInput = {
  domain: SystemInstanceConfigDomainKey;
  expectedRevision: number;
  overrides: Record<string, unknown>;
};

/**
 * 跨域批量原子保存：在单个 Mongo 事务中执行全域的 revision 校验与持久化。
 * 可选携带 subPlans（套餐），纳入同一事务与同一版本发布，杜绝商业配置与套餐分步提交留下的半写状态。
 * 携带套餐时必须同时提供 subPlansExpectedRevision，并绑定 commercial 域的 revision：
 * 页面同时提交 commercial 时要求两者一致；只提交套餐时自动补一个空 commercial 更新来递增版本。
 * 任一域冲突、套餐写入失败或网络异常整体回滚。返回本次事务写入的数据，
 * 不等待运行时应用、不在提交后重新查询；刷新由业务入口和轮询负责。
 */
export const batchUpdateDomainConfigs = async (
  {
    items,
    subPlans,
    subPlansExpectedRevision,
    actor,
    afterWrite,
    afterWriteRepos
  }: {
    items: BatchUpdateItemInput[];
    subPlans?: Record<string, unknown>;
    subPlansExpectedRevision?: number;
    actor: SystemInstanceConfigUpdatedByType;
    /** 同事务写入完成后的钩子（如 S3 站点头像 TTL 同步），与配置写入原子提交或回滚。 */
    afterWrite?: (params: {
      results: GetDomainConfigResult<SystemInstanceConfigDomainKey>[];
      tx: DbSession;
    }) => Promise<void>;
    /** 调用方提供的 afterWrite 钩子会访问的额外仓储（如 S3TtlRepoToken）。 */
    afterWriteRepos?: readonly DialectAwareRepoToken[];
  },
  externalTx?: DbSession
): Promise<GetDomainConfigResult<SystemInstanceConfigDomainKey>[]> => {
  if (subPlans !== undefined && subPlansExpectedRevision === undefined) {
    throw new ApiHttpError(400, 'subPlansExpectedRevision is required when subPlans is provided');
  }
  if (subPlans === undefined && subPlansExpectedRevision !== undefined) {
    throw new ApiHttpError(
      400,
      'subPlansExpectedRevision is only allowed when subPlans is provided'
    );
  }

  if (items.length === 0 && subPlans === undefined) return [];

  /**
   * 套餐没有独立存储版本，统一绑定 commercial 域的 revision：
   * - 页面同时提交 commercial 时，两个 revision 必须一致，后续由 commercial 的条件更新串行化；
   * - 只提交套餐时自动补一个空的 commercial 更新，在同一个事务里递增 revision 完成加锁。
   * 这样两个并发套餐请求最多只有一个能通过 revision 校验。
   */
  const hasCommercialItem = items.some((item) => item.domain === 'commercial');
  const resolvedItems = (() => {
    if (subPlans === undefined) return items;

    const commercialItem = items.find((item) => item.domain === 'commercial');
    if (commercialItem) {
      if (commercialItem.expectedRevision !== subPlansExpectedRevision) {
        throw new ApiHttpError(
          409,
          `Revision conflict for subPlans: commercial item expects ${commercialItem.expectedRevision}, subPlans expects ${subPlansExpectedRevision}`
        );
      }
      return items;
    }

    return [
      ...items,
      {
        domain: 'commercial' as const,
        expectedRevision: subPlansExpectedRevision!,
        overrides: {}
      }
    ];
  })();
  const hasSyntheticCommercialItem = subPlans !== undefined && !hasCommercialItem;

  /**
   * 将 Admin 套餐表单提交的扁平 subPlans 归一化为持久化的嵌套存储形状，并通过
   * SubPlanInputSchema 做权威校验（该 schema 与旧 updateConfig 保存链路同源，
   * 负责日期强转、积分包字段清洗与未知键剥离）。
   *
   * 历史形状是 Record 且字段集混杂（旧表单扁平键 + Pro 后端注入的嵌套键），
   * 新 commercial 页提交的仍是同样的扁平形状；若原样落库，
   * FastGPTConfigFileSchema 解析后 extraDatasetSize.price / extraPoints.packages
   * 等关键计费字段会被静默丢失。这里只做"扁平键 → 嵌套键"的最小搬运，
   * 其余字段透传给 schema 统一清洗，保证持久化形状唯一。
   */
  const normalizeSubPlansInput = (input: Record<string, unknown>): SubPlanType => {
    // 空输入经 RHF valueAsNumber 会产出 NaN/''/null；NaN 会让 NumSchema 整表
    // 校验失败，等价于"未配置"（对齐旧 adapt.ts 的 `|| 0` 兜底语义）
    const isFillable = (v: unknown) =>
      v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && Number.isNaN(v));

    // 嵌套键优先：已是存储形状的记录（如从旧库回读后透传）不被扁平键覆盖
    const extraDatasetSize =
      input[SubTypeEnum.extraDatasetSize] ??
      (isFillable(input.extraDatasetSizePrice)
        ? { price: input.extraDatasetSizePrice }
        : undefined);
    const extraPoints =
      input[SubTypeEnum.extraPoints] ??
      (isFillable(input.extraPointsPackages) ? { packages: input.extraPointsPackages } : undefined);

    const { extraDatasetSizePrice, extraPointsPackages, ...rest } = input;

    return SubPlanInputSchema.parse({
      ...rest,
      ...(extraDatasetSize !== undefined
        ? { [SubTypeEnum.extraDatasetSize]: extraDatasetSize }
        : {}),
      ...(extraPoints !== undefined ? { [SubTypeEnum.extraPoints]: extraPoints } : {})
    });
  };

  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);

  // 套餐输入在进入事务前完成归一化：非法形状直接拒绝，避免半写状态与脏数据落库。
  // subPlans 来自 API body 透传（z.record 不校验内容），ZodError 包装为请求入参
  // 错误让入口层降级为 400，Admin 能定位具体字段而不是收到 500 原始 issues
  const normalizedSubPlans =
    subPlans === undefined
      ? undefined
      : (() => {
          try {
            return normalizeSubPlansInput(subPlans);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ApiRequestInputParseError(
                new ZodError(
                  error.issues.map((issue) => ({ ...issue, path: ['subPlans', ...issue.path] }))
                ),
                { inputSource: 'body' }
              );
            }
            throw error;
          }
        })();

  // 1. 预校验与准备阶段：对所有域执行局部合并、敏感字段恢复、形态校验、终审校验和默认值剪枝
  const prepareItem = async ({
    domain,
    expectedRevision,
    overrides: rawSubmittedOverrides
  }: BatchUpdateItemInput) => {
    const submittedOverrides = stripDomainSecretMarkers(domain, rawSubmittedOverrides);
    if (domain === 'commercial' && Object.hasOwn(submittedOverrides, 'subPlans')) {
      throw new ApiHttpError(400, 'Use the dedicated subPlans input with subPlansExpectedRevision');
    }
    const existing = await instanceConfigRepo.findByDomain({ domain, tx: externalTx });
    const currentRevision = existing?.revision ?? 0;
    if (currentRevision !== expectedRevision) {
      throw new ApiHttpError(
        409,
        `Revision conflict for domain "${domain}": current revision is ${currentRevision}, expected ${expectedRevision}`
      );
    }

    /** 请求错误携带域前缀，供多域页面定位到对应表单字段；不回传校验输入值。 */
    const configInputError = (error: ZodError) =>
      new ApiRequestInputParseError(
        new ZodError(error.issues.map((issue) => ({ ...issue, path: [domain, ...issue.path] }))),
        { inputSource: 'body' }
      );

    // overrides 内容是 record<string, unknown>，外壳 Schema 不校验域内叶子。
    // 先在请求边界用域 override Schema 校验本次提交，非法值归为 400；
    // 合并后的业务校验同样返回字段错误，管理员可以在页面修复旧值。
    try {
      if (domain === 'site' && Object.hasOwn(submittedOverrides, 'publicUrl')) {
        const result = SitePublicUrlSchema.safeParse(submittedOverrides.publicUrl);
        if (!result.success) {
          throw new ZodError(
            result.error.issues.map((issue) => ({ ...issue, path: ['publicUrl', ...issue.path] }))
          );
        }
      }
      parseAdminDomainOverrides({ domain, overrides: submittedOverrides });
    } catch (error) {
      if (error instanceof ZodError) {
        throw configInputError(error);
      }
      throw error;
    }

    const existingOverridesRecord = isRecord(existing?.overrides) ? existing.overrides : undefined;

    // 已弃用开关只能延续既有 true 或关闭；默认/已关闭实例不能通过旧客户端或手工请求重新开启。
    if (
      domain === 'feature' &&
      submittedOverrides.showOpenaiAccount === true &&
      existingOverridesRecord?.showOpenaiAccount !== true
    ) {
      throw new ApiHttpError(
        400,
        'User-configured OpenAI accounts are deprecated and cannot be enabled'
      );
    }

    // 快速登录同样只兼容既有配置；显式空数组记录清空意图，旧客户端不能再次启用已退役入口。
    if (
      domain === 'auth' &&
      Array.isArray(submittedOverrides.fastLogin) &&
      submittedOverrides.fastLogin.length > 0 &&
      (!Array.isArray(existingOverridesRecord?.fastLogin) ||
        existingOverridesRecord.fastLogin.length === 0)
    ) {
      throw new ApiHttpError(
        400,
        'Fast login entries are deprecated and cannot be added to an empty configuration'
      );
    }

    // 外部提供商变量只兼容已有实例；空列表不能通过旧客户端重新配置。
    if (
      domain === 'providers' &&
      Array.isArray(submittedOverrides.externalProviderWorkflowVariables) &&
      submittedOverrides.externalProviderWorkflowVariables.length > 0 &&
      (!Array.isArray(existingOverridesRecord?.externalProviderWorkflowVariables) ||
        existingOverridesRecord.externalProviderWorkflowVariables.length === 0)
    ) {
      throw new ApiHttpError(
        400,
        'External provider workflow variables are deprecated and cannot be added to an empty configuration'
      );
    }

    const existingDecryptedOverrides = normalizeSubserviceLimits(
      domain,
      decryptDomainSecrets(domain, existingOverridesRecord ?? {})
    );
    // 合并前仅归一化库中可能残留的历史越界 retentionHours（如旧版 0 或 1440），
    // 避免同域局部保存被旧值阻断；显式提交非法值已在上方提交边界严格拒绝。
    if (domain === 'performance') {
      const existingTracking = existingDecryptedOverrides.tracking;
      if (
        typeof existingTracking === 'object' &&
        existingTracking !== null &&
        !Array.isArray(existingTracking) &&
        'retentionHours' in existingTracking &&
        typeof existingTracking.retentionHours === 'number' &&
        Number.isFinite(existingTracking.retentionHours)
      ) {
        existingDecryptedOverrides.tracking = {
          ...existingTracking,
          retentionHours: clampLlmTraceRetentionHours(existingTracking.retentionHours)
        };
      }
    }

    if (domain === 'providers') {
      try {
        assertDocumentParseCredentialGroups({
          existingOverrides: existingDecryptedOverrides as DeepPartial<
            SystemInstanceConfigDomainMap['providers']
          >,
          submittedOverrides: submittedOverrides as DeepPartial<
            SystemInstanceConfigDomainMap['providers']
          >
        });
      } catch (error) {
        if (error instanceof ZodError) throw configInputError(error);
        throw error;
      }
    }

    const mergedOverrides = mergeSubmittedOverrides({
      domain,
      existingOverrides: existingDecryptedOverrides,
      submittedOverrides
    });
    if (domain === 'commercial' && normalizedSubPlans !== undefined) {
      (mergedOverrides as DeepPartial<SystemInstanceConfigDomainMap['commercial']>).subPlans =
        normalizedSubPlans;
    }
    let parsedOverrides;
    let effectiveConfig;
    try {
      if (domain === 'subservice') {
        assertAgentSandboxProxyUrls(existingDecryptedOverrides, submittedOverrides);
      }
      parsedOverrides = parseDomainOverrides({ domain, overrides: mergedOverrides });
      effectiveConfig = resolveDomainEffectiveConfig({ domain, overrides: parsedOverrides });
    } catch (error) {
      if (error instanceof ZodError) throw configInputError(error);
      throw error;
    }

    // 下载策略依赖同域多个字段：必须校验合并后的完整配置，局部补丁既不能绕过校验，
    // 也不能因为省略库中已有的 endpoint 而被误拒绝。校验失败前不启动事务。
    if (domain === 'storage') {
      try {
        assertStorageDownloadConfig(effectiveConfig, submittedOverrides);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid storage download config';
        throw configInputError(
          new ZodError([
            {
              code: 'custom',
              path: [message.includes('R2') ? 'cdnEndpoint' : 'externalEndpoint'],
              message
            }
          ])
        );
      }
    }

    if (domain === 'commercial' && normalizedSubPlans !== undefined) {
      // 专用套餐输入是整表替换，不能按一般对象补丁合并，否则清空套餐会保留旧权益。
      (parsedOverrides as DeepPartial<SystemInstanceConfigDomainMap['commercial']>).subPlans =
        normalizedSubPlans;
      (effectiveConfig as SystemInstanceConfigDomainMap['commercial']).subPlans =
        normalizedSubPlans;
    }

    const defaultValues = getDomainDefaultConfig(domain);
    const cleanOverrides = pruneDefaultOverrides(parsedOverrides, defaultValues) ?? {};
    const storedOverrides = encryptDomainSecrets({
      domain,
      data: cleanOverrides,
      previousStored: existing?.overrides
    });
    validateSystemInstanceConfigOverrides({ domain, overrides: storedOverrides });

    return {
      domain,
      existing,
      expectedRevision,
      cleanOverrides,
      storedOverrides,
      effectiveConfig,
      syntheticCommercial: hasSyntheticCommercialItem && domain === 'commercial',
      explicitDefaultPaths: resolveExplicitDefaultPaths({
        previousPaths: readExplicitDefaultPaths(existing),
        parsedOverrides,
        cleanOverrides
      })
    };
  };
  // 外层事务需读到自身先前的写入；同一事务内顺序预读，避免事务内并行查询。
  const preparedItems: Awaited<ReturnType<typeof prepareItem>>[] = [];
  for (const item of resolvedItems) {
    preparedItems.push(await prepareItem(item));
  }

  // 2. 事务执行阶段：在同一个事务中执行所有文档的新建、带 revision 限制的更新以及套餐写入
  const write = async (writeTx: DbSession) => {
    // 事务回调可能由重试器重跑；每次重新收集，避免返回已回滚尝试的 revision 或时间。
    const results: GetDomainConfigResult<SystemInstanceConfigDomainKey>[] = [];

    for (const item of preparedItems) {
      let updatedDoc;
      if (!item.existing) {
        try {
          updatedDoc = await instanceConfigRepo.createDomainConfig({
            data: {
              domain: item.domain,
              revision: 1,
              overrides: item.storedOverrides,
              explicitDefaultPaths: item.explicitDefaultPaths,
              updatedBy: actor
            },
            tx: writeTx
          });
        } catch (error) {
          if (isDbUniqueConflictError(error)) {
            throw new ApiHttpError(409, 'Revision conflict: document was concurrently created');
          }
          throw error;
        }
      } else {
        updatedDoc = await instanceConfigRepo.updateDomainByRevisionCas({
          data: {
            domain: item.domain,
            expectedRevision: item.expectedRevision,
            overrides: item.storedOverrides,
            explicitDefaultPaths: item.explicitDefaultPaths,
            updatedBy: actor
          },
          tx: writeTx
        });

        if (!updatedDoc) {
          throw new ApiHttpError(
            409,
            `Revision conflict for domain "${item.domain}": concurrent modification detected`
          );
        }
      }
      // 自动补充的 commercial 更新只用于套餐写入加锁，不属于调用方请求的域，不回传。
      if (!item.syntheticCommercial) {
        results.push({
          domain: item.domain,
          revision: updatedDoc.revision,
          overrides: item.cleanOverrides,
          effectiveConfig: item.effectiveConfig,
          updatedAt: updatedDoc.updatedAt,
          updatedBy: updatedDoc.updatedBy
        });
      }
    }
    if (afterWrite) {
      await afterWrite({ results, tx: writeTx });
    }
    return results;
  };
  if (externalTx) return write(externalTx);
  return runInTransaction(write, {
    repos: [...new Set([SystemInstanceConfigRepoToken, ...(afterWriteRepos ?? [])])],
    writeDurability: 'majority'
  });
};

/**
 * 一次性获取全部 17 个 scope 并合成完整快照。
 * 供服务启动、Worker 进程同步以及全局运行时配置读取。
 * 读取不做配置业务约束校验并保留原值；数据库读取等操作错误仍抛出，保留上一成功快照。
 *
 * 只按「Schema 默认值 + 数据库 overrides」合成，不再拼接 ENV；旧 ENV 只在首次迁移时写入。
 */
export const getSystemInstanceConfigSnapshot = async ({
  readPreference: _readPreference = 'primary'
}: { readPreference?: 'primary' } = {}): Promise<{
  snapshot: SystemInstanceConfig;
  versionTag: string;
}> => {
  // 跨域保存使用事务；读取也使用短 snapshot 事务，避免游标跨批次拼出不同提交的配置。
  const docs = await runInTransaction(
    (tx) => injectRepo(SystemInstanceConfigRepoToken).findAllScopes({ tx }),
    { repos: [SystemInstanceConfigRepoToken], readConsistency: 'snapshot' }
  );

  const versionTag =
    docs
      // 同 revision 删除重建也是新配置；与轮询元数据一样纳入文档身份，避免前端缓存标识不变。
      .map((d) => `${d.domain}:${d._id}:${d.revision}`)
      .sort()
      .join(';') || '0';

  const domainOverridesMap: Record<string, unknown> = {};
  for (const doc of docs) {
    domainOverridesMap[doc.domain] = decryptDomainSecrets(doc.domain, doc.overrides);
  }

  const snapshot = resolveSystemInstanceConfig(domainOverridesMap, { strict: false });
  return { snapshot, versionTag };
};

/**
 * 重新加载并刷新系统实例配置内存快照。
 * 供服务启动、Admin API 保存后以及集群变更通知时调用。
 *
 * 兼容既有内部调用名称；加载、发布和排队统一交给管理器，版本与公开投影同步发布。
 */
export const reloadSystemInstanceConfig = async (): Promise<SystemInstanceConfig> => {
  const { systemInstanceConfig } = await import('./service');
  return systemInstanceConfig.refresh();
};

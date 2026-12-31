import type { ZodType } from 'zod';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import {
  DEFAULT_MODERATION_PLUGIN_SOURCE,
  ModerationEnableTargetChangedError,
  isSameModerationEnableTarget,
  normalizeModerationPluginSource,
  type SystemModerationPluginDomainDTO,
  type SystemModerationPluginEnableTargetDTO
} from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  disableSystemPlugin,
  restoreSystemPlugin,
  getRetainedModerationDetail
} from '../../../thirdProvider/fastgptPlugin/lifecycle';
import { decryptSecret, encryptSecret } from '../../../common/secret/aes256gcm';
import type { AdminModerationPluginItemType } from '@fastgpt/global/core/plugin/moderation/type';
import {
  DefaultSystemModerationPolicy,
  SystemModerationPolicyReadSchema,
  SystemModerationPolicyUpdateSchema,
  type SystemModerationPolicyReadType,
  type SystemModerationPolicyUpdateType
} from '@fastgpt/global/core/plugin/moderation/type';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { systemInstanceConfig } from '../../../common/system/systemInstanceConfig/service';
import { validateSystemInstanceConfigOverrides } from '../../../common/system/systemInstanceConfig/validation';
import { getLogger, LogCategories } from '../../../common/logger';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { toPlainRecord } from '@fastgpt/global/common/system/utils';
import type { ModerationCheckInputType } from '@fastgpt/global/sdk/fastgpt-plugin';
import {
  decryptModerationSecrets,
  encryptModerationSecrets,
  getModerationSecretKeys,
  hasConfiguredModerationSecrets,
  maskModerationSecrets,
  mergeModerationSecretsForUpdate
} from './utils';
import {
  checkModerationContent,
  getModerationPluginDetail,
  listModerationPlugins
} from '../../../thirdProvider/fastgptPlugin/moderation';
import {
  getPluginServerVersion,
  isInstalledPluginCompatible
} from '../../../thirdProvider/fastgptPlugin/version';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';

const getModerationRepo = () => injectRepo(SystemModerationPluginRepoToken);
const getInstanceConfigRepo = () => injectRepo(SystemInstanceConfigRepoToken);

const logger = getLogger(LogCategories.SYSTEM);

/**
 * 按 `${source}:${pluginId}` 归并 `listAll()` 返回的配置：
 * 优先保留当前实际启用且未软删除的记录，否则沿用 `listAll()` 的最新排序首条，
 * 确保列表展示、卸载预检与运行时/保存选主逻辑一致。
 */
const buildModerationConfigMap = (allConfigs: readonly SystemModerationPluginDomainDTO[]) => {
  const configMap = new Map<string, SystemModerationPluginDomainDTO>();
  for (const item of allConfigs) {
    const key = `${item.source}:${item.pluginId}`;
    const current = configMap.get(key);
    const isItemActive = item.enabled && !item.deleted;
    const isCurrentActive = Boolean(current && current.enabled && !current.deleted);
    if (current === undefined || (isItemActive && !isCurrentActive)) {
      configMap.set(key, item);
    }
  }
  return configMap;
};

/** 事务提交后刷新策略快照，失败交由版本轮询重试，不能误报已提交的变更。 */
const refreshModerationPolicySnapshot = async () => {
  await systemInstanceConfig.refresh().catch((error) => {
    logger.error('Failed to refresh moderation policy config; polling will retry', { error });
  });
};

/** 与成功提交的策略变更对应的前态，不包含操作者或外部插件元数据。 */
export type ModerationPolicyAuditSnapshot = {
  prevPolicy: SystemModerationPolicyReadType;
  prevEnabledPluginId?: string;
};

/** 配置保存事务实际覆盖的启用状态，不包含凭据。 */
export type ModerationConfigAuditSnapshot = {
  prevTargetEnabled: boolean;
  prevActivePluginId?: string;
};

/** 卸载事务实际覆盖的启用状态，不包含外部插件元数据。 */
export type ModerationUninstallAuditSnapshot = {
  wasEnabled: boolean;
};

/**
 * 把插件详情、本地配置合并成管理列表项。
 *
 * 密钥字段一律脱敏；非密钥字段（策略 ID、接入点等）原样返回，因为用户需要看到它们。
 */
const buildAdminItem = ({
  detail,
  config,
  lang,
  serverVersion
}: {
  detail: Awaited<ReturnType<typeof getModerationPluginDetail>>;
  config?: Partial<SystemModerationPluginDomainDTO> & { pluginId: string };
  lang?: `${LangEnum}`;
  serverVersion?: string;
}): AdminModerationPluginItemType => {
  const secretKeys = getModerationSecretKeys(detail.secretSchema);
  const compatible = isInstalledPluginCompatible({
    engines: detail.engines,
    serverVersion
  });

  return {
    pluginId: detail.pluginId,
    source: detail.source,
    version: detail.version,
    etag: detail.etag,
    isLatestVersion: detail.isLatestVersion,
    name: parseI18nString(detail.name, lang),
    description: detail.description ? parseI18nString(detail.description, lang) : undefined,
    icon: detail.icon,
    author: detail.author,
    provider: detail.meta.provider,
    docUrl: detail.meta.docUrl,
    readmeUrl: detail.readmeUrl,
    secretSchema: detail.secretSchema,
    secretsVal: maskModerationSecrets({ secretsVal: config?.secretsVal, secretKeys }),
    hasConfiguredSecrets: hasConfiguredModerationSecrets({
      secretsVal: config?.secretsVal,
      secretKeys
    }),
    enabled: config?.enabled ?? false,
    deleted: config?.deleted ?? false,
    available: compatible,
    ...(detail.engines !== undefined ? { engines: detail.engines } : {}),
    compatible
  };
};

/**
 * 获取审查插件管理列表。
 *
 * 以 plugin service 的列表为主（它决定了哪些插件真实可用），再合并本地配置。
 * 单个插件拉取详情失败时降级为 `available: false`，而不是让整个列表报错——
 * 一个坏插件不应该把管理页变成白屏。
 */
export const getAdminModerationPluginList = async ({
  lang,
  includeDeleted = false
}: {
  lang?: `${LangEnum}`;
  includeDeleted?: boolean;
} = {}): Promise<AdminModerationPluginItemType[]> => {
  const [plugins, allConfigs, serverVersion] = await Promise.all([
    listModerationPlugins({ lang, ...(includeDeleted ? { includeDisabled: true } : {}) }),
    getModerationRepo().listAll(),
    getPluginServerVersion()
  ]);

  // Records arrive newest first; prioritize active enabled aliases so list, edit, and runtime stay consistent.
  const configMap = buildModerationConfigMap(allConfigs);
  const getConfig = (plugin: { pluginId: string; source: string }) =>
    configMap.get(`${plugin.source}:${plugin.pluginId}`);
  const visiblePlugins = includeDeleted
    ? plugins
    : plugins.filter((plugin) => !getConfig(plugin)?.deleted);
  const items = await Promise.all(
    visiblePlugins.map(async (plugin) => {
      const config = getConfig(plugin);
      const deleted =
        config?.deleted ||
        ('installationStatus' in plugin && plugin.installationStatus === 'disabled');

      try {
        const detail = deleted
          ? await getRetainedModerationDetail(plugin.pluginId, plugin.source)
          : await getModerationPluginDetail({
              pluginId: plugin.pluginId,
              source: plugin.source,
              lang
            });
        return buildAdminItem({
          detail,
          config: { ...config, pluginId: plugin.pluginId, deleted: Boolean(deleted) },
          lang,
          serverVersion
        });
      } catch {
        const compatible = isInstalledPluginCompatible({
          engines: plugin.engines,
          serverVersion
        });
        // 插件在 registry 中存在但读不到详情（版本损坏 / 服务不可用）：保底展示基本信息
        return {
          pluginId: plugin.pluginId,
          source: plugin.source,
          version: plugin.version,
          etag: plugin.etag,
          name: parseI18nString(plugin.name, lang),
          description: plugin.description ? parseI18nString(plugin.description, lang) : undefined,
          icon: plugin.icon,
          author: plugin.author,
          readmeUrl: plugin.readmeUrl,
          provider: 'unknown',
          enabled: config?.enabled ?? false,
          deleted: Boolean(deleted),
          available: false,
          ...(plugin.engines !== undefined ? { engines: plugin.engines } : {}),
          compatible
        } satisfies AdminModerationPluginItemType;
      }
    })
  );

  // Retain a recovery entry after prune; restoration will explain that a new package is required.
  const prunedItems: AdminModerationPluginItemType[] = includeDeleted
    ? allConfigs
        .filter(
          (config) =>
            config.deleted &&
            !plugins.some(
              (plugin) =>
                plugin.pluginId === config.pluginId && plugin.source === (config.source ?? 'system')
            )
        )
        .map((config) => ({
          pluginId: config.pluginId,
          source: config.source ?? 'system',
          version: config.version,
          name: config.pluginId,
          provider: 'unknown',
          deleted: true,
          enabled: false,
          available: false
        }))
    : [];
  return [...items, ...prunedItems];
};

/**
 * 解析持久化策略中的单个动作字段：
 * 写路径显式传入合法动作时覆盖；省略时优先保留数据库原始持久化值（含滚动升级中的未知动作），
 * 仅数据库本身未配置该字段时回退到默认值。
 */
const resolvePersistedPolicyAction = <T extends string>({
  incoming,
  existingStrategy,
  field,
  fallback
}: {
  incoming: T | undefined;
  existingStrategy: Record<string, unknown>;
  field: 'suspectedRiskAction' | 'serviceExceptionAction';
  fallback: T;
}): unknown => {
  if (incoming !== undefined) return incoming;
  if (Object.hasOwn(existingStrategy, field) && existingStrategy[field] !== undefined) {
    return existingStrategy[field];
  }
  return fallback;
};

/**
 * 权威策略记录竞争点：完整策略保存时争用 moderationPolicy 记录，
 * domain 唯一索引与同事务内递增 revision 保证与插件启用/卸载的局部 patch 互斥重试；
 * 校验后写入策略字段并保留未编辑的持久化原始动作与未知扩展键。
 */
const syncPolicyContentionRecord = async ({
  tx,
  rawOverrides,
  policy
}: {
  tx?: DbSession;
  rawOverrides: Record<string, unknown>;
  policy: SystemModerationPolicyUpdateType;
}): Promise<Record<string, unknown>> => {
  const existingHooks = toPlainRecord(rawOverrides.hooks);
  const existingStrategy = toPlainRecord(rawOverrides.strategy);
  // BSON 会将对象自有的 undefined 属性序列化为 null，进而导致读取时 z.string().optional() 校验失败；无生效插件时直接省略该键。
  const { activePluginId: _prevActivePluginId, ...restExisting } = rawOverrides;
  const resolvedValue: Record<string, unknown> = {
    ...restExisting,
    enabled: policy.enabled,
    hooks: { ...existingHooks, ...policy.hooks },
    strategy: {
      ...existingStrategy,
      streamInterval: policy.strategy.streamInterval,
      suspectedRiskAction: resolvePersistedPolicyAction({
        incoming: policy.strategy.suspectedRiskAction,
        existingStrategy,
        field: 'suspectedRiskAction',
        fallback: DefaultSystemModerationPolicy.strategy.suspectedRiskAction
      }),
      serviceExceptionAction: resolvePersistedPolicyAction({
        incoming: policy.strategy.serviceExceptionAction,
        existingStrategy,
        field: 'serviceExceptionAction',
        fallback: DefaultSystemModerationPolicy.strategy.serviceExceptionAction
      })
    },
    ...(policy.activePluginId ? { activePluginId: policy.activePluginId } : {})
  };

  validateSystemInstanceConfigOverrides({
    domain: 'moderationPolicy',
    overrides: resolvedValue
  });

  await getInstanceConfigRepo().upsertDomainOverrides({
    data: {
      domain: 'moderationPolicy',
      mode: 'replace',
      overrides: resolvedValue
    },
    tx
  });

  return resolvedValue;
};

/**
 * 保存审查插件配置。
 *
 * 启用是全局互斥的：传 `enabled: true` 会先把其他插件置为停用。
 * 未显式传入 `enabled` 时，若当前尚无任何启用插件且全局策略未指定生效插件，
 * 则默认自动启用首个完成配置的插件。
 * Saving synchronously probes the resolved configuration before any writes or enablement.
 * A block/suspected verdict is a healthy response; provider errors and runtime failures reject the save.
 * 返回脱敏配置、同一事务内的审计前态与是否触发了首次配置自动启用；只有提交成功后调用方才可记录审计。
 */
export const saveModerationConfig = async ({
  pluginId,
  source,
  version,
  secretsVal,
  enabled,
  lang
}: {
  pluginId: string;
  source?: string;
  version?: string;
  secretsVal?: Record<string, unknown> | null;
  enabled?: boolean;
  lang?: `${LangEnum}`;
}): Promise<{
  item: AdminModerationPluginItemType;
  auditSnapshot: ModerationConfigAuditSnapshot;
  autoEnabled: boolean;
}> => {
  // 1. 读取插件详情：拿 secretSchema 判断哪些字段要加密，同时验证插件真实存在
  // 仅切换启停状态（未显式传 version 且未修改 secretsVal）时沿用已保存的运行版本，避免隐式升级插件版本
  const moderationRepo = getModerationRepo();
  const preloadedConfig =
    version === undefined && secretsVal === undefined
      ? await moderationRepo.findByPluginAndSource({ pluginId, source })
      : undefined;
  const [detail, serverVersion] = await Promise.all([
    getModerationPluginDetail({
      pluginId,
      source,
      version: version ?? preloadedConfig?.version,
      lang
    }),
    getPluginServerVersion()
  ]);

  if (detail.type !== 'moderation') {
    return Promise.reject(`Plugin ${pluginId} is not a moderation plugin`);
  }

  if (
    enabled !== false &&
    !isInstalledPluginCompatible({ engines: detail.engines, serverVersion })
  ) {
    return Promise.reject(PluginErrEnum.incompatibleVersion);
  }

  const secretKeys = getModerationSecretKeys(detail.secretSchema);
  const existing =
    preloadedConfig && preloadedConfig.source === normalizeModerationPluginSource(detail.source)
      ? preloadedConfig
      : await moderationRepo.findByPluginAndSource({ pluginId, source: detail.source });

  // 2. 合并并加密配置值：掩码不回写，空值删除，真实值加密
  const merged = mergeModerationSecretsForUpdate({
    incoming: secretsVal,
    existing: existing?.secretsVal,
    secretKeys
  });
  const encrypted = encryptModerationSecrets({
    secretsVal: merged,
    secretKeys,
    encrypt: encryptSecret
  });

  // Probe outside the transaction: use merged credentials, never masked values or ciphertext.
  const result = await checkModerationContent({
    pluginId: detail.pluginId,
    source: detail.source,
    version: detail.version,
    secrets: decryptModerationSecrets({
      secretsVal: encrypted,
      secretKeys,
      decrypt: decryptSecret
    }),
    input: { content: 'Hello, this is a content moderation configuration check.' },
    systemVar: {
      app: { id: 'moderation-config-check', name: 'Moderation Configuration Check' },
      chat: { chatId: `moderation-config-check-${Date.now()}` },
      invokeToken: '',
      time: new Date().toISOString()
    }
  });
  if (result.verdict === 'error') {
    throw new Error(result.errorMessage || '内容审核插件配置检测失败');
  }

  const data = {
    version: detail.version,
    ...(encrypted !== undefined ? { secretsVal: encrypted } : {})
  };

  // 3. 写入。启用时在同一事务内停用其他插件，避免出现两个同时启用的窗口
  const { saved, auditSnapshot, autoEnabled } = await runInTransaction(
    async (tx) => {
      // 前态必须与写入共享事务；写冲突重试时重新读取，不能复用事务外的旧快照。
      const prevTarget = await moderationRepo.findByPluginAndSource({
        pluginId,
        source: detail.source,
        tx
      });
      const prevActive = await moderationRepo.findEnabled({ tx });
      const policyState = await readModerationPolicyState(tx);
      // 未显式指定启停状态时，若系统尚无任何启用或生效中的审核插件，则默认自动启用首个配置完成的插件。
      const shouldAutoEnable =
        enabled === undefined && !prevActive && !policyState.policy.activePluginId;
      const resolvedEnabled = enabled ?? (shouldAutoEnable ? true : undefined);
      const auditSnapshot: ModerationConfigAuditSnapshot = {
        prevTargetEnabled: Boolean(prevTarget?.enabled),
        prevActivePluginId: prevActive?.pluginId
      };

      if (resolvedEnabled === true) {
        // 争用权威 moderationPolicy 记录并局部更新 activePluginId；同事务递增 revision 避免并发双启用，不触碰其他策略字段。
        await getInstanceConfigRepo().upsertDomainOverrides({
          data: {
            domain: 'moderationPolicy',
            mode: 'patch',
            patchEntries: { activePluginId: pluginId }
          },
          tx
        });
      }

      const record = await moderationRepo.upsertConfig({
        data: {
          pluginId,
          source: detail.source,
          ...data,
          ...(resolvedEnabled !== undefined ? { enabled: resolvedEnabled } : {})
        },
        tx
      });

      if (resolvedEnabled === true) {
        await moderationRepo.disableOthers({ exceptId: record._id, tx });
      }

      return { saved: record, auditSnapshot, autoEnabled: shouldAutoEnable };
    },
    { repos: [SystemModerationPluginRepoToken, SystemInstanceConfigRepoToken] }
  );

  if (enabled === true || autoEnabled) await refreshModerationPolicySnapshot();

  return {
    item: buildAdminItem({ detail, config: saved, lang, serverVersion }),
    auditSnapshot,
    autoEnabled
  };
};

/**
 * 软卸载内容审核插件并保留已存配置以便重装恢复。
 *
 * - 当还存在其他已安装的审核插件时，禁止直接卸载当前启用中的插件（需先切换生效插件或停用审核）。
 * - 当卸载的是系统中最后一个已安装的内容审核插件时，允许直接卸载，并在同一事务内自动关闭全局内容审核总开关。
 * - 返回提交事务实际覆盖的启用前态，审计日志由调用方在事务提交后记录。
 */
export const deleteModerationPlugin = async ({
  pluginId,
  source
}: {
  pluginId: string;
  source?: string;
}): Promise<{
  auditSnapshot: ModerationUninstallAuditSnapshot;
}> => {
  if (source && source !== 'system')
    throw new Error('Only system moderation plugins can be uninstalled here');

  const moderationRepo = getModerationRepo();
  // 1. 读取远端插件清单与本地配置，仍存在其他可用审核插件时拒绝直接卸载启用中的插件。
  const [existing, remotePlugins, allConfigs] = await Promise.all([
    moderationRepo.findByPluginAndSource({ pluginId, source }),
    listModerationPlugins(),
    moderationRepo.listAll()
  ]);

  const configMap = buildModerationConfigMap(allConfigs);
  const targetKey = `${normalizeModerationPluginSource(source)}:${pluginId}`;
  const remainingInstalledPlugins = remotePlugins.filter((plugin) => {
    const key = `${plugin.source ?? 'system'}:${plugin.pluginId}`;
    if (key === targetKey) return false;
    if ('installationStatus' in plugin && plugin.installationStatus === 'disabled') {
      return false;
    }
    return !configMap.get(key)?.deleted;
  });
  const isLastModerationPlugin = remainingInstalledPlugins.length === 0;

  if (existing?.enabled && !isLastModerationPlugin) {
    return Promise.reject('Disable the moderation plugin before deleting it');
  }

  // 2. 先在插件服务端软停用系统插件，避免外部 RPC 进入数据库事务。
  await disableSystemPlugin(pluginId);

  // 3. 在同一事务内读取实际停用前态、软删除本地配置，并在停用最后插件（或并发刚被启用的目标插件）时关闭全局策略。
  const { auditSnapshot, policyChanged } = await runInTransaction(
    async (tx) => {
      const prevTarget = await moderationRepo.findByPluginAndSource({ pluginId, source, tx });
      const policyState =
        isLastModerationPlugin || prevTarget?.enabled
          ? await readModerationPolicyState(tx)
          : undefined;
      const wasEnabled =
        Boolean(prevTarget?.enabled) ||
        Boolean(
          policyState &&
          (policyState.enabledPluginId === pluginId ||
            (policyState.policy.enabled && policyState.policy.activePluginId === pluginId))
        );

      await moderationRepo.softDelete({
        data: { pluginId, source },
        tx
      });

      const policyChanged = Boolean(
        policyState &&
        (isLastModerationPlugin ||
          policyState.enabledPluginId === pluginId ||
          policyState.policy.activePluginId === pluginId)
      );
      if (policyChanged) {
        // 争用权威 moderationPolicy 记录并局部关闭总开关、清除生效插件；不触碰未修改的策略与历史字段。
        await getInstanceConfigRepo().upsertDomainOverrides({
          data: {
            domain: 'moderationPolicy',
            mode: 'patch',
            patchEntries: { enabled: false },
            unsetOverrideKeys: ['activePluginId']
          },
          tx
        });
        if (isLastModerationPlugin) {
          await moderationRepo.disableAll({ tx });
        }
      }

      return { auditSnapshot: { wasEnabled }, policyChanged };
    },
    { repos: [SystemModerationPluginRepoToken, SystemInstanceConfigRepoToken] }
  );

  if (policyChanged) await refreshModerationPolicySnapshot();

  return { auditSnapshot };
};

/** Validate the installed package before restoring its local state; keep it disabled. */
export const restoreModerationPlugin = async ({
  pluginId,
  source = 'system',
  tx
}: {
  pluginId: string;
  source?: string;
  tx?: DbSession;
}) => {
  if (source !== 'system') throw new Error('Only system moderation plugins can be restored here');
  const detail = await getRetainedModerationDetail(pluginId, source);
  if (detail.type !== 'moderation') throw new Error('Not a moderation plugin');
  await restoreSystemPlugin(pluginId);
  await getModerationRepo().restoreDeleted({
    data: { pluginIds: [pluginId], source },
    tx
  });
};

/**
 * 取当前启用的审查插件及其解密后的配置。
 *
 * 供调用锚点（P2）使用，P1 阶段只被测试调用接口复用。
 * 无启用插件时返回 undefined；插件读不到详情时直接报错（不静默降级），
 * 因为审查属于安全能力，静默失败会变成「以为在审，其实没审」。
 */
export const getEnabledModerationRuntime = async ({
  lang
}: {
  lang?: `${LangEnum}`;
} = {}) => {
  const config = await getModerationRepo().findEnabled();
  if (!config) return undefined;

  const detail = await getModerationPluginDetail({
    pluginId: config.pluginId,
    source: config.source ?? 'system',
    version: config.version,
    lang
  });

  const secretKeys = getModerationSecretKeys(detail.secretSchema);
  const secrets = decryptModerationSecrets({
    secretsVal: config.secretsVal,
    secretKeys,
    decrypt: decryptSecret
  });

  return {
    pluginId: config.pluginId,
    source: config.source ?? 'system',
    version: detail.version,
    secrets
  };
};

/**
 * 测试调用：用已保存配置或临时传入的配置执行一次同步审查。
 *
 * 区分两类失败：
 * - 框架级失败（插件不存在、进程崩溃）——抛错，让接口返回可读错误
 * - provider 无法判定——正常返回 `verdict: 'error'` 的结果，由调用方展示
 */
export const checkModerationForTest = async ({
  pluginId,
  version,
  secrets,
  input,
  lang
}: {
  pluginId: string;
  version?: string;
  secrets?: Record<string, unknown>;
  input: ModerationCheckInputType;
  lang?: `${LangEnum}`;
}) => {
  const existing = await getModerationRepo().findByPluginAndSource({ pluginId });
  const detail = await getModerationPluginDetail({ pluginId, version, lang });
  const secretKeys = getModerationSecretKeys(detail.secretSchema);

  const decryptedExisting = existing?.secretsVal
    ? decryptModerationSecrets({
        secretsVal: existing.secretsVal,
        secretKeys,
        decrypt: decryptSecret
      })
    : undefined;

  // 临时 secrets 优先（与解密后的已有配置合并，保留未编辑掩码代表的明文凭据）；未传则直接使用解密配置
  const resolvedSecrets = secrets
    ? mergeModerationSecretsForUpdate({
        incoming: secrets,
        existing: decryptedExisting,
        secretKeys
      })
    : decryptedExisting;

  return checkModerationContent({
    pluginId,
    version: detail.version,
    source: detail.source,
    secrets: resolvedSecrets,
    /**
     * 管理后台的测试调用不属于任何真实会话，因此不携带业务上下文。
     * provider 侧用它做 scene / sessionId 等去重与场景标识，测试场景留空即可。
     */
    systemVar: {
      app: { id: 'moderation-test', name: 'Moderation Test' },
      chat: { chatId: `moderation-test-${Date.now()}` },
      invokeToken: '',
      time: new Date().toISOString()
    },
    input
  });
};

const parsePolicyField = <T>(schema: ZodType<T>, value: unknown, fallback: T): T => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
};

/**
 * 按字段归一化读取全局内容审核策略：
 * - 单个非枚举字段失效时仅回退该字段，避免解析错误关闭原本开启的审核或丢弃有效 hooks；
 * - 显式存在的未知动作保持为 `'unknown'`，避免伪装为具体选项并在保存其他字段时覆盖数据库原值。
 */
const parseModerationPolicyForRead = (raw: unknown): SystemModerationPolicyReadType => {
  const rawConfig = toPlainRecord(raw);
  const rawHooks = toPlainRecord(rawConfig.hooks);
  const rawStrategy = toPlainRecord(rawConfig.strategy);

  const policyShape = SystemModerationPolicyReadSchema.shape;
  const hooksShape = policyShape.hooks.shape;
  const strategyShape = policyShape.strategy.shape;

  return {
    enabled: parsePolicyField(
      policyShape.enabled,
      rawConfig.enabled,
      DefaultSystemModerationPolicy.enabled
    ),
    activePluginId: parsePolicyField(
      policyShape.activePluginId,
      rawConfig.activePluginId,
      DefaultSystemModerationPolicy.activePluginId
    ),
    hooks: {
      userInput: parsePolicyField(
        hooksShape.userInput,
        rawHooks.userInput,
        DefaultSystemModerationPolicy.hooks.userInput
      ),
      modelInput: parsePolicyField(
        hooksShape.modelInput,
        rawHooks.modelInput,
        DefaultSystemModerationPolicy.hooks.modelInput
      ),
      finalOutput: parsePolicyField(
        hooksShape.finalOutput,
        rawHooks.finalOutput,
        DefaultSystemModerationPolicy.hooks.finalOutput
      )
    },
    strategy: {
      streamInterval: parsePolicyField(
        strategyShape.streamInterval,
        rawStrategy.streamInterval,
        DefaultSystemModerationPolicy.strategy.streamInterval
      ),
      suspectedRiskAction: parsePolicyField(
        strategyShape.suspectedRiskAction,
        rawStrategy.suspectedRiskAction,
        UNKNOWN_ENUM_VALUE
      ),
      serviceExceptionAction: parsePolicyField(
        strategyShape.serviceExceptionAction,
        rawStrategy.serviceExceptionAction,
        UNKNOWN_ENUM_VALUE
      )
    }
  };
};

/**
 * 在事务中读取全局策略、原始持久化 overrides 及实际启用插件，作为更新的审计前态与未编辑字段保留依据。
 *
 * 从实例配置读取，按字段容错归一化，未知动作保持为 `'unknown'`；
 * 优先使用数据库中实际启用的审查插件作为 activePluginId。
 */
const readModerationPolicyState = async (tx?: DbSession) => {
  // 同一事务内顺序查询，确保前态与后续写入处于同一事务快照。
  const configRecord = await getInstanceConfigRepo().findByDomain({
    domain: 'moderationPolicy',
    tx
  });
  const enabledPlugin = await getModerationRepo().findEnabled({ tx });

  const rawOverrides = toPlainRecord(configRecord?.overrides);
  const basePolicy = parseModerationPolicyForRead(rawOverrides);

  // 优先以实际已启用的插件作为生效插件；若无启用插件则沿用保存的 activePluginId
  const activePluginId = enabledPlugin?.pluginId ?? basePolicy.activePluginId;

  return {
    policy: { ...basePolicy, activePluginId },
    rawOverrides,
    enabledPluginId: enabledPlugin?.pluginId
  };
};

/** 获取全局内容审核策略，以实际启用的插件校正生效插件；按字段容错并保留未知动作哨兵值。 */
export const getModerationPolicy = async (): Promise<SystemModerationPolicyReadType> => {
  const policy = parseModerationPolicyForRead(getSystemInstanceConfig().moderationPolicy);
  const enabledPlugin = await getModerationRepo().findEnabled();
  return { ...policy, activePluginId: enabledPlugin?.pluginId ?? policy.activePluginId };
};

const MAX_MODERATION_ENABLE_PRECHECK_ATTEMPTS = 3;

const toExpectedEnableTarget = (target: SystemModerationPluginEnableTargetDTO | null) =>
  target === null
    ? null
    : {
        _id: target._id,
        source: target.source,
        ...(target.version !== undefined ? { version: target.version } : {})
      };

/**
 * 更新全局内容审核策略配置。
 *
 * 保存策略（生效环节、处理策略等）到实例配置，省略的动作字段在事务内保留持久化原值；
 * 并同步更新 system_moderation_plugins 的启用状态（保持全局互斥）。
 * 返回归一化策略和提交事务实际覆盖的前态，审计写入由调用方在提交成功后执行。
 */
export const updateModerationPolicy = async (
  input: SystemModerationPolicyUpdateType
): Promise<{
  policy: SystemModerationPolicyReadType;
  auditSnapshot: ModerationPolicyAuditSnapshot;
}> => {
  const validated = SystemModerationPolicyUpdateSchema.parse(input);

  // Reject incomplete enabled policies before changing plugin state or persisting configuration.
  if (validated.enabled && !validated.activePluginId) {
    throw new Error('请选择一个审核插件后再保存');
  }

  const moderationRepo = getModerationRepo();
  const activePluginId = validated.enabled ? validated.activePluginId : undefined;
  const serverVersion = activePluginId ? await getPluginServerVersion() : undefined;

  const commitPolicy = async (precheckTarget?: SystemModerationPluginEnableTargetDTO | null) =>
    runInTransaction(
      async (tx) => {
        // 启用路径且已探测到服务版本时，在事务内按仓储同一窄查询复核目标身份与固定版本，变化则先于任何写入中止重检。
        if (activePluginId && serverVersion) {
          if (!moderationRepo.findEnableTargetByPluginId) {
            throw new DbConfigurationError(
              'SystemModerationPluginRepository.findEnableTargetByPluginId is not implemented for the active database dialect'
            );
          }
          if (!moderationRepo.enableSingleIfMatchTarget) {
            throw new DbConfigurationError(
              'SystemModerationPluginRepository.enableSingleIfMatchTarget is not implemented for the active database dialect'
            );
          }
          const txTarget = await moderationRepo.findEnableTargetByPluginId({
            pluginId: activePluginId,
            tx
          });
          if (!isSameModerationEnableTarget(txTarget, precheckTarget ?? null)) {
            throw new ModerationEnableTargetChangedError();
          }
        }

        // 1. 在更新事务内读取前态与原始 overrides，冲突重试时重新生成，避免并发切换或丢失未编辑的未知动作。
        const {
          policy: prevPolicy,
          rawOverrides,
          enabledPluginId
        } = await readModerationPolicyState(tx);
        const auditSnapshot: ModerationPolicyAuditSnapshot = {
          prevPolicy,
          prevEnabledPluginId:
            enabledPluginId ?? (prevPolicy.enabled ? prevPolicy.activePluginId : undefined)
        };

        // 2. 争用权威记录并同步插件启用状态，写入时绑定已校验目标的身份、来源与固定版本。
        const persistedOverrides = await syncPolicyContentionRecord({
          tx,
          rawOverrides,
          policy: validated
        });

        if (activePluginId) {
          if (serverVersion) {
            if (!moderationRepo.enableSingleIfMatchTarget) {
              throw new DbConfigurationError(
                'SystemModerationPluginRepository.enableSingleIfMatchTarget is not implemented for the active database dialect'
              );
            }
            await moderationRepo.enableSingleIfMatchTarget({
              data: {
                pluginId: activePluginId,
                expectedTarget: toExpectedEnableTarget(precheckTarget ?? null)
              },
              tx
            });
          } else {
            await moderationRepo.enableSingle({
              data: {
                pluginId: activePluginId
              },
              tx
            });
          }
        } else if (!validated.enabled) {
          await moderationRepo.disableAll({ tx });
        }

        return { policy: parseModerationPolicyForRead(persistedOverrides), auditSnapshot };
      },
      { repos: [SystemModerationPluginRepoToken, SystemInstanceConfigRepoToken] }
    );

  let result:
    | {
        policy: SystemModerationPolicyReadType;
        auditSnapshot: ModerationPolicyAuditSnapshot;
      }
    | undefined;

  if (activePluginId && serverVersion) {
    if (!moderationRepo.findEnableTargetByPluginId) {
      throw new DbConfigurationError(
        'SystemModerationPluginRepository.findEnableTargetByPluginId is not implemented for the active database dialect'
      );
    }
    if (!moderationRepo.enableSingleIfMatchTarget) {
      throw new DbConfigurationError(
        'SystemModerationPluginRepository.enableSingleIfMatchTarget is not implemented for the active database dialect'
      );
    }

    for (let attempt = 0; attempt < MAX_MODERATION_ENABLE_PRECHECK_ATTEMPTS; attempt++) {
      // 事务外经仓储窄查询定位待启用目标，校验其真实来源与固定版本的兼容性。
      const precheckTarget = await moderationRepo.findEnableTargetByPluginId({
        pluginId: activePluginId
      });
      const detail = await getModerationPluginDetail({
        pluginId: activePluginId,
        source: precheckTarget?.source ?? DEFAULT_MODERATION_PLUGIN_SOURCE,
        version: precheckTarget?.version
      });
      if (!isInstalledPluginCompatible({ engines: detail.engines, serverVersion })) {
        return Promise.reject(PluginErrEnum.incompatibleVersion);
      }

      try {
        result = await commitPolicy(precheckTarget);
        break;
      } catch (error) {
        if (
          error instanceof ModerationEnableTargetChangedError &&
          attempt + 1 < MAX_MODERATION_ENABLE_PRECHECK_ATTEMPTS
        ) {
          continue;
        }
        throw error;
      }
    }
  } else {
    result = await commitPolicy();
  }

  if (!result) {
    throw new ModerationEnableTargetChangedError();
  }

  await refreshModerationPolicySnapshot();
  return result;
};

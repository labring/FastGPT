import { injectRepo, type RepoToken } from '@fastgpt/dal/db/container';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import type {
  AppTemplateRepository,
  AppTemplateUnsettableField
} from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import { AppTemplateTypeRepoToken } from '@fastgpt/dal/db/repos/appTemplateType/repo';
import type { AppTemplateTypeRepository } from '@fastgpt/dal/db/repos/appTemplateType/repo.type';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isProduction } from '@fastgpt/global/common/system/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  AppTemplateUserGuideOptionalReadSchema,
  AppTypeReadSchema,
  type AppTemplateSchemaType,
  type AppTemplateStorageSchemaType
} from '@fastgpt/global/core/app/type';
import { UserTagsReadSchema } from '@fastgpt/global/support/user/type';
import { SystemCacheKeyEnum } from '../../../common/cache/type';
import { VersionedDataCache } from '../../../common/cache/versionedDataCache';
import { getLogger, LogCategories } from '../../../common/logger';
import { getS3AvatarSource } from '../../../common/s3/sources/avatar';
import { pluginClient } from '../../../thirdProvider/fastgptPlugin';
import { migrateAppTemplateWorkflowToCurrent } from './utils';

type PluginSystemTemplateDbConfig = Pick<AppTemplateSchemaType, 'templateId'> &
  Partial<
    Pick<
      AppTemplateSchemaType,
      | 'isActive'
      | 'isPromoted'
      | 'promoteTags'
      | 'hideTags'
      | 'recommendText'
      | 'experienceUrl'
      | 'isQuickTemplate'
      | 'order'
    >
  >;

const getFileTemplates = async (): Promise<AppTemplateSchemaType[]> => {
  return (await pluginClient.listWorkflows()).map((template) => {
    const raw = template as Record<string, unknown>;
    const normalizedUserGuide = AppTemplateUserGuideOptionalReadSchema.parse(raw.userGuide);
    const normalizedPromoteTags = UserTagsReadSchema.parse(raw.promoteTags);
    const normalizedHideTags = UserTagsReadSchema.parse(raw.hideTags);
    const { userGuide: _userGuide, promoteTags: _promoteTags, hideTags: _hideTags, ...rest } = raw;

    return {
      ...rest,
      type: AppTypeReadSchema.parse(template.type),
      avatar: template.avatar ?? '',
      intro: template.intro ?? '',
      ...(normalizedUserGuide !== undefined ? { userGuide: normalizedUserGuide } : {}),
      ...(normalizedPromoteTags !== undefined ? { promoteTags: normalizedPromoteTags } : {}),
      ...(normalizedHideTags !== undefined ? { hideTags: normalizedHideTags } : {})
    };
  }) as AppTemplateSchemaType[];
};

/**
 * 归一化模版头像地址。plugin 返回的地址浏览器可直接访问，原样透传；
 * 只兜底空值与不带前导斜杠的相对图标 key。
 */
const formatTemplateAvatar = (avatar?: string | null) => {
  if (!avatar) {
    return '';
  }

  if (avatar.startsWith('http://') || avatar.startsWith('https://') || avatar.startsWith('/')) {
    return avatar;
  }

  return `/${avatar}`;
};

/**
 * 社区模板由 fastgpt-plugin 维护内容，Mongo 只保存平台运营态配置。
 */
export const pickPluginSystemTemplateDbConfig = (config: PluginSystemTemplateDbConfig) => ({
  ...Object.fromEntries(
    Object.entries({
      isActive: config.isActive,
      isPromoted: config.isPromoted,
      promoteTags: config.promoteTags,
      hideTags: config.hideTags,
      recommendText: config.recommendText,
      experienceUrl: config.experienceUrl,
      isQuickTemplate: config.isQuickTemplate,
      order: config.order
    }).filter(([, value]) => value !== undefined)
  )
});

const PLUGIN_SYSTEM_TEMPLATE_DB_UNSET_FIELDS: readonly AppTemplateUnsettableField[] = [
  'name',
  'intro',
  'avatar',
  'author',
  'tags',
  'type',
  'userGuide',
  'workflow'
];

export const isCommercialTemaplte = (templateId: string) => {
  return templateId.startsWith(`${AppToolSourceEnum.commercial}-`);
};

/**
 * 判断模板是否来自 fastgpt-plugin 的系统模板列表。
 * 系统模板的 workflow 和 userGuide 由 plugin 服务维护，本地数据库只保存展示和上下线等覆盖配置。
 */
export const isPluginSystemTemplate = (templateId: string) => {
  return templateId.startsWith(`${AppToolSourceEnum.community}-`);
};

type TemplateContent = Omit<
  AppTemplateStorageSchemaType,
  'templateId' | 'isQuickTemplate' | 'order' | 'workflow'
> & {
  // 简易应用保存表单，工作流应用保存节点图；迁移与返回时再按类型归一化。
  workflow: AppTemplateStorageSchemaType['workflow'] | AppFormEditFormType;
};
const logger = getLogger(LogCategories.MODULE.APP.TEMPLATE);

/** 事务内重读发现托管 S3 头像而预声明遗漏 `S3TtlRepoToken` 时触发回滚并升级重跑。 */
class S3TtlRequiredError extends Error {
  constructor() {
    super('S3TtlRepoToken is required for managed template avatar mutation');
    this.name = 'S3TtlRequiredError';
  }
}

const hasManagedAvatar = (avatar?: string | null) =>
  getS3AvatarSource().extractManagedKey(avatar) !== null;

export type AppTemplateDataDeps = {
  appTemplateRepo?: AppTemplateRepository;
  appTemplateTypeRepo?: AppTemplateTypeRepository;
  runTx?: (
    fn: (tx: DbSession) => Promise<void>,
    repos: readonly RepoToken<object>[]
  ) => Promise<void>;
};

/**
 * 应用模板统一读写入口。Mongo 内容和 Plugin 模板按运营字段合并，缓存按共享版本刷新。
 * 多步写入必须运行在活跃托管事务中（自建 `runInTransaction` 或外层传入 `tx`），
 * 禁止非事务普通会话写入导致部分落库；缓存刷新统一通过 `tx.afterCommit(...)` 在提交后触发。
 */
export class AppTemplateData extends VersionedDataCache<AppTemplateSchemaType[]> {
  private readonly appTemplateRepo: AppTemplateRepository;
  private readonly appTemplateTypeRepo: AppTemplateTypeRepository;
  private readonly runTx: (
    fn: (tx: DbSession) => Promise<void>,
    repos: readonly RepoToken<object>[]
  ) => Promise<void>;

  constructor(deps: AppTemplateDataDeps = {}) {
    super({
      key: SystemCacheKeyEnum.appTemplates,
      maxAgeMs: isProduction ? 30 * 60 * 1000 : 0
    });
    this.appTemplateRepo = deps.appTemplateRepo ?? injectRepo(AppTemplateRepoToken);
    this.appTemplateTypeRepo = deps.appTemplateTypeRepo ?? injectRepo(AppTemplateTypeRepoToken);
    this.runTx = deps.runTx ?? ((fn, repos) => runInTransaction(fn, { repos }));
  }

  protected load() {
    return this.loadAppTemplates();
  }

  private async loadAppTemplates(): Promise<AppTemplateSchemaType[]> {
    const originCommunityTemplates = await getFileTemplates();
    const communityTemplates = originCommunityTemplates.map((template) => {
      return {
        ...template,
        avatar: formatTemplateAvatar(template.avatar),
        templateId: `${AppToolSourceEnum.community}-${template.templateId.split('.')[0]}`
      };
    });

    const dbTemplates = await this.appTemplateRepo.listAll();

    // Merge db data to community templates
    const communityTemplateConfig = communityTemplates.map((template) => {
      const config = dbTemplates.find((t) => t.templateId === template.templateId);

      if (config) {
        return {
          ...config,
          ...template,
          ...pickPluginSystemTemplateDbConfig(config)
        };
      }

      return template;
    });

    const commercialTemplates: AppTemplateSchemaType[] = dbTemplates
      .filter((t) => isCommercialTemaplte(t.templateId))
      .map((t) => {
        const { userGuide: rawUserGuide, ...rest } = t;
        const normalizedUserGuide = AppTemplateUserGuideOptionalReadSchema.parse(rawUserGuide);

        return {
          ...rest,
          name: t.name ?? '',
          intro: t.intro ?? '',
          avatar: t.avatar ?? '',
          tags: t.tags ?? [],
          type: AppTypeReadSchema.parse(t.type),
          ...(normalizedUserGuide !== undefined ? { userGuide: normalizedUserGuide } : {}),
          workflow: t.workflow ?? { nodes: [], edges: [] }
        };
      });

    return [...communityTemplateConfig, ...commercialTemplates]
      .map((template) => ({
        ...template,
        avatar: template.avatar ?? '',
        intro: template.intro ?? ''
      }))
      .map(migrateAppTemplateWorkflowToCurrent)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  /** 所有缓存刷新统一挂载到 `afterCommit`，保证仅在事务成功提交后发布新版本。 */
  private async mutate(
    operation: (activeTx: DbSession) => Promise<void>,
    tx: DbSession | undefined,
    repos: readonly RepoToken<object>[]
  ) {
    const scheduleRefresh = async () => {
      try {
        await this.refreshVersion();
      } catch (error) {
        // 数据已提交，不能向用户报告保存失败。下次读取重试通知，其他实例还有 TTL 兜底。
        logger.warn('App templates saved but cache invalidation failed', { error });
      }
    };

    if (tx !== undefined) {
      await operation(tx);
      tx.afterCommit(scheduleRefresh);
      return;
    }

    await this.runTx(async (activeTx) => {
      await operation(activeTx);
      activeTx.afterCommit(scheduleRefresh);
    }, repos);
  }

  /**
   * 按事务外预读结果动态裁剪 `{ repos }`；若并发写入导致事务内读取到托管 S3 头像，
   * 通过 `S3TtlRequiredError` 回滚当前事务并补齐 `S3TtlRepoToken` 重跑一次。
   */
  private async mutateWithOptionalS3Ttl(
    operation: (activeTx: DbSession, includesS3Ttl: boolean) => Promise<void>,
    tx: DbSession | undefined,
    needsS3Ttl: boolean
  ) {
    if (tx !== undefined) {
      await this.mutate((activeTx) => operation(activeTx, true), tx, [
        AppTemplateRepoToken,
        S3TtlRepoToken
      ]);
      return;
    }

    const repos: readonly RepoToken<object>[] = needsS3Ttl
      ? [AppTemplateRepoToken, S3TtlRepoToken]
      : [AppTemplateRepoToken];

    try {
      await this.mutate((activeTx) => operation(activeTx, needsS3Ttl), undefined, repos);
    } catch (error) {
      if (needsS3Ttl || !(error instanceof S3TtlRequiredError)) {
        throw error;
      }
      await this.mutate((activeTx) => operation(activeTx, true), undefined, [
        AppTemplateRepoToken,
        S3TtlRepoToken
      ]);
    }
  }

  /** 创建商业模板并在同一事务中保留头像（无托管 S3 头像时裁剪为单仓储以兼容混合模式）。 */
  async create(data: TemplateContent, tx?: DbSession) {
    const repos: readonly RepoToken<object>[] = hasManagedAvatar(data.avatar)
      ? [AppTemplateRepoToken, S3TtlRepoToken]
      : [AppTemplateRepoToken];
    await this.mutate(
      async (activeTx) => {
        await this.appTemplateRepo.create({
          ...data,
          templateId: `${AppToolSourceEnum.commercial}-${getNanoid(12)}`,
          tx: activeTx
        });
        await getS3AvatarSource().refreshAvatar(data.avatar, undefined, activeTx);
      },
      tx,
      repos
    );
  }

  /** 社区模板只保存运营字段；商业模板更新内容，保持旧接口的增量更新语义，并返回最新名称供审计复用。 */
  async update(
    { templateId, ...data }: Partial<TemplateContent> & { templateId: string },
    tx?: DbSession
  ): Promise<{ name?: string }> {
    const isCommunity = isPluginSystemTemplate(templateId);
    const shouldCheckAvatar = !isCommunity && data.avatar !== undefined;
    let needsS3Ttl = shouldCheckAvatar && data.avatar !== '' && hasManagedAvatar(data.avatar);
    if (tx === undefined && shouldCheckAvatar && !needsS3Ttl) {
      const existingMeta = await this.appTemplateRepo.findMetaByTemplateId({ templateId });
      needsS3Ttl = hasManagedAvatar(existingMeta?.avatar);
    }

    let updatedName: string | undefined;
    await this.mutateWithOptionalS3Ttl(
      async (activeTx, includesS3Ttl) => {
        updatedName = undefined;
        const previous = await this.appTemplateRepo.upsertByTemplateId(
          isCommunity
            ? {
                templateId,
                ...pickPluginSystemTemplateDbConfig({ templateId, ...data }),
                unsetFields: [...PLUGIN_SYSTEM_TEMPLATE_DB_UNSET_FIELDS],
                tx: activeTx
              }
            : {
                templateId,
                ...data,
                tx: activeTx
              }
        );
        updatedName = isCommunity ? undefined : (data.name ?? previous?.name);
        if (shouldCheckAvatar) {
          if (!includesS3Ttl && hasManagedAvatar(previous?.avatar)) {
            throw new S3TtlRequiredError();
          }
          // 模板更新接口以空串表示显式清空头像，转换为 refreshAvatar 的 null 清空语义以回收旧头像；
          // 省略 avatar（undefined）则保留增量更新语义不触发清理。
          await getS3AvatarSource().refreshAvatar(
            data.avatar === '' ? null : data.avatar,
            previous?.avatar ?? undefined,
            activeTx
          );
        }
      },
      tx,
      needsS3Ttl
    );
    return { name: updatedName };
  }

  /** 删除模板并在同一事务中预约清理其托管头像，提交后使所有进程的模板快照失效，并返回已删元信息供审计复用。 */
  async delete(templateId: string, tx?: DbSession): Promise<{ name?: string } | null> {
    const isCommunity = isPluginSystemTemplate(templateId);
    let needsS3Ttl = false;
    if (tx === undefined && !isCommunity) {
      const existingMeta = await this.appTemplateRepo.findMetaByTemplateId({ templateId });
      needsS3Ttl = hasManagedAvatar(existingMeta?.avatar);
    }

    let deletedMeta: { name?: string } | null = null;
    await this.mutateWithOptionalS3Ttl(
      async (activeTx, includesS3Ttl) => {
        deletedMeta = null;
        const deleted = await this.appTemplateRepo.deleteByTemplateId({
          templateId,
          tx: activeTx
        });
        deletedMeta = deleted ? { name: deleted.name } : null;
        if (!isCommunity && deleted?.avatar) {
          if (!includesS3Ttl && hasManagedAvatar(deleted.avatar)) {
            throw new S3TtlRequiredError();
          }
          await getS3AvatarSource().deleteAvatar(deleted.avatar, activeTx);
        }
      },
      tx,
      needsS3Ttl
    );
    return deletedMeta;
  }

  /** 按传入列表顺序排序；Plugin 模板不存在运营记录时创建覆盖记录。 */
  async updateOrder(templates: { templateId: string }[], tx?: DbSession) {
    if (templates.length === 0) return;
    await this.mutate(
      async (activeTx) => {
        await this.appTemplateRepo.updateOrders({
          items: templates.map(({ templateId }, order) => ({
            templateId,
            order,
            ...(isPluginSystemTemplate(templateId)
              ? { unsetFields: [...PLUGIN_SYSTEM_TEMPLATE_DB_UNSET_FIELDS] }
              : {})
          })),
          tx: activeTx
        });
      },
      tx,
      [AppTemplateRepoToken]
    );
  }

  /** 全量替换快捷模板集合，既清除旧选择，也为 Plugin 模板创建运营记录。 */
  async updateQuickTemplates(templateIds: string[], tx?: DbSession) {
    await this.mutate(
      async (activeTx) => {
        const dbTemplateIds = await this.appTemplateRepo.listTemplateIds({ tx: activeTx });
        const quickSet = new Set(templateIds);
        const ids = [...new Set([...dbTemplateIds, ...templateIds.filter(isPluginSystemTemplate)])];
        if (ids.length === 0) return;

        await this.appTemplateRepo.updateQuickTemplateFlags({
          updates: ids.map((templateId) => {
            const isPlugin = isPluginSystemTemplate(templateId);
            return {
              templateId,
              isQuickTemplate: quickSet.has(templateId),
              upsert: isPlugin,
              ...(isPlugin ? { unsetFields: [...PLUGIN_SYSTEM_TEMPLATE_DB_UNSET_FIELDS] } : {})
            };
          }),
          tx: activeTx
        });
      },
      tx,
      [AppTemplateRepoToken]
    );
  }

  /** 删除分类会同时删除关联模板，必须在同一事务提交后刷新模板版本。 */
  async deleteType(typeId: string, tx?: DbSession) {
    await this.mutate(
      async (activeTx) => {
        await this.appTemplateTypeRepo.deleteByTypeId({ typeId, tx: activeTx });
        await this.appTemplateRepo.deleteByTag({ tag: typeId, tx: activeTx });
      },
      tx,
      [AppTemplateTypeRepoToken, AppTemplateRepoToken]
    );
  }
}

/** 跨 Next.js 模块实例共享当前进程的模板数据类。 */
export const getAppTemplateData = () => {
  global.appTemplateData ??= new AppTemplateData();
  return global.appTemplateData;
};

import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import {
  REASONING_FIELD_MAPPING_CHANNEL_TYPES,
  CHAT_UPSTREAM_PROTOCOL_CHANNEL_TYPES,
  type ChannelConfig
} from '@fastgpt/global/core/ai/model/channel';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../../../common/logger';
import { aiProxyClient } from '../../../../thirdProvider/aiproxy/client';
import {
  isAiproxyNotImplementedError,
  tolerateNotFound
} from '../../../../thirdProvider/aiproxy/error';
import type {
  BatchChannelBody,
  UpdateChannelBody,
  UpdateChannelStatusBody,
  ProviderMetasResponse
} from '@fastgpt/global/openapi/core/ai/model/channel/api';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import type { UpdateChannelData } from '../../../../thirdProvider/aiproxy/type';
import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import { checkUrlSafety } from '../../../../common/system/utils';
import { getCachedTypeMetas } from './cache';
import { resolveChannelForOperation, resolveChannelsForOperation } from './resolve';
import { getAiproxyClientByScope } from './client';
import { withChannelWriteLock, withMemberChannelCreateLock } from './lock';
import { getChannelsAffectedModels } from './association';
import { assertChannelCollectionCapacity } from './binding';
import { getModelProviderMetadata } from '../provider/controller';
import { diffChannelUpdateAudit, writeScopedModelAudit, type ModelAuditActor } from '../audit';
import { drainPendingMemberChannelCleanup, hasPendingMemberChannelCleanup } from '../cleanup';

const getCachedChannelTypeMetas = () => getCachedTypeMetas(() => aiProxyClient.getTypeMetas());

/**
 * 合并上游表单配置与 Plugin 展示元数据，不返回实例渠道或密钥。
 * 展示元数据和顺序每次读取最新缓存；仅两边均存在的类型可创建，历史类型仍可展示。
 */
export const getChannelTypeMetas = async (): Promise<ProviderMetasResponse> => {
  const typeMetas = await getCachedChannelTypeMetas();
  const result: ProviderMetasResponse = Object.fromEntries(
    Object.entries(typeMetas).map(([id, meta]) => [
      id,
      {
        name: meta.name,
        defaultBaseUrl: meta.defaultBaseUrl,
        keyHelp: meta.keyHelp,
        canCreate: false
      }
    ])
  );

  for (const [order, channel] of (getModelProviderMetadata().aiproxyChannels ?? []).entries()) {
    const meta = typeMetas[channel.channelId];
    result[channel.channelId] = {
      name: meta?.name ?? channel.name.en,
      defaultBaseUrl: meta?.defaultBaseUrl ?? '',
      keyHelp: meta?.keyHelp ?? '',
      displayName: channel.name,
      avatar: channel.avatar,
      // 数字键对象会按 ID 遍历，显式保留原数组顺序供前端排序。
      order,
      // SDK 尚未声明官网字段，兼容 Plugin 响应中附带的字符串值。
      website:
        'website' in channel && typeof channel.website === 'string' ? channel.website : undefined,
      canCreate: meta !== undefined
    };
  }
  return result;
};

type ChannelScope = {
  channelType: ChannelType;
  tmbId: string;
};

type AffectedModel = { modelId: string; name: string; model: string };

/** 将上游不同版本的重名错误归一为平台错误码，普通更新与创建共用。 */
const isChannelNameConflictError = (error: unknown): boolean => {
  const msg =
    (error as { message?: string })?.message ??
    (error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
    '';
  return /duplicated|duplicate|already exists|conflict|已存在/i.test(msg);
};

/**
 * 校验团队渠道自定义 `base_url` 安全性（合法 http/https，拒绝 loopback/metadata 及启用内网拦截时的私网地址）。
 * 放在分布式锁外执行，避免慢 DNS 占用锁租期。
 */
const assertTeamChannelBaseUrlSafe = async (baseUrl?: string): Promise<void> => {
  if (typeof baseUrl !== 'string') return;
  const trimmed = baseUrl.trim();
  if (!trimmed) return;
  await checkUrlSafety(trimmed, 'base_url');
};

/**
 * 校验渠道名称在当前分组/系统作用域内的唯一性。
 * 使用关键词分页全量搜索（`listAll`），避免近似名称超过单页时漏判重名。
 */
const assertChannelNameUnique = async ({
  client,
  name,
  excludeId
}: {
  client: typeof aiProxyClient.system.channels;
  name: string;
  excludeId?: number;
}): Promise<void> => {
  const trimmedName = name.trim();
  const channels = await client.listAll({ search: trimmedName });
  if (
    channels.some(
      (c: { id: number; name: string }) =>
        (excludeId === undefined || c.id !== excludeId) && c.name.trim() === trimmedName
    )
  ) {
    return Promise.reject(ModelErrEnum.channelNameConflict);
  }
};

/** 在成员渠道创建锁内从主库查询成员与所属团队是否均处于有效活跃状态。 */
const findActiveTeamMemberForChannel = async ({
  teamId,
  tmbId
}: {
  teamId?: string;
  tmbId: string;
}) => {
  const activeMember = await injectRepo(TeamMemberRepoToken).findActiveOrPendingLeaveSessionById({
    id: tmbId,
    allowPendingLeave: false
  });
  if (
    !activeMember ||
    (teamId !== undefined && activeMember.teamId !== normalizeEntityId(String(teamId)))
  ) {
    return null;
  }
  const teamActive = await injectRepo(TeamRepoToken).existsActiveById({
    id: activeMember.teamId
  });
  return teamActive ? activeMember : null;
};

/** 在成员渠道创建锁内从主库复核成员与所属团队均处于有效活跃状态，不满足则抛 `userNotActive`。 */
const assertActiveTeamMemberForChannel = async ({
  teamId,
  tmbId
}: {
  teamId?: string;
  tmbId: string;
}) => {
  const activeMember = await findActiveTeamMemberForChannel({ teamId, tmbId });
  if (!activeMember) {
    throw new UserError(TeamErrEnum.userNotActive);
  }
  return activeMember;
};

/** 创建渠道；分组归属始终由当前会话成员推导，调用方不能传入 groupId。 */
export const createChannel = async ({
  channelType,
  teamId,
  tmbId,
  channelData,
  audit
}: {
  channelType: ChannelType;
  teamId?: string;
  tmbId: string;
  channelData: ChannelConfig;
  audit?: ModelAuditActor;
}) => {
  if (channelType === 'team') {
    await assertTeamChannelBaseUrlSafe(channelData.base_url);
  }
  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  const data = {
    ...channelData,
    name: channelData.name.trim(),
    // 默认协议配置属于平台创建规则；调用方显式提供的配置（含 false）优先。
    configs: {
      ...(REASONING_FIELD_MAPPING_CHANNEL_TYPES.some((type) => type === channelData.type)
        ? { map_reasoning_to_reasoning_content: true }
        : {}),
      ...(CHAT_UPSTREAM_PROTOCOL_CHANNEL_TYPES.some((type) => type === channelData.type)
        ? { chat_upstream_protocol: 'auto' }
        : {}),
      ...channelData.configs
    }
  };
  const executeCreate = async (assertValid?: () => void) => {
    let activeMember: Awaited<ReturnType<typeof assertActiveTeamMemberForChannel>> | undefined;
    if (channelType === 'team') {
      // 1. 排空前先校验成员与团队活跃态，避免非活跃/注销中成员触碰 AI Proxy。
      activeMember = await assertActiveTeamMemberForChannel({ teamId, tmbId });
      // 2. 若重入复用历史 tmbId 且仍有未结案的离职清理待办，先就地排空旧渠道并结案。
      await drainPendingMemberChannelCleanup({
        teamId: activeMember.teamId,
        tmbId: activeMember._id,
        assertValid
      });
      // 3. 排空完成后再次主库复核成员与团队活跃态，阻断步骤 1–2 期间提交的离职或删队后继续建新渠道。
      await assertActiveTeamMemberForChannel({
        teamId: activeMember.teamId,
        tmbId: activeMember._id
      });
      const maxChannelsPerMember =
        getSystemInstanceConfig().resource.teamModel.maxChannelsPerMember;
      // perPage=1 仅获取 total，无需拉取全量渠道。
      const { total } = await client.list({ page: 1, perPage: 1 });
      if (total >= maxChannelsPerMember) {
        throw new UserError(ModelErrEnum.teamChannelLimitExceeded);
      }
    }
    await assertChannelNameUnique({ client, name: data.name });
    assertValid?.();
    let createdChannel: Awaited<ReturnType<typeof client.create>>;
    try {
      createdChannel = await client.create(data);
    } catch (error) {
      if (isChannelNameConflictError(error)) {
        return Promise.reject(ModelErrEnum.channelNameConflict);
      }
      throw error;
    }

    // 4. 释放成员创建锁前再做一次主库活跃态与待清理待办复核，关闭外部离职事务在 client.create 期间提交的微窗口。
    if (channelType === 'team' && activeMember) {
      const stillActive =
        (await findActiveTeamMemberForChannel({
          teamId: activeMember.teamId,
          tmbId: activeMember._id
        })) !== null;
      const hasPendingCleanup = stillActive
        ? await hasPendingMemberChannelCleanup({
            teamId: activeMember.teamId,
            tmbId: activeMember._id
          })
        : true;
      if (!stillActive || hasPendingCleanup) {
        try {
          await tolerateNotFound(() => client.batchDelete([createdChannel.id]), undefined);
        } catch (rollbackError) {
          getLogger(LogCategories.MODULE.AI.MODEL).warn(
            'Failed to rollback orphaned team channel after post-create check',
            {
              teamId: activeMember.teamId,
              tmbId: activeMember._id,
              channelId: createdChannel.id,
              error: rollbackError
            }
          );
        }
        throw new UserError(TeamErrEnum.userNotActive);
      }
    }

    return createdChannel;
  };

  const created =
    channelType === 'team'
      ? await withMemberChannelCreateLock({
          tmbId,
          fn: ({ assertValid }) => executeCreate(assertValid)
        })
      : await executeCreate();

  if (audit) {
    await writeScopedModelAudit({
      action: 'createChannel',
      channelType,
      audit,
      channel: { id: created.id, name: data.name },
      params: {
        channelName: data.name,
        ...(data.models.length > 0 ? { modelCount: String(data.models.length) } : {}),
        ...(data.priority !== undefined ? { priority: String(data.priority) } : {}),
        ...(data.status !== undefined ? { status: String(data.status) } : {})
      }
    });
  }
  return created;
};

type UpdateChannelPatch = Omit<UpdateChannelBody, 'id' | 'channelType'>;

/** 更新渠道并统一处理 system/team 两种 AIProxy scope；与绑定变更共用单渠道写锁。 */
export const updateChannel = async ({
  id,
  channelType,
  tmbId,
  channelData,
  audit
}: ChannelScope & {
  id: number;
  channelData: UpdateChannelPatch;
  audit?: ModelAuditActor;
}): Promise<void> => {
  const { addModels, removeModels, setModelMapping, removeModelMappingKeys, ...baseChannelData } =
    channelData;
  const hasModelsDelta = addModels !== undefined || removeModels !== undefined;
  const hasMappingDelta = setModelMapping !== undefined || removeModelMappingKeys !== undefined;

  if (
    (baseChannelData.models !== undefined && hasModelsDelta) ||
    (baseChannelData.model_mapping !== undefined && hasMappingDelta)
  ) {
    return Promise.reject(ModelErrEnum.invalidModelConfig);
  }

  // 无任何有效修改字段时只校验渠道归属，不占写锁也不下发无意义 PUT。
  const hasAnyUpdateField = Object.values(channelData).some((value) => value !== undefined);
  if (!hasAnyUpdateField) {
    await resolveChannelForOperation({ id, channelType, tmbId });
    return;
  }

  if (channelType === 'team' && baseChannelData.base_url !== undefined) {
    await assertTeamChannelBaseUrlSafe(baseChannelData.base_url);
  }

  let auditSnapshot:
    | {
        channelName: string;
        params: NonNullable<ReturnType<typeof diffChannelUpdateAudit>>;
      }
    | undefined;

  await withChannelWriteLock({
    channelId: id,
    channelType,
    tmbId,
    fn: async ({ assertValid }) => {
      const channel = await resolveChannelForOperation({ id, channelType, tmbId });
      const client = getAiproxyClientByScope({ channelType, tmbId }).channels;

      if (baseChannelData.name) {
        await assertChannelNameUnique({ client, name: baseChannelData.name, excludeId: id });
      }

      const aiproxyPatch: UpdateChannelData = {
        ...(baseChannelData.name !== undefined && { name: baseChannelData.name }),
        ...(baseChannelData.type !== undefined && { type: baseChannelData.type }),
        ...(baseChannelData.key !== undefined && { key: baseChannelData.key }),
        ...(baseChannelData.base_url !== undefined && { base_url: baseChannelData.base_url }),
        ...(baseChannelData.models !== undefined && { models: baseChannelData.models }),
        ...(baseChannelData.model_mapping !== undefined && {
          model_mapping: baseChannelData.model_mapping
        }),
        ...(baseChannelData.priority !== undefined && { priority: baseChannelData.priority }),
        ...(baseChannelData.status !== undefined && { status: baseChannelData.status }),
        ...(baseChannelData.sets !== undefined && { sets: baseChannelData.sets }),
        // 列表仅返回可公开配置；修改协议时不能覆盖 AIProxy 中其他高级配置。
        ...(baseChannelData.configs !== undefined && {
          configs: { ...channel.configs, ...baseChannelData.configs }
        })
      };

      // 模型列表与映射增删基于锁内最新快照合并，避免过期表单擦除并发导入或手动绑定。
      if (hasModelsDelta) {
        const currentModels = channel.models ?? [];
        const addList = Array.from(new Set(addModels ?? []));
        const addSet = new Set(addList);
        const removeSet = new Set((removeModels ?? []).filter((model) => !addSet.has(model)));
        const keptModels = currentModels.filter((model) => !removeSet.has(model));
        const keptSet = new Set(keptModels);
        const nextModels = [...keptModels, ...addList.filter((model) => !keptSet.has(model))];
        // 阻止通过多次增量 addModels 累积突破单渠道模型上限，同时兼容存量超大渠道的缩减编辑。
        assertChannelCollectionCapacity({
          currentCount: currentModels.length,
          nextCount: nextModels.length
        });
        const modelsChanged =
          nextModels.length !== currentModels.length ||
          nextModels.some((model, index) => model !== currentModels[index]);
        if (modelsChanged) {
          aiproxyPatch.models = nextModels;
        }
      }

      if (hasMappingDelta) {
        const currentMapping = channel.model_mapping ?? {};
        const removeKeySet = new Set(removeModelMappingKeys ?? []);
        const setEntries = Object.entries(setModelMapping ?? {});
        const setKeySet = new Set(setEntries.map(([key]) => key));
        const nextMapping = Object.fromEntries([
          ...Object.entries(currentMapping).filter(
            ([key]) => !removeKeySet.has(key) && !setKeySet.has(key)
          ),
          ...setEntries
        ]);
        const currentKeys = Object.keys(currentMapping);
        const nextKeys = Object.keys(nextMapping);
        // 阻止通过多次增量 setModelMapping 累积突破映射条数上限，同时兼容存量超大渠道的缩减编辑。
        assertChannelCollectionCapacity({
          currentCount: currentKeys.length,
          nextCount: nextKeys.length
        });
        const mappingChanged =
          currentKeys.length !== nextKeys.length ||
          nextKeys.some(
            (key) => !Object.hasOwn(currentMapping, key) || currentMapping[key] !== nextMapping[key]
          );
        if (mappingChanged) {
          aiproxyPatch.model_mapping = nextMapping;
        }
      }

      if (Object.keys(aiproxyPatch).length === 0) return;

      assertValid();
      try {
        await client.update(id, aiproxyPatch);
      } catch (error) {
        if (isChannelNameConflictError(error)) {
          return Promise.reject(ModelErrEnum.channelNameConflict);
        }
        throw error;
      }

      if (audit) {
        const diff = diffChannelUpdateAudit({ existing: channel, patch: aiproxyPatch });
        if (diff) {
          const nextName = aiproxyPatch.name?.trim() || channel.name;
          auditSnapshot = {
            channelName: nextName,
            params: diff
          };
        }
      }
    }
  });

  if (audit && auditSnapshot) {
    await writeScopedModelAudit({
      action: 'updateChannel',
      channelType,
      audit,
      channel: { id, name: auditSnapshot.channelName },
      params: auditSnapshot.params
    });
  }
};

/** 切换渠道状态。 */
export const updateChannelStatus = async ({
  id,
  status,
  channelType,
  tmbId,
  audit
}: UpdateChannelStatusBody &
  Pick<ChannelScope, 'tmbId'> & { audit?: ModelAuditActor }): Promise<void> => {
  const channel = await resolveChannelForOperation({ id, channelType, tmbId });
  await getAiproxyClientByScope({ channelType, tmbId }).channels.updateStatus(id, status);
  if (audit && channel.status !== status) {
    await writeScopedModelAudit({
      action: 'updateChannelStatus',
      channelType,
      audit,
      channels: [{ id: channel.id, name: channel.name }],
      params: { status: String(status) }
    });
  }
};

/** 删除已校验归属的渠道，删除前按 teamId 读取模型目录并计算失去全部可用渠道的模型。 */
export const deleteChannel = async ({
  id,
  channelType,
  tmbId,
  teamId,
  audit
}: ChannelScope & {
  id: number;
  teamId: string;
  audit?: ModelAuditActor;
}): Promise<{
  affectedModels: AffectedModel[];
}> => {
  const channel = await resolveChannelForOperation({ id, channelType, tmbId });
  const affectedModels = await getChannelsAffectedModels({
    channels: [channel],
    channelType,
    teamId,
    tmbId
  });
  await getAiproxyClientByScope({ channelType, tmbId }).channels.delete(id);
  if (audit) {
    await writeScopedModelAudit({
      action: 'deleteChannel',
      channelType,
      audit,
      channels: [{ id: channel.id, name: channel.name }],
      params: {
        channelIds: [String(channel.id)],
        ...(affectedModels.length > 0 ? { affectedModelCount: String(affectedModels.length) } : {})
      }
    });
  }
  return { affectedModels };
};

/** 批量操作已校验归属的渠道；删除前计算模型影响，状态切换无需读取模型目录。 */
export const batchOperateChannels = async ({
  body,
  tmbId,
  teamId,
  audit
}: {
  body: BatchChannelBody;
  tmbId: string;
  teamId: string;
  audit?: ModelAuditActor;
}): Promise<{ affectedModels?: AffectedModel[] }> => {
  const { channelType } = body;
  const uniqueIds = Array.from(new Set(body.ids));
  const channels = await resolveChannelsForOperation({ ids: uniqueIds, channelType, tmbId });
  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  if (body.action === 'delete') {
    const affectedModels = await getChannelsAffectedModels({
      channels,
      channelType,
      teamId,
      tmbId
    });
    await client.batchDelete(uniqueIds);
    if (audit && channels.length > 0) {
      await writeScopedModelAudit({
        action: 'deleteChannel',
        channelType,
        audit,
        channels: channels.map((item) => ({ id: item.id, name: item.name })),
        params: {
          channelIds: channels.map((item) => String(item.id)),
          ...(affectedModels.length > 0
            ? { affectedModelCount: String(affectedModels.length) }
            : {})
        }
      });
    }
    return { affectedModels };
  }

  const { succeededIds, failures } = await client.batchUpdateStatus(uniqueIds, body.status);
  const succeededIdSet = new Set(succeededIds);
  const changedChannels = channels.filter(
    (item) => succeededIdSet.has(item.id) && item.status !== body.status
  );
  if (audit && changedChannels.length > 0) {
    await writeScopedModelAudit({
      action: 'updateChannelStatus',
      channelType,
      audit,
      channels: changedChannels.map((item) => ({ id: item.id, name: item.name })),
      params: {
        status: String(body.status),
        ...(changedChannels.length > 1 ? { count: String(changedChannels.length) } : {})
      }
    });
  }
  if (failures.length > 0) {
    throw failures[0].error;
  }
  return {};
};

/**
 * 读取导入预览所需的渠道快照、上游模型目录和渠道协议名。
 * 501 目录不支持错误在渠道层统一归一化为业务错误；type-meta 仅用于推断 provider，失败时降级为空。
 */
export const getChannelCatalogForImport = async ({
  channelId,
  channelType,
  tmbId
}: ChannelScope & { channelId: number }) => {
  const scope = { channelType, tmbId };
  const channel = await resolveChannelForOperation({ id: channelId, ...scope });
  const { channels } = getAiproxyClientByScope(scope);
  const [channelModels, typeMetas] = await Promise.all([
    channels.getModelCatalog(channelId).catch((error) => {
      if (isAiproxyNotImplementedError(error)) {
        throw new UserError(ModelErrEnum.channelCatalogUnsupported);
      }
      throw error;
    }),
    getCachedChannelTypeMetas().catch(() => undefined)
  ]);

  return {
    channel,
    channelModels,
    channelTypeName: typeMetas?.[channel.type]?.name
  };
};

import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isValidWebsiteSaveUrl } from '@fastgpt/global/core/dataset/website';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  UpdateDatasetBodySchema,
  type UpdateDatasetBody
} from '@fastgpt/global/openapi/core/dataset/api';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import {
  computeDatasetModelIssues,
  createReferenceModelLookup
} from '@fastgpt/service/core/ai/model/issue';
import { buildExternalDatasetConfigForSave } from '@fastgpt/service/core/dataset/externalDataset/plugins';
import { resolveActiveExternalDatasetPluginDetail } from '@fastgpt/service/core/dataset/externalDataset/runtime';
import { getExternalDatasetSecretKeys } from '@fastgpt/service/core/dataset/externalDataset/config';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import { refreshDatasetSyncSchedule } from '@fastgpt/service/core/dataset/datasetSync';
import {
  applyApiDatasetSyncAll,
  disableApiDatasetSyncAllInSession
} from '@fastgpt/service/core/dataset/apiDataset/service';
import { enqueueDatasetPermissionSync } from '@fastgpt/service/core/dataset/datasetPermissionSync';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { ApiDatasetServerSchema } from '@fastgpt/global/core/dataset/apiDataset/type';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { supportsTeamMemberLeaveTask } from '@fastgpt/service/support/user/team/leaveHandover/processor';
import {
  beginPermissionSwitch,
  runPermissionSwitch
} from '@fastgpt/service/support/permission/collection/enable';
import { assertAuthModels } from '@fastgpt/service/support/permission/model/auth';
import { buildDatasetConfigUpdatePatch } from '@fastgpt/service/core/dataset/audit/patch';
import {
  buildDatasetUpdateAuditLogs,
  writeDatasetConfigAuditLogs
} from '@fastgpt/service/core/dataset/audit/config';
import { ZodError } from 'zod';

import { applyMoveDatasetInTx, moveDataset, prepareMoveDataset } from '@/service/core/dataset/move';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import { computedCollectionChunkSettings } from '@fastgpt/global/core/dataset/training/utils';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { isInternalAddress, PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';
import {
  ApiRequestInputParseError,
  parseApiInput
} from '@fastgpt/service/common/zod/requestParseError';

/**
 * 更新知识库接口
 * 1. 若包含 parentId，则复用 moveDataset 服务完成鉴权、层级检查、权限继承与移动操作；
 * 2. 若包含基础信息或模型配置，则校验管理员权限并更新。
 */
async function handler(req: ApiRequestProps<UpdateDatasetBody>) {
  // UpdateDatasetBodySchema 不开放 vectorModel/vectorModelId（向量模型不可经 update 修改），
  // 但 Zod 默认会静默剥离未知键；提前感知原始请求体中是否携带这两项，便于对外部知识库显式拒绝。
  const rawBody =
    req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : undefined;
  const hasUnsupportedVectorModel =
    rawBody?.vectorModel !== undefined || rawBody?.vectorModelId !== undefined;

  const {
    body: {
      id,
      parentId,
      name,
      avatar,
      intro,
      agentModelId,
      agentModel,
      vlmModelId,
      vlmModel,
      audioModelId,
      videoModelId,
      websiteConfig,
      externalReadUrl,
      apiDatasetServer,
      externalDatasetConfig: incomingExternalDatasetConfig,
      autoSync,
      syncAll,
      sangforFileParseConfig,
      chunkSettings: rawChunkSettings
    }
  } = parseApiInput({
    req,
    bodySchema: UpdateDatasetBodySchema
  });

  if (websiteConfig?.url) {
    if (await isInternalAddress(websiteConfig.url)) {
      return Promise.reject(PRIVATE_URL_TEXT);
    }
  }

  const hasOtherFields =
    name !== undefined ||
    avatar !== undefined ||
    intro !== undefined ||
    agentModelId !== undefined ||
    agentModel !== undefined ||
    vlmModelId !== undefined ||
    vlmModel !== undefined ||
    audioModelId !== undefined ||
    videoModelId !== undefined ||
    websiteConfig !== undefined ||
    externalReadUrl !== undefined ||
    apiDatasetServer !== undefined ||
    incomingExternalDatasetConfig !== undefined ||
    autoSync !== undefined ||
    syncAll !== undefined ||
    sangforFileParseConfig !== undefined ||
    rawChunkSettings !== undefined;

  // 1. 纯移动分支：保留独立鉴权路径（不触发后续属性更新）
  if (!hasOtherFields && !hasUnsupportedVectorModel) {
    if (parentId !== undefined) {
      await moveDataset({ req, id, parentId });
    }
    return;
  }

  // 2. 基础属性更新：先鉴权并完成外部库与组合字段校验，再按需执行目录移动，避免校验失败却已提交移动/继承授权副作用
  const { dataset, tmbId, isRoot } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: id,
    per: ManagePermissionVal
  });

  const isExternalDataset = dataset.type === DatasetTypeEnum.externalDataset;
  if (
    isExternalDataset &&
    (hasUnsupportedVectorModel ||
      agentModelId !== undefined ||
      agentModel !== undefined ||
      vlmModelId !== undefined ||
      vlmModel !== undefined ||
      audioModelId !== undefined ||
      videoModelId !== undefined ||
      websiteConfig !== undefined ||
      externalReadUrl !== undefined ||
      apiDatasetServer !== undefined ||
      autoSync !== undefined ||
      syncAll !== undefined ||
      sangforFileParseConfig !== undefined ||
      rawChunkSettings !== undefined)
  ) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }
  if (typeof syncAll === 'boolean' && !dataset.apiDatasetServer && !apiDatasetServer) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }
  if (incomingExternalDatasetConfig !== undefined && !isExternalDataset) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  if (!hasOtherFields) {
    if (parentId !== undefined) {
      await moveDataset({ req, id, parentId });
    }
    return;
  }
  // 插件元数据查询属于外部网络 I/O，留在事务外执行；密钥合并与目标地址绑定校验推迟到事务锁住最新记录后执行，
  // 防止并发密钥轮换期间被旧快照掩码覆盖回滚。
  const externalPluginDetail =
    incomingExternalDatasetConfig !== undefined
      ? await resolveActiveExternalDatasetPluginDetail({
          pluginId: incomingExternalDatasetConfig.pluginId,
          source:
            incomingExternalDatasetConfig.source?.trim() ||
            dataset.externalDatasetConfig?.source ||
            'system'
        })
      : undefined;

  // Root 可以跨团队管理，模型目录和写入范围都以知识库归属为准。
  const datasetTeamId = String(dataset.teamId);
  const modelHandle = await getTeamModelHandle({ teamId: datasetTeamId });
  const chunkSettings = rawChunkSettings
    ? computedCollectionChunkSettings({
        ...rawChunkSettings,
        llmModel: modelHandle.getModelData(
          {
            modelId: dataset.agentModelId,
            model: dataset.agentModel
          },
          { type: 'llm' }
        ),
        vectorModel: modelHandle.getModelData(
          {
            modelId: dataset.vectorModelId,
            model: dataset.vectorModel
          },
          { type: 'embedding' }
        )
      })
    : undefined;

  const agentModelData = modelHandle.getModelData(
    { modelId: agentModelId, model: agentModel },
    { type: 'llm', optional: true }
  );
  // 新 ID（包括显式清空）优先，只有未传 ID 才兼容旧名称。
  const vlmReference = vlmModelId !== undefined ? { modelId: vlmModelId } : { model: vlmModel };
  const vlmValue = vlmModelId !== undefined ? vlmModelId : vlmModel;
  // undefined 表示不修改；显式 null/空字符串才是清空请求。
  const clearVlmModel = vlmValue !== undefined && isEmptyModelValue(vlmValue);
  const vlmModelData = modelHandle.getModelData(vlmReference, {
    type: 'llm',
    vision: true,
    optional: true
  });
  const clearAudioModel = audioModelId !== undefined && isEmptyModelValue(audioModelId);
  const clearVideoModel = videoModelId !== undefined && isEmptyModelValue(videoModelId);
  const hasAudioModelBind = audioModelId !== undefined && !clearAudioModel;
  const hasVideoModelBind = videoModelId !== undefined && !clearVideoModel;
  // 仅商业版通用知识库允许绑定音视频理解模型；允许显式清空以清理历史或降级后的脏数据。
  if (hasAudioModelBind || hasVideoModelBind) {
    if (!isProVersion()) {
      return Promise.reject(CommonErrEnum.unAuthFile);
    }
    if (dataset.type !== DatasetTypeEnum.dataset) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
  }
  const audioModelData = modelHandle.getModelData(
    { modelId: audioModelId },
    {
      type: 'llm',
      audio: true,
      optional: true
    }
  );
  const videoModelData = modelHandle.getModelData(
    { modelId: videoModelId },
    {
      type: 'llm',
      video: true,
      optional: true
    }
  );
  const selectedModels = [agentModelData, vlmModelData, audioModelData, videoModelData].filter(
    (model) => model !== undefined
  );
  await assertAuthModels({
    actor: { teamId: datasetTeamId, tmbId, isRoot },
    modelIds: selectedModels.map((model) => model.modelId),
    action: 'use',
    handle: modelHandle
  });

  const apiDatasetServerPatch =
    apiDatasetServer === undefined
      ? undefined
      : buildDatasetConfigUpdatePatch({
          currentValue: dataset.apiDatasetServer,
          patchValue: apiDatasetServer,
          rootPath: 'apiDatasetServer'
        });
  // 外部权限同步开启 ⇒ collection 权限必须开启：否则快照没有读者，同步结果等于白写。
  // 只经统一权限任务开启，禁止直写开关（否则会出现
  // 「开关已开但 collection 尚无快照」的窗口，读路径会整库不可见）。
  // 有效值一律在事务内按锁后配置重算：事务外快照可能已被并发启停改写。
  const hasApiDatasetServerUpdate =
    apiDatasetServerPatch !== undefined &&
    Object.keys(apiDatasetServerPatch.updateFields).length > 0;
  // folder 只承载子知识库、没有自己的 collection：托管开关写入后既没有 collection 可物化，
  // 又会让 ACL 级联把整棵子树当成托管库剪掉。允许传 false，便于清理存量脏数据。
  if (
    dataset.type === DatasetTypeEnum.folder &&
    apiDatasetServerPatch?.updateFields['apiDatasetServer.permissionSync'] === true
  ) {
    throw new ApiRequestInputParseError(
      new ZodError([
        {
          code: 'custom',
          path: ['apiDatasetServer', 'permissionSync'],
          message: 'permissionSync is not supported for folder datasets'
        }
      ]),
      { inputSource: 'body' }
    );
  }

  // 组合更新含 parentId 时，先在事务外完成移动鉴权与层级校验，真正写库放在下方同一事务内原子提交，
  // 避免后续锁后配置校验（如改址重填密钥、apiDatasetServer 校验等）失败时遗留已移动目录和继承协作者副作用。
  const preparedMove =
    parentId !== undefined ? await prepareMoveDataset({ req, id, parentId }) : undefined;

  const datasetRepo = injectRepo(DatasetRepoToken);
  const onUpdate = async (tx: DbSession) => {
    // 资源范围以 dataset 归属为准：root 可以跨团队，用 header 的 teamId 锁不到目标库。
    const datasetTeamId = String(dataset.teamId);
    // 事务外的 dataset 快照可能已被并发关闭改写：用旧开关决策会跳过物化却提交
    // permissionSync=true。版本自增使并发启停与本事务冲突，driver 重试后在这里读最新状态，
    // 每次重试都重新决策。
    const lockedDataset = await datasetRepo.lockPermissionUpdateState({
      datasetId: String(id),
      teamId: datasetTeamId,
      tx
    });
    if (!lockedDataset) throw DatasetErrEnum.unExist;
    if (lockedDataset.collectionPermissionTask && hasApiDatasetServerUpdate)
      throw DatasetErrEnum.collectionPermissionBusy;

    // 旧客户端只回传根地址和选择器。以锁后配置为准保留限制，显式 null 才关闭。
    const previousWebsiteConfig = websiteConfig
      ? (await datasetRepo.findById({ id, teamId: datasetTeamId, tx }))?.websiteConfig
      : undefined;
    const nextWebsiteConfig = (() => {
      if (!websiteConfig) return;
      const { url, selector, saveUrlPrefix = previousWebsiteConfig?.saveUrlPrefix } = websiteConfig;
      if (saveUrlPrefix && !isValidWebsiteSaveUrl(url, saveUrlPrefix)) {
        throw CommonErrEnum.invalidParams;
      }
      return { url, selector, ...(saveUrlPrefix && { saveUrlPrefix }) };
    })();

    // 外部知识库配置在锁后最新记录上重新合并并做目标地址绑定校验，防止并发轮换密钥被锁前旧密文覆盖。
    const nextExternalDatasetConfig =
      incomingExternalDatasetConfig !== undefined && externalPluginDetail
        ? buildExternalDatasetConfigForSave({
            incoming: incomingExternalDatasetConfig,
            existing: lockedDataset.externalDatasetConfig,
            pluginDetail: externalPluginDetail
          })
        : undefined;

    // 局部 patch 必须在锁后配置上重新合并：事务外快照可能已被并发启停改写，
    // 用它算出的有效值会重新开启刚被关闭的文件权限。空 patch 不产生写入，沿用锁后配置。
    const lockedApiDatasetServer = (
      apiDatasetServer === undefined
        ? lockedDataset.apiDatasetServer
        : buildDatasetConfigUpdatePatch({
            currentValue: lockedDataset.apiDatasetServer,
            patchValue: apiDatasetServer,
            rootPath: 'apiDatasetServer'
          }).effectiveValue
    ) as ApiDatasetServerType | undefined;
    // 请求体只是局部 patch：permissionSync 依赖 apiServer 的组合约束必须在合并后判断，
    // 且以锁后值为准。仅校验实际产生写入的配置：空对象 / null 不落库，不应被必填 schema 拒绝。
    if (hasApiDatasetServerUpdate) {
      const parsed = ApiDatasetServerSchema.safeParse(lockedApiDatasetServer);
      if (!parsed.success) {
        throw new ApiRequestInputParseError(parsed.error, { inputSource: 'body' });
      }
    }

    if (preparedMove) {
      await applyMoveDatasetInTx({ prepared: preparedMove, tx });
    }

    // 远端来源变化不需要整库清标记：标记自带来源指纹，旧来源的标记在下一轮预筛中因来源不符失效并按需重读。
    // 这里刻意不做全库 updateMany —— 它会在配置更新事务里对数十万文档写入，而清理并不减少任何一次正文请求。
    const needsEnableCollectionPermission =
      lockedApiDatasetServer?.permissionSync === true &&
      // folder 类型 dataset 永远不开启 collection 权限（它只承载子知识库，没有自己的 collection）
      lockedDataset.type !== DatasetTypeEnum.folder &&
      lockedDataset.collectionPermissionEnabled !== true;

    // 只登记托管配置，最后一批权限准备完成时与开关一起生效。重启后无需原请求即可继续。
    const pending = needsEnableCollectionPermission
      ? await beginPermissionSwitch(
          { teamId: datasetTeamId, datasetId: String(id) },
          {
            enable: true,
            tx,
            actorTmbId: tmbId,
            managed: { patch: apiDatasetServer ?? { permissionSync: true } }
          }
        )
      : undefined;

    // 与「是否开启 collection 权限」解耦：开关早已打开但本次才开启托管时，同样需要补一轮全量。
    // folder 不消费外部同步（存量脏数据），不要为它排队。
    const shouldEnqueueFullSync =
      lockedDataset.type !== DatasetTypeEnum.folder &&
      lockedApiDatasetServer?.permissionSync === true &&
      (lockedDataset.apiDatasetServer?.permissionSync !== true ||
        lockedDataset.collectionPermissionEnabled !== true);

    // 保存后仍可能被限流或未入队。只登记分块变更，等同步通过准入后再替换旧页面。
    const previous = lockedDataset.chunkSettings;
    const rebuildFields = [
      'imageIndex',
      'autoIndexes',
      'trainingType',
      'chunkSettingMode',
      'chunkSplitMode',
      'chunkSize',
      'chunkSplitter',
      'indexSize',
      'qaPrompt'
    ] as const;
    const needsWebsiteRebuild =
      lockedDataset.type === DatasetTypeEnum.websiteDataset &&
      previous &&
      chunkSettings &&
      rebuildFields.some((field) => previous[field] !== chunkSettings[field]);

    const nextModelSlots = {
      agentModelId: agentModelData?.modelId ?? lockedDataset.agentModelId,
      vlmModelId: clearVlmModel ? undefined : (vlmModelData?.modelId ?? lockedDataset.vlmModelId),
      audioModelId: clearAudioModel
        ? undefined
        : (audioModelData?.modelId ?? lockedDataset.audioModelId),
      videoModelId: clearVideoModel
        ? undefined
        : (videoModelData?.modelId ?? lockedDataset.videoModelId),
      vectorModelId: lockedDataset.vectorModelId
    };
    const modelSlotsChanged =
      lockedDataset.type !== DatasetTypeEnum.folder &&
      (nextModelSlots.agentModelId !== lockedDataset.agentModelId ||
        nextModelSlots.vlmModelId !== lockedDataset.vlmModelId ||
        nextModelSlots.audioModelId !== lockedDataset.audioModelId ||
        nextModelSlots.videoModelId !== lockedDataset.videoModelId);
    // 关闭外部权限托管（permissionSync: true -> false）时需同事务重置该团队待完成离职交接任务，
    // 与 Worker 每批推进游标或完成交接写同一文档，确保并发关闭时重新扫描此前跳过的集合。
    const isDisablingPermissionSync =
      hasApiDatasetServerUpdate &&
      !pending?.task &&
      isPermissionSyncDataset(lockedDataset.apiDatasetServer) &&
      !isPermissionSyncDataset(lockedApiDatasetServer);

    await datasetRepo.updateConfigById({
      id: String(id),
      data: {
        ...(modelSlotsChanged && {
          modelIssues: computeDatasetModelIssues(
            nextModelSlots,
            createReferenceModelLookup(modelHandle.getAllModels())
          )
        }),
        ...(name && { name }),
        ...(avatar && { avatar }),
        ...(agentModelData && { agentModelId: agentModelData.modelId }),
        ...(vlmModelData && { vlmModelId: vlmModelData.modelId }),
        // 旧名称也必须删除，否则兼容读取或旧版本会重新恢复已清空的视觉配置。
        ...(clearVlmModel && { clearVlmModel: true }),
        ...(audioModelData && { audioModelId: audioModelData.modelId }),
        ...(clearAudioModel && { clearAudioModel: true }),
        ...(videoModelData && { videoModelId: videoModelData.modelId }),
        ...(clearVideoModel && { clearVideoModel: true }),
        ...(nextWebsiteConfig && { websiteConfig: nextWebsiteConfig }),
        ...(chunkSettings && { chunkSettings }),
        ...(needsWebsiteRebuild && { websiteRebuildPending: true }),
        ...(intro !== undefined && { intro }),
        ...(externalReadUrl !== undefined && { externalReadUrl }),
        ...(typeof autoSync === 'boolean' && { autoSync }),
        ...(typeof syncAll === 'boolean' && { syncAll }),
        // 传空对象等价于恢复全部开关默认值(读取层补全),旧文件已固化的解析结果不受影响
        ...(sangforFileParseConfig !== undefined && { sangforFileParseConfig }),
        ...(hasApiDatasetServerUpdate && !pending?.task
          ? { apiDatasetServerPatch: apiDatasetServer }
          : {}),
        ...(nextExternalDatasetConfig !== undefined
          ? { externalDatasetConfig: nextExternalDatasetConfig }
          : {}),
        updateTime: new Date()
      },
      tx
    });

    if (isDisablingPermissionSync && supportsTeamMemberLeaveTask(tx.dialect)) {
      await injectRepo(TeamMemberLeaveTaskRepoToken).reopenPendingCollectionsForTeam({
        teamId: datasetTeamId,
        tx
      });
    }

    // 开启全量同步开关时，与导入路径共用同一状态转换入口，在同一事务内恢复库内全部暂停目录。
    if (syncAll === true) {
      await applyApiDatasetSyncAll({
        teamId: datasetTeamId,
        datasetId: id,
        tx,
        updateDataset: false
      });
    } else if (syncAll === false) {
      await disableApiDatasetSyncAllInSession({
        teamId: datasetTeamId,
        datasetId: id,
        tx,
        updateDataset: false
      });
    }

    await getS3AvatarSource().refreshAvatar(avatar, dataset.avatar, tx);
    // 普通配置在登记事务提交时就已生效。托管配置等到权限快照发布后才写入审计。
    const configAuditLogs = buildDatasetUpdateAuditLogs({
      dataset: {
        ...dataset,
        websiteConfig: previousWebsiteConfig,
        apiDatasetServer: lockedDataset.apiDatasetServer
      },
      modelHandle,
      update: {
        name,
        intro,
        avatar,
        agentModelId,
        agentModel,
        agentModelData,
        vlmModelId,
        vlmModel,
        vlmModelData,
        clearVlmModel,
        audioModelId,
        audioModelData,
        clearAudioModel,
        videoModelId,
        videoModelData,
        clearVideoModel,
        websiteConfig: nextWebsiteConfig,
        externalReadUrl,
        apiDatasetServer: {
          enabled: hasApiDatasetServerUpdate && !pending?.task,
          value: lockedApiDatasetServer
        },
        autoSync,
        syncAll,
        chunkSettings,
        chunkSettingsEnabled: rawChunkSettings !== undefined,
        fileParseConfig: sangforFileParseConfig,
        externalDatasetConfig: {
          enabled: incomingExternalDatasetConfig !== undefined,
          oldValue: lockedDataset.externalDatasetConfig,
          newValue: nextExternalDatasetConfig,
          secretKeys: externalPluginDetail
            ? getExternalDatasetSecretKeys(externalPluginDetail.secretSchema)
            : undefined
        }
      }
    });

    tx.afterCommit(() =>
      writeDatasetConfigAuditLogs({
        tmbId,
        dataset: {
          _id: dataset._id,
          type: dataset.type,
          teamId: dataset.teamId,
          name: name ?? dataset.name,
          avatar: avatar ?? dataset.avatar
        },
        changes: configAuditLogs
      })
    );
    return { pending, shouldEnqueueFullSync };
  };

  const includeLeaveTaskRepo = supportsTeamMemberLeaveTask();
  const { pending, shouldEnqueueFullSync } = await runInTransaction(
    (tx) => onUpdate(tx),
    withMongoCommitTimeout(
      includeLeaveTaskRepo
        ? [
            DatasetRepoToken,
            DatasetCollectionRepoToken,
            ResourcePermissionRepoToken,
            S3TtlRepoToken,
            TeamMemberLeaveTaskRepoToken
          ]
        : [
            DatasetRepoToken,
            DatasetCollectionRepoToken,
            ResourcePermissionRepoToken,
            S3TtlRepoToken
          ]
    )
  );

  if (pending?.task)
    await runPermissionSwitch(
      { teamId: datasetTeamId, datasetId: String(id) },
      { task: pending.task, items: pending.items }
    );
  if (typeof autoSync === 'boolean') await refreshDatasetSyncSchedule(String(id));

  // 刚开启同步时补一轮全量：存量 collection 还没有任何外部快照。
  // 入队在提交后执行，避免事务回滚却把任务发出去。
  if (shouldEnqueueFullSync) {
    await enqueueDatasetPermissionSync({ datasetId: String(id) });
  }
}
export default NextAPI(handler);

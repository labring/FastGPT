import { successMarkerCache } from '@fastgpt/dal/redis/caches';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type { InvokeSessionType } from '../../invoke/type';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { EvalItemRepoToken } from '@fastgpt/dal/db/repos/evalItem/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { getAudioTokens, getSTTSeconds } from '../../../core/ai/audio/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken, findLegacyTeamUsage } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import type { IncrementUsageItemWriteInput } from '@fastgpt/dal/db/repos/usageItem/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { AIModelDataType, STTModelDataType } from '@fastgpt/global/core/ai/model/schema';
import {
  STTBillableUsageSchema,
  type STTBillableUsageType
} from '@fastgpt/global/core/ai/audio/type';
import { calculateModelPrice, resolveSTTPricing } from '@fastgpt/global/core/ai/model/pricing';
import {
  type ChatNodeUsageType,
  type ModelCallUsage
} from '@fastgpt/global/support/wallet/bill/type';
import type { ConcatUsageProps } from '@fastgpt/global/support/wallet/usage/api';
import { TrainingUsageTypeSchema } from '@fastgpt/global/support/wallet/usage/task';
import {
  TeamUsageOriginSchema,
  type TeamUsageOrigin
} from '@fastgpt/global/support/wallet/usage/origin';
import {
  runChannels,
  UsageItemTypeEnum,
  UsageSourceEnum
} from '@fastgpt/global/support/wallet/usage/constants';
import {
  getUsedCacheTokens,
  modelCallCharges,
  usageTokens,
  summarizeUsage
} from '@fastgpt/global/support/wallet/usage/tools';
import { newUsageEvent, submitUsage, submitNewUsage } from './submit';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { formatModelChars2Points } from './utils';

export const createPdfParseUsage = async ({
  teamId,
  tmbId,
  pages,
  datasetId,
  usageId
}: {
  teamId: string;
  tmbId: string;
  pages: number;
  datasetId?: string;
  usageId?: string;
}) => {
  const unitPrice = getSystemInstanceConfig().providers.documentParse.customPdf.price;
  const totalPoints = pages * unitPrice;

  if (usageId) {
    await submitUsage({
      ...newUsageEvent(),
      detailMode: 'append',
      teamId,
      usageId,
      items: [
        {
          itemType: UsageItemTypeEnum.pdfParse,
          moduleName: i18nT('account_usage:pdf_enhanced_parse'),
          amount: totalPoints,
          pages
        }
      ]
    });
  } else {
    await submitNewUsage({
      teamId,
      tmbId,
      appName: i18nT('account_usage:pdf_enhanced_parse'),
      totalPoints,
      ...TeamUsageOriginSchema.parse({
        usageCategory: 'dataset',
        usageScene: 'fileParse',
        sourceChannel: 'internal',
        source: UsageSourceEnum.pdfParse,
        ...(datasetId
          ? { datasetId, relatedObjectType: 'dataset', relatedObjectId: datasetId }
          : {})
      }),
      list: [
        {
          itemType: UsageItemTypeEnum.pdfParse,
          moduleName: i18nT('account_usage:pdf_enhanced_parse'),
          amount: totalPoints,
          pages
        }
      ]
    });
  }
};
export const pushLLMTrainingUsage = async (
  {
    teamId,
    model,
    calls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    usageId,
    type
  }: {
    teamId: string;
    model: AIModelDataType;
    calls?: ModelCallUsage[];
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    usageId: string;
    type: UsageItemTypeEnum;
  },
  { event, tx }: { event: ReturnType<typeof newUsageEvent>; tx: DbSession }
) => {
  // Compute points
  const { modelId, totalPoints } = formatModelChars2Points({
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens
  });

  const [first, ...rest] = modelCallCharges(
    { calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens },
    totalPoints
  ).map(({ totalPoints: amount, ...meter }) => ({
    itemType: TrainingUsageTypeSchema.parse(type),
    modelId,
    amount,
    ...meter
  }));
  if (first)
    await submitUsage(
      { ...event, teamId, usageId, detailMode: 'aggregate', items: [first, ...rest] },
      { tx }
    );

  return { totalPoints };
};

/**
 * 运行入口由鉴权后的目标和服务端执行模式确定。客户端传回的续跑单还须匹配原成员、对象和场景。
 */
export const createChatUsageRecord = async ({
  appName,
  teamId,
  tmbId,
  usageId,
  ...origin
}: { appName: string; teamId: string; tmbId: string; usageId?: string } & TeamUsageOrigin) => {
  const repo = injectRepo(UsageRepoToken);
  const parsedOrigin = TeamUsageOriginSchema.parse(origin);
  if (usageId) {
    const bill = repo.findTeamUsage
      ? await repo.findTeamUsage({ teamId, usageId })
      : await runInTransaction(
          (tx) =>
            findLegacyTeamUsage(repo, { teamId, usageId, scope: { kind: 'self', tmbId }, tx }),
          { repos: [UsageRepoToken], readConsistency: 'snapshot' }
        );
    if (
      !bill ||
      bill.tmbId !== normalizeEntityId(tmbId) ||
      bill.appId !== parsedOrigin.appId ||
      bill.skillId !== parsedOrigin.skillId ||
      (bill.usageCategory
        ? bill.usageCategory !== parsedOrigin.usageCategory ||
          bill.usageScene !== parsedOrigin.usageScene ||
          bill.relatedObjectType !== parsedOrigin.relatedObjectType ||
          bill.relatedObjectId !== parsedOrigin.relatedObjectId ||
          bill.sourceChannel !== parsedOrigin.sourceChannel
        : bill.source !== parsedOrigin.source)
    )
      throw new Error('Invalid usage owner or target');
    return bill._id;
  }
  const created = await repo.create({
    data: {
      teamId,
      tmbId,
      appName,
      totalPoints: 0,
      ...parsedOrigin
    }
  });
  return created._id;
};

/** 按服务端运行模式决定场景，正式使用另记已鉴权的渠道。 */
export const getChatUsageOrigin = ({
  appId,
  skillId,
  source,
  debug,
  isWorkflowTool,
  relatedObjectName
}: {
  appId?: string;
  skillId?: string;
  source: UsageSourceEnum;
  debug?: boolean;
  isWorkflowTool?: boolean;
  relatedObjectName?: string;
}): TeamUsageOrigin => {
  if (skillId)
    return TeamUsageOriginSchema.parse({
      usageCategory: 'debug',
      usageScene: 'skill',
      skillId,
      source: 'fastgpt',
      sourceChannel: 'web',
      relatedObjectType: 'skill',
      relatedObjectId: skillId,
      relatedObjectName
    });
  if (debug)
    return TeamUsageOriginSchema.parse({
      usageCategory: 'debug',
      usageScene: isWorkflowTool ? 'tool' : 'app',
      sourceChannel: 'web',
      relatedObjectType: isWorkflowTool ? 'tool' : 'app',
      relatedObjectId: appId,
      relatedObjectName,
      appId,
      source
    });
  if (!appId || !(source in runChannels)) throw new Error('Invalid application usage channel');
  const channels: Partial<Record<UsageSourceEnum, string>> = runChannels;
  return TeamUsageOriginSchema.parse({
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    sourceChannel: channels[source],
    relatedObjectType: 'app',
    relatedObjectId: appId,
    relatedObjectName,
    appId,
    source
  });
};

/** 工作流回调和工具反向调用共用生成明细，成功次数仅由评测执行器登记。 */
export const toEvaluationGenerationItem = (row: ChatNodeUsageType) => ({
  itemType: UsageItemTypeEnum.evaluation_generateAnswer as const,
  modelId: row.modelId,
  amount: row.totalPoints,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  totalTokens: usageTokens(row),
  cacheReadTokens: row.cacheReadTokens,
  cacheCreationTokens: row.cacheCreationTokens
});
/** 相关对象只取本次扣费项的直接目标。 */
const getChargeTarget = (item: ChatNodeUsageType) => {
  if (item.itemType === UsageItemTypeEnum.pdfParse) return {};
  if (item.itemType === UsageItemTypeEnum.appCall)
    return { relatedObjectType: 'app' as const, relatedObjectId: item.appId };
  if (item.datasetId)
    return { relatedObjectType: 'dataset' as const, relatedObjectId: item.datasetId };
  if (item.toolId) return { relatedObjectType: 'tool' as const, relatedObjectId: item.toolId };
  return {};
};

/** 反向调用和评测执行器可能跨进程。按本次认领隔离标记，重试接管不继承成功数。 */
export const getEvaluationModelMarker = (
  teamId: string,
  {
    usageId,
    id,
    claimToken
  }: Pick<NonNullable<InvokeSessionType['evaluation']>, 'usageId' | 'id' | 'claimToken'>
) => ({
  scope: 'evaluation-reverse-model',
  segments: [teamId, usageId, id, hashStr(claimToken)]
});

export const pushChatItemUsage = async (
  {
    teamId,
    usageId,
    nodeUsages,
    parentCharge,
    evaluation
  }: {
    teamId: string;
    usageId: string;
    nodeUsages: ChatNodeUsageType[];
    parentCharge?: InvokeSessionType['parentCharge'];
    evaluation?: InvokeSessionType['evaluation'];
  },
  event = newUsageEvent()
) => {
  if (parentCharge?.waivePoints)
    nodeUsages = nodeUsages.map((item) => ({ ...item, totalPoints: 0 }));
  if (evaluation) {
    // 反向调用在工具服务返回前独立上报，只有仍持有该样本租约的执行可登记。成功数由生成提交负责。
    const { usageId: orderId, ...lease } = evaluation;
    if (usageId !== orderId) throw new Error('Evaluation usage mismatch');
    const [first, ...rest] = nodeUsages.map(toEvaluationGenerationItem);
    if (!first) return;
    return runInTransaction(
      async (tx) => {
        if (!(await injectRepo(EvalItemRepoToken).renewItemLease({ ...lease, tx }))) return;
        await submitUsage(
          { ...event, teamId, usageId, detailMode: 'aggregate', items: [first, ...rest] },
          { tx }
        );
        // 只提示本次认领有模型用量，不参与扣费。覆盖工作流续租期间，回滚时不写标记。
        if (nodeUsages.some((row) => row.modelId)) {
          tx.afterCommit(() =>
            successMarkerCache.mark({
              params: getEvaluationModelMarker(teamId, evaluation),
              ttlMs: 24 * 60 * 60 * 1000
            })
          );
        }
      },
      { repos: [EvalItemRepoToken, UsageTaskRepoToken] }
    );
  }
  // 反向调用直接登记到最外层的父行，回调与父流程各自只带自己的增量。
  if (parentCharge && nodeUsages.length)
    nodeUsages = [
      {
        ...parentCharge,
        totalPoints: nodeUsages.reduce((sum, row) => sum + row.totalPoints, 0),
        ...summarizeUsage(nodeUsages)
      }
    ];
  const items = nodeUsages.map((item) => ({
    summaryId: item.summaryId,
    itemType: item.itemType,
    ...getChargeTarget(item),
    totalTokens: usageTokens(item),
    moduleName: item.moduleName,
    amount: item.totalPoints,
    modelId: item.modelId,
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    cacheReadTokens: item.cacheReadTokens,
    cacheCreationTokens: item.cacheCreationTokens,
    pages: item.pages
  }));
  const [first, ...rest] = items;
  if (first)
    await submitUsage({
      ...event,
      detailMode: 'append',
      teamId,
      usageId,
      items: [first, ...rest]
    });
};

/** 同步回调立即启动登记，在所属运行结束前统一等待并向上抛出登记错误。 */
export const createUsageSink = (teamId: string, { usageId }: { usageId: string }) => {
  const pending: Promise<void>[] = [];
  let failure: unknown;
  return {
    push: (nodeUsages: ChatNodeUsageType[]) => {
      pending.push(
        pushChatItemUsage({
          teamId,
          usageId,
          nodeUsages
        }).catch((error) => {
          failure = error;
        })
      );
    },
    flush: async () => {
      await Promise.all(pending);
      if (failure) throw failure;
    }
  };
};

/**
 * 使用本次实际模型及明确的秒数/Tokens 用量生成账单，不重新查询默认模型。
 * 价格类型与用量不一致属于内部错误；上游缺失用量应由适配器转为同口径的 0。
 * 明细保留真实上游数量，显式时长响应只记录秒数，不改变模型的定价方式。
 */
export const pushSTTUsage = async ({
  teamId,
  tmbId,
  model,
  usage,
  appId,
  skillId,
  relatedObjectName,
  upstream,
  source
}: {
  teamId: string;
  tmbId: string;
  model: STTModelDataType;
  usage: STTBillableUsageType;
  source: UsageSourceEnum;
  appId?: string;
  skillId?: string;
  relatedObjectName?: string;
  upstream?: Parameters<typeof getAudioTokens>[0];
}) => {
  const pricing = resolveSTTPricing(model.pricing);
  const billableUsage = STTBillableUsageSchema.parse(usage);
  if (pricing.type !== billableUsage.type)
    throw new Error('STT pricing and usage types do not match');
  const { totalPoints } = calculateModelPrice({ config: model, sttUsage: billableUsage });

  const name = i18nT('common:support.wallet.usage.Whisper');

  await submitNewUsage({
    teamId,
    tmbId,
    appName: name,
    totalPoints,
    ...TeamUsageOriginSchema.parse({
      usageCategory: 'stt',
      source,
      appId,
      skillId,
      usageScene: 'stt',
      sourceChannel: 'internal',
      relatedObjectType: skillId ? 'skill' : appId ? 'app' : undefined,
      relatedObjectId: skillId ?? appId,
      relatedObjectName
    }),
    list: [
      {
        moduleName: name,
        amount: totalPoints,
        itemType: UsageItemTypeEnum.stt,
        modelId: model.modelId,
        ...(billableUsage.type === 'duration'
          ? { duration: billableUsage.seconds }
          : upstream?.type === 'duration' && { duration: getSTTSeconds(upstream.seconds) }),
        ...getAudioTokens(upstream)
      }
    ]
  });
};

type TrainingUsageModelIds = {
  vectorModelId: string;
  agentModelId?: string;
  vllmModelId?: string;
};

const trainingUsageItemNames = {
  [UsageItemTypeEnum.training_vector]: i18nT('account_usage:embedding_index'),
  [UsageItemTypeEnum.training_paragraph]: i18nT('account_usage:llm_paragraph'),
  [UsageItemTypeEnum.training_qa]: i18nT('account_usage:qa'),
  [UsageItemTypeEnum.training_autoIndex]: i18nT('account_usage:auto_index'),
  [UsageItemTypeEnum.training_imageIndex]: i18nT('account_usage:image_index'),
  [UsageItemTypeEnum.training_imageParse]: i18nT('account_usage:image_parse'),
  [UsageItemTypeEnum.training_audioParse]: i18nT('account_usage:audio_parse'),
  [UsageItemTypeEnum.training_videoParse]: i18nT('account_usage:video_parse')
};

/** 构造 DB 无关的训练用量累加输入；模型可以在建单后变更，因此按实际模型按需补建明细。 */
export const buildUsageItemIncrementInput = ({
  teamId,
  usageId,
  itemType,
  modelId,
  totalPoints,
  totalTokens,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  charsLength,
  duration,
  pages,
  count
}: ConcatUsageProps): IncrementUsageItemWriteInput => {
  const names: Partial<Record<UsageItemTypeEnum, string>> = trainingUsageItemNames;
  const upsertName = modelId ? names[itemType] : undefined;
  const usedCacheReadTokens = getUsedCacheTokens(cacheReadTokens);
  const usedCacheCreationTokens = getUsedCacheTokens(cacheCreationTokens);

  return {
    teamId: String(teamId),
    usageId: String(usageId),
    itemType,
    ...(upsertName !== undefined ? { modelId: String(modelId), upsertName } : {}),
    amountDelta: totalPoints,
    ...(totalTokens !== undefined ? { totalTokensDelta: totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokensDelta: inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokensDelta: outputTokens } : {}),
    ...(usedCacheReadTokens !== undefined ? { cacheReadTokensDelta: usedCacheReadTokens } : {}),
    ...(usedCacheCreationTokens !== undefined
      ? { cacheCreationTokensDelta: usedCacheCreationTokens }
      : {}),
    ...(charsLength !== undefined ? { charsLengthDelta: charsLength } : {}),
    ...(duration !== undefined ? { durationDelta: duration } : {}),
    ...(pages !== undefined ? { pagesDelta: pages } : {}),
    ...(count !== undefined ? { countDelta: count } : {})
  };
};

export type TrainingUsageModelRef = { modelId: string } | { model: string };

/** 统一业务建单、补齐明细与历史迁移的六类训练计费项定义，按调用方传入的模型引用形态保留字段类型。 */
export const buildTrainingUsageItems = <T extends TrainingUsageModelRef>({
  teamId,
  usageId,
  vector,
  agent,
  vlm
}: {
  teamId: string;
  usageId: string;
  vector: T;
  agent?: T;
  vlm?: T;
}) => [
  {
    teamId,
    usageId,
    itemType: UsageItemTypeEnum.training_vector,
    name: trainingUsageItemNames[UsageItemTypeEnum.training_vector],
    ...vector,
    amount: 0,
    inputTokens: 0
  },
  ...(agent
    ? [
        {
          teamId,
          usageId,
          itemType: UsageItemTypeEnum.training_paragraph,
          name: trainingUsageItemNames[UsageItemTypeEnum.training_paragraph],
          ...agent,
          amount: 0,
          inputTokens: 0,
          outputTokens: 0
        },
        {
          teamId,
          usageId,
          itemType: UsageItemTypeEnum.training_qa,
          name: trainingUsageItemNames[UsageItemTypeEnum.training_qa],
          ...agent,
          amount: 0,
          inputTokens: 0,
          outputTokens: 0
        },
        {
          teamId,
          usageId,
          itemType: UsageItemTypeEnum.training_autoIndex,
          name: trainingUsageItemNames[UsageItemTypeEnum.training_autoIndex],
          ...agent,
          amount: 0,
          inputTokens: 0,
          outputTokens: 0
        }
      ]
    : []),
  ...(vlm
    ? [
        {
          teamId,
          usageId,
          itemType: UsageItemTypeEnum.training_imageIndex,
          name: trainingUsageItemNames[UsageItemTypeEnum.training_imageIndex],
          ...vlm,
          amount: 0,
          inputTokens: 0,
          outputTokens: 0
        },
        {
          teamId,
          usageId,
          itemType: UsageItemTypeEnum.training_imageParse,
          name: trainingUsageItemNames[UsageItemTypeEnum.training_imageParse],
          ...vlm,
          amount: 0,
          inputTokens: 0,
          outputTokens: 0
        }
      ]
    : [])
];

/** 统一业务建单与补齐明细的训练计费项（运行时严格使用模型 ID）。 */
export const getTrainingUsageItems = ({
  teamId,
  usageId,
  vectorModelId,
  agentModelId,
  vllmModelId
}: TrainingUsageModelIds & { teamId: string; usageId: string }) =>
  buildTrainingUsageItems({
    teamId,
    usageId,
    vector: { modelId: vectorModelId },
    ...(agentModelId ? { agent: { modelId: agentModelId } } : {}),
    ...(vllmModelId ? { vlm: { modelId: vllmModelId } } : {})
  });

/** 文档账单绑定或追加工作时，在同一事务内按阶段和模型补齐预建明细。 */
export const ensureTrainingUsageItems = async (
  input: TrainingUsageModelIds & { teamId: string } & (
      | { usageId: string }
      | { usageIds: readonly string[] }
    ),
  tx?: DbSession
): Promise<void> => {
  if (!tx) {
    return runInTransaction((tx) => ensureTrainingUsageItems(input, tx), {
      repos: [UsageRepoToken, UsageItemRepoToken]
    });
  }
  const teamId = String(input.teamId);
  const ids = 'usageIds' in input ? input.usageIds : [input.usageId];
  const usageIds = [...new Set(ids.map((id) => normalizeEntityId(String(id))))];
  if (!usageIds.length) return;

  const usageItemRepo = injectRepo(UsageItemRepoToken);
  const keys = await usageItemRepo.listTrainingKeysByUsageIds({ teamId, usageIds, tx });
  const existingByUsage = Map.groupBy(keys, (key) => key.usageId);

  const missing = usageIds.flatMap((usageId) => {
    const existing = existingByUsage.get(usageId) ?? [];
    return getTrainingUsageItems({ ...input, teamId, usageId }).filter(
      ({ itemType, modelId }) =>
        !existing.some(
          (item) => item.itemType === itemType && item.modelId === normalizeEntityId(modelId)
        )
    );
  });
  if (!missing.length) return;

  // 仅锁有缺项的父账单，每张一次。并发结算若已创建明细，写冲突会让本批事务重读。
  const parents = [...new Set(missing.map(({ usageId }) => usageId))];
  const matched = await injectRepo(UsageRepoToken).bulkIncrementPoints({
    items: parents.map((usageId) => ({
      teamId,
      usageId,
      totalPointsDelta: 0,
      bumpVersion: true,
      touchTime: false
    })),
    tx
  });
  if (matched !== parents.length) throw new Error('Document training usage no longer exists');
  await usageItemRepo.createMany({ items: missing, tx });
};

export const createTrainingUsage = async ({
  teamId,
  tmbId,
  appName,
  billSource,
  datasetId,
  trainingCollectionId,
  vectorModelId,
  agentModelId,
  vllmModelId,
  tx
}: {
  teamId: string;
  tmbId: string;
  appName: string;
  billSource: UsageSourceEnum.training;
  datasetId: string;
  trainingCollectionId?: string;

  vectorModelId: string;
  agentModelId?: string;
  vllmModelId?: string;
  tx?: DbSession;
}): Promise<{ usageId: string }> => {
  const create = async (tx: DbSession) => {
    const relatedObjectName = (
      await injectRepo(DatasetRepoToken).findNameById({ id: datasetId, teamId, tx })
    )?.name;
    const created = await injectRepo(UsageRepoToken).create({
      data: {
        teamId: String(teamId),
        tmbId: String(tmbId),
        source: billSource,
        datasetId,
        usageCategory: 'dataset',
        sourceChannel: 'internal',
        relatedObjectType: 'dataset',
        relatedObjectId: datasetId,
        usageScene: 'training',
        relatedObjectName,
        appName,
        ...(trainingCollectionId ? { trainingCollectionId: String(trainingCollectionId) } : {}),
        totalPoints: 0
      },
      tx
    });
    await injectRepo(UsageItemRepoToken).createMany({
      items: getTrainingUsageItems({
        teamId: String(teamId),
        usageId: created._id,
        vectorModelId,
        agentModelId,
        vllmModelId
      }),
      tx
    });

    return { usageId: created._id };
  };
  return tx
    ? create(tx)
    : runInTransaction(create, { repos: [DatasetRepoToken, UsageRepoToken, UsageItemRepoToken] });
};

/** 批量建立文档训练账单，明细和账户由调用方事务一起提交。 */
export const createTrainingUsages = async (
  {
    teamId,
    tmbId,
    bills,
    datasetId,
    usageScene,
    ...models
  }: TrainingUsageModelIds & {
    teamId: string;
    tmbId: string;
    datasetId: string;
    usageScene: 'training' | 'indexBuild';
    bills: { appName: string; trainingCollectionId: string }[];
  },
  tx?: DbSession
): Promise<string[]> => {
  if (bills.length === 0) return [];
  if (!tx) {
    return runInTransaction(
      (tx) => createTrainingUsages({ teamId, tmbId, bills, datasetId, usageScene, ...models }, tx),
      {
        repos: [DatasetRepoToken, UsageRepoToken, UsageItemRepoToken]
      }
    );
  }
  const usageRepo = injectRepo(UsageRepoToken);
  const usageItemRepo = injectRepo(UsageItemRepoToken);
  const ids: string[] = [];
  const relatedObjectName = (
    await injectRepo(DatasetRepoToken).findNameById({ id: datasetId, teamId, tx })
  )?.name;
  const batchSize = 1000;

  for (let offset = 0; offset < bills.length; offset += batchSize) {
    const usageIds = await usageRepo.createMany({
      items: bills.slice(offset, offset + batchSize).map((bill) => ({
        appName: bill.appName,
        trainingCollectionId: String(bill.trainingCollectionId),
        teamId: String(teamId),
        tmbId: String(tmbId),
        source: UsageSourceEnum.training,
        usageCategory: 'dataset',
        sourceChannel: 'internal',
        relatedObjectType: 'dataset',
        relatedObjectId: datasetId,
        usageScene,
        relatedObjectName,
        datasetId,
        totalPoints: 0
      })),
      tx
    });
    await usageItemRepo.createMany({
      items: usageIds.flatMap((usageId) =>
        getTrainingUsageItems({ teamId: String(teamId), usageId, ...models })
      ),
      tx
    });
    ids.push(...usageIds);
  }

  return ids;
};

// 评测、主单与生成和评分两行在创建事务中一起提交。
export const createEvaluationUsage = async ({
  teamId,
  tmbId,
  appName,
  appId,
  evaluationId,
  evalModelId,
  evaluationName,
  tx
}: {
  teamId: string;
  tmbId: string;
  appName: string;
  appId: string;
  evaluationId: string;
  evalModelId: string;
  evaluationName: string;
  tx: DbSession;
}) => {
  const { _id: usageId } = await injectRepo(UsageRepoToken).create({
    data: {
      teamId,
      tmbId,
      appName,
      appId,
      relatedObjectId: evaluationId,
      relatedObjectType: 'evaluation',
      relatedObjectName: evaluationName,
      sourceChannel: 'internal',
      source: UsageSourceEnum.evaluation,
      usageCategory: 'evaluation',
      usageScene: 'evaluation',
      totalPoints: 0
    },
    tx
  });
  await injectRepo(UsageItemRepoToken).createMany({
    tx,
    items: [
      {
        teamId,
        usageId,
        itemType: UsageItemTypeEnum.evaluation_generateAnswer,
        name: i18nT('account_usage:generate_answer'),
        amount: 0,
        count: 0
      },
      {
        teamId,
        usageId,
        itemType: UsageItemTypeEnum.evaluation_answerAccuracy,
        modelId: evalModelId,
        name: i18nT('account_usage:answer_accuracy'),
        amount: 0
      }
    ]
  });
  return { usageId };
};

import type { InvokeSessionType } from '../../invoke/type';
import { EvalItemRepoToken } from '@fastgpt/dal/db/repos/evalItem/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { getAudioTokens } from '../../../core/ai/audio/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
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
import { type ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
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
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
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
      ...(datasetId
        ? {
            usageCategory: 'dataset' as const,
            usageSubcategory: 'preview' as const,
            datasetId,
            source: UsageSourceEnum.pdfParse as const
          }
        : { source: UsageSourceEnum.pdfParse as const }),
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
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    usageId,
    type
  }: {
    teamId: string;
    model: AIModelDataType;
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

  await submitUsage(
    {
      ...event,
      teamId,
      usageId,
      detailMode: 'aggregate',
      items: [
        {
          itemType: TrainingUsageTypeSchema.parse(type),
          modelId,
          amount: totalPoints,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens
        }
      ]
    },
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
  if (usageId) {
    const bill = await repo.findTeamUsage({ teamId, usageId });
    if (
      !bill ||
      bill.tmbId !== normalizeEntityId(tmbId) ||
      bill.appId !== (origin.appId ? normalizeEntityId(origin.appId) : undefined) ||
      bill.skillId !== (origin.skillId ? normalizeEntityId(origin.skillId) : undefined) ||
      (bill.usageCategory
        ? bill.usageCategory !== origin.usageCategory ||
          bill.usageSubcategory !== origin.usageSubcategory
        : bill.source !== origin.source)
    )
      throw new Error('Invalid usage owner or target');
    return bill._id;
  }
  const created = await repo.create({
    data: { teamId, tmbId, appName, totalPoints: 0, ...origin }
  });
  return created._id;
};

/** 只按已验证的入口映射正式运行的二级分类。 */
export const getChatUsageOrigin = ({
  appId,
  skillId,
  source,
  debug,
  isWorkflowTool
}: {
  appId?: string;
  skillId?: string;
  source: UsageSourceEnum;
  debug?: boolean;
  isWorkflowTool?: boolean;
}): TeamUsageOrigin => {
  if (skillId)
    return { usageCategory: 'debug', usageSubcategory: 'skill', skillId, source: 'fastgpt' };
  if (debug)
    return TeamUsageOriginSchema.parse({
      usageCategory: 'debug',
      usageSubcategory: isWorkflowTool ? 'appTool' : 'appChat',
      appId,
      source
    });
  if (!appId || !(source in runChannels)) throw new Error('Invalid application usage channel');
  const channels: Partial<Record<UsageSourceEnum, string>> = runChannels;
  return TeamUsageOriginSchema.parse({
    usageCategory: 'appRun',
    usageSubcategory: channels[source],
    appId,
    source
  });
};

/** 工作流回调和工具反向调用共用生成明细，成功次数仅由评测执行器登记。 */
export const toEvaluationGenerationItem = ({
  modelId,
  totalPoints,
  inputTokens,
  outputTokens,
  totalTokens,
  cacheReadTokens,
  cacheCreationTokens
}: ChatNodeUsageType) => {
  if (!modelId) throw new Error('Missing evaluation model');
  return {
    itemType: UsageItemTypeEnum.evaluation_generateAnswer as const,
    modelId,
    amount: totalPoints,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens === undefined && outputTokens === undefined ? totalTokens : undefined,
    cacheReadTokens,
    cacheCreationTokens
  };
};
export const pushChatItemUsage = async (
  {
    teamId,
    usageId,
    nodeUsages,
    evaluation
  }: {
    teamId: string;
    usageId: string;
    nodeUsages: ChatNodeUsageType[];
    evaluation?: InvokeSessionType['evaluation'];
  },
  event = newUsageEvent()
) => {
  if (evaluation) {
    // 反向调用在工具服务返回前独立上报，只有仍持有该样本租约的执行可登记。成功数由生成提交负责。
    const { usageId: orderId, ...lease } = evaluation;
    if (usageId !== orderId) throw new Error('Evaluation usage mismatch');
    const [first, ...rest] = nodeUsages.map(toEvaluationGenerationItem);
    if (!first) return;
    return runInTransaction(
      async (tx) => {
        if (
          !(await injectRepo(EvalItemRepoToken).renewItemLease({
            ...lease,
            claimModelId: first.modelId,
            tx
          }))
        )
          return;
        await submitUsage(
          { ...event, teamId, usageId, detailMode: 'aggregate', items: [first, ...rest] },
          { tx }
        );
      },
      { repos: [EvalItemRepoToken, UsageTaskRepoToken] }
    );
  }
  const items = nodeUsages.map((item) => ({
    itemType: item.itemType,
    toolId: item.toolId,
    datasetId: item.datasetId,
    totalTokens:
      item.inputTokens === undefined && item.outputTokens === undefined
        ? item.totalTokens
        : undefined,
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
export const createUsageSink = (
  teamId: string,
  {
    usageId,
    assistant
  }: {
    usageId: string;
    assistant?: UsageItemTypeEnum.agentHelper | UsageItemTypeEnum.workflowBuilder;
  }
) => {
  const pending: Promise<void>[] = [];
  let failure: unknown;
  return {
    push: (nodeUsages: ChatNodeUsageType[]) => {
      pending.push(
        pushChatItemUsage({
          teamId,
          usageId,
          nodeUsages: assistant
            ? nodeUsages.map((item) =>
                item.itemType === UsageItemTypeEnum.agentCall
                  ? { ...item, itemType: assistant }
                  : item
              )
            : nodeUsages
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
 * 明细只记录本次计费用量与金额，不重复保存价格；即使数量为 0 也保留所选用量字段。
 */
export const pushSTTUsage = async ({
  teamId,
  tmbId,
  model,
  usage,
  appId,
  skillId,
  upstream,
  debug,
  source
}: {
  teamId: string;
  tmbId: string;
  model: STTModelDataType;
  usage: STTBillableUsageType;
  source: UsageSourceEnum;
  appId?: string;
  skillId?: string;
  debug?: boolean;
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
      sourceChannel: skillId ? 'skill' : debug && source === 'fastgpt' ? 'appChat' : undefined
    }),
    list: [
      {
        moduleName: name,
        amount: totalPoints,
        itemType: UsageItemTypeEnum.stt,
        modelId: model.modelId,
        ...(billableUsage.type === 'duration' ? { duration: billableUsage.seconds } : {}),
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
  const names: Partial<Record<UsageItemTypeEnum, string>> = {
    ...trainingUsageItemNames,
    [UsageItemTypeEnum.synonymRebuild]: i18nT('account_usage:synonym_rebuild'),
    [UsageItemTypeEnum.evaluation_generateAnswer]: i18nT('account_usage:generate_answer'),
    [UsageItemTypeEnum.evaluation_answerAccuracy]: i18nT('account_usage:answer_accuracy')
  };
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
    ...(charsLength ? { charsLengthDelta: charsLength } : {}),
    ...(duration ? { durationDelta: duration } : {}),
    ...(pages ? { pagesDelta: pages } : {}),
    ...(count ? { countDelta: count } : {})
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
    const created = await injectRepo(UsageRepoToken).create({
      data: {
        teamId: String(teamId),
        tmbId: String(tmbId),
        source: billSource,
        datasetId,
        usageCategory: 'dataset',
        usageSubcategory: 'training',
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
    : runInTransaction(create, { repos: [UsageRepoToken, UsageItemRepoToken] });
};

/** 批量建立文档训练账单，明细和账户由调用方事务一起提交。 */
export const createTrainingUsages = async (
  {
    teamId,
    tmbId,
    bills,
    datasetId,
    usageSubcategory,
    ...models
  }: TrainingUsageModelIds & {
    teamId: string;
    tmbId: string;
    datasetId: string;
    usageSubcategory: 'training' | 'rebuild';
    bills: { appName: string; trainingCollectionId: string }[];
  },
  tx?: DbSession
): Promise<string[]> => {
  if (bills.length === 0) return [];
  if (!tx) {
    return runInTransaction(
      (tx) =>
        createTrainingUsages({ teamId, tmbId, bills, datasetId, usageSubcategory, ...models }, tx),
      {
        repos: [UsageRepoToken, UsageItemRepoToken]
      }
    );
  }
  const usageRepo = injectRepo(UsageRepoToken);
  const usageItemRepo = injectRepo(UsageItemRepoToken);
  const ids: string[] = [];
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
        usageSubcategory,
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

// 新评测按实际模型建明细，评测和主单由调用方一起提交。
export const createEvaluationUsage = async ({
  teamId,
  tmbId,
  appName,
  appId,
  evaluationId,
  tx
}: {
  teamId: string;
  tmbId: string;
  appName: string;
  appId: string;
  evaluationId: string;
  tx: DbSession;
}) => {
  const { _id: usageId } = await injectRepo(UsageRepoToken).create({
    data: {
      teamId,
      tmbId,
      appName,
      appId,
      evaluationId,
      source: UsageSourceEnum.evaluation,
      usageCategory: 'evaluation',
      usageSubcategory: 'evaluation',
      totalPoints: 0
    },
    tx
  });
  return { usageId };
};

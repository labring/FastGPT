import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import type {
  IncrementUsageItemWriteInput,
  UsageItemTrainingKeyDTO
} from '@fastgpt/dal/db/repos/usageItem/repo.type';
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
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { newUsageEvent, submitUsage, submitNewUsage } from './submit';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { formatModelChars2Points } from './utils';

export const createPdfParseUsage = async ({
  teamId,
  tmbId,
  pages,
  usageId
}: {
  teamId: string;
  tmbId: string;
  pages: number;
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
      items: [{ moduleName: i18nT('account_usage:pdf_enhanced_parse'), amount: totalPoints, pages }]
    });
  } else {
    await submitNewUsage({
      teamId,
      tmbId,
      appName: i18nT('account_usage:pdf_enhanced_parse'),
      totalPoints,
      source: UsageSourceEnum.pdfParse,
      list: [
        {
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

  if (
    type === UsageItemTypeEnum.evaluation_answerAccuracy ||
    type === UsageItemTypeEnum.evaluation_generateAnswer
  )
    throw new Error('Expected training item');
  await submitUsage(
    {
      ...event,
      teamId,
      usageId,
      detailMode: 'aggregate',
      items: [
        {
          itemType: type,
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

/* Create usage, and return usageId */
// Chat
export const createChatUsageRecord = async ({
  appName,
  appId,
  skillId,
  pluginId: _pluginId,
  teamId,
  tmbId,
  source
}: {
  appName: string;
  appId?: string;
  skillId?: string;
  pluginId?: string;
  teamId: string;
  tmbId: string;
  source: UsageSourceEnum;
}) => {
  const created = await injectRepo(UsageRepoToken).create({
    data: {
      teamId: String(teamId),
      tmbId: String(tmbId),
      ...(appId ? { appId: String(appId) } : {}),
      ...(skillId ? { skillId: String(skillId) } : {}),
      appName,
      source,
      totalPoints: 0
    }
  });
  return created._id;
};
export const pushChatItemUsage = async ({
  teamId,
  usageId,
  nodeUsages
}: {
  teamId: string;
  usageId: string;
  nodeUsages: ChatNodeUsageType[];
}) => {
  const items = nodeUsages.map((item) => ({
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
      ...newUsageEvent(),
      detailMode: 'append',
      teamId,
      usageId,
      items: [first, ...rest]
    });
};

/** 同步回调立即启动登记，在所属运行结束前统一等待并向上抛出登记错误。 */
export const createUsageSink = (teamId: string, usageId: string) => {
  const pending: Promise<void>[] = [];
  let failure: unknown;
  return {
    push: (nodeUsages: ChatNodeUsageType[]) => {
      pending.push(
        pushChatItemUsage({ teamId, usageId, nodeUsages }).catch((error) => {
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
  source
}: {
  teamId: string;
  tmbId: string;
  model: STTModelDataType;
  usage: STTBillableUsageType;
  source: UsageSourceEnum;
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
    source,
    list: [
      {
        moduleName: name,
        amount: totalPoints,
        modelId: model.modelId,
        ...(billableUsage.type === 'duration'
          ? { duration: billableUsage.seconds }
          : { inputTokens: billableUsage.inputTokens, outputTokens: billableUsage.outputTokens })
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
  [UsageItemTypeEnum.training_imageParse]: i18nT('account_usage:image_parse')
};

/** 构造 DB 无关的训练用量累加输入；模型可以在建单后变更，因此按实际模型按需补建明细。 */
export const buildUsageItemIncrementInput = ({
  teamId,
  usageId,
  itemType,
  modelId,
  totalPoints,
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
  let existingByUsage: Map<string, UsageItemTrainingKeyDTO[]>;
  if (usageIds.length === 1) {
    const [usageId] = usageIds;
    const keys = await usageItemRepo.listTrainingKeysByUsageId({ teamId, usageId, tx });
    existingByUsage = new Map([[usageId, keys]]);
  } else {
    const keys = await usageItemRepo.listTrainingKeysByUsageIds({ teamId, usageIds, tx });
    existingByUsage = Map.groupBy(keys, (key) => key.usageId);
  }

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
  trainingCollectionId,
  vectorModelId,
  agentModelId,
  vllmModelId,
  tx
}: {
  teamId: string;
  tmbId: string;
  appName: string;
  billSource: UsageSourceEnum;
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
    ...models
  }: TrainingUsageModelIds & {
    teamId: string;
    tmbId: string;
    bills: { appName: string; trainingCollectionId: string }[];
  },
  tx?: DbSession
): Promise<string[]> => {
  if (bills.length === 0) return [];
  if (!tx) {
    return runInTransaction((tx) => createTrainingUsages({ teamId, tmbId, bills, ...models }, tx), {
      repos: [UsageRepoToken, UsageItemRepoToken]
    });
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

// Evaluation
export const createEvaluationUsage = async ({
  teamId,
  tmbId,
  appName,
  modelId
}: {
  teamId: string;
  tmbId: string;
  appName: string;
  modelId: string;
}) => {
  const { usageId } = await runInTransaction(
    async (tx) => {
      const created = await injectRepo(UsageRepoToken).create({
        data: {
          teamId: String(teamId),
          tmbId: String(tmbId),
          appName,
          source: UsageSourceEnum.evaluation,
          totalPoints: 0
        },
        tx
      });
      await injectRepo(UsageItemRepoToken).createMany({
        items: [
          {
            teamId: String(teamId),
            usageId: created._id,
            itemType: UsageItemTypeEnum.evaluation_generateAnswer,
            name: i18nT('account_usage:generate_answer'),
            amount: 0,
            count: 0
          },
          {
            teamId: String(teamId),
            usageId: created._id,
            itemType: UsageItemTypeEnum.evaluation_answerAccuracy,
            name: i18nT('account_usage:answer_accuracy'),
            amount: 0,
            inputTokens: 0,
            outputTokens: 0,
            modelId: String(modelId)
          }
        ],
        tx
      });

      return { usageId: created._id };
    },
    { repos: [UsageRepoToken, UsageItemRepoToken] }
  );

  return { usageId };
};

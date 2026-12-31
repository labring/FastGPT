import { UsageDomainReadSchema } from '@fastgpt/dal/db/repos/usage/repo.type';
import { UsageItemDomainReadSchema } from '@fastgpt/dal/db/repos/usageItem/repo.type';
import { extractMongoBsonNumber } from '@fastgpt/dal/db/mongo/query';
import { getTokenCount } from '@fastgpt/global/support/wallet/usage/tools';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { isNil } from 'lodash-es';
import { Types } from 'mongoose';

export type RecordDoc = { _id: Types.ObjectId } & Record<string, unknown>;
export class UsageMigrationError extends Error {
  constructor(
    readonly id: Types.ObjectId | string,
    reason: string
  ) {
    super(reason);
  }
}

// 固定 4.19 切换时的显示规则，不能随以后新增的来源、模型或扣费项变化。
const internalNames = new Map([
  ['common:support.wallet.usage.Audio Speech', ['tts', 'tts']],
  ['common:support.wallet.usage.Whisper', ['stt', 'stt']],
  ['account_usage:search_test', ['dataset', 'searchTest']],
  ['account_usage:dataset_search', ['dataset', 'searchTest']]
]);
const internalSources = new Map([
  ['training', ['dataset', 'training']],
  ['pdfParse', ['dataset', 'fileParse']],
  ['evaluation', ['evaluation', 'evaluation']],
  ['optimize_prompt', ['buildAssist', 'promptOptimization']],
  ['code_copilot', ['buildAssist', 'codeCopilot']],
  ['assist_generate_skill', ['buildAssist', 'skillGenerate']]
]);
const channels = new Map([
  ['fastgpt', 'web'],
  ['api', 'api'],
  ['shareLink', 'share'],
  ['share', 'share'],
  ['cronJob', 'cronJob'],
  ['feishu', 'feishu'],
  ['wecom', 'wecom'],
  ['wechat', 'wechat'],
  ['official_account', 'official_account'],
  ['dingtalk', 'dingtalk'],
  ['mcp', 'mcp'],
  ['mcp_publish', 'mcp_publish'],
  ['plugin', 'plugin']
]);
const labels = new Set([
  'common:core.app.Question Guide',
  'common:support.wallet.usage.Audio Speech',
  'common:support.wallet.usage.Whisper',
  'common:support.wallet.usage.Optimize Prompt',
  'common:support.wallet.usage.Code Copilot',
  'account_usage:pdf_enhanced_parse',
  'account_usage:embedding_index',
  'account_usage:qa',
  'account_usage:dataset_search',
  'account_usage:search_test',
  'common:core.dataset.training.Auto mode',
  'common:core.module.template.ai_chat'
]);
const aliases = new Set([
  'core.app.Question Guide',
  'support.wallet.usage.Whisper',
  'core.dataset.training.Auto mode'
]);
const charges = new Map([
  ['common:core.app.Question Guide', 26],
  ['common:support.wallet.usage.Audio Speech', 29],
  ['common:support.wallet.usage.Whisper', 30],
  ['common:core.module.template.ai_chat', 11],
  ['account_usage:agent_call', 12],
  ['account_usage:compress_llm_messages', 13],
  ['account_usage:tool_response_compress', 14],
  ['account_usage:embedding_index', 18],
  ['account_usage:rerank', 19],
  ['common:core.module.template.Query extension', 20],
  ['account_usage:ai.query_extension_embedding', 21]
]);

// 去掉十进制表示中无意义的零后比较有效位和指数，不能让 Number 静默舍入金额或计量。
const decimal = (text: string) => {
  const parts = /^([+-]?)(\d*\.?\d*)(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!parts || !/\d/.test(parts[2])) return;
  const [whole, fraction = ''] = parts[2].split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/, '');
  return (
    (parts[1] === '-' ? '-' : '') +
    significant +
    'e' +
    (Number(parts[3] ?? 0) - fraction.length + digits.length - significant.length)
  );
};

const numeric = (raw: unknown) => {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  const value = typeof raw === 'string' ? Number(raw) : extractMongoBsonNumber(raw);
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  if (decimal(String(raw).trim()) === decimal(String(value))) return value;
};

const amount = (row: RecordDoc, field: 'amount' | 'totalPoints') => {
  const raw = row[field];
  if (isNil(raw) && isNil(row.teamId)) return;
  const value = numeric(raw);
  if (value === undefined) throw new UsageMigrationError(row._id, 'Invalid or lossy ' + field);
  // 看板的 Mongo $sum 忽略字符串。把非零字符串变为数值会改变该团队当日消费。
  if (field === 'totalPoints' && typeof raw === 'string' && value !== 0)
    throw new UsageMigrationError(row._id, 'String totalPoints changes daily sum');
  return value;
};

const categories = new Set([
  'appRun',
  'buildAssist',
  'debug',
  'evaluation',
  'dataset',
  'tts',
  'stt',
  'platform'
]);
const origin = (row: RecordDoc) => {
  if (typeof row.usageCategory === 'string' && categories.has(row.usageCategory)) return {};
  const source = typeof row.source === 'string' ? row.source : '';
  const named =
    !row.appId && !row.skillId && typeof row.appName === 'string'
      ? internalNames.get(row.appName)
      : undefined;
  const internal = named ?? internalSources.get(source);
  if (internal)
    return { usageCategory: internal[0], usageScene: internal[1], sourceChannel: 'internal' };
  const sourceChannel = channels.get(source);
  if (!sourceChannel) return {};
  if (source === 'fastgpt' && !row.appId) return { sourceChannel };
  return { usageCategory: 'appRun', usageScene: 'appUsage', sourceChannel };
};

const objectFields = (row: RecordDoc) => {
  const name =
    !row.relatedObjectName && !row.relatedObjectType && typeof row.appName === 'string'
      ? row.appName
      : '';
  const label = aliases.has(name) ? 'common:' + name : name;
  // 只有旧页面实际翻译过的系统键才标记为可翻译；同名用户快照始终按文本显示。
  const snapshot = name
    ? { relatedObjectName: label, ...(labels.has(label) ? { relatedObjectNameIsKey: true } : {}) }
    : {};
  if (row.relatedObjectType || row.relatedObjectId) return snapshot;
  const target =
    row.usageCategory === 'appRun' && row.appId && !row.skillId
      ? 'app'
      : row.usageCategory === 'dataset' && row.datasetId
        ? 'dataset'
        : row.usageScene === 'skillGenerate' && row.skillId && !row.appId
          ? 'skill'
          : undefined;
  return target
    ? { ...snapshot, relatedObjectType: target, relatedObjectId: String(row[target + 'Id']) }
    : snapshot;
};

export const checkOwner = (bill: RecordDoc) => {
  const platform = bill.usageCategory === 'platform';
  if (
    platform
      ? !isNil(bill.teamId) ||
        !isNil(bill.tmbId) ||
        bill.usageScene !== 'chatTitle' ||
        bill.relatedObjectType !== 'platform'
      : !(bill.teamId instanceof Types.ObjectId)
  )
    throw new UsageMigrationError(bill._id, 'Invalid usage owner');
  if (!(bill.time instanceof Date) || !Number.isFinite(bill.time.getTime()))
    throw new UsageMigrationError(bill._id, 'Invalid usage time');
};

type MeterCounts = { invalidMeter: number };
const meter = (raw: unknown, counts?: MeterCounts, duration = false) => {
  const parsed = numeric(raw);
  const value = duration ? parsed : getTokenCount(parsed);
  if (counts && !isNil(raw) && value === undefined) counts.invalidMeter++;
  return value;
};

export const convertBill = (bill: RecordDoc, counts?: MeterCounts) => {
  checkOwner(bill);
  if (!isNil(bill.list) && !Array.isArray(bill.list))
    throw new UsageMigrationError(bill._id, 'Invalid embedded list');
  const inferred = origin(bill);
  const fields = {
    ...inferred,
    ...objectFields({ ...bill, ...inferred }),
    totalPoints: amount(bill, 'totalPoints'),
    totalTokens: meter(bill.totalTokens, counts)
  };
  if (
    bill.usageCategory !== 'platform' &&
    !UsageDomainReadSchema.safeParse({ ...bill, ...fields, list: undefined }).success
  )
    throw new UsageMigrationError(bill._id, 'Unreadable usage');
  // 看板按 Mongo 原生类型求和。即使单笔可转为 Number，Decimal128 改成 Double 也会改变按日合计。
  return bill.totalPoints instanceof Types.Decimal128
    ? { ...fields, totalPoints: bill.totalPoints }
    : fields;
};

const meterFields = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'charsLength',
  'duration',
  'pages',
  'count'
] as const;

export const convertItem = (row: RecordDoc, counts?: MeterCounts) => {
  const name = typeof row.name === 'string' ? row.name : '';
  const meters: Partial<Record<(typeof meterFields)[number], number>> = {};
  for (const field of meterFields) {
    meters[field] = meter(row[field], counts, field === 'duration');
  }
  const original = numeric(row.itemType);
  const typed =
    original !== undefined && Number.isInteger(original) && original >= 1 && original <= 31
      ? original
      : undefined;
  const id =
    row.modelId instanceof Types.ObjectId || typeof row.modelId === 'string'
      ? String(row.modelId)
      : '';
  const itemType =
    typed ??
    (meters.pages !== undefined
      ? 28
      : !id
        ? undefined
        : meters.duration !== undefined
          ? 30
          : meters.charsLength !== undefined
            ? 29
            : charges.get(name));

  // 原始编号决定总量能否从分项恢复。先补编号会使旧向量和未分类的免费行丢失 Token 列。
  let totalTokens = meter(row.totalTokens, counts) ?? meter(row.tokens, counts);
  const { inputTokens, outputTokens } = meters;
  if (
    totalTokens === undefined &&
    inputTokens !== undefined &&
    (typed === undefined || typed === 1)
  ) {
    if (outputTokens !== undefined) totalTokens = meter(inputTokens + outputTokens, counts);
    else if (itemType !== undefined && [1, 18, 19, 21].includes(itemType))
      totalTokens = inputTokens;
  }

  const multiple =
    id === '__multiple__' && itemType !== undefined && [7, 24, 25, 27].includes(itemType);
  const validId = isValidEntityId(id);
  // 训练、评测、父调用及已带同名快照的新行保留模型键，避免复核时改写同期新消费。
  const keepModelKey =
    typed !== undefined && (typed <= 10 || [24, 25, 27].includes(typed) || row.model === id);
  const fields = {
    ...meters,
    name,
    itemType,
    totalTokens,
    tokens: undefined,
    amount: amount(row, 'amount'),
    modelId: validId ? id.toLowerCase() : id && keepModelKey ? id : undefined,
    model:
      typeof row.model === 'string' && row.model
        ? row.model
        : id && !validId && !multiple
          ? id
          : undefined
  };
  if (!isNil(row.teamId) && !UsageItemDomainReadSchema.safeParse({ ...row, ...fields }).success)
    throw new UsageMigrationError(row._id, 'Unreadable usage item');
  return fields;
};

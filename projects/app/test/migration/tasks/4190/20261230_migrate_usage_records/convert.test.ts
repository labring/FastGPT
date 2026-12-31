import { expect, it } from 'vitest';
import { Types } from 'mongoose';
import { convertBill, convertItem } from '@/migration/tasks/4190/usageRecords/convert';

const base = {
  _id: new Types.ObjectId(),
  teamId: new Types.ObjectId(),
  time: new Date(),
  totalPoints: 0
};
const usageId = base._id;
const appId = new Types.ObjectId();
const row = { ...base, _id: new Types.ObjectId(), usageId, name: '回答', amount: 0 };
const pair = { inputTokens: 80, outputTokens: 20 };

it.each([
  ['fastgpt', 'web'],
  ['api', 'api'],
  ['shareLink', 'share'],
  ['share', 'share'],
  ['cronJob', 'cronJob'],
  ['mcp', 'mcp'],
  ['mcp_publish', 'mcp_publish'],
  ['feishu', 'feishu'],
  ['wecom', 'wecom'],
  ['wechat', 'wechat'],
  ['official_account', 'official_account'],
  ['dingtalk', 'dingtalk'],
  ['plugin', 'plugin']
])('preserves %s as a run, even for same-name apps', (source, sourceChannel) => {
  const appName = 'common:support.wallet.usage.Whisper';
  expect(convertBill({ ...base, appId, appName, source })).toMatchObject({
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    sourceChannel,
    relatedObjectId: String(appId),
    relatedObjectName: appName,
    relatedObjectType: 'app',
    relatedObjectNameIsKey: true
  });
});

it.each([
  ['training', 'dataset', 'training'],
  ['pdfParse', 'dataset', 'fileParse'],
  ['evaluation', 'evaluation', 'evaluation'],
  ['optimize_prompt', 'buildAssist', 'promptOptimization'],
  ['code_copilot', 'buildAssist', 'codeCopilot'],
  ['assist_generate_skill', 'buildAssist', 'skillGenerate']
])(
  'classifies %s without using a tested app or collection as the target',
  (source, usageCategory, usageScene) => {
    const fields = convertBill({
      ...base,
      appId,
      trainingCollectionId: new Types.ObjectId(),
      source
    });
    expect(fields).toMatchObject({ usageCategory, usageScene, sourceChannel: 'internal' });
    expect(fields).not.toHaveProperty('relatedObjectId');
  }
);

it.each([
  ['common:support.wallet.usage.Whisper', 'stt', 'stt'],
  ['common:support.wallet.usage.Audio Speech', 'tts', 'tts'],
  ['account_usage:search_test', 'dataset', 'searchTest'],
  ['account_usage:dataset_search', 'dataset', 'searchTest']
])('classifies only the internal %s key', (appName, usageCategory, usageScene) => {
  expect(convertBill({ ...base, appName, source: 'api' })).toMatchObject({
    usageCategory,
    usageScene,
    sourceChannel: 'internal'
  });
  expect(convertBill({ ...base, appName, source: 'fastgpt', skillId: appId })).not.toHaveProperty(
    'usageCategory'
  );
});

it('keeps web-only records, unknown sources, existing objects and translated aliases distinct', () => {
  const appName = 'support.wallet.usage.Whisper';
  const web = convertBill({ ...base, appName, source: 'fastgpt' });
  expect(web).toMatchObject({
    sourceChannel: 'web',
    relatedObjectName: 'common:' + appName,
    relatedObjectNameIsKey: true
  });
  expect(web).not.toHaveProperty('usageCategory');
  expect(convertBill({ ...base, source: 'other' })).not.toHaveProperty('sourceChannel');
  expect(
    convertBill({ ...base, appName, source: 'fastgpt', relatedObjectType: 'app' })
  ).not.toHaveProperty('relatedObjectName');
  expect(
    convertBill({ ...base, appName, relatedObjectName: 'common:' + appName })
  ).not.toHaveProperty('relatedObjectNameIsKey');
  expect(
    convertBill({
      ...base,
      source: 'fastgpt',
      usageCategory: 'debug',
      usageScene: 'app',
      relatedObjectType: 'app',
      appId
    })
  ).not.toHaveProperty('usageCategory');
});

it.each([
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
] as const)('maps %s only with model evidence', (name, itemType) => {
  expect(convertItem({ ...row, name, modelId: 'text-model' })).toMatchObject({
    itemType,
    model: 'text-model',
    modelId: undefined
  });
  expect(convertItem({ ...row, name })).toMatchObject({ itemType: undefined });
});

it('uses explicit zeros, then meter precedence, and computes detail totals before assigning a type', () => {
  expect(convertItem({ ...row, ...pair })).toMatchObject({ totalTokens: 100, itemType: undefined });
  expect(convertItem({ ...row, ...pair, tokens: 0 }).totalTokens).toBe(0);
  expect(convertItem({ ...row, ...pair, totalTokens: 0, tokens: 15 }).totalTokens).toBe(0);
  expect(convertItem({ ...row, ...pair, itemType: 11 }).totalTokens).toBeUndefined();
  expect(convertItem({ ...row, inputTokens: 21, itemType: 1 }).totalTokens).toBe(21);
  expect(convertItem({ ...row, inputTokens: 21 }).totalTokens).toBeUndefined();
  const vector = {
    ...row,
    name: 'account_usage:embedding_index',
    modelId: 'text-model',
    inputTokens: 21
  };
  expect(convertItem(vector)).toMatchObject({ itemType: 18, totalTokens: 21 });
  const speech = { ...vector, charsLength: 0, duration: 0 };
  expect(convertItem(speech).itemType).toBe(30);
  expect(convertItem({ ...speech, pages: 0 }).itemType).toBe(28);
  expect(convertItem({ ...speech, pages: 0, itemType: 6 }).itemType).toBe(6);
  expect(
    convertItem({
      ...row,
      ...pair,
      amount: '0.2',
      inputTokens: '',
      duration: '0x01',
      cacheReadTokens: ' 0 '
    })
  ).toMatchObject({
    amount: 0.2,
    inputTokens: undefined,
    duration: undefined,
    cacheReadTokens: 0,
    totalTokens: undefined
  });
});

it('normalizes BSON and uppercase model IDs, honors snapshots and keeps multi-model summaries', () => {
  for (const modelId of [appId, String(appId).toUpperCase()]) {
    expect(convertItem({ ...row, modelId, model: '当时的模型' })).toMatchObject({
      modelId: String(appId),
      model: '当时的模型'
    });
  }
  for (const itemType of [7, 24, 25, 27]) {
    expect(convertItem({ ...row, itemType, modelId: '__multiple__' })).toMatchObject({
      modelId: '__multiple__',
      model: undefined
    });
  }
});

it('drops only invalid optional counters and never emits an unreadable integer to the API', () => {
  const counts = { invalidMeter: 0 };
  expect(convertBill({ ...base, totalTokens: -1 }, counts).totalTokens).toBeUndefined();
  expect(
    convertItem(
      {
        ...row,
        inputTokens: 1.5,
        outputTokens: 0,
        cacheReadTokens: -1,
        cacheCreationTokens: '0.3',
        count: '1e20',
        duration: '0.5',
        pages: NaN,
        totalTokens: Infinity,
        tokens: 0
      },
      counts
    )
  ).toMatchObject({
    inputTokens: undefined,
    outputTokens: 0,
    cacheReadTokens: undefined,
    cacheCreationTokens: undefined,
    count: undefined,
    duration: 0.5,
    pages: undefined,
    totalTokens: 0
  });
  expect(
    convertItem({ ...row, inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }, counts)
      .totalTokens
  ).toBeUndefined();
  expect(counts.invalidMeter).toBe(8);
});

it('uses the read contract for an unknown category and preserves the known source', () => {
  expect(convertBill({ ...base, appId, source: 'api', usageCategory: 'obsolete' })).toMatchObject({
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    sourceChannel: 'api'
  });
});

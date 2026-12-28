import { setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { hashStr } from '@fastgpt/global/common/string/tools';
import {
  ChunkTriggerConfigTypeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  ParagraphChunkAIModeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { streamDatasetBackupCsvBatches } from '@fastgpt/service/core/dataset/read';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetSchema } from '@fastgpt/global/core/dataset/type';
import { getRootUser } from '@test/datas/users';
import {
  addModelTestModel,
  getModelTestDefaults,
  getModelTestMap,
  setModelTestMap
} from '@test/modelCache';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  paragraph: vi.fn(),
  parseMedia: vi.fn(),
  checkDatasetIndexLimit: vi.fn()
}));
// 本文件需要验证真实模型状态，不能使用全局测试环境里始终返回成功的向量模型 getter。
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) =>
  importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()
);
vi.mock('@fastgpt/service/core/dataset/read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/read')>()),
  readDatasetSourceRawText: mocks.read
}));
vi.mock('@fastgpt/service/core/dataset/mediaParse', () => ({
  parseDatasetMediaCollection: mocks.parseMedia
}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', () => ({
  postCreateParagraphTitle: mocks.paragraph
}));
vi.mock('@fastgpt/service/support/permission/teamLimit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/permission/teamLimit')>()),
  checkDatasetIndexLimit: mocks.checkDatasetIndexLimit
}));
import { prepareDatasetCollectionParse } from '@/service/core/dataset/queues/datasetParse';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';

const s3Store = vi.hoisted(() => new Map<string, string>());
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    upload: async ({
      datasetId,
      filename,
      buffer
    }: {
      datasetId: string;
      filename: string;
      buffer?: Buffer;
    }) => {
      const key = `dataset/${datasetId}/handoff-${filename}`;
      s3Store.set(key, (buffer ?? Buffer.alloc(0)).toString('utf-8'));
      return key;
    },
    getDatasetRawTextObject: async ({ key, datasetId }: { key: string; datasetId: string }) => {
      if (!key.startsWith(`dataset/${datasetId}/`)) throw new Error('Invalid dataset file key');
      const value = s3Store.get(key);
      if (value === undefined) throw new Error(`missing temp object: ${key}`);
      return value;
    }
  })
}));

/** 创建真实的解析配置，模拟原文读取与 AI 请求。 */
const createParse = async ({
  agentModelId,
  vlmModelId,
  audioModelId,
  videoModelId,
  vectorModelId = getModelTestDefaults().embedding!.modelId,
  paragraphChunkAIMode = ParagraphChunkAIModeEnum.forbid,
  imageIndex = false,
  autoIndexes = false,
  collectionType = DatasetCollectionTypeEnum.file,
  trainingType = DatasetCollectionDataProcessModeEnum.chunk
}: {
  agentModelId?: string;
  vlmModelId?: string;
  audioModelId?: string;
  videoModelId?: string;
  vectorModelId?: string;
  paragraphChunkAIMode?: ParagraphChunkAIModeEnum;
  imageIndex?: boolean;
  autoIndexes?: boolean;
  collectionType?: DatasetCollectionTypeEnum;
  trainingType?: DatasetCollectionDataProcessModeEnum;
} = {}) => {
  const user = await getRootUser();
  const dataset = DatasetSchema.parse(
    await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'parse models',
        agentModelId,
        vlmModelId,
        audioModelId,
        videoModelId,
        vectorModelId
      }
    })
  );
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        datasetId: String(dataset._id),
        name: 'source',
        nameSortKey: buildDatasetCollectionNameSortKey('source'),
        type: collectionType,
        fileId: `dataset/${dataset._id}/test-file`,
        trainingType,
        paragraphChunkAIMode,
        imageIndex,
        autoIndexes
      }
    ]
  });
  return () =>
    prepareDatasetCollectionParse({
      collection,
      dataset,
      teamId: String(user.teamId),
      tmbId: String(user.tmbId),
      usageId: String(new Types.ObjectId())
    });
};

describe('prepareDatasetCollectionParse model validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    mocks.read.mockResolvedValue({ rawText: 'Original source text.' });
    mocks.paragraph.mockReset();
    setTestLicenseActive(true);
  });

  it.each(['missing', 'disabled', 'wrong-type', 'unconfigured'])(
    'does not block parsing on %s auxiliary models',
    async (state) => {
      const previousMap = getModelTestMap();
      setModelTestMap(new Map(previousMap));
      if (state === 'disabled') {
        const model = {
          ...getModelTestDefaults().llm!,
          modelId: 'aux-model',
          isActive: false,
          config: { ...getModelTestDefaults().llm!.config, vision: true }
        };
        addModelTestModel(model);
      } else if (state === 'wrong-type') {
        addModelTestModel(getModelTestDefaults().embedding!);
      }
      try {
        const parse = await createParse({
          agentModelId: state === 'unconfigured' ? undefined : 'aux-model',
          vlmModelId: state === 'unconfigured' ? undefined : 'aux-model',
          imageIndex: true
        });
        expect(await parse()).toMatchObject({
          trainingMode: state === 'unconfigured' ? TrainingModeEnum.index : TrainingModeEnum.image,
          trainingData: [{ q: 'Original source text.' }]
        });
        expect(mocks.paragraph).not.toHaveBeenCalled();
      } finally {
        setModelTestMap(previousMap);
      }
    }
  );

  it('allows parsing with automatic indexing configured before the model is available', async () => {
    const parse = await createParse({ agentModelId: 'missing-agent', autoIndexes: true });
    expect(await parse()).toMatchObject({ trainingMode: TrainingModeEnum.auto });
  });

  it('propagates a required paragraph failure', async () => {
    const parse = await createParse({
      agentModelId: 'missing-agent',
      paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
    });
    mocks.paragraph.mockRejectedValueOnce(new Error('paragraph endpoint: model unavailable'));
    await expect(parse()).rejects.toThrow('paragraph endpoint: model unavailable');
    expect(mocks.paragraph).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'missing-agent' })
    );
  });

  it('returns enhanced text and usage to commit together', async () => {
    const parse = await createParse({
      agentModelId: getModelTestDefaults().llm!.modelId,
      paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
    });
    mocks.paragraph.mockResolvedValue({
      resultText: 'AI paragraph text.',
      totalInputTokens: 2,
      totalOutputTokens: 1
    });
    expect(await parse()).toMatchObject({
      collectionUpdate: {
        hashRawText: hashStr('Original source text.')
      },
      trainingData: [{ q: 'AI paragraph text.' }],
      paragraphUsage: { inputTokens: 2, outputTokens: 1 }
    });
  });

  it('requires a valid embedding model before reading the source', async () => {
    const parse = await createParse({ vectorModelId: 'missing-vector' });
    await expect(parse()).rejects.toThrow();
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.paragraph).not.toHaveBeenCalled();
  });
});

/**
 * 模板/备份导入即 CSV 结构化（逐行 q/a/index/metadata）。重解析必须逐行还原，
 * 不能被通用分块压成一条、也不能丢掉 metadata 与自定义 indexes。
 */
describe('prepareDatasetCollectionParse CSV structured collections', () => {
  const templateCsv = [
    'q,a,index,metadata',
    '问题一,答案一,索引A,{"src":"doc1"}',
    '问题二,答案二,索引B,{"src":"doc2"}',
    '问题三,答案三,索引C,{"src":"doc3"}'
  ].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    mocks.read.mockResolvedValue({ rawText: templateCsv });
    mocks.paragraph.mockReset();
    setTestLicenseActive(true);
  });

  it.each([
    DatasetCollectionDataProcessModeEnum.template,
    DatasetCollectionDataProcessModeEnum.backup
  ])('keeps every CSV row when reparsing a %s collection', async (trainingType) => {
    const parse = await createParse({ trainingType });
    const prepared = await parse();

    // 结构化 CSV 改为向 Worker 返回 streamCsvRawText 流式分批落暂存，避免全量构造 trainingData 数组。
    expect(prepared?.trainingData).toBeUndefined();
    expect(prepared?.streamCsvRawText).toBe(templateCsv);

    const data: Array<{
      q: string;
      a?: string;
      indexes?: Array<{ type: DatasetDataIndexTypeEnum; text: string }>;
      metadata?: Record<string, unknown>;
    }> = [];
    await streamDatasetBackupCsvBatches({
      rawText: prepared!.streamCsvRawText!,
      batchSize: 2,
      onBatch: async (batch) => {
        data.push(
          ...batch.map((item) => ({
            q: item.q,
            a: item.a,
            metadata: item.metadata,
            indexes: item.indexes?.map((text) => ({
              type: DatasetDataIndexTypeEnum.custom,
              text
            }))
          }))
        );
      }
    });

    expect(data).toHaveLength(3);
    expect(data.map((item) => item.q)).toEqual(['问题一', '问题二', '问题三']);
    expect(data.map((item) => item.a)).toEqual(['答案一', '答案二', '答案三']);
    expect(data.map((item) => item.metadata)).toEqual([
      { src: 'doc1' },
      { src: 'doc2' },
      { src: 'doc3' }
    ]);

    expect(data.map((item) => item.indexes)).toEqual([
      [{ type: DatasetDataIndexTypeEnum.custom, text: '索引A' }],
      [{ type: DatasetDataIndexTypeEnum.custom, text: '索引B' }],
      [{ type: DatasetDataIndexTypeEnum.custom, text: '索引C' }]
    ]);

    // 行解析依赖原始 CSV：默认的 formatText 是 Markdown 表格，表头匹配不上会得到 0 条。
    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ getFormatText: false }));
  });

  it('preserves sparse XLSX backup rows and their metadata during reparsing', async () => {
    const parse = await createParse({
      trainingType: DatasetCollectionDataProcessModeEnum.backup,
      paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
    });
    mocks.read.mockResolvedValueOnce({
      title: 'backup.xlsx',
      rawText: '',
      importedTable: {
        chunks: [{ q: 'Question', a: 'Answer', indexes: ['Index'], metadata: { rank: 1 } }],
        rawTextLength: 32
      }
    });
    const prepared = await parse();
    expect(prepared).toMatchObject({
      collectionUpdate: { name: 'backup.xlsx', rawTextLength: 32 },
      trainingData: [{ q: 'Question', a: 'Answer', metadata: { rank: 1 } }]
    });
    expect(prepared?.collectionUpdate).not.toHaveProperty('hashRawText');
    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ backupParse: true }));
    expect(mocks.paragraph).not.toHaveBeenCalled();
  });

  it('does not request raw CSV for non-CSV chunk collections', async () => {
    const parse = await createParse({ trainingType: DatasetCollectionDataProcessModeEnum.chunk });
    await parse();

    expect(mocks.read).not.toHaveBeenCalledWith(expect.objectContaining({ getFormatText: false }));
  });
});

describe('prepareDatasetCollectionParse media collections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    setTestLicenseActive(true);
  });

  it('rejects media collection parse on community edition', async () => {
    setTestLicenseActive(false);
    const parse = await createParse({ collectionType: DatasetCollectionTypeEnum.video });
    await expect(parse()).rejects.toThrow();
    expect(mocks.parseMedia).not.toHaveBeenCalled();
  });

  it('routes video collections strictly to videoModelId and checks exact 2N index capacity', async () => {
    const previousMap = getModelTestMap();
    setModelTestMap(new Map(previousMap));
    const videoModel = {
      ...getModelTestDefaults().llm!,
      modelId: 'video-llm-id',
      config: { ...getModelTestDefaults().llm!.config, video: true, audio: false }
    };
    addModelTestModel(videoModel);

    mocks.parseMedia.mockResolvedValue({
      trainingData: [
        {
          q: '内容一',
          a: '',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: '【demo】摘要一' }],
          metadata: { startSeconds: 0, endSeconds: 60, title: '第一章' },
          chunkIndex: 0
        },
        {
          q: '内容二',
          a: '',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: '【demo】摘要二' }],
          metadata: { startSeconds: 60, endSeconds: 120, title: '第二章' },
          chunkIndex: 1
        }
      ],
      rawTextLength: 40,
      hashRawText: 'hash-video',
      mediaParseUsage: { teamId: 't', inputTokens: 100, outputTokens: 20 },
      mediaParseCache: {
        sourceId: `media:video:${videoModel.modelId}:dataset/d/video.mp4`,
        sourceName: 'doc',
        text: '{"segments":[]}',
        fileId: 'dataset/d/video.mp4',
        modelId: videoModel.modelId
      }
    });

    try {
      const parse = await createParse({
        collectionType: DatasetCollectionTypeEnum.video,
        videoModelId: videoModel.modelId
      });
      const result = await parse();

      expect(mocks.parseMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          mediaType: 'video',
          model: expect.objectContaining({ modelId: videoModel.modelId })
        })
      );
      expect(mocks.checkDatasetIndexLimit).toHaveBeenCalledWith(
        expect.objectContaining({ insertLen: 4 })
      );
      expect(result).toMatchObject({
        trainingMode: TrainingModeEnum.index,
        mediaParseUsage: { inputTokens: 100, outputTokens: 20 },
        mediaParseCache: expect.objectContaining({
          modelId: videoModel.modelId
        })
      });
      expect(mocks.read).not.toHaveBeenCalled();
    } finally {
      setModelTestMap(previousMap);
    }
  });
});

describe('syncCollection → prepareDatasetCollectionParse pageBoundaries handoff', () => {
  const setupSyncSource = async () => {
    const user = await getRootUser();
    const defaults = getModelTestDefaults();
    const dataset = DatasetSchema.parse(
      await injectRepo(DatasetRepoToken).create({
        data: {
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          name: 'handoff',
          agentModelId: defaults.llm?.modelId,
          vectorModelId: defaults.embedding?.modelId
        }
      })
    );
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          datasetId: String(dataset._id),
          name: 'handoff-doc',
          nameSortKey: buildDatasetCollectionNameSortKey('handoff-doc'),
          type: DatasetCollectionTypeEnum.link,
          rawLink: 'https://example.com/handoff',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          paragraphChunkAIMode: ParagraphChunkAIModeEnum.forbid,
          chunkTriggerType: ChunkTriggerConfigTypeEnum.forceChunk,
          chunkSize: 8
        }
      ]
    });
    return { user, dataset, collection };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    s3Store.clear();
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    setTestLicenseActive(true);
  });

  it('writes the envelope into the temp object and the parser restores text + boundaries + page numbers', async () => {
    const { user, dataset, collection } = await setupSyncSource();
    const pageOne = '一页正文内容一页正文内容一页正文内容';
    const pageTwo = '二页正文内容二页正文内容二页正文内容';
    const handoffText = pageOne + '\n\n' + pageTwo;
    const handoffBoundaries = [0, pageOne.length + 2];
    mocks.read.mockResolvedValue({
      title: 'handoff-doc',
      rawText: handoffText,
      pageBoundaries: handoffBoundaries
    });

    expect(await syncCollection({ ...collection, dataset })).toBe(
      DatasetCollectionSyncResultEnum.success
    );
    const armed = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id,
      teamId: String(user.teamId)
    });
    const rawTextS3Key = armed!.training!.parse!.rawTextS3Key!;
    expect(s3Store.get(rawTextS3Key)).toContain('FGPT_RAW_TEXT_CACHE_V2');

    const prepared = await prepareDatasetCollectionParse({
      collection: armed!,
      dataset,
      teamId: String(user.teamId),
      tmbId: String(user.tmbId),
      usageId: String(new Types.ObjectId())
    });
    expect(prepared?.collectionUpdate).toMatchObject({
      hashRawText: hashStr(handoffText),
      systemPageInfo: { boundaries: handoffBoundaries, status: 'done' }
    });
    expect(prepared?.trainingData).toMatchObject([
      { q: pageOne, systemPageRange: { pageStart: 1 } },
      { q: pageTwo, systemPageRange: { pageStart: 2 } }
    ]);
  });

  it('keeps old plain-text temp objects readable without page numbers', async () => {
    const { user, dataset, collection } = await setupSyncSource();
    const pageOne = '一页正文内容一页正文内容一页正文内容';
    const pageTwo = '二页正文内容二页正文内容二页正文内容';
    const handoffText = pageOne + '\n\n' + pageTwo;
    mocks.read.mockResolvedValue({ title: 'handoff-doc', rawText: handoffText });

    expect(await syncCollection({ ...collection, dataset })).toBe(
      DatasetCollectionSyncResultEnum.success
    );
    const armed = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id,
      teamId: String(user.teamId)
    });
    const rawTextS3Key = armed!.training!.parse!.rawTextS3Key!;
    // 模拟旧版本写入的纯文本临时对象
    expect(s3Store.get(rawTextS3Key)).toBe(handoffText);

    const prepared = await prepareDatasetCollectionParse({
      collection: armed!,
      dataset,
      teamId: String(user.teamId),
      tmbId: String(user.tmbId),
      usageId: String(new Types.ObjectId())
    });
    expect(prepared?.collectionUpdate).toMatchObject({
      hashRawText: hashStr(handoffText),
      systemPageInfo: { status: 'skipped' }
    });
    expect(prepared?.trainingData).toMatchObject([{ q: pageOne }, { q: pageTwo }]);
    expect(prepared?.trainingData?.[0]).not.toHaveProperty('systemPageRange');
  });
});

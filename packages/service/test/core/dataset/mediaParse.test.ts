import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';

const mocks = vi.hoisted(() => ({
  createLLMResponse: vi.fn(),
  getRawTextBuffer: vi.fn(),
  addRawTextBuffer: vi.fn(),
  createGetDatasetFileURL: vi.fn(),
  getDatasetMediaDataUrl: vi.fn(),
  getMultipleDataToBase64: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: mocks.createLLMResponse
}));

vi.mock('@fastgpt/service/common/s3/sources/rawText', () => ({
  getS3RawTextSource: () => ({
    getRawTextBuffer: mocks.getRawTextBuffer,
    addRawTextBuffer: mocks.addRawTextBuffer
  })
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    createGetDatasetFileURL: mocks.createGetDatasetFileURL,
    getDatasetMediaDataUrl: mocks.getDatasetMediaDataUrl
  })
}));

vi.mock('@fastgpt/service/common/system/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/constants')>()),
  getMultipleDataToBase64: mocks.getMultipleDataToBase64
}));

import { formatMediaSecondsToTime } from '@fastgpt/global/core/dataset/utils';
import {
  buildMediaTrainingChunks,
  parseDatasetMediaCollection,
  parseMediaModelSegments,
  parseMediaTimeToSeconds,
  writeDatasetMediaParseCache
} from '../../../core/dataset/mediaParse';
import { isUserConfigError } from '@fastgpt/global/common/error/utils';

const datasetId = '68ad85a7463006c963799a07';
const validVideoKey = `dataset/${datasetId}/demo-release.mp4`;
const validAudioKey = `dataset/${datasetId}/meeting-notes.mp3`;

const omniModel: LLMModelDataType = {
  modelId: '68ad85a7463006c963799a99',
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.system,
  provider: 'Qwen',
  model: 'qwen3.8-omni-flash',
  name: 'Qwen3.8 Omni Flash',
  isActive: true,
  config: {
    maxContext: 128000,
    maxResponse: 8192,
    quoteMaxToken: 64000,
    maxTemperature: 1,
    vision: true,
    audio: true,
    video: true,
    toolChoice: true,
    functionCall: false,
    reasoning: false
  }
};

describe('mediaParse time helpers', () => {
  it('parses and formats mm:ss, hh:mm:ss, and numeric seconds accurately', () => {
    expect(parseMediaTimeToSeconds('02:15')).toBe(135);
    expect(parseMediaTimeToSeconds('01:02:03')).toBe(3723);
    expect(parseMediaTimeToSeconds(90.8)).toBe(90);
    expect(parseMediaTimeToSeconds('invalid')).toBeUndefined();
    expect(formatMediaSecondsToTime(135)).toBe('02:15');
    expect(formatMediaSecondsToTime(3723)).toBe('01:02:03');
  });
});

describe('parseMediaModelSegments & buildMediaTrainingChunks (Plan B 2N)', () => {
  it('builds strictly 2N chunks/indexes for video with metadata and topic-prefixed custom index', () => {
    const rawJson = JSON.stringify({
      segments: [
        {
          startTime: '02:15',
          endTime: '05:40',
          title: '知识库多模态配置',
          transcript: '在右侧配置音视频模型并上传 MP4 文件。',
          visualNotes: '界面展示知识库右侧配置栏。',
          summary: '演示知识库配置音视频模型与上传流程。',
          keywords: ['知识库配置', 'MP4', '时间戳分段']
        },
        {
          startTime: '00:00',
          endTime: '02:15',
          title: '开场介绍',
          transcript: '欢迎观看版本发布演示。',
          visualNotes: '封面标题页。',
          summary: '介绍本次版本更新概览。',
          keywords: ['版本发布']
        }
      ]
    });

    const segments = parseMediaModelSegments({
      answerText: rawJson,
      mediaType: 'video',
      collectionName: '4.17.1版本发布演示.mp4'
    });

    // Sorted by startSeconds ascending
    expect(segments.map((s) => s.startSeconds)).toEqual([0, 135]);

    const { trainingData } = buildMediaTrainingChunks({
      segments,
      mediaType: 'video',
      collectionName: '4.17.1版本发布演示.mp4'
    });

    // Strictly N chunks, NO #0 overview chunk; each chunk has 1 custom index (plus 1 default q index = 2N)
    expect(trainingData).toHaveLength(2);
    expect(trainingData[1]).toMatchObject({
      chunkIndex: 1,
      a: '',
      metadata: {
        startSeconds: 135,
        endSeconds: 340,
        startTime: '02:15',
        endTime: '05:40',
        title: '知识库多模态配置'
      }
    });
    expect(trainingData[1].q).toContain('[02:15 - 05:40] 知识库多模态配置');
    expect(trainingData[1].q).toContain('画面：界面展示知识库右侧配置栏。');
    expect(trainingData[1].indexes).toEqual([
      {
        type: DatasetDataIndexTypeEnum.custom,
        text: '【4.17.1版本发布演示】演示知识库配置音视频模型与上传流程。 关键词：知识库配置、MP4、时间戳分段'
      }
    ]);
  });

  it('strips visualNotes for audio collections and gracefully falls back on malformed JSON', () => {
    const audioSegments = parseMediaModelSegments({
      answerText: JSON.stringify([
        {
          startTime: '00:10',
          endTime: '01:00',
          title: '需求同步',
          transcript: '确认音频采用单页多文件上传。',
          visualNotes: '应被音频分支忽略',
          summary: '音频上传方案确认',
          keywords: ['音频上传']
        }
      ]),
      mediaType: 'audio',
      collectionName: 'meeting.mp3'
    });
    const { trainingData } = buildMediaTrainingChunks({
      segments: audioSegments,
      mediaType: 'audio',
      collectionName: 'meeting.mp3'
    });
    expect(trainingData[0].q).not.toContain('画面：');

    const fallback = parseMediaModelSegments({
      answerText: '这是一段模型未按 JSON 输出的普通转写文本。',
      mediaType: 'audio',
      collectionName: 'raw.mp3'
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0].transcript).toBe('这是一段模型未按 JSON 输出的普通转写文本。');
    expect(fallback[0].startSeconds).toBe(0);
    expect(fallback[0].endSeconds).toBe(0);

    const fallbackChunks = buildMediaTrainingChunks({
      segments: fallback,
      mediaType: 'audio',
      collectionName: 'raw.mp3'
    });
    expect(fallbackChunks.trainingData[0].indexes).toHaveLength(1);
    expect(fallbackChunks.trainingData[0].indexes[0].text).not.toBe('【raw】raw');
    expect(fallbackChunks.trainingData[0].indexes[0].text).toContain('【raw】');

    const transcriptOnly = buildMediaTrainingChunks({
      segments: [
        {
          startSeconds: 0,
          endSeconds: 30,
          startTime: '00:00',
          endTime: '00:30',
          title: '',
          transcript: '仅包含口播正文，无摘要与关键词。',
          visualNotes: '',
          summary: '',
          keywords: []
        }
      ],
      mediaType: 'audio',
      collectionName: 'clip.mp3'
    });
    expect(transcriptOnly.trainingData[0].indexes).toEqual([
      {
        type: DatasetDataIndexTypeEnum.custom,
        text: '【clip】仅包含口播正文，无摘要与关键词。'
      }
    ]);
  });

  it('returns empty segments instead of falling back to raw JSON when model returns empty segments array', () => {
    expect(
      parseMediaModelSegments({
        answerText: JSON.stringify({ segments: [] }),
        mediaType: 'audio',
        collectionName: 'silent.mp3'
      })
    ).toEqual([]);

    expect(
      parseMediaModelSegments({
        answerText: JSON.stringify([
          { startTime: '00:00', endTime: '00:10', title: '  ', transcript: '' }
        ]),
        mediaType: 'video',
        collectionName: 'blank.mp4'
      })
    ).toEqual([]);
  });
});

describe('parseDatasetMediaCollection dispatch, cache, and billing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRawTextBuffer.mockResolvedValue(null);
    mocks.addRawTextBuffer.mockResolvedValue('raw-cache-key');
    mocks.getMultipleDataToBase64.mockReturnValue(false);
  });

  it('calls LLM with useVideo only for video and records training_videoParse usage', async () => {
    mocks.createGetDatasetFileURL.mockResolvedValue({
      url: 'https://cdn.example.com/demo-release.mp4'
    });
    mocks.createLLMResponse.mockResolvedValue({
      answerText: JSON.stringify({
        segments: [
          {
            startTime: '00:00',
            endTime: '01:20',
            title: '演示',
            transcript: '视频讲解内容',
            visualNotes: '终端界面',
            summary: '视频摘要',
            keywords: ['演示']
          }
        ]
      }),
      usage: { inputTokens: 1200, outputTokens: 300 }
    });

    const result = await parseDatasetMediaCollection({
      mediaType: 'video',
      fileId: validVideoKey,
      datasetId,
      collectionName: 'demo-release.mp4',
      model: omniModel,
      teamId: 'team-1',
      usageId: 'usage-1'
    });

    expect(mocks.createLLMResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          useAudio: false,
          useVideo: true
        })
      })
    );
    expect(result.trainingData).toHaveLength(1);
    expect(result.mediaParseUsage).toMatchObject({
      teamId: 'team-1',
      usageId: 'usage-1',
      inputTokens: 1200,
      outputTokens: 300,
      type: UsageItemTypeEnum.training_videoParse
    });
    // 解析阶段不提前写缓存（防超额/事务回滚后重试 0 扣费白嫖），由外层提交并记账后写回。
    expect(mocks.addRawTextBuffer).not.toHaveBeenCalled();
    expect(result.mediaParseCache).toMatchObject({
      sourceId: `media:video:${omniModel.modelId}:${validVideoKey}`,
      sourceName: 'demo-release.mp4',
      fileId: validVideoKey,
      modelId: omniModel.modelId
    });

    await writeDatasetMediaParseCache(result.mediaParseCache!);
    expect(mocks.addRawTextBuffer).toHaveBeenCalledTimes(1);
    expect(mocks.addRawTextBuffer).toHaveBeenCalledWith({
      sourceId: result.mediaParseCache!.sourceId,
      sourceName: 'demo-release.mp4',
      text: result.mediaParseCache!.text
    });

    // 真实回读刚写入的缓存负载：校验缓存键与序列化字段完整还原分块正文与时间轴，且不重复调用模型或计费。
    mocks.createLLMResponse.mockClear();
    mocks.getRawTextBuffer.mockResolvedValueOnce({ text: result.mediaParseCache!.text });
    const replayed = await parseDatasetMediaCollection({
      mediaType: 'video',
      fileId: validVideoKey,
      datasetId,
      collectionName: 'demo-release.mp4',
      model: omniModel,
      teamId: 'team-1',
      usageId: 'usage-1-replay'
    });
    expect(mocks.getRawTextBuffer).toHaveBeenLastCalledWith({
      sourceId: result.mediaParseCache!.sourceId
    });
    expect(mocks.createLLMResponse).not.toHaveBeenCalled();
    expect(replayed.mediaParseUsage).toBeUndefined();
    expect(replayed.mediaParseCache).toBeUndefined();
    expect(replayed.trainingData).toEqual(result.trainingData);
  });

  it('inlines S3 audio as data URL in proxy mode and records training_audioParse usage', async () => {
    mocks.createGetDatasetFileURL.mockResolvedValue({
      url: '/api/system/file/d/short-proxy-token.mp3'
    });
    mocks.getDatasetMediaDataUrl.mockResolvedValue({
      dataUrl: 'data:audio/mpeg;base64,SUQz',
      base64: 'SUQz',
      contentType: 'audio/mpeg',
      filename: 'meeting-notes.mp3'
    });
    mocks.createLLMResponse.mockResolvedValue({
      answerText: JSON.stringify({
        segments: [
          {
            startTime: '00:00',
            endTime: '00:45',
            title: '音频片段',
            transcript: '音频转写正文',
            summary: '摘要',
            keywords: ['音频']
          }
        ]
      }),
      usage: { inputTokens: 500, outputTokens: 120 }
    });

    const result = await parseDatasetMediaCollection({
      mediaType: 'audio',
      fileId: validAudioKey,
      datasetId,
      collectionName: 'meeting-notes.mp3',
      model: omniModel,
      teamId: 'team-1',
      usageId: 'usage-2'
    });

    expect(mocks.getDatasetMediaDataUrl).toHaveBeenCalledWith(validAudioKey, 'audio/mpeg');
    expect(mocks.createLLMResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          useAudio: true,
          useVideo: false
        })
      })
    );
    expect(result.mediaParseUsage?.type).toBe(UsageItemTypeEnum.training_audioParse);
  });

  it('does not poison S3RawTextSource cache when model falls back to plain text', async () => {
    mocks.createGetDatasetFileURL.mockResolvedValue({
      url: 'https://cdn.example.com/demo-release.mp4'
    });
    mocks.createLLMResponse.mockResolvedValue({
      answerText: '模型未遵循 JSON 协议，直接输出了一段纯文本说明。',
      usage: { inputTokens: 200, outputTokens: 50 }
    });

    const result = await parseDatasetMediaCollection({
      mediaType: 'video',
      fileId: validVideoKey,
      datasetId,
      collectionName: 'demo-release.mp4',
      model: omniModel,
      teamId: 'team-1',
      usageId: 'usage-fallback'
    });

    expect(result.trainingData).toHaveLength(1);
    expect(result.mediaParseCache).toBeUndefined();
    expect(mocks.addRawTextBuffer).not.toHaveBeenCalled();
  });

  it('throws non-retryable UserConfigError on structured empty segments without writing cache', async () => {
    mocks.createGetDatasetFileURL.mockResolvedValue({
      url: 'https://cdn.example.com/silent.mp3'
    });
    mocks.createLLMResponse.mockResolvedValue({
      answerText: JSON.stringify({ segments: [] }),
      usage: { inputTokens: 80, outputTokens: 5 }
    });

    let caught: unknown;
    try {
      await parseDatasetMediaCollection({
        mediaType: 'audio',
        fileId: validAudioKey,
        datasetId,
        collectionName: 'silent.mp3',
        model: omniModel,
        teamId: 'team-1',
        usageId: 'usage-silent'
      });
    } catch (error) {
      caught = error;
    }

    expect(isUserConfigError(caught)).toBe(true);
    expect(mocks.addRawTextBuffer).not.toHaveBeenCalled();
  });

  it('reuses cached segments without calling LLM or emitting duplicate billing', async () => {
    mocks.getRawTextBuffer.mockResolvedValue({
      text: JSON.stringify({
        segments: [
          {
            startTime: '00:00',
            endTime: '01:00',
            title: '缓存章节',
            transcript: '来自缓存的转写',
            summary: '缓存摘要',
            keywords: ['缓存']
          }
        ]
      }),
      filename: 'demo-release.mp4'
    });

    const result = await parseDatasetMediaCollection({
      mediaType: 'video',
      fileId: validVideoKey,
      datasetId,
      collectionName: 'demo-release.mp4',
      model: omniModel,
      teamId: 'team-1',
      usageId: 'usage-3'
    });

    expect(mocks.createLLMResponse).not.toHaveBeenCalled();
    expect(result.mediaParseUsage).toBeUndefined();
    expect(result.trainingData[0].metadata.title).toBe('缓存章节');
  });

  it('rejects S3 file keys belonging to another dataset', async () => {
    await expect(
      parseDatasetMediaCollection({
        mediaType: 'video',
        fileId: 'dataset/68ad85a7463006c963799a99/other.mp4',
        datasetId,
        collectionName: 'other.mp4',
        model: omniModel,
        teamId: 'team-1',
        usageId: 'usage-4'
      })
    ).rejects.toThrow('Invalid dataset file key');
  });
});

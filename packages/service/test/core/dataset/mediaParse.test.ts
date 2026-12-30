import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { isUserConfigError } from '@fastgpt/global/common/error/utils';

const mocks = vi.hoisted(() => ({
  createLLMResponse: vi.fn(),
  getRawTextBuffer: vi.fn(),
  addRawTextBuffer: vi.fn(),
  createGetDatasetFileURL: vi.fn(),
  getDatasetMediaDataUrl: vi.fn(),
  getMultipleDataToBase64: vi.fn(),
  buildS3AccessLinkDownloadUrl: vi.fn()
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
vi.mock('@fastgpt/service/common/s3/accessLink/url', () => ({
  buildS3AccessLinkDownloadUrl: mocks.buildS3AccessLinkDownloadUrl
}));
vi.mock('@fastgpt/service/common/system/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/constants')>()),
  getMultipleDataToBase64: mocks.getMultipleDataToBase64
}));

import {
  buildMediaTrainingChunks,
  isDatasetMediaParseInlineMode,
  parseDatasetMediaCollection,
  parseMediaModelSegments,
  parseMediaTimeToSeconds,
  writeDatasetMediaParseCache
} from '../../../core/dataset/mediaParse';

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

const runParse = (overrides: Partial<Parameters<typeof parseDatasetMediaCollection>[0]> = {}) =>
  parseDatasetMediaCollection({
    mediaType: 'video',
    fileId: validVideoKey,
    datasetId,
    collectionName: 'demo-release.mp4',
    model: omniModel,
    teamId: 'team-1',
    usageId: 'usage-1',
    ...overrides
  });

describe('parseMediaModelSegments & buildMediaTrainingChunks (Plan B 2N)', () => {
  it('parses timestamps, sorts segments, and builds strictly 2N video chunks with custom index', () => {
    expect(parseMediaTimeToSeconds('02:15')).toBe(135);
    expect(parseMediaTimeToSeconds('01:02:03')).toBe(3723);
    expect(parseMediaTimeToSeconds(90.8)).toBe(90);
    expect(parseMediaTimeToSeconds('invalid')).toBeUndefined();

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
    expect(segments.map((s) => s.startSeconds)).toEqual([0, 135]);

    const { trainingData } = buildMediaTrainingChunks({
      segments,
      mediaType: 'video',
      collectionName: '4.17.1版本发布演示.mp4'
    });
    expect(trainingData).toHaveLength(2);
    expect(trainingData[1]).toEqual({
      chunkIndex: 1,
      q: '在右侧配置音视频模型并上传 MP4 文件。\n画面：界面展示知识库右侧配置栏。',
      a: '',
      metadata: {
        startSeconds: 135,
        endSeconds: 340,
        title: '知识库多模态配置'
      },
      indexes: [
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: '【4.17.1版本发布演示】演示知识库配置音视频模型与上传流程。 关键词：知识库配置、MP4、时间戳分段'
        }
      ]
    });
    expect(trainingData[1].q).not.toContain('[02:15 - 05:40]');
    expect(trainingData[1].metadata).not.toHaveProperty('startTime');
    expect(trainingData[1].metadata).not.toHaveProperty('endTime');
  });

  it('normalizes missing end, inverted end, overlapping ranges, open last segment, and plain-text fallback consistently', () => {
    // 1) 缺失终点：A 从 10s 开始缺终点，B 为 40–50s -> A 自动封口为 10–40s
    const missingEnd = parseMediaModelSegments({
      answerText: JSON.stringify({
        segments: [
          { startSeconds: 10, title: '段 A', transcript: '内容 A' },
          { startSeconds: 40, endSeconds: 50, title: '段 B', transcript: '内容 B' }
        ]
      }),
      mediaType: 'video',
      collectionName: 'demo.mp4'
    });
    expect(missingEnd.map((s) => [s.startSeconds, s.endSeconds])).toEqual([
      [10, 40],
      [40, 50]
    ]);

    // 2) 终点倒置：A 为 10–5s，B 为 40–50s -> A 自动封口为 10–40s
    const invertedEnd = parseMediaModelSegments({
      answerText: JSON.stringify({
        segments: [
          { startSeconds: 10, endSeconds: 5, title: '段 A', transcript: '内容 A' },
          { startSeconds: 40, endSeconds: 50, title: '段 B', transcript: '内容 B' }
        ]
      }),
      mediaType: 'video',
      collectionName: 'demo.mp4'
    });
    expect(invertedEnd.map((s) => [s.startSeconds, s.endSeconds])).toEqual([
      [10, 40],
      [40, 50]
    ]);

    // 3) 区间重叠：A 为 10–45s，B 为 40–50s -> A 截断为 10–40s
    const overlapping = parseMediaModelSegments({
      answerText: JSON.stringify({
        segments: [
          { startSeconds: 10, endSeconds: 45, title: '段 A', transcript: '内容 A' },
          { startSeconds: 40, endSeconds: 50, title: '段 B', transcript: '内容 B' }
        ]
      }),
      mediaType: 'video',
      collectionName: 'demo.mp4'
    });
    expect(overlapping.map((s) => [s.startSeconds, s.endSeconds])).toEqual([
      [10, 40],
      [40, 50]
    ]);

    // 4) 末段缺失/倒置终点：A 0–40s，末段 B 40–null -> B 存为开放区间 40–40s（播放期延伸至片尾）
    const openLast = parseMediaModelSegments({
      answerText: JSON.stringify({
        segments: [
          { startSeconds: 0, endSeconds: 40, title: '段 A', transcript: '内容 A' },
          { startSeconds: 40, endSeconds: 20, title: '段 B', transcript: '内容 B' }
        ]
      }),
      mediaType: 'video',
      collectionName: 'demo.mp4'
    });
    expect(openLast.map((s) => [s.startSeconds, s.endSeconds])).toEqual([
      [0, 40],
      [40, 40]
    ]);

    // 5) 三段嵌套且中间段缺终点/倒置终点：A 10–40s、B 20s（缺终点或倒置为 15）、C 30–35s
    // 均须先由 C=30s 封口 B 为 20–30s，不得误截断 A 的 35–40s，与显式 B 20–30s 结果完全一致。
    for (const middleEnd of [undefined, 15, 30]) {
      const nestedOpenMiddle = parseMediaModelSegments({
        answerText: JSON.stringify({
          segments: [
            { startSeconds: 10, endSeconds: 40, title: '段 A', transcript: '内容 A' },
            {
              startSeconds: 20,
              ...(middleEnd !== undefined ? { endSeconds: middleEnd } : {}),
              title: '段 B',
              transcript: '内容 B'
            },
            { startSeconds: 30, endSeconds: 35, title: '段 C', transcript: '内容 C' }
          ]
        }),
        mediaType: 'video',
        collectionName: 'demo.mp4'
      });
      expect(nestedOpenMiddle.map((s) => [s.startSeconds, s.endSeconds, s.transcript])).toEqual([
        [10, 40, '内容 A'],
        [20, 30, '内容 B'],
        [30, 35, '内容 C']
      ]);
      const chunks = buildMediaTrainingChunks({
        segments: nestedOpenMiddle,
        mediaType: 'video',
        collectionName: 'demo.mp4'
      });
      expect(
        chunks.trainingData.map((c) => [c.metadata.startSeconds, c.metadata.endSeconds])
      ).toEqual([
        [10, 40],
        [20, 30],
        [30, 35]
      ]);
      expect(chunks.trainingData.map((c) => c.q)).toEqual(['内容 A', '内容 B', '内容 C']);
    }
  });

  it('strips visualNotes for audio, falls back on malformed JSON, and keeps structured empty results empty', () => {
    const audioSegments = parseMediaModelSegments({
      answerText: JSON.stringify([
        {
          startTime: '00:10',
          endTime: '01:00',
          title: '',
          transcript: '确认音频采用单页多文件上传。',
          visualNotes: '应被音频分支忽略',
          summary: '',
          keywords: []
        }
      ]),
      mediaType: 'audio',
      collectionName: 'meeting.mp3'
    });
    const audioChunks = buildMediaTrainingChunks({
      segments: audioSegments,
      mediaType: 'audio',
      collectionName: 'meeting.mp3'
    });
    expect(audioChunks.trainingData[0].q).not.toContain('画面：');
    expect(audioChunks.trainingData[0].indexes).toEqual([
      {
        type: DatasetDataIndexTypeEnum.custom,
        text: '【meeting】确认音频采用单页多文件上传。'
      }
    ]);

    const fallback = parseMediaModelSegments({
      answerText: '这是一段模型未按 JSON 输出的普通转写文本。',
      mediaType: 'audio',
      collectionName: 'raw.mp3'
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({
      startSeconds: 0,
      endSeconds: 0,
      transcript: '这是一段模型未按 JSON 输出的普通转写文本。'
    });
    expect(
      buildMediaTrainingChunks({
        segments: fallback,
        mediaType: 'audio',
        collectionName: 'raw.mp3'
      }).trainingData[0].indexes[0].text
    ).toContain('【raw】');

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
    mocks.buildS3AccessLinkDownloadUrl.mockReturnValue(
      'https://cdn.example.com/api/system/file/d/probe'
    );
  });

  it('detects Base64 inline mode deterministically from multipleDataToBase64 and public download URL', () => {
    mocks.getMultipleDataToBase64.mockReturnValueOnce(false);
    mocks.buildS3AccessLinkDownloadUrl.mockReturnValueOnce('https://cdn.example.com/d/probe');
    expect(isDatasetMediaParseInlineMode()).toBe(false);

    mocks.getMultipleDataToBase64.mockReturnValueOnce(true);
    expect(isDatasetMediaParseInlineMode()).toBe(true);

    mocks.getMultipleDataToBase64.mockReturnValueOnce(false);
    mocks.buildS3AccessLinkDownloadUrl.mockReturnValueOnce('/api/system/file/d/probe');
    expect(isDatasetMediaParseInlineMode()).toBe(true);
  });

  it('dispatches video with useVideo, defers cache write until commit, and replays cached segments at zero cost', async () => {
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
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        calls: [{ inputTokens: 1200, outputTokens: 300, totalTokens: 1520 }]
      }
    });

    const result = await runParse();
    expect(mocks.createLLMResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ useAudio: false, useVideo: true })
      })
    );
    expect(result.trainingData).toHaveLength(1);
    expect(result.mediaParseUsage).toMatchObject({
      teamId: 'team-1',
      usageId: 'usage-1',
      inputTokens: 1200,
      outputTokens: 300,
      calls: [{ inputTokens: 1200, outputTokens: 300, totalTokens: 1520 }],
      type: UsageItemTypeEnum.training_videoParse
    });
    // 解析阶段不提前写缓存，由外层提交并记账后通过 writeDatasetMediaParseCache 写回。
    expect(mocks.addRawTextBuffer).not.toHaveBeenCalled();
    expect(result.mediaParseCache).toMatchObject({
      sourceId: `media:v2:video:${omniModel.modelId}:${validVideoKey}`,
      fileId: validVideoKey,
      modelId: omniModel.modelId
    });

    await writeDatasetMediaParseCache(result.mediaParseCache!);
    expect(mocks.addRawTextBuffer).toHaveBeenCalledWith({
      sourceId: result.mediaParseCache!.sourceId,
      sourceName: 'demo-release.mp4',
      text: result.mediaParseCache!.text
    });

    mocks.createLLMResponse.mockClear();
    mocks.getRawTextBuffer.mockResolvedValueOnce({ text: result.mediaParseCache!.text });
    const replayed = await runParse({ usageId: 'usage-1-replay' });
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
      usage: { inputTokens: 0, outputTokens: 0, calls: [{ totalTokens: 12 }] }
    });

    const result = await runParse({
      mediaType: 'audio',
      fileId: validAudioKey,
      collectionName: 'meeting-notes.mp3',
      usageId: 'usage-2'
    });
    expect(mocks.getDatasetMediaDataUrl).toHaveBeenCalledWith(validAudioKey, 'audio/mpeg');
    expect(mocks.createLLMResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ useAudio: true, useVideo: false })
      })
    );
    expect(result.mediaParseUsage).toMatchObject({
      type: UsageItemTypeEnum.training_audioParse,
      calls: [{ totalTokens: 12 }]
    });
  });

  it('skips cache on plain-text fallback, throws non-retryable UserConfigError on empty segments, and rejects foreign dataset keys', async () => {
    mocks.createGetDatasetFileURL.mockResolvedValue({
      url: 'https://cdn.example.com/demo-release.mp4'
    });
    mocks.createLLMResponse.mockResolvedValueOnce({
      answerText: '模型未遵循 JSON 协议，直接输出了一段纯文本说明。',
      usage: { inputTokens: 200, outputTokens: 50 }
    });
    const fallbackRes = await runParse({ usageId: 'usage-fallback' });
    expect(fallbackRes.trainingData).toHaveLength(1);
    expect(fallbackRes.mediaParseCache).toBeUndefined();
    expect(mocks.addRawTextBuffer).not.toHaveBeenCalled();

    mocks.createLLMResponse.mockResolvedValueOnce({
      answerText: JSON.stringify({ segments: [] }),
      usage: { inputTokens: 80, outputTokens: 5 }
    });
    const err = await runParse({
      mediaType: 'audio',
      fileId: validAudioKey,
      collectionName: 'silent.mp3',
      usageId: 'usage-silent'
    }).catch((e) => e);
    expect(isUserConfigError(err)).toBe(true);
    expect(mocks.addRawTextBuffer).not.toHaveBeenCalled();

    await expect(
      runParse({
        fileId: 'dataset/68ad85a7463006c963799a99/other.mp4',
        collectionName: 'other.mp4',
        usageId: 'usage-4'
      })
    ).rejects.toThrow('Invalid dataset file key');
  });
});

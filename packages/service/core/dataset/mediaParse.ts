import path from 'node:path';
import z from 'zod';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { audioFileType } from '@fastgpt/global/common/file/constants';
import { hashStr, parseFilenameExtension } from '@fastgpt/global/common/string/tools';
import { isHttpUrl } from '@fastgpt/global/common/string/url';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type { ChatCompletionContentPart } from '@fastgpt/global/core/ai/llm/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { type DatasetDataMediaMetaType } from '@fastgpt/global/core/dataset/type';
import { formatMediaChunkContextText } from '@fastgpt/global/core/dataset/utils';
import { normalizeMediaSegmentRanges } from '@fastgpt/global/core/dataset/mediaTimeline';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getLogger, LogCategories } from '../../common/logger';
import { getS3DatasetSource } from '../../common/s3/sources/dataset';
import { isAuthorizedDatasetFileS3Key } from '../../common/s3/sources/dataset/key';
import { buildS3AccessLinkDownloadUrl } from '../../common/s3/accessLink/url';
import { getS3RawTextSource } from '../../common/s3/sources/rawText';
import { getMultipleDataToBase64 } from '../../common/system/constants';
import type { pushLLMTrainingUsage } from '../../support/wallet/usage/controller';
import { createLLMResponse } from '../ai/llm/request';
import { parseJsonArgs } from '../ai/utils';

const logger = getLogger(LogCategories.MODULE.DATASET.FILE_PARSE);

const MEDIA_PARSE_TIMEOUT_MS = 5 * 60 * 1000;

export type DatasetMediaType = 'audio' | 'video';

export type ParsedMediaSegment = {
  startSeconds: number;
  endSeconds: number;
  title: string;
  transcript: string;
  visualNotes: string;
  summary: string;
  keywords: string[];
};

const RawMediaSegmentSchema = z.object({
  startTime: z.union([z.string(), z.number()]).optional(),
  endTime: z.union([z.string(), z.number()]).optional(),
  startSeconds: z.union([z.number(), z.string()]).optional(),
  endSeconds: z.union([z.number(), z.string()]).optional(),
  title: z.string().optional(),
  transcript: z.string().optional(),
  visualNotes: z.string().optional(),
  summary: z.string().optional(),
  keywords: z.union([z.array(z.string()), z.string()]).optional()
});

const RawMediaOutputSchema = z.union([
  z.object({
    segments: z.array(RawMediaSegmentSchema)
  }),
  z.array(RawMediaSegmentSchema)
]);

const stripFilenameExtension = (filename: string) => {
  const trimmed = filename.trim();
  const ext = path.extname(trimmed);
  if (!ext || ext === trimmed) return trimmed;
  return trimmed.slice(0, -ext.length).trim() || trimmed;
};

/**
 * 将 `mm:ss`、`hh:mm:ss` 或数字秒数解析为非负整数秒；非法输入返回 undefined。
 */
export const parseMediaTimeToSeconds = (value?: string | number): number | undefined => {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  if (!trimmed) return undefined;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : undefined;
  }

  const parts = trimmed.split(':').map((part) => part.trim());
  if (parts.length !== 2 && parts.length !== 3) return undefined;

  const numbers = parts.map((part) => Number(part));
  if (numbers.some((num) => !Number.isFinite(num) || num < 0)) return undefined;

  if (numbers.length === 2) {
    const [minutes, seconds] = numbers;
    return Math.floor(minutes * 60 + seconds);
  }
  const [hours, minutes, seconds] = numbers;
  return Math.floor(hours * 3600 + minutes * 60 + seconds);
};

const normalizeKeywords = (raw?: string[] | string): string[] => {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : raw.split(/[,，、;；]+/);
  return Array.from(new Set(items.map((item) => item.trim()).filter(Boolean)));
};

const parseMediaModelSegmentsInternal = ({
  answerText,
  mediaType,
  collectionName
}: {
  answerText: string;
  mediaType: DatasetMediaType;
  collectionName: string;
}): { segments: ParsedMediaSegment[]; isFallback: boolean } => {
  const trimmedAnswer = answerText.trim();
  if (!trimmedAnswer) {
    return { segments: [], isFallback: false };
  }

  const parsedJson = parseJsonArgs(trimmedAnswer);
  const validated = RawMediaOutputSchema.safeParse(parsedJson);

  if (validated.success) {
    const rawList = Array.isArray(validated.data) ? validated.data : validated.data.segments;
    const rawNormalized = rawList
      .map((item) => {
        const transcript = (item.transcript ?? '').trim();
        const visualNotes = mediaType === 'video' ? (item.visualNotes ?? '').trim() : '';
        const summary = (item.summary ?? '').trim();
        const title = (item.title ?? '').trim();
        const keywords = normalizeKeywords(item.keywords);

        if (!transcript && !visualNotes && !summary && !title) {
          return null;
        }

        const startSeconds =
          parseMediaTimeToSeconds(item.startSeconds) ??
          parseMediaTimeToSeconds(item.startTime) ??
          0;
        const parsedEnd =
          parseMediaTimeToSeconds(item.endSeconds) ?? parseMediaTimeToSeconds(item.endTime);

        return {
          startSeconds,
          endSeconds: parsedEnd,
          title,
          transcript,
          visualNotes,
          summary,
          keywords
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    // 统一在解析层处理缺失终点、倒置终点、重叠区间与末段开放区间，使落库元数据与播放时间轴语义完全一致。
    const normalized: ParsedMediaSegment[] = normalizeMediaSegmentRanges(rawNormalized);

    // 结构化 JSON 合法但无有效章节（如静音/黑屏返回 {"segments": []}）时直接返回空数组，
    // 禁止穿透进非 JSON 降级分支把原始 JSON 字面量写成脏分块。
    return { segments: normalized, isFallback: false };
  }

  return {
    segments: [
      {
        startSeconds: 0,
        endSeconds: 0,
        title: stripFilenameExtension(collectionName),
        transcript: trimmedAnswer,
        visualNotes: '',
        summary: '',
        keywords: []
      }
    ],
    isFallback: true
  };
};

/**
 * 解析并规范化多模态模型返回的语义章节 JSON；
 * 当模型未严格遵循 JSON 协议时自动降级为单条原文分块，确保知识库始终产出可检索文本。
 */
export const parseMediaModelSegments = (params: {
  answerText: string;
  mediaType: DatasetMediaType;
  collectionName: string;
}): ParsedMediaSegment[] => parseMediaModelSegmentsInternal(params).segments;

export type MediaTrainingChunkItem = {
  q: string;
  a: string;
  indexes: Array<{ type: DatasetDataIndexTypeEnum; text: string }>;
  metadata: DatasetDataMediaMetaType;
  chunkIndex: number;
};

/**
 * 将解析后的音视频章节映射为方案 B 的 2N 索引分块结构：
 * - `q` 仅持久化纯转写与视频画面正文，不重复拼接时间与标题首行；
 * - `metadata` 持久化单一事实源 `startSeconds` / `endSeconds` / `title`（展示时间实时计算，默认索引与模型上下文按需统一拼装）；
 * - `indexes` 为每块补充 1 条带文件主题前缀的摘要/关键词自定义索引（总索引数严格为 2N）。
 */
export const buildMediaTrainingChunks = ({
  segments,
  mediaType,
  collectionName
}: {
  segments: ParsedMediaSegment[];
  mediaType: DatasetMediaType;
  collectionName: string;
}): {
  trainingData: MediaTrainingChunkItem[];
  rawTextLength: number;
  hashRawText: string;
} => {
  const topicPrefix = stripFilenameExtension(collectionName);
  const trainingData: MediaTrainingChunkItem[] = segments.map((segment, chunkIndex) => {
    const bodyParts: string[] = [];
    if (segment.transcript) {
      bodyParts.push(segment.transcript);
    }
    if (mediaType === 'video' && segment.visualNotes) {
      bodyParts.push(`画面：${segment.visualNotes}`);
    }
    const q = bodyParts.join('\n') || segment.summary || segment.title || topicPrefix;

    const indexBodyParts: string[] = [];
    if (segment.summary) {
      indexBodyParts.push(segment.summary);
    }
    if (segment.keywords.length > 0) {
      indexBodyParts.push(`关键词：${segment.keywords.join('、')}`);
    }
    // 缺省摘要与关键词时按 2N 约定兜底章节标题或原文前 120 字，并避免出现「【文件名】文件名」重复。
    const fallbackSnippet =
      (segment.title && segment.title !== topicPrefix ? segment.title : '') ||
      (segment.transcript || segment.visualNotes).replace(/\s+/g, ' ').slice(0, 120).trim();
    const indexBody = indexBodyParts.join(' ') || fallbackSnippet;
    const indexText = indexBody
      ? topicPrefix && !indexBody.startsWith(`【${topicPrefix}】`)
        ? `【${topicPrefix}】${indexBody}`
        : indexBody
      : topicPrefix;
    const indexes = indexText
      ? [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: indexText
          }
        ]
      : [];

    const metadata: DatasetDataMediaMetaType = {
      startSeconds: segment.startSeconds,
      endSeconds: segment.endSeconds,
      ...(segment.title ? { title: segment.title } : {})
    };

    return {
      q,
      a: '',
      indexes,
      metadata,
      chunkIndex
    };
  });

  const combinedText = trainingData
    .map((item) => formatMediaChunkContextText({ q: item.q, metadata: item.metadata }))
    .join('\n\n');
  return {
    trainingData,
    rawTextLength: combinedText.length,
    hashRawText: hashStr(combinedText)
  };
};

const buildMediaParsePrompts = ({
  mediaType,
  collectionName
}: {
  mediaType: DatasetMediaType;
  collectionName: string;
}) => {
  if (mediaType === 'audio') {
    return {
      systemPrompt: `你是一个专业的音频知识库解析助手。请完整听取输入音频，按语义主题划分为若干连续、不重叠的章节片段，并严格仅输出一个 JSON 对象，不要包含额外解释或 Markdown 以外的多余文字。
输出格式：
{
  "segments": [
    {
      "startSeconds": 0,
      "endSeconds": 120,
      "title": "简短章节标题",
      "transcript": "该时间段内完整、准确的语音转写文本",
      "summary": "1-2 句话概括该片段核心主题与结论",
      "keywords": ["关键词1", "关键词2"]
    }
  ]
}
要求：
1. 按语义自然切分（通常每段 30 秒至 3 分钟），保持时间顺序连续且不重叠，覆盖音频全部核心信息。
2. startSeconds 与 endSeconds 为非负整数秒，必须严格对齐该章节对应语音原声的实际开始与结束时间，确保只播放该区间就能完整听到 transcript 中的关键信息，不得提前截断或整体前移。
3. transcript 忠实保留口播原文与专有名词、数字、步骤，不做过度压缩。
4. 使用与音频主要语言一致的语言输出。`,
      userPrompt: `请解析音频文件「${collectionName}」，按上述 JSON 格式输出带精确秒级时间戳的语义分段结果。`
    };
  }

  return {
    systemPrompt: `你是一个专业的视频知识库解析助手。请综合理解视频中的画面内容与声音对白，按语义主题划分为若干连续、不重叠的章节片段，并严格仅输出一个 JSON 对象，不要包含额外解释。
输出格式：
{
  "segments": [
    {
      "startSeconds": 0,
      "endSeconds": 120,
      "title": "简短章节标题",
      "transcript": "该时间段内完整、准确的口播与对白转写（若无语音则留空字符串）",
      "visualNotes": "该时间段内关键画面、PPT/界面操作、图表或文字信息记录",
      "summary": "1-2 句话概括该片段核心主题与要点",
      "keywords": ["关键词1", "关键词2"]
    }
  ]
}
要求：
1. 按语义自然切分（通常每段 30 秒至 3 分钟），保持时间顺序连续且不重叠，覆盖视频全部核心信息。
2. startSeconds 与 endSeconds 为非负整数秒，必须严格对齐该章节对应语音原声与关键画面的实际开始与结束时间，确保只播放该区间就能完整听到与看到本段内容。
3. transcript 忠实记录语音内容，visualNotes 准确补充画面中未口述的关键视觉信息。
4. 使用与视频主要语言一致的语言输出。`,
    userPrompt: `请解析视频文件「${collectionName}」，按上述 JSON 格式输出带精确秒级时间戳的语义分段结果。`
  };
};

/**
 * 判断当前运行环境是否确定以 Base64 data URL 内联方式向多模态模型提交音视频：
 * - 开启 `multipleDataToBase64`，或
 * - 对外下载链接前缀不是公网 `http(s)://` URL（仅相对代理路径）。
 * 供上传前提示/预签名/建集门禁与后台解析共用同一判断源。
 */
export const isDatasetMediaParseInlineMode = (): boolean => {
  if (getMultipleDataToBase64()) return true;
  return !isHttpUrl(buildS3AccessLinkDownloadUrl('probe'));
};

const buildMediaContentPart = async ({
  mediaType,
  fileId,
  datasetId,
  collectionName
}: {
  mediaType: DatasetMediaType;
  fileId: string;
  datasetId: string;
  collectionName: string;
}): Promise<ChatCompletionContentPart> => {
  const datasetSource = getS3DatasetSource();
  const forceInline = isDatasetMediaParseInlineMode();
  const externalUrl = forceInline
    ? ''
    : (
        await datasetSource.createGetDatasetFileURL({
          key: fileId,
          datasetId,
          expiredHours: 1,
          external: true
        })
      ).url;

  // 代理模式下 externalUrl 为相对路径，或开启 multipleDataToBase64 时，直接从 S3 读取并编码为 data URL，
  // 避免后台 worker 反向 HTTP 回环请求自身接口。
  const useInlineDataUrl = forceInline || !isHttpUrl(externalUrl);

  if (mediaType === 'audio') {
    const ext = parseFilenameExtension(collectionName) || parseFilenameExtension(fileId);
    const isSupportedAudioFormat =
      !!ext && audioFileType.split(',').some((item) => item.trim() === `.${ext}`);
    const data = useInlineDataUrl
      ? (await datasetSource.getDatasetMediaDataUrl(fileId, 'audio/mpeg')).dataUrl
      : externalUrl;
    return {
      type: 'input_audio',
      input_audio: {
        data,
        ...(isSupportedAudioFormat ? { format: ext } : {})
      }
    };
  }

  const videoUrl = useInlineDataUrl
    ? (await datasetSource.getDatasetMediaDataUrl(fileId, 'video/mp4')).dataUrl
    : externalUrl;
  return {
    type: 'video_url',
    video_url: {
      url: videoUrl
    }
  };
};

export type MediaParseCacheEntry = {
  sourceId: string;
  sourceName: string;
  text: string;
  fileId: string;
  modelId: string;
};

/**
 * 将已确认提交并计费的音视频结构化章节结果写入 20 分钟短时缓存。
 * 必须在容量预检、Mongo 事务提交与计费完成后调用，避免失败/回滚后重试命中缓存导致 0 扣费入库。
 */
export const writeDatasetMediaParseCache = async (entry: MediaParseCacheEntry): Promise<void> => {
  await getS3RawTextSource()
    .addRawTextBuffer({
      sourceId: entry.sourceId,
      sourceName: entry.sourceName,
      text: entry.text
    })
    .catch((error) => {
      logger.warn('Failed to write media parse cache', {
        fileId: entry.fileId,
        modelId: entry.modelId,
        error
      });
    });
};

/**
 * 解析知识库音视频集合：
 * 1. 按 `fileId + modelId` 命中缓存时直接复用章节结果，避免重试重复调用与重复计费；
 * 2. 缓存未命中时通过已校验的音频/视频理解模型生成时间戳语义章节，并组装方案 B 的 2N 索引分块；
 * 3. 返回待提交后记账的 `mediaParseUsage` 与待提交后写入的 `mediaParseCache`，由外层在 Mongo 事务提交并记账后执行。
 */
export const parseDatasetMediaCollection = async ({
  mediaType,
  fileId,
  datasetId,
  collectionName,
  model,
  teamId,
  usageId
}: {
  mediaType: DatasetMediaType;
  fileId: string;
  datasetId: string;
  collectionName: string;
  model: LLMModelDataType;
  teamId: string;
  usageId: string;
}): Promise<{
  trainingData: MediaTrainingChunkItem[];
  rawTextLength: number;
  hashRawText: string;
  mediaParseUsage?: Parameters<typeof pushLLMTrainingUsage>[0];
  mediaParseCache?: MediaParseCacheEntry;
}> => {
  if (!isAuthorizedDatasetFileS3Key({ key: fileId, datasetId })) {
    throw new Error('Invalid dataset file key');
  }

  const rawTextSource = getS3RawTextSource();
  const cacheSourceId = `media:v2:${mediaType}:${model.modelId}:${fileId}`;
  const cached = await rawTextSource
    .getRawTextBuffer({ sourceId: cacheSourceId })
    .catch((error) => {
      logger.warn('Failed to read media parse cache', { fileId, modelId: model.modelId, error });
      return null;
    });

  if (cached?.text) {
    const cachedSegments = parseMediaModelSegments({
      answerText: cached.text,
      mediaType,
      collectionName
    });
    if (cachedSegments.length > 0) {
      return buildMediaTrainingChunks({
        segments: cachedSegments,
        mediaType,
        collectionName
      });
    }
  }

  const mediaPart = await buildMediaContentPart({
    mediaType,
    fileId,
    datasetId,
    collectionName
  });
  const { systemPrompt, userPrompt } = buildMediaParsePrompts({
    mediaType,
    collectionName
  });

  const { answerText, usage } = await createLLMResponse({
    teamId,
    timeout: MEDIA_PARSE_TIMEOUT_MS,
    body: {
      model,
      stream: true,
      temperature: 0.1,
      useAudio: mediaType === 'audio',
      useVideo: mediaType === 'video',
      messages: [
        {
          role: ChatCompletionRequestMessageRoleEnum.System,
          content: systemPrompt
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            mediaPart,
            {
              type: 'text',
              text: userPrompt
            }
          ]
        }
      ]
    }
  });

  const { segments, isFallback } = parseMediaModelSegmentsInternal({
    answerText,
    mediaType,
    collectionName
  });
  if (segments.length === 0) {
    throw new UserConfigError(
      `Empty ${mediaType} parse result from model ${model.name || model.model}`
    );
  }

  // 仅当模型输出符合结构化章节协议时准备缓存载荷；非 JSON 降级结果不落缓存，
  // 且必须等外层容量检查、事务提交与计费完成后才真正写入，杜绝失败后重试白嫖。
  const mediaParseCache: MediaParseCacheEntry | undefined = !isFallback
    ? {
        sourceId: cacheSourceId,
        sourceName: collectionName,
        text: JSON.stringify({ segments }),
        fileId,
        modelId: model.modelId
      }
    : undefined;

  const { calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = usage;
  const hasUsage =
    !!calls?.length ||
    inputTokens > 0 ||
    outputTokens > 0 ||
    (cacheReadTokens ?? 0) > 0 ||
    (cacheCreationTokens ?? 0) > 0;

  const mediaParseUsage: Parameters<typeof pushLLMTrainingUsage>[0] | undefined = hasUsage
    ? {
        teamId,
        model,
        calls,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        usageId,
        type:
          mediaType === 'audio'
            ? UsageItemTypeEnum.training_audioParse
            : UsageItemTypeEnum.training_videoParse
      }
    : undefined;

  return {
    ...buildMediaTrainingChunks({
      segments,
      mediaType,
      collectionName
    }),
    mediaParseUsage,
    mediaParseCache
  };
};

import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType,
  STTModelDataType,
  AIModelDataType,
  TTSModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { Readable } from 'node:stream';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../../common/logger';
import { normalizeModelUpstreamError, pickModelErrorDiagnosticFields } from '../error';
import { requestSpeech } from '../audio/speech';
import { getVectors } from '../embedding';
import { aiTranscriptions } from '../audio/transcriptions';
import { reRankRecall } from '../rerank';
import { createLLMResponse } from '../llm/request';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);

// 内置「你好」人声样例（1.41 秒，单声道，44.1 kHz，40 kbps MP3）。更换时需实测 Qwen ASR，原样例能正常解码但转写返回 400。
const SAMPLE_TEST_MP3_BASE64 =
  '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';

/** 获取 STT 连通性测试使用的内置样例音频二进制（MPEG-1 Layer 3）。 */
export const getSampleTestAudioBuffer = (): Buffer => Buffer.from(SAMPLE_TEST_MP3_BASE64, 'base64');

/** 单次模型测试/探测统一使用的请求超时时间（60 秒）。 */
export const MODEL_TEST_TIMEOUT_MS = 60000;

/**
 * 通用模型连通性与执行测试服务。
 * 统一承载系统模型、团队模型、草稿模型以及指定具体渠道 (channelId) 的端到端连通性测试。
 * 支持 LLM、Embedding、TTS、STT、Rerank 五种模型类型：
 * - LLM: 发起一条包含简单 'hi' 的 stream 请求，不持久化 response 记录；
 * - Embedding: 对单条测试文本 'Hi' 生成向量；
 * - TTS: 取模型配置中的第一个音色合成 'Hi' 测试音频；
 * - STT: 读取内置样例 MP3 音频流进行转写测试；
 * - Rerank: 对单条文档进行重排打分测试。
 *
 * 超时通过 AbortSignal 传递到实际 HTTP 客户端终止底层连接。
 */
export const testModelConnection = async ({
  model,
  teamId,
  channelId,
  timeoutMs = MODEL_TEST_TIMEOUT_MS,
  signal: parentSignal,
  onRequestStart
}: {
  model: AIModelDataType;
  teamId?: string;
  channelId?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRequestStart?: () => void;
}) => {
  const headers: Record<string, string> =
    channelId === undefined ? {} : { 'Aiproxy-Channel': String(channelId) };

  const runTest = async (signal: AbortSignal) => {
    if (model.type === 'llm') {
      if (!teamId) throw new UserError('LLM model test requires a team');
      await testLLMModel({ model, headers, teamId, timeoutMs, signal, onRequestStart });
      return;
    }
    if (model.type === 'embedding') {
      await testEmbeddingModel({ model, headers, timeoutMs, signal, onRequestStart });
      return;
    }
    if (model.type === 'tts') {
      await testTTSModel({ model, headers, timeoutMs, signal, onRequestStart });
      return;
    }
    if (model.type === 'stt') {
      await testSTTModel({ model, headers, timeoutMs, signal, onRequestStart });
      return;
    }
    if (model.type === 'rerank') {
      await testReRankModel({ model, headers, timeoutMs, signal, onRequestStart });
      return;
    }

    return Promise.reject('Model type not supported');
  };

  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(
    () => timeoutController.abort(new Error(`Model test timed out after ${timeoutMs}ms`)),
    timeoutMs
  );
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutController.signal])
    : timeoutController.signal;

  try {
    return await runTest(signal);
  } catch (error) {
    // 1. 自身超时与调用方主动取消保留原语义，供探活和调用方区分取消与上游失败。
    if (timeoutController.signal.aborted) throw timeoutController.signal.reason ?? error;
    if (parentSignal?.aborted) throw error;

    // 2. 归一化上游传输/API 异常为 ModelRequestError，避免响应层误报 HTTP 500 与 System unexpected error。
    const { error: normalizedError, classification } = normalizeModelUpstreamError(error, {
      signal
    });
    if (classification && classification.category !== 'aborted' && classification.errorCode) {
      logger.warn('Model connection test failed', {
        model: model.model,
        type: model.type,
        ...(channelId === undefined ? {} : { channelId }),
        ...pickModelErrorDiagnosticFields(classification)
      });
    }
    throw normalizedError;
  } finally {
    clearTimeout(timeoutHandle);
  }
};

/**
 * 测试 LLM 模型连通性。
 * 以 stream 模式发送 'hi' 文本，返回非空回复即判定为测试成功。
 */
const testLLMModel = async ({
  model,
  headers,
  teamId,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model: LLMModelDataType;
  headers: Record<string, string>;
  teamId: string;
  timeoutMs: number;
  signal: AbortSignal;
  onRequestStart?: () => void;
}) => {
  const { answerText } = await createLLMResponse({
    teamId,
    saveLLMResponseRecord: false,
    body: {
      model,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true
    },
    custonHeaders: headers,
    timeout: timeoutMs,
    signal,
    maxRetries: 0,
    onRequestStart
  });

  if (answerText) return answerText;
  return Promise.reject('Model response empty');
};

/**
 * 测试向量 Embedding 模型连通性。
 * 发送 'Hi' 文本向量化请求，成功解析返回的 vector 数组即判定为成功。
 */
const testEmbeddingModel = ({
  model,
  headers,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model: EmbeddingModelDataType;
  headers: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  onRequestStart?: () => void;
}) =>
  getVectors({
    model,
    inputs: [{ type: 'text', input: 'Hi' }],
    headers,
    timeoutMs,
    signal,
    onRequestStart
  });

/**
 * 测试语音合成 (TTS) 模型连通性。
 * 取模型默认配置的第一个音色，合成单句 'Hi' 的 mp3 音频流。
 */
const testTTSModel = async ({
  model,
  headers,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model: TTSModelDataType;
  headers: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  onRequestStart?: () => void;
}) => {
  const voice = model.config.voices[0]?.value;
  if (!voice) throw new UserError('TTS model test requires at least one voice');

  await requestSpeech({
    model,
    voice,
    input: 'Hi',
    speed: 1,
    timeoutMs,
    headers,
    signal,
    maxRetries: 0,
    onRequestStart
  });
};

/**
 * 测试语音识别 (STT) 模型连通性。
 * 将内置样例音频流发送转写，成功返回识别文本即判定为成功。
 */
const testSTTModel = async ({
  model,
  headers,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model: STTModelDataType;
  headers: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  onRequestStart?: () => void;
}) => {
  const { text } = await aiTranscriptions({
    model,
    fileStream: Readable.from(getSampleTestAudioBuffer()),
    filename: 'test.mp3',
    headers,
    timeoutMs,
    signal,
    onRequestStart
  });
  logger.info(`STT result: ${text}`);
};

/**
 * 测试重排 (Rerank) 模型连通性。
 * 对 Query 'Hi' 与单条候选文档 'Hi' 进行打分召回。
 */
const testReRankModel = async ({
  model,
  headers,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model: RerankModelDataType;
  headers: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  onRequestStart?: () => void;
}) => {
  await reRankRecall({
    model,
    query: 'Hi',
    documents: [{ id: '1', text: 'Hi' }],
    headers,
    timeoutMs,
    signal,
    onRequestStart
  });
};

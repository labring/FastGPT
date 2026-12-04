import type { NodeHttpResponse } from '../../../types/http';
import { getAIApi, getModelOpenAIOptions } from '../config';
import { normalizeRelayNoChannelError } from '../../../thirdProvider/aiproxy/error';
import { Readable } from 'stream';
import type { TTSModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import { resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import type { TTSUpstreamUsageType } from '@fastgpt/global/core/ai/audio/type';
import z from 'zod';

const TTSSSEEventSchema = z.object({
  type: z.string().optional(),
  audio: z.string().optional(),
  usage: z.record(z.string(), z.unknown()).optional(),
  error: z.union([z.string(), z.object({ message: z.string().optional() }).loose()]).optional()
});

/** 生产播报与模型探测共用的 TTS 请求入口，统一路由、超时、取消和无可用渠道错误。 */
export const requestSpeech = async ({
  model,
  voice,
  input,
  speed = 1,
  streamFormat,
  timeoutMs,
  signal,
  headers,
  maxRetries,
  onRequestStart
}: {
  model: TTSModelDataType;
  voice: string;
  input: string;
  speed?: number;
  streamFormat?: 'audio' | 'sse';
  timeoutMs?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  maxRetries?: number;
  onRequestStart?: () => void;
}) => {
  const { ai, requestMeta } = getAIApi(
    timeoutMs === undefined && !isTeamModel(model)
      ? undefined
      : {
          ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
          ...(isTeamModel(model) ? { model } : {})
        }
  );
  onRequestStart?.();
  try {
    return await ai.audio.speech.create(
      {
        model: model.model,
        // 上游兼容服务支持自定义音色，配置值不受 OpenAI 内置音色枚举限制。
        voice: voice as Parameters<typeof ai.audio.speech.create>[0]['voice'],
        input,
        response_format: 'mp3',
        speed,
        ...(streamFormat === 'sse' ? { stream_format: 'sse' as const } : {})
      },
      getModelOpenAIOptions({ model, baseUrl: requestMeta.baseUrl, signal, headers, maxRetries })
    );
  } catch (error) {
    throw normalizeRelayNoChannelError(error);
  }
};

/** 写入单个音频分片并响应背压与客户端提前断开，避免 SSE 解码循环挂起。 */
const writeAudioChunk = async (res: NodeHttpResponse, chunk: Buffer) => {
  if (chunk.length === 0 || res.writableEnded || res.destroyed) return;
  if (res.write(chunk)) return;
  await new Promise<void>((resolve) => {
    const cleanup = () => {
      res.off('drain', onDone);
      res.off('close', onDone);
      res.off('error', onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    res.once('drain', onDone);
    res.once('close', onDone);
    res.once('error', onDone);
  });
};

/**
 * 将合成音频输出到 HTTP 响应，并在完整读取后交付缓存 Buffer 与上游用量；
 * 仅当模型按 Tokens 计价时请求 SSE 协议以获取真实 input/output tokens，其余情况保持原始音频流直出。
 */
export async function text2Speech({
  res,
  onSuccess,
  onError,
  input,
  model,
  voice,
  speed = 1
}: {
  res: NodeHttpResponse;
  onSuccess: (e: {
    model: TTSModelDataType;
    buffer: Buffer;
    usage?: TTSUpstreamUsageType;
  }) => void | Promise<void>;
  onError: (e: any) => void;
  input: string;
  model: TTSModelDataType;
  voice: string;
  speed?: number;
}) {
  const streamFormat = resolveTTSPricing(model.pricing).type === 'tokens' ? 'sse' : undefined;
  const response = await requestSpeech({ model, voice, input, speed, streamFormat });

  if (!response.body) {
    throw new Error('Response body is empty');
  }

  const readableStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';

  if (contentType.includes('text/event-stream')) {
    const chunks: Buffer[] = [];
    const decoder = new TextDecoder('utf-8');
    let lineBuffer = '';
    let upstreamUsage: TTSUpstreamUsageType | undefined;

    const processLine = async (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;

      let rawEvent: unknown;
      try {
        rawEvent = JSON.parse(payload);
      } catch {
        return;
      }

      const parsed = TTSSSEEventSchema.safeParse(rawEvent);
      if (!parsed.success) return;
      const event = parsed.data;

      if (event.error !== undefined) {
        const message =
          typeof event.error === 'string'
            ? event.error
            : typeof event.error.message === 'string'
              ? event.error.message
              : JSON.stringify(event.error);
        throw new Error(message);
      }

      if (event.type === 'speech.audio.delta' && event.audio) {
        const audioChunk = Buffer.from(event.audio, 'base64');
        if (audioChunk.length > 0) {
          chunks.push(audioChunk);
          await writeAudioChunk(res, audioChunk);
        }
        return;
      }

      if (event.type === 'speech.audio.done' && event.usage) {
        upstreamUsage = event.usage;
      }
    };

    try {
      for await (const chunk of readableStream) {
        lineBuffer += decoder.decode(
          chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk)),
          { stream: true }
        );
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          await processLine(line);
        }
      }
      lineBuffer += decoder.decode();
      if (lineBuffer.trim()) {
        await processLine(lineBuffer);
      }

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      await onSuccess({ model, buffer: Buffer.concat(chunks), usage: upstreamUsage });
    } catch (e) {
      readableStream.destroy();
      onError(e);
    }
    return;
  }

  readableStream.pipe(res);

  const chunks: Uint8Array[] = [];

  readableStream.on('data', (chunk) => {
    chunks.push(chunk);
  });
  readableStream.on('end', () => {
    onSuccess({ model, buffer: Buffer.concat(chunks) });
  });
  readableStream.on('error', (e) => {
    onError(e);
  });
}

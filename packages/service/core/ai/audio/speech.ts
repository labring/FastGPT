import { getAIApi, getModelOpenAIOptions } from '../config';
import { normalizeRelayNoChannelError } from '../../../thirdProvider/aiproxy/error';
import { Readable, type Writable } from 'stream';
import type { TTSModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import { resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import type { TTSUpstreamUsageType } from '@fastgpt/global/core/ai/audio/type';
import z from 'zod';

const TTSSSEEventSchema = z.object({
  type: z.string().optional(),
  audio: z.string().optional(),
  usage: z.record(z.string(), z.unknown()).optional(),
  message: z.string().optional(),
  error: z.union([z.string(), z.object({ message: z.string().optional() }).loose()]).optional()
});

/** 按 WHATWG EventSource 规范从字节流组帧，兼容 \r\n / \r / \n、多行 data: 与注释行。 */
async function* iterateSseFrames(
  readableStream: Readable
): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = '';
  let dataLines: string[] = [];

  const flushFrame = () => {
    if (dataLines.length === 0 && !currentEvent) return null;
    const frame = {
      event: currentEvent,
      data: dataLines.join('\n')
    };
    currentEvent = '';
    dataLines = [];
    return frame;
  };

  const processLine = (line: string) => {
    if (line === '') return flushFrame();
    if (line.startsWith(':')) return null;

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
    return null;
  };

  const drainLines = (text: string, isFinal: boolean) => {
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n') {
        lines.push(text.slice(start, i));
        start = i + 1;
      } else if (ch === '\r') {
        if (i + 1 < text.length) {
          lines.push(text.slice(start, i));
          if (text[i + 1] === '\n') i++;
          start = i + 1;
        } else if (isFinal) {
          lines.push(text.slice(start, i));
          start = i + 1;
        }
      }
    }
    const rest = text.slice(start);
    if (isFinal && rest.length > 0) {
      lines.push(rest);
      return { lines, rest: '' };
    }
    return { lines, rest };
  };

  for await (const chunk of readableStream) {
    buffer += decoder.decode(chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk)), {
      stream: true
    });
    const { lines, rest } = drainLines(buffer, false);
    buffer = rest;
    for (const line of lines) {
      const frame = processLine(line);
      if (frame) yield frame;
    }
  }

  buffer += decoder.decode();
  const { lines } = drainLines(buffer, true);
  for (const line of lines) {
    const frame = processLine(line);
    if (frame) yield frame;
  }
  const trailing = flushFrame();
  if (trailing) yield trailing;
}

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
const writeAudioChunk = async (res: Writable, chunk: Buffer) => {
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
 * 将合成音频输出到可写响应流，并在完整读取后交付缓存 Buffer 与上游用量；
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
  res: Writable;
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
    let upstreamUsage: TTSUpstreamUsageType | undefined;
    let receivedDone = false;

    const processFrame = async (frame: { event: string; data: string }) => {
      const payload = frame.data.trim();
      if (!payload) {
        if (frame.event === 'error') {
          throw new Error('TTS SSE error event');
        }
        return;
      }
      if (payload === '[DONE]') return;

      let rawEvent: unknown;
      try {
        rawEvent = JSON.parse(payload);
      } catch {
        if (frame.event === 'error') {
          throw new Error(payload);
        }
        throw new Error('Invalid TTS SSE event payload');
      }

      const parsed = TTSSSEEventSchema.safeParse(rawEvent);
      if (!parsed.success) {
        if (frame.event === 'error') {
          throw new Error(payload);
        }
        throw new Error('Invalid TTS SSE event schema');
      }
      const event = parsed.data;
      const eventType = event.type ?? (frame.event || undefined);

      if (frame.event === 'error' || eventType === 'error' || event.error !== undefined) {
        const message =
          typeof event.error === 'string'
            ? event.error
            : typeof event.error?.message === 'string'
              ? event.error.message
              : typeof event.message === 'string'
                ? event.message
                : JSON.stringify(event.error ?? rawEvent);
        throw new Error(message);
      }

      if (eventType === 'speech.audio.delta' && event.audio) {
        const audioChunk = Buffer.from(event.audio, 'base64');
        if (audioChunk.length > 0) {
          chunks.push(audioChunk);
          await writeAudioChunk(res, audioChunk);
        }
        return;
      }

      if (eventType === 'speech.audio.done') {
        receivedDone = true;
        if (event.usage) {
          upstreamUsage = event.usage;
        }
      }
    };

    try {
      for await (const frame of iterateSseFrames(readableStream)) {
        await processFrame(frame);
      }

      const audioBuffer = Buffer.concat(chunks);
      // 必须收到明确的完成事件且解码出非空音频，避免残缺音频进入 24 小时缓存或空音频被计费。
      if (!receivedDone) {
        throw new Error('TTS SSE stream ended before speech.audio.done');
      }
      if (audioBuffer.length === 0) {
        throw new Error('TTS SSE stream completed with empty audio');
      }

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      await onSuccess({ model, buffer: audioBuffer, usage: upstreamUsage });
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

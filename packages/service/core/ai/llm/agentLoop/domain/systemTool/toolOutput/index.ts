import type { ChatCompletionTool } from '@fastgpt/global/core/ai/llm/type';
import { parseJsonArgs } from '../../../../../utils';
import { querySpilledToolOutput, ReadToolOutputParamsSchema } from './query';
import type {
  AgentToolOutputSpillMetadata,
  AgentToolOutputSpillReadResult,
  AgentToolOutputSpillStore
} from './store';

export const READ_TOOL_OUTPUT_TOOL_NAME = 'read_tool_output';

export const createReadToolOutputTool = (): ChatCompletionTool => ({
  type: 'function',
  function: {
    name: READ_TOOL_OUTPUT_TOOL_NAME,
    description:
      'Read exact records, fields, lines, or search matches from a previously summarized tool output snapshot using its spillId without re-calling the original tool. Only call this tool when a previous tool response explicitly provides a spillId.',
    parameters: {
      type: 'object',
      properties: {
        spillId: {
          type: 'string',
          description: 'The spillId returned in rawOutputRef from a summarized tool response.'
        },
        path: {
          type: 'string',
          description:
            'Optional JSON path such as "tickets", "data.items[2].body", or "[0].content". Omit for root or plain text snapshots.'
        },
        where: {
          type: 'array',
          description:
            'Optional exact/substring filter conditions when path resolves to a JSON array.',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string', description: 'Field path within each array element.' },
              equals: {
                description: 'Exact value match (string, number, boolean, or null).'
              },
              contains: {
                type: 'string',
                description: 'Case-insensitive literal substring match.'
              }
            },
            required: ['field']
          }
        },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of field names/paths to return for objects or array items.'
        },
        offset: {
          type: 'integer',
          description: 'Zero-based item offset for JSON array pagination (default 0).'
        },
        limit: {
          type: 'integer',
          description: 'Maximum array items to return per call (1-50, default 10).'
        },
        startLine: {
          type: 'integer',
          description: '1-based start line when reading plain text or a JSON string field.'
        },
        lineCount: {
          type: 'integer',
          description: 'Number of lines to return when paginating text (1-200).'
        },
        charOffset: {
          type: 'integer',
          description: 'Zero-based character offset when slicing a long single-line string.'
        },
        search: {
          type: 'string',
          description: 'Case-insensitive literal substring to search in text or string fields.'
        },
        contextLines: {
          type: 'integer',
          description: 'Surrounding lines included around each search match (0-5, default 1).'
        },
        maxChars: {
          type: 'integer',
          description: 'Maximum response character budget (200-12000, default 4000).'
        }
      },
      required: ['spillId']
    }
  }
});

export const isReadToolOutputToolName = (toolName: string) =>
  toolName === READ_TOOL_OUTPUT_TOOL_NAME;

type CachedSpillEntry = {
  content: string;
  parsedJson?: unknown;
  metadata: AgentToolOutputSpillMetadata;
  byteLength: number;
};

export type PerLoopSpillReader = {
  read: (
    spillId: string
  ) => Promise<
    | { ok: true; entry: CachedSpillEntry }
    | { ok: false; reason: 'not_found_or_expired' | 'read_failed'; message: string }
  >;
  prime: (params: { content: string; metadata: AgentToolOutputSpillMetadata }) => void;
};

const DEFAULT_CACHE_MAX_ENTRIES = 4;
const DEFAULT_CACHE_MAX_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MiB

/**
 * 单轮有界读穿 LRU 缓存 + 同 spillId 并发 in-flight Promise 去重。
 * 随 runFastAgentMainLoop 结束自动释放，不跨请求常驻内存。
 */
export const createPerLoopSpillReader = ({
  store,
  maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
  maxTotalBytes = DEFAULT_CACHE_MAX_TOTAL_BYTES
}: {
  store: AgentToolOutputSpillStore;
  maxEntries?: number;
  maxTotalBytes?: number;
}): PerLoopSpillReader => {
  const cache = new Map<string, CachedSpillEntry>();
  const inFlight = new Map<string, Promise<AgentToolOutputSpillReadResult>>();
  let cachedBytes = 0;

  const parseIfJson = (content: string, metadata: AgentToolOutputSpillMetadata) => {
    if (metadata.format !== 'json') return undefined;
    try {
      return JSON.parse(content);
    } catch {
      return undefined;
    }
  };

  const putEntry = (content: string, metadata: AgentToolOutputSpillMetadata): CachedSpillEntry => {
    const byteLength = Buffer.byteLength(content, 'utf-8');
    const entry: CachedSpillEntry = {
      content,
      parsedJson: parseIfJson(content, metadata),
      metadata,
      byteLength
    };

    if (byteLength > maxTotalBytes) {
      return entry;
    }

    const existing = cache.get(metadata.spillId);
    if (existing) {
      cachedBytes = Math.max(0, cachedBytes - existing.byteLength);
      cache.delete(metadata.spillId);
    }

    while (
      cache.size > 0 &&
      (cache.size >= maxEntries || cachedBytes + byteLength > maxTotalBytes)
    ) {
      const oldestKey = cache.keys().next().value;
      if (!oldestKey) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) cachedBytes = Math.max(0, cachedBytes - oldest.byteLength);
    }

    cache.set(metadata.spillId, entry);
    cachedBytes += byteLength;
    return entry;
  };

  return {
    prime: ({ content, metadata }) => {
      putEntry(content, metadata);
    },

    read: async (spillId) => {
      const cached = cache.get(spillId);
      if (cached) {
        if (Date.now() <= cached.metadata.expiresAt) {
          // 刷新 LRU 热度顺序
          cache.delete(spillId);
          cache.set(spillId, cached);
          return { ok: true, entry: cached };
        }
        // 已到计划清理时间时淘汰本地缓存并回源确认底层对象是否仍在；对象仍在则返回原文，已删除则返回未命中。
        cache.delete(spillId);
        cachedBytes = Math.max(0, cachedBytes - cached.byteLength);
      }

      // 并发读取同一 spillId 时复用同一条在途请求，避免重复拉取与解压 S3 对象。
      let pending = inFlight.get(spillId);
      if (!pending) {
        pending = store.read(spillId).finally(() => {
          inFlight.delete(spillId);
        });
        inFlight.set(spillId, pending);
      }

      const readResult = await pending;
      if (!readResult.ok) {
        return readResult;
      }

      const entry = putEntry(readResult.content, readResult.metadata);
      return { ok: true, entry };
    }
  };
};

/**
 * 执行内置只读 `read_tool_output` 工具调用。
 */
export const executeReadToolOutputTool = async ({
  rawArgs,
  reader
}: {
  rawArgs: string;
  reader?: PerLoopSpillReader;
}): Promise<{
  response: string;
  errorMessage?: string;
  internalOnly?: boolean;
  hideInUI?: boolean;
}> => {
  if (!reader) {
    const response = JSON.stringify({
      error: 'SNAPSHOT_STORE_UNAVAILABLE',
      message: 'Tool output snapshot store is not enabled for this session.'
    });
    return { response, errorMessage: response };
  }

  const parsedArgs = ReadToolOutputParamsSchema.safeParse(parseJsonArgs(rawArgs));
  if (!parsedArgs.success) {
    const response = JSON.stringify({
      error: 'INVALID_ARGUMENTS',
      message: parsedArgs.error.message
    });
    return { response, errorMessage: response };
  }

  const loaded = await reader.read(parsedArgs.data.spillId);
  if (!loaded.ok) {
    const response = JSON.stringify({
      error:
        loaded.reason === 'not_found_or_expired'
          ? 'SNAPSHOT_EXPIRED_OR_NOT_FOUND'
          : 'SNAPSHOT_READ_FAILED',
      spillId: parsedArgs.data.spillId,
      message:
        loaded.reason === 'not_found_or_expired'
          ? `${loaded.message} Re-call the original tool if you still need fresh data.`
          : loaded.message
    });
    return { response, errorMessage: response };
  }

  const queryResult = querySpilledToolOutput({
    content: loaded.entry.content,
    parsedJson: loaded.entry.parsedJson,
    format: loaded.entry.metadata.format,
    params: parsedArgs.data
  });

  return {
    response: queryResult.response,
    ...(queryResult.ok ? {} : { errorMessage: queryResult.response }),
    ...(loaded.entry.metadata.internalOnly ? { internalOnly: true } : {}),
    ...(loaded.entry.metadata.hideInUI ? { hideInUI: true } : {})
  };
};

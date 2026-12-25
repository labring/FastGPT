import z from 'zod';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  AIChatItemValueSchema,
  ChatResponseOffloadSlotSchema,
  UserChatItemValueItemSchema
} from '@fastgpt/global/core/chat/type';
import { extractValidToolCiteLinks } from '@fastgpt/global/core/chat/utils';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import type {
  ChatSubagentRunRead,
  CreateChatSubagentRunWrite
} from '@fastgpt/dal/db/repos/chatSubagentItem/repo.type';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE as UNAVAILABLE_MSG
} from '../../common/http/apiError';
import { getLogger, LogCategories } from '../../common/logger';
import {
  buildChatResponseOffloadKey as buildKey,
  CHAT_RESPONSE_OFFLOAD_IO_TIMEOUT_MS as IO_TIMEOUT_MS,
  getS3ChatResponseOffloadSource as getOffloadSource,
  isValidChatResponseOffloadKey as isValidKey,
  type ChatResponseOffloadSourceScope,
  type S3ChatResponseOffloadSource
} from '../../common/s3/sources/chatResponseOffload';
import { serviceEnv } from '../../env';

const logger = getLogger(LogCategories.MODULE.CHAT.RECORD);
const PREVIEW_MAX_CHARS = 1200;
const CONCURRENCY = 6;

/** 16 个排障/文本字段（严禁纳入 `errorText`）+ 1 个权威 `pluginOutput` = 17 个直卸字段。 */
const ALL_CHAT_RESPONSE_OFFLOAD_FIELDS: readonly string[] =
  'httpResult httpErrorResult params body headers codeLog customInputs customOutputs nodeInputs toolInput toolRes query textOutput reasoningText systemPrompt error pluginOutput'.split(
    ' '
  );
const AUTHORITATIVE_FIELDS = new Set(['pluginOutput']);
const RECORD_FIELDS = new Set(
  'httpResult httpErrorResult params headers customInputs customOutputs nodeInputs toolInput'.split(
    ' '
  )
);
const SubagentPayloadSchema = z.object({
  input: z.array(UserChatItemValueItemSchema),
  steps: z.array(AIChatItemValueSchema)
});

export type ChatResponseOffloadSourceLike = Pick<
  S3ChatResponseOffloadSource,
  'uploadPayload' | 'readPayload'
>;
type OffloadableRow = { _id?: string; data?: Record<string, unknown>; offloadKeys?: string[] };
type OffloadOpts = ChatResponseOffloadSourceScope & {
  thresholdBytes?: number;
  timeoutMs?: number;
  source?: ChatResponseOffloadSourceLike;
};
type Budget = { signal: AbortSignal; abort: (reason?: unknown) => void };

const runBudgetedPool = async <T>(p: {
  items: readonly T[];
  timeoutMs: number;
  failFast?: boolean;
  worker: (item: T, budget: Budget) => Promise<void>;
}) => {
  if (p.items.length === 0) return;
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new Error(`Offload timeout (${p.timeoutMs}ms)`)),
    p.timeoutMs
  );
  timer.unref?.();
  const budget: Budget = { signal: ctrl.signal, abort: (r) => ctrl.abort(r) };
  let cursor = 0;
  let firstErr: unknown;
  let failed = false;
  try {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, p.items.length) }, async () => {
        while (!failed && cursor < p.items.length) {
          const item = p.items[cursor++];
          try {
            await p.worker(item, budget);
          } catch (err) {
            if (p.failFast && !failed) {
              failed = true;
              firstErr = err;
            }
          }
        }
      })
    );
    if (failed) throw firstErr;
  } finally {
    clearTimeout(timer);
  }
};

const safeJson = (v: unknown) => {
  try {
    return JSON.stringify(v);
  } catch {
    return undefined;
  }
};

const toPreview = (v: unknown) => {
  const s = typeof v === 'string' ? v : (safeJson(v) ?? '');
  return s.length > PREVIEW_MAX_CHARS ? `${s.slice(0, PREVIEW_MAX_CHARS)}...` : s;
};

const replaceSlots = (
  node: Record<string, unknown>,
  opts: { prefix: string; map: Map<string, unknown> }
): Record<string, unknown> => {
  let changed = false;
  const next: Record<string, unknown> = { ...node };
  for (const f of ALL_CHAT_RESPONSE_OFFLOAD_FIELDS) {
    const slot = `${opts.prefix}${f}`;
    if (opts.map.has(slot)) {
      next[f] = opts.map.get(slot);
      changed = true;
    }
  }
  for (const cf of childrenResponseFields) {
    const list = node[cf];
    if (!Array.isArray(list)) continue;
    let listChanged = false;
    const nextList = list.map((c, i) => {
      const cloned = isPlainRecord(c)
        ? replaceSlots(c, { prefix: `${opts.prefix}${cf}_${i}_`, map: opts.map })
        : c;
      if (cloned !== c) listChanged = true;
      return cloned;
    });
    if (listChanged) {
      next[cf] = nextList;
      changed = true;
    }
  }
  return changed ? next : node;
};

const putSlot = (
  byRow: Map<number, Map<string, unknown>>,
  p: { i: number; s: string; v: unknown }
) => {
  const m = byRow.get(p.i) ?? new Map<string, unknown>();
  m.set(p.s, p.v);
  byRow.set(p.i, m);
};

const walkResponseFields = (
  data: unknown,
  opts: {
    onField: (entry: { field: string; slot: string; value: unknown }) => void;
    prefix?: string;
  }
) => {
  if (!isPlainRecord(data)) return;
  const prefix = opts.prefix ?? '';
  for (const field of ALL_CHAT_RESPONSE_OFFLOAD_FIELDS) {
    const value = data[field];
    if (value !== undefined && value !== null)
      opts.onField({ field, slot: `${prefix}${field}`, value });
  }
  for (const cf of childrenResponseFields) {
    const list = data[cf];
    if (Array.isArray(list)) {
      list.forEach((c, i) =>
        walkResponseFields(c, { onField: opts.onField, prefix: `${prefix}${cf}_${i}_` })
      );
    }
  }
};

const applyRowReplacements = <T extends OffloadableRow>(
  rows: readonly T[],
  opts: { byRow: Map<number, Map<string, unknown>>; keysByRow?: Map<number, string[]> }
): T[] =>
  rows.map((row, i) => {
    const map = opts.byRow.get(i);
    if (!map || !isPlainRecord(row.data)) return row;
    const rKeys = opts.keysByRow?.get(i);
    return {
      ...row,
      data: replaceSlots(row.data, { prefix: '', map }),
      ...(rKeys?.length
        ? { offloadKeys: [...new Set([...(row.offloadKeys ?? []), ...rKeys])] }
        : {})
    };
  });

/** 批量扫描 17 个大字段并并发（6）直卸 S3（整批共享超时预算）；失败字段回退原样内联写库保真。 */
export const offloadNodeResponseItems = async <T extends OffloadableRow & { _id: string }>(
  params: OffloadOpts & { items: readonly T[] }
): Promise<{ items: T[]; uploadedKeys: string[] }> => {
  const threshold = params.thresholdBytes ?? serviceEnv.CHAT_RESPONSE_OFFLOAD_THRESHOLD_BYTES;
  const timeoutMs = params.timeoutMs ?? IO_TIMEOUT_MS;
  const { sourceType, sourceId } = params;
  const tasks: Array<{
    rowIndex: number;
    field: string;
    slot: string;
    key: string;
    value: unknown;
  }> = [];
  params.items.forEach((item, rowIndex) => {
    walkResponseFields(item.data, {
      onField: ({ field, slot, value }) => {
        const text = safeJson(value);
        if (text === undefined || Buffer.byteLength(text, 'utf-8') <= threshold) return;
        const key = buildKey({ sourceType, sourceId, kind: 'response', rowId: item._id, slot });
        tasks.push({ rowIndex, field, slot, key, value });
      }
    });
  });
  if (tasks.length === 0) return { items: [...params.items], uploadedKeys: [] };

  const src = params.source ?? getOffloadSource();
  const byRow = new Map<number, Map<string, unknown>>();
  const keysByRow = new Map<number, string[]>();
  const uploadedKeys: string[] = [];

  await runBudgetedPool({
    items: tasks,
    timeoutMs,
    worker: async (t, budget) => {
      try {
        await src.uploadPayload({ key: t.key, payload: t.value, signal: budget.signal });
        const citeLinks = t.field === 'toolRes' ? extractValidToolCiteLinks(t.value) : undefined;
        putSlot(byRow, {
          i: t.rowIndex,
          s: t.slot,
          v: {
            __offload: { key: t.key },
            preview: toPreview(t.value),
            ...(citeLinks ? { citeLinks } : {})
          }
        });
        keysByRow.set(t.rowIndex, [...(keysByRow.get(t.rowIndex) ?? []), t.key]);
        uploadedKeys.push(t.key);
      } catch (error) {
        logger.warn('Failed to offload node response field to S3; keeping inline', {
          field: t.field,
          key: t.key,
          error
        });
      }
    }
  });

  return uploadedKeys.length === 0
    ? { items: [...params.items], uploadedKeys: [] }
    : { uploadedKeys, items: applyRowReplacements(params.items, { byRow, keysByRow }) };
};

/** 回读节点响应外置字段：仅解引用本行已登记且前缀/槽位匹配的键；权威 `pluginOutput`、超预算或严格模式首错抛 503。 */
export const hydrateNodeResponseRows = async <T extends OffloadableRow>(
  params: Omit<OffloadOpts, 'thresholdBytes'> & { rows: readonly T[]; strict?: boolean }
): Promise<T[]> => {
  const timeoutMs = params.timeoutMs ?? IO_TIMEOUT_MS;
  const strict = params.strict ?? false;
  const { sourceType, sourceId } = params;
  const tasks: Array<{
    rowIndex: number;
    field: string;
    slot: string;
    key: string;
    preview: string;
    raw: unknown;
    auth: boolean;
  }> = [];
  params.rows.forEach((row, rowIndex) => {
    if (!row.offloadKeys?.length) return;
    const reg = new Set(row.offloadKeys);
    walkResponseFields(row.data, {
      onField: ({ field, slot, value: raw }) => {
        if (!isPlainRecord(raw) || !Object.hasOwn(raw, '__offload')) return;
        const parsed = ChatResponseOffloadSlotSchema.safeParse(raw);
        if (!parsed.success) return;
        const key = parsed.data.__offload.key;
        if (
          !reg.has(key) ||
          !isValidKey({ sourceType, sourceId, key, kind: 'response', rowId: row._id, slot })
        )
          return;
        tasks.push({
          rowIndex,
          field,
          slot,
          key,
          preview: parsed.data.preview,
          raw,
          auth: AUTHORITATIVE_FIELDS.has(field)
        });
      }
    });
  });
  if (tasks.length === 0) return [...params.rows];

  const src = params.source ?? getOffloadSource();
  const byRow = new Map<number, Map<string, unknown>>();
  await runBudgetedPool({
    items: tasks,
    timeoutMs,
    failFast: true,
    worker: async (t, budget) => {
      try {
        putSlot(byRow, {
          i: t.rowIndex,
          s: t.slot,
          v: await src.readPayload({ key: t.key, signal: budget.signal, timeoutMs })
        });
      } catch (error) {
        if (strict || t.auth || budget.signal.aborted) {
          budget.abort(error);
          if (error instanceof ApiHttpError) throw error;
          logger.warn('Failed to hydrate node response field', {
            field: t.field,
            key: t.key,
            error
          });
          throw new ApiHttpError(503, UNAVAILABLE_MSG);
        }
        logger.warn('Failed to hydrate debug node response field; degrading to preview', {
          field: t.field,
          key: t.key,
          error
        });
        const citeLinks = t.field === 'toolRes' ? extractValidToolCiteLinks(t.raw) : undefined;
        const v = RECORD_FIELDS.has(t.field)
          ? { preview: t.preview }
          : citeLinks
            ? { preview: t.preview, citeLinks }
            : t.preview;
        putSlot(byRow, { i: t.rowIndex, s: t.slot, v });
      }
    }
  });

  return applyRowReplacements(params.rows, { byRow });
};

/** 子 Agent 终态 `{ input, steps }` 超阈值直卸 S3；上传失败回退原样内联保真。 */
export const offloadSubagentRunPayload = async (
  params: OffloadOpts & {
    rowId: string;
    input: CreateChatSubagentRunWrite['input'];
    steps: CreateChatSubagentRunWrite['steps'];
  }
): Promise<{
  input: CreateChatSubagentRunWrite['input'];
  steps: CreateChatSubagentRunWrite['steps'];
  offloadKey?: string;
}> => {
  const threshold = params.thresholdBytes ?? serviceEnv.CHAT_RESPONSE_OFFLOAD_THRESHOLD_BYTES;
  const payload = { input: params.input, steps: params.steps };
  const text = safeJson(payload);
  if (text === undefined || Buffer.byteLength(text, 'utf-8') <= threshold) return payload;
  const key = buildKey({
    sourceType: params.sourceType,
    sourceId: params.sourceId,
    kind: 'subagent',
    rowId: params.rowId,
    slot: 'payload'
  });
  const src = params.source ?? getOffloadSource();
  try {
    await src.uploadPayload({
      key,
      payload,
      signal: AbortSignal.timeout(params.timeoutMs ?? IO_TIMEOUT_MS)
    });
    return { input: [], steps: [], offloadKey: key };
  } catch (error) {
    logger.warn('Failed to offload subagent run payload to S3; keeping inline', { key, error });
    return payload;
  }
};

/** 实时回读子 Agent 外置载荷（权威轨迹，首错即止并统一抛脱敏 HTTP 503）。 */
export const hydrateSubagentRuns = async (
  params: Omit<OffloadOpts, 'thresholdBytes'> & { runs: readonly ChatSubagentRunRead[] }
): Promise<ChatSubagentRunRead[]> => {
  const tasks = params.runs.flatMap((run, index) =>
    run.offloadKey ? [{ index, run, key: run.offloadKey }] : []
  );
  if (tasks.length === 0) return [...params.runs];
  const timeoutMs = params.timeoutMs ?? IO_TIMEOUT_MS;
  const { sourceType, sourceId } = params;
  const src = params.source ?? getOffloadSource();
  const restored = new Map<number, z.infer<typeof SubagentPayloadSchema>>();

  await runBudgetedPool({
    items: tasks,
    timeoutMs,
    failFast: true,
    worker: async ({ index, run, key }, budget) => {
      const fail = (reason: string, extra?: Record<string, unknown>) => {
        logger.warn(reason, { runId: run._id, key, ...extra });
        const err = new ApiHttpError(503, UNAVAILABLE_MSG);
        budget.abort(err);
        return err;
      };
      if (
        !isValidKey({
          sourceType,
          sourceId,
          key,
          kind: 'subagent',
          rowId: run._id,
          slot: 'payload'
        })
      ) {
        throw fail('Invalid subagent offloadKey rejected');
      }
      let raw: unknown;
      try {
        raw = await src.readPayload({ key, signal: budget.signal, timeoutMs });
      } catch (error) {
        budget.abort(error);
        if (error instanceof ApiHttpError) throw error;
        throw fail('Failed to hydrate subagent run payload', { error });
      }
      const parsed = SubagentPayloadSchema.safeParse(raw);
      if (!parsed.success)
        throw fail('Corrupted subagent offload payload', { issues: parsed.error.issues });
      restored.set(index, parsed.data);
    }
  });

  return params.runs.map((run, i) => {
    const r = restored.get(i);
    return r ? { ...run, input: r.input, steps: r.steps } : run;
  });
};

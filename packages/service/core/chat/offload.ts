import z from 'zod';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { batchRun, isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  AIChatItemValueSchema,
  HydratedNodeResponseReadSchema,
  UserChatItemValueItemSchema
} from '@fastgpt/global/core/chat/type';
import {
  extractValidToolCiteLinks,
  PUBLIC_OUTLINK_ERROR_TEXT
} from '@fastgpt/global/core/chat/utils';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import type {
  ChatSubagentRunRead,
  CreateChatSubagentRunWrite
} from '@fastgpt/dal/db/repos/chatSubagentItem/repo.type';
import {
  ChatResponseStorageUnavailableError,
  isChatResponseStorageUnavailableError
} from '../../common/http/apiError';
import { getLogger, LogCategories } from '../../common/logger';
import {
  buildChatResponseOffloadKey as buildKey,
  CHAT_RESPONSE_OFFLOAD_IO_TIMEOUT_MS as IO_TIMEOUT_MS,
  getS3ChatResponseOffloadSource as getOffloadSource,
  isValidChatResponseOffloadKey as isValidKey,
  type ChatResponseOffloadSourceScope as Scope,
  type S3ChatResponseOffloadSource as S3Src
} from '../../common/s3/sources/chatResponseOffload';
import { serviceEnv } from '../../env';

const logger = getLogger(LogCategories.MODULE.CHAT.RECORD);
const CONCURRENCY = 6;
const DERIVED_ERROR_TEXT_MAX_LEN = 256;
// 对齐 chatItemResponse/mongo/repo.ts 的 PREVIEW/QUOTE_AUTH 投影、sumPointsByChatIds、左侧骨架树展示及写契约必填标识。
const AUTH_CHILD_F = 'id nodeId parentId moduleType runId runEpoch'.split(' ');
const CHILD_EXTRA =
  'moduleName moduleLogo moduleNameArgs runningTime toolId errorText errorCaptured totalPoints';
const CHILD_F = [...AUTH_CHILD_F, ...CHILD_EXTRA.split(' ')];
const ROOT_F = [...CHILD_F, 'isToolCall'];
const SHRINK_ROOT_F = [...AUTH_CHILD_F, 'totalPoints'];
const ROW_MATCH_F = 'id nodeId moduleType'.split(' ');
const AUTH_QF = ['id', 'collectionId'];
const EXTERNAL_AUTH_QF = [
  ...AUTH_QF,
  'datasetId',
  'externalTargetFingerprint',
  'chunkIndex',
  'sourceName'
];
const Q_EXTRA = 'collectionType datasetId sourceId sourceName chunkIndex score metadata'.split(' ');
const PREVIEW_QF = [...AUTH_QF, ...Q_EXTRA];
const EXTERNAL_PREVIEW_QF = [...PREVIEW_QF, 'externalSource', 'externalTargetFingerprint'];
const SubagentSchema = z.object({
  input: z.array(UserChatItemValueItemSchema),
  steps: z.array(AIChatItemValueSchema)
});

export type ChatResponseOffloadSourceLike = Pick<S3Src, 'uploadPayload' | 'readPayload'>;
type RowLike = { _id?: string; data?: Record<string, unknown>; offloadKey?: string };
type HydrateOpts = Scope & { timeoutMs?: number; source?: ChatResponseOffloadSourceLike };
type OffloadOpts = HydrateOpts & { thresholdBytes?: number };
type SubagentPayload = Pick<CreateChatSubagentRunWrite, 'input' | 'steps'>;

const overThreshold = (v: unknown, th = serviceEnv.CHAT_RESPONSE_OFFLOAD_THRESHOLD_BYTES) => {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? '') > th;
  } catch {
    return false;
  }
};
const pick = (src: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.flatMap((k) => (src[k] !== undefined ? [[k, src[k]]] : [])));
const pickSkeleton = (
  node: Record<string, unknown>,
  mode: 'root' | 'child' | 'shrinkRoot' | 'shrinkChild'
): Record<string, unknown> => {
  const shrink = mode === 'shrinkRoot' || mode === 'shrinkChild';
  const isRoot = mode === 'root' || mode === 'shrinkRoot';
  const out = pick(
    node,
    shrink ? (isRoot ? SHRINK_ROOT_F : AUTH_CHILD_F) : isRoot ? ROOT_F : CHILD_F
  );
  if (shrink) out.moduleName = '';
  else if (!out.errorText && node.error)
    // 历史节点仅有 `error` 无 `errorText` 时，派生有界轻量摘要确保左侧树标红不丢失，且不把原始大 `error` 写回 Mongo 骨架。
    out.errorText = getErrorMessage(node.error, PUBLIC_OUTLINK_ERROR_TEXT)
      .trim()
      .slice(0, DERIVED_ERROR_TEXT_MAX_LEN);
  const qs = Array.isArray(node.quoteList)
    ? node.quoteList.filter(isPlainRecord).map((q) => {
        const source = q.externalSource;
        if (!isPlainRecord(source)) return pick(q, mode === 'root' ? PREVIEW_QF : AUTH_QF);
        if (mode === 'root') return pick(q, EXTERNAL_PREVIEW_QF);
        return {
          ...pick(q, EXTERNAL_AUTH_QF),
          externalSource: pick(source, ['documentId', 'chunkId', 'capabilities'])
        };
      })
    : [];
  if (qs.length) out.quoteList = qs;
  const citeLinks = mode === 'root' ? extractValidToolCiteLinks(node.toolRes) : undefined;
  if (citeLinks) out.toolRes = { citeLinks };
  for (const cf of childrenResponseFields) {
    const kids = Array.isArray(node[cf])
      ? node[cf].filter(isPlainRecord).map((c) => pickSkeleton(c, shrink ? 'shrinkChild' : 'child'))
      : [];
    if (kids.length) out[cf] = kids;
  }
  return out;
};
/** 剥离展示字段并保留 `quoteAuth`、`sumPointsByChatIds` 与写契约最小身份骨架（应对 >16MiB 投影骨架）。 */
export const shrinkOffloadedSkeleton = (node: Record<string, unknown>) =>
  pickSkeleton(node, 'shrinkRoot');

const parseHydratedNode = (raw: unknown, row: RowLike) => {
  if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim()) return undefined;
  if (raw.parentId !== undefined && typeof raw.parentId !== 'string') return undefined;
  const d = isPlainRecord(row.data) ? row.data : undefined;
  if (!d) return undefined;
  const sameParent = (raw.parentId || '') === (typeof d.parentId === 'string' ? d.parentId : '');
  if (!sameParent || raw.runId !== d.runId || raw.runEpoch !== d.runEpoch) return undefined;
  if (ROW_MATCH_F.some((f) => d[f] !== undefined && raw[f] !== d[f])) return undefined;
  const parsed = HydratedNodeResponseReadSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
};
const uploadOne = async (
  p: HydrateOpts & { key: string; payload: unknown; signal?: AbortSignal }
) => {
  const { key, payload, source = getOffloadSource() } = p;
  const signal = p.signal ?? AbortSignal.timeout(p.timeoutMs ?? IO_TIMEOUT_MS);
  if (signal.aborted) return false;
  try {
    await source.uploadPayload({ key, payload, signal });
    return true;
  } catch (error) {
    logger.warn('Failed to offload chat payload to S3; keeping inline', { key, error });
    return false;
  }
};
const hydrateByKey = async <TRow extends { _id?: string; offloadKey?: string }, TPayload>(
  p: HydrateOpts & {
    kind: 'response' | 'subagent';
    rows: readonly TRow[];
    parse: (raw: unknown, row: TRow) => TPayload | undefined;
    apply: (row: TRow, payload: TPayload) => TRow;
  }
) => {
  const out = [...p.rows];
  const tasks = out.flatMap((r, i) =>
    r.offloadKey !== undefined ? [{ i, r, key: r.offloadKey }] : []
  );
  if (!tasks.length) return out;
  const { timeoutMs = IO_TIMEOUT_MS, source = getOffloadSource() } = p;
  const ctrl = new AbortController();
  const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(timeoutMs)]);
  await batchRun({
    arr: tasks,
    batchSize: CONCURRENCY,
    fn: async ({ i, r, key }) => {
      const fail = (msg: string, error?: unknown) => {
        const err = isChatResponseStorageUnavailableError(error)
          ? error
          : new ChatResponseStorageUnavailableError();
        if (err !== error) logger.warn(msg, { kind: p.kind, rowId: r._id, key, error });
        ctrl.abort(err);
        return err;
      };
      if (!r._id || !isValidKey({ ...p, rowId: r._id, key })) throw fail('Invalid offloadKey');
      const raw = await source.readPayload({ key, signal, timeoutMs }).catch((e) => {
        throw fail('Failed to hydrate offloaded payload', e);
      });
      const parsed = p.parse(raw, r);
      if (parsed === undefined) throw fail('Corrupted offload payload');
      out[i] = p.apply(r, parsed);
    }
  });
  return out;
};

/** 整行 `data` 超阈值时直卸单个 S3 对象并留固定投影骨架；失败行回退原样内联写库保真。 */
export const offloadNodeResponseItems = async <T extends RowLike & { _id: string }>(
  p: OffloadOpts & { items: readonly T[] }
) => {
  const out: (T & { offloadKey?: string })[] = [...p.items];
  const tasks = out.flatMap((it, i) =>
    isPlainRecord(it.data) && overThreshold(it.data, p.thresholdBytes)
      ? [{ i, key: buildKey({ ...p, kind: 'response', rowId: it._id }), data: it.data }]
      : []
  );
  if (!tasks.length) return out;
  const signal = AbortSignal.timeout(p.timeoutMs ?? IO_TIMEOUT_MS);
  await batchRun({
    arr: tasks,
    batchSize: CONCURRENCY,
    fn: async ({ i, key, data }) => {
      if (await uploadOne({ ...p, key, payload: data, signal }))
        out[i] = { ...out[i], data: pickSkeleton(data, 'root'), offloadKey: key };
    }
  });
  return out;
};

/** 实时回读整行外置节点响应：键非法、读取失败、损坏或超时统一抛脱敏 HTTP 503。 */
export const hydrateNodeResponseRows = <T extends RowLike>(
  p: HydrateOpts & { rows: readonly T[] }
) =>
  hydrateByKey({
    ...p,
    kind: 'response',
    parse: parseHydratedNode,
    apply: (row, data) => ({ ...row, data })
  });

/** 子 Agent 终态 `{ input, steps }` 超阈值直卸 S3；上传失败回退原样内联保真。 */
export const offloadSubagentRunPayload = async (
  p: OffloadOpts & SubagentPayload & { rowId: string }
) => {
  const payload: SubagentPayload & { offloadKey?: string } = { input: p.input, steps: p.steps };
  if (!overThreshold(payload, p.thresholdBytes)) return payload;
  const key = buildKey({ ...p, kind: 'subagent' });
  return (await uploadOne({ ...p, key, payload }))
    ? { input: [], steps: [], offloadKey: key }
    : payload;
};

/** 实时回读子 Agent 外置载荷（首错即止并统一抛脱敏 HTTP 503）。 */
export const hydrateSubagentRuns = (p: HydrateOpts & { runs: readonly ChatSubagentRunRead[] }) =>
  hydrateByKey({
    ...p,
    kind: 'subagent',
    rows: p.runs,
    parse: (raw) => SubagentSchema.safeParse(raw).data,
    apply: (run, pl) => ({ ...run, input: pl.input, steps: pl.steps })
  });

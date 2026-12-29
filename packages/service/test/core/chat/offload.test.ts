import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { mergeNodeResponseDataByIdAndParent } from '@fastgpt/global/core/chat/utils/mergeNode';
import { GetResDataResponseSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import {
  ChatItemResponsePreviewDataSchema,
  ChatItemResponseQuoteAuthItemReadSchema,
  ChatItemResponseWriteDataSchema
} from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE,
  ChatResponseStorageUnavailableError
} from '@fastgpt/service/common/http/apiError';
import { getSseErrorResponse, processError } from '@fastgpt/service/common/response';
import {
  buildChatResponseOffloadKey,
  S3ChatResponseOffloadSource
} from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import {
  hydrateNodeResponseRows,
  hydrateSubagentRuns,
  offloadNodeResponseItems,
  offloadSubagentRunPayload,
  type ChatResponseOffloadSourceLike
} from '@fastgpt/service/core/chat/offload';
import {
  isUnrecoverableWorkflowPersistenceError,
  WorkflowPersistenceFatalError
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import {
  sanitizeOutLinkError,
  WorkflowTransportError
} from '@fastgpt/service/core/workflow/transport/errors';
import { serializeWorkflowTransportError } from '@fastgpt/service/core/workflow/transport/workerRunner';

const m = vi.hoisted(() => ({
  scheduleS3Deletion: vi.fn(),
  removeS3TTL: vi.fn(),
  getFileStream: vi.fn(),
  uploadObject: vi.fn()
}));
vi.mock('@fastgpt/service/common/s3/buckets/private', () => ({
  S3PrivateBucket: class {
    readonly bucketName = 'fastgpt-private';
    client = { uploadObject: m.uploadObject };
    getFileStream = m.getFileStream;
  }
}));
vi.mock('@fastgpt/service/common/s3/utils', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  scheduleS3Deletion: m.scheduleS3Deletion,
  removeS3TTL: m.removeS3TTL
}));

const makeMem = (): ChatResponseOffloadSourceLike => {
  const s = new Map<string, unknown>();
  return {
    uploadPayload: vi.fn(
      async ({ key, payload }) => (s.set(key, payload), { key, rawBytes: 128, compressedBytes: 64 })
    ),
    readPayload: vi.fn(async ({ key }) => {
      if (s.has(key)) return s.get(key);
      throw new ChatResponseStorageUnavailableError();
    })
  };
};
const nd = (id: string, extra?: Record<string, unknown>) => ({
  id,
  nodeId: id,
  moduleName: id,
  moduleType: FlowNodeTypeEnum.chatNode,
  ...extra
});

describe('chat response & subagent per-row S3 offload', () => {
  const teamId = createEntityId();
  const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: createEntityId() };
  const fail503 = { statusCode: 503, message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE };
  const keyOf = (rowId: string, kind: 'response' | 'subagent' = 'response') =>
    buildChatResponseOffloadKey({ ...scope, kind, rowId });

  beforeEach(() => vi.clearAllMocks());

  it('offloads >64KiB row with fixed skeleton, hydrates losslessly, and enforces 503/dedupe/64MiB', async () => {
    const source = makeMem();
    const [bigId, smallId, qId, colId, cqId, cColId] = [0, 1, 2, 3, 4, 5].map(createEntityId);
    const [p20, citeLinks] = ['x'.repeat(20_000), [{ name: 'Doc', url: 'https://example.com' }]];
    const q = {
      id: qId,
      collectionId: colId,
      datasetId: 'ds',
      sourceId: 's1',
      sourceName: 'a.md',
      chunkIndex: 0,
      score: []
    };
    const cSkel = nd('c1', {
      parentId: 'n1',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      runId: 'r1',
      runEpoch: 2,
      quoteList: [{ id: cqId, collectionId: cColId }]
    });
    const skel = nd('n1', {
      parentId: 'p0',
      moduleType: FlowNodeTypeEnum.tool,
      runId: 'r1',
      runEpoch: 2,
      toolId: 't1',
      isToolCall: true,
      errorText: 'e',
      errorCaptured: true,
      totalPoints: 3.5,
      quoteList: [q],
      toolRes: { citeLinks },
      childrenResponses: [cSkel]
    });
    const full = {
      ...skel,
      quoteList: [{ ...q, q: 'heavy', a: 'heavy' }],
      toolRes: { raw: p20, citeLinks },
      httpResult: { d: p20 },
      codeLog: p20,
      textOutput: p20,
      pluginOutput: { ans: 'sec' },
      childrenResponses: [
        {
          ...cSkel,
          quoteList: [{ ...q, id: cqId, collectionId: cColId, sourceName: 'drop' }],
          pluginOutput: { d: 1 }
        }
      ]
    };
    const small = nd('n-s', { textOutput: 'tiny' });
    const out = await offloadNodeResponseItems({
      ...scope,
      items: [
        { _id: bigId, data: full },
        { _id: smallId, data: small }
      ],
      source
    });
    const d0 = out[0].data;
    const hyd = await hydrateNodeResponseRows({ ...scope, rows: out, source });
    expect(d0).toEqual(skel);
    expect(hyd.map((r) => r.data)).toEqual([full, small]);
    expect([out[0].offloadKey, out[1]]).toEqual([keyOf(bigId), { _id: smallId, data: small }]);
    expect(source.uploadPayload).toHaveBeenCalledTimes(1);
    expect(source.readPayload).toHaveBeenCalledTimes(1);
    expect(ChatItemResponseWriteDataSchema.safeParse(d0).success).toBe(true);
    expect(ChatItemResponsePreviewDataSchema.safeParse(d0).success).toBe(true);
    const qa = { _id: bigId, chatItemDataId: 'd1', data: d0 };
    expect(ChatItemResponseQuoteAuthItemReadSchema.safeParse(qa).success).toBe(true);
    const slowFn = vi.fn(({ signal }: { signal?: AbortSignal }) => {
      return new Promise<never>((_, rej) =>
        signal?.addEventListener('abort', () => rej(new Error('to')), { once: true })
      );
    });
    const slow: ChatResponseOffloadSourceLike = { uploadPayload: slowFn, readPayload: slowFn };
    const smallRow = { _id: bigId, data: small };
    const toOpts = { ...scope, items: [smallRow], thresholdBytes: 5, timeoutMs: 25, source: slow };
    expect((await offloadNodeResponseItems(toOpts))[0]).toEqual(smallRow);
    const key = keyOf(bigId);
    const hyd1 = (
      data: Record<string, unknown> | undefined,
      o: { source: ChatResponseOffloadSourceLike; offloadKey?: string; timeoutMs?: number }
    ) => {
      const rows = [{ _id: bigId, data, offloadKey: o.offloadKey ?? key }];
      return hydrateNodeResponseRows({ ...scope, rows, ...o });
    };
    const ro = (readPayload: ChatResponseOffloadSourceLike['readPayload']) => ({
      uploadPayload: vi.fn(),
      readPayload
    });
    const forgedSrc = ro(vi.fn().mockResolvedValue(nd('n1', { leaked: true })));
    const otherKey = keyOf(bigId).replace(scope.sourceId, createEntityId());
    for (const c of [
      { source: ro(vi.fn().mockRejectedValue(new Error(`NoSuchKey/${key}`))) },
      ...[otherKey, '', '   '].map((offloadKey) => ({ offloadKey, source: forgedSrc })),
      { source: slow, timeoutMs: 20 }
    ])
      await expect(hyd1(nd('n1'), c)).rejects.toMatchObject(fail503);
    expect(forgedSrc.readPayload).not.toHaveBeenCalled();
    const bucket = new S3ChatResponseOffloadSource();
    let rel!: (s: Readable) => void;
    m.getFileStream.mockImplementationOnce(() => new Promise<Readable>((r) => (rel = r)));
    const ctrlA = new AbortController();
    const pA = bucket.readPayload({ key, signal: ctrlA.signal });
    const pB = bucket.readPayload({ key });
    expect(m.getFileStream).toHaveBeenCalledTimes(1);
    ctrlA.abort(new Error('a-left'));
    await expect(pA).rejects.toThrow('a-left');
    rel(Readable.from([gzipSync(Buffer.from('{"ok":true}'))]));
    await expect(pB).resolves.toEqual({ ok: true });
    m.removeS3TTL.mockResolvedValueOnce({ deletedCount: 0 });
    await expect(bucket.confirmPersisted({ keys: [key] })).rejects.toThrow('Failed to confirm');
    const s3 = new Map<string, Buffer>();
    const put = (v: unknown) => s3.set(key, gzipSync(Buffer.from(JSON.stringify(v))));
    m.uploadObject.mockImplementation(async ({ key: k, body }: { key: string; body: Buffer }) => {
      s3.set(k, body);
      return { key: k };
    });
    m.getFileStream.mockImplementation(async (k: string) =>
      s3.has(k) ? Readable.from([s3.get(k)!]) : undefined
    );
    // Corrupted / mismatched identity, parentId, pluginOutput or numeric contract -> 503
    const [root2, okOut] = [nd('n1', { runEpoch: 2 }), { pluginOutput: { ok: 1 } }];
    const nullFields = { runningTime: null, totalPoints: null, errorText: null, textOutput: null };
    const valid2 = { ...root2, ...okOut, ...nullFields, childrenResponses: [nd('c1', nullFields)] };
    const bad = async (r: Record<string, unknown> | undefined, p: unknown) => {
      put(p);
      await expect(hyd1(r, { source: bucket })).rejects.toMatchObject(fail503);
    };
    const badEntries = Object.entries({
      id: 'other',
      runEpoch: 9,
      parentId: 'other-root',
      nodeId: 'other-node',
      runId: 'forged',
      pluginOutput: ['bad'],
      runningTime: { ms: 1 },
      totalPoints: [1],
      childrenResponses: [nd('c1', { pluginOutput: ['bad'] })],
      pluginDetail: [nd('c2', { ...okOut, runningTime: { ms: 1 } })]
    }).map(([k, v]) => ({ ...valid2, [k]: v }));
    for (const p of [
      'corrupted',
      {},
      { nodeId: 'n1' },
      ...badEntries,
      { ...valid2, pluginOutput: null },
      { ...valid2, childrenResponses: [nd('c3', { ...okOut, totalPoints: [1] })] }
    ])
      await bad(root2, p);
    // Raw identity checks run before schema normalization (missing nodeId / unknown moduleType -> 503)
    const emptySkel = nd('n1', { nodeId: '', moduleType: FlowNodeTypeEnum.emptyNode, runEpoch: 2 });
    await bad(emptySkel, { ...emptySkel, nodeId: undefined });
    await bad(emptySkel, { ...emptySkel, moduleType: 'tamperedUnknown' });
    for (const r of [undefined, nd('n1', { runEpoch: 2, parentId: 'p0' }), nd('n1')])
      await bad(r, valid2);
    // Hydrated payload returns normalized parsed.data (nulls stripped, no own undefined keys)
    put(valid2);
    const h0 = (await hyd1(root2, { source: bucket }))[0].data!;
    const hKid = Array.isArray(h0.childrenResponses) ? h0.childrenResponses[0] : null;
    const hasNull = (o: unknown) =>
      !!o && typeof o === 'object' && Object.keys(nullFields).some((k) => Object.hasOwn(o, k));
    const prevRow = nd('n1', { runEpoch: 2, runningTime: 1.5, totalPoints: 2, textOutput: 'keep' });
    const [merged] = mergeNodeResponseDataByIdAndParent([prevRow, h0]);
    expect(h0).toEqual({ ...root2, ...okOut, childrenResponses: [nd('c1')] });
    expect([hasNull(h0), hasNull(hKid)]).toEqual([false, false]);
    expect(GetResDataResponseSchema.safeParse([h0]).success).toBe(true);
    expect([merged.runningTime, merged.totalPoints, merged.textOutput]).toEqual([1.5, 2, 'keep']);
    const [exact64, k64] = ['a'.repeat(64 * 1024 * 1024 - 2), keyOf('r64')];
    expect((await bucket.uploadPayload({ key: k64, payload: exact64 })).rawBytes).toBe(
      64 * 1024 * 1024
    );
    expect(await bucket.readPayload({ key: k64 })).toBe(exact64);
    vi.clearAllMocks();
    await expect(bucket.uploadPayload({ key: k64, payload: `${exact64}a` })).rejects.toThrow(
      /exceeds max size/
    );
    const overItems = [{ _id: 'r65', data: nd('r65', { textOutput: `${exact64}a` }) }];
    const [over0] = await offloadNodeResponseItems({ ...scope, items: overItems, source: bucket });
    expect([m.scheduleS3Deletion.mock.calls.length, m.uploadObject.mock.calls.length]).toEqual([
      0, 0
    ]);
    expect(over0.offloadKey).toBeUndefined();
  });

  it('round-trips subagent offload with 503 on forged key and maps persistence errors safely', async () => {
    const [subSrc, subId] = [makeMem(), createEntityId()];
    const [input, steps] = ['ask', 'ans'].map((s) => [{ text: { content: s.repeat(40) } }]);
    const offOpts = { ...scope, rowId: subId, input, steps, thresholdBytes: 32, source: subSrc };
    const off = await offloadSubagentRunPayload(offOpts);
    const run = {
      _id: subId,
      teamId,
      subSessionId: createEntityId(),
      targetAppId: scope.sourceId,
      rootSourceType: scope.sourceType,
      rootSourceId: scope.sourceId,
      rootChatId: 'c1',
      rootChatItemDataId: 'd1',
      runSeq: 1,
      input: [],
      steps: [],
      offloadKey: off.offloadKey
    };
    const [hydSub] = await hydrateSubagentRuns({ ...scope, runs: [run], source: subSrc });
    expect([off.offloadKey, off.steps, hydSub.steps]).toEqual([
      keyOf(subId, 'subagent'),
      [],
      steps
    ]);
    const badKey = 'chat-response-offload/app/other/subagent/bad.json.gz';
    await subSrc.uploadPayload({ key: badKey, payload: { input: [], steps: [] } });
    for (const k of [badKey, '', '   '])
      await expect(
        hydrateSubagentRuns({ ...scope, runs: [{ ...run, offloadKey: k }], source: subSrc })
      ).rejects.toMatchObject(fail503);
    const inSub = await hydrateSubagentRuns({
      ...scope,
      runs: [{ ...run, offloadKey: undefined }],
      source: subSrc
    });
    expect(inSub[0].steps).toEqual([]);

    const err503 = new ChatResponseStorageUnavailableError();
    const errs = [
      new ServerConfigError(ModelErrEnum.unExist, 'sec'),
      err503,
      AppErrEnum.unExist
    ].map((e) => new WorkflowTransportError(serializeWorkflowTransportError(e)));
    const unrec = [
      new WorkflowPersistenceFatalError(),
      err503,
      new ApiHttpError(503, 'biz'),
      new DbTransactionOutcomeUnknownError(new Error('x')),
      new Error('ok')
    ];
    expect(unrec.map(isUnrecoverableWorkflowPersistenceError)).toEqual([
      true,
      true,
      false,
      true,
      false
    ]);
    expect(processError({ error: err503 }).httpStatus).toBe(503);
    expect(JSON.parse(getSseErrorResponse(err503).data)).toMatchObject({
      code: 503,
      httpStatus: 503,
      message: fail503.message
    });
    const san = [...errs, new UserError('hint')].map(sanitizeOutLinkError);
    expect(san[0]).toMatchObject({ httpStatus: 500, message: PUBLIC_OUTLINK_ERROR_TEXT });
    expect([san[1], san[2]]).toEqual([errs[1], errs[2]]);
    expect(san[3]).toMatchObject({ message: 'hint' });
  });

  it('preserves external dataset quote preview, quoteAuth fingerprint, and hydrated remoteChunkId across S3 offload', async () => {
    const extSrc = makeMem();
    const rowId = createEntityId();
    const extQuote = {
      id: 'ext-chunk-1',
      datasetId: createEntityId(),
      collectionId: 'external:ds-1:doc-1',
      sourceName: 'Remote Guide.pdf',
      sourceUrl: 'https://kb.example.com/docs/1',
      chunkIndex: 3,
      score: [],
      isExternalDataset: true,
      remoteDocumentId: 'doc-1',
      canReadExternalSource: true,
      canReadExternalChunk: true,
      canDownloadExternalSource: true,
      externalDatasetPluginName: { en: 'Dify', 'zh-CN': 'Dify 知识库' },
      externalTargetFingerprint: 'v1:fp-abc123',
      metadata: { remoteChunkId: 'rc-99' }
    };
    const bigNode = {
      id: 'ds-ext-root',
      nodeId: 'n-ds',
      moduleName: 'External Search',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      textOutput: 'x'.repeat(2048),
      quoteList: [extQuote],
      childrenResponses: [
        {
          id: 'ds-ext-child',
          parentId: 'ds-ext-root',
          nodeId: 'n-ds-child',
          moduleName: 'Nested External Search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ ...extQuote, id: 'ext-chunk-2' }]
        }
      ]
    };

    const [offloaded] = await offloadNodeResponseItems({
      ...scope,
      items: [{ _id: rowId, data: bigNode }],
      thresholdBytes: 256,
      source: extSrc
    });
    expect(offloaded.offloadKey).toBe(keyOf(rowId));

    // Root skeleton preserves both preview display fields AND quoteAuth fingerprint/locator fields
    expect(offloaded.data?.quoteList).toEqual([
      expect.objectContaining({
        id: 'ext-chunk-1',
        isExternalDataset: true,
        remoteDocumentId: 'doc-1',
        canReadExternalSource: true,
        canReadExternalChunk: true,
        canDownloadExternalSource: true,
        sourceUrl: 'https://kb.example.com/docs/1',
        externalDatasetPluginName: { en: 'Dify', 'zh-CN': 'Dify 知识库' },
        externalTargetFingerprint: 'v1:fp-abc123',
        metadata: { remoteChunkId: 'rc-99' }
      })
    ]);
    // Nested child skeleton preserves quoteAuth fields required for external quote verification
    const childSkeleton = (offloaded.data?.childrenResponses as Record<string, unknown>[])?.[0];
    expect(childSkeleton?.quoteList).toEqual([
      expect.objectContaining({
        id: 'ext-chunk-2',
        isExternalDataset: true,
        remoteDocumentId: 'doc-1',
        canReadExternalChunk: true,
        canDownloadExternalSource: true,
        externalTargetFingerprint: 'v1:fp-abc123',
        metadata: { remoteChunkId: 'rc-99' }
      })
    ]);

    // Hydrated full node keeps remoteChunkId on external quote without q
    const [hydrated] = await hydrateNodeResponseRows({
      ...scope,
      rows: [offloaded],
      source: extSrc
    });
    expect((hydrated.data?.quoteList as Record<string, unknown>[])?.[0]).toMatchObject({
      id: 'ext-chunk-1',
      isExternalDataset: true,
      metadata: { remoteChunkId: 'rc-99' }
    });
  });
});

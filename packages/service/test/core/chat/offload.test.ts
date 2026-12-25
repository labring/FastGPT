import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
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
  WorkflowNodeResponseWriter,
  WorkflowPersistenceFatalError
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { createAgentNodeResponseCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agent/nodeResponseCollector';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import {
  sanitizeOutLinkError,
  WorkflowTransportError
} from '@fastgpt/service/core/workflow/transport/errors';
import { serializeWorkflowTransportError } from '@fastgpt/service/core/workflow/transport/workerRunner';

const OFFLOAD_17_FIELDS = [
  'httpResult',
  'httpErrorResult',
  'params',
  'body',
  'headers',
  'codeLog',
  'customInputs',
  'customOutputs',
  'nodeInputs',
  'toolInput',
  'toolRes',
  'query',
  'textOutput',
  'reasoningText',
  'systemPrompt',
  'error',
  'pluginOutput'
] as const;

const m = vi.hoisted(() => ({
  scheduleS3Deletion: vi.fn(),
  removeS3TTL: vi.fn(),
  confirmPersisted: vi.fn(),
  uploadPayload: vi.fn(),
  readPayload: vi.fn(),
  runInTransaction: vi.fn(),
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
vi.mock('@fastgpt/service/common/s3/sources/chatResponseOffload', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  getS3ChatResponseOffloadSource: () => ({
    uploadPayload: m.uploadPayload,
    readPayload: m.readPayload,
    confirmPersisted: m.confirmPersisted
  })
}));
vi.mock('@fastgpt/dal/db/transaction', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  runInTransaction: m.runInTransaction
}));

const makeMem = (): ChatResponseOffloadSourceLike => {
  const store = new Map<string, unknown>();
  return {
    uploadPayload: vi.fn(async ({ key, payload }) => {
      store.set(key, payload);
      return { key, rawBytes: 128, compressedBytes: 64 };
    }),
    readPayload: vi.fn(async ({ key }) => {
      if (!store.has(key)) throw new ApiHttpError(503, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE);
      return store.get(key);
    })
  };
};

describe('chat response & subagent S3 offload', () => {
  const sourceType = ChatSourceTypeEnum.app;
  const sourceId = createEntityId();
  const teamId = createEntityId();
  const scope = { sourceType, sourceId };
  const keyOf = (rowId: string, slot: string) =>
    buildChatResponseOffloadKey({ ...scope, kind: 'response', rowId, slot });

  beforeEach(() => {
    vi.clearAllMocks();
    m.runInTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ dialect: 'mongo', datasource: 'main', afterCommit: vi.fn() })
    );
  });

  it('offloads 17 fields (excl. errorText), preserves citeLinks, blocks pointer collision', async () => {
    const source = makeMem();
    const rowId = createEntityId();
    const big = 'x'.repeat(200);
    const data: Record<string, unknown> = {
      id: 'n1',
      nodeId: 'n1',
      moduleName: 'N1',
      moduleType: FlowNodeTypeEnum.pluginOutput,
      errorText: big,
      toolRes: { raw: big, citeLinks: [{ name: 'Doc', url: 'https://example.com' }] },
      pluginOutput: { result: big }
    };
    for (const f of OFFLOAD_17_FIELDS) {
      if (!(f in data)) data[f] = { v: `${f}:${big}` };
    }

    const res = await offloadNodeResponseItems({
      ...scope,
      items: [{ _id: rowId, data }],
      thresholdBytes: 64,
      source
    });
    expect(res.uploadedKeys).toHaveLength(17);
    expect(res.items[0].data.errorText).toBe(big);
    expect(res.items[0].data.toolRes).toMatchObject({
      citeLinks: [{ name: 'Doc', url: 'https://example.com' }]
    });
    expect((await hydrateNodeResponseRows({ ...scope, rows: res.items, source }))[0].data).toEqual(
      data
    );

    const clean = makeMem();
    const uObj = { __offload: { key: keyOf(rowId, 'httpResult') }, preview: 'user-data' };
    const fKey = buildChatResponseOffloadKey({
      sourceType,
      sourceId: createEntityId(),
      kind: 'response',
      rowId,
      slot: 'pluginOutput'
    });
    const fObj = { __offload: { key: fKey }, preview: 'forged' };
    const guarded = await hydrateNodeResponseRows({
      ...scope,
      rows: [
        { _id: rowId, data: { pluginOutput: uObj }, offloadKeys: [] },
        { _id: rowId, data: { pluginOutput: fObj }, offloadKeys: [fKey] }
      ],
      source: clean
    });
    expect(clean.readPayload).not.toHaveBeenCalled();
    expect(guarded.map((r) => r.data?.pluginOutput)).toEqual([uObj, fObj]);
  });

  it('enforces shared timeout inline fallback, 503 zero-path-leakage on pluginOutput, debug degradation, and read dedupe', async () => {
    const rowId = createEntityId();
    const slow: ChatResponseOffloadSourceLike = {
      uploadPayload: vi.fn(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise<{ key: string; rawBytes: number; compressedBytes: number }>((_, rej) =>
            signal?.addEventListener('abort', () => rej(new Error('timeout')), { once: true })
          )
      ),
      readPayload: vi.fn()
    };
    const bigVal = { text: 'a'.repeat(200) };
    const w = await offloadNodeResponseItems({
      ...scope,
      items: [{ _id: rowId, data: { pluginOutput: bigVal, httpResult: bigVal } }],
      thresholdBytes: 32,
      timeoutMs: 25,
      source: slow
    });
    expect(w.uploadedKeys).toEqual([]);
    expect(w.items[0].data.pluginOutput).toEqual(bigVal);

    const pKey = keyOf(rowId, 'pluginOutput');
    const dKey = keyOf(rowId, 'httpResult');
    const failSrc: ChatResponseOffloadSourceLike = {
      uploadPayload: vi.fn(),
      readPayload: vi.fn().mockRejectedValue(new Error(`NoSuchKey fastgpt-private/${pKey}`))
    };
    await expect(
      hydrateNodeResponseRows({
        ...scope,
        rows: [
          {
            _id: rowId,
            data: { pluginOutput: { __offload: { key: pKey }, preview: 'p' } },
            offloadKeys: [pKey]
          }
        ],
        source: failSrc
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    });

    const deg = await hydrateNodeResponseRows({
      ...scope,
      rows: [
        {
          _id: rowId,
          data: { httpResult: { __offload: { key: dKey }, preview: 'short' } },
          offloadKeys: [dKey]
        }
      ],
      strict: false,
      source: failSrc
    });
    expect(deg[0].data?.httpResult).toEqual({ preview: 'short' });
    expect(JSON.stringify(deg[0].data)).not.toContain(dKey);

    const bucket = new S3ChatResponseOffloadSource();
    const buf = gzipSync(Buffer.from(JSON.stringify({ ok: true }), 'utf-8'));
    let release!: (s: Readable) => void;
    m.getFileStream.mockImplementationOnce(() => new Promise<Readable>((r) => (release = r)));
    const ctrlA = new AbortController();
    const pA = bucket.readPayload({ key: dKey, signal: ctrlA.signal });
    const pB = bucket.readPayload({ key: dKey });
    expect(m.getFileStream).toHaveBeenCalledTimes(1);
    ctrlA.abort(new Error('a-left'));
    await expect(pA).rejects.toThrow('a-left');
    release(Readable.from([buf]));
    await expect(pB).resolves.toEqual({ ok: true });
    m.removeS3TTL.mockResolvedValueOnce({ deletedCount: 0 });
    await expect(bucket.confirmPersisted({ keys: [dKey] })).rejects.toThrow('Failed to confirm');
  });

  it('gates write-side offload by repo capability, preserves pluginOutput on slim fallback, propagates fatal 503, and sanitizes outLink errors', async () => {
    m.uploadPayload.mockResolvedValue({ key: 'k', rawBytes: 100, compressedBytes: 50 });
    m.confirmPersisted.mockResolvedValue(1);
    const createMany = vi.fn().mockResolvedValue(1);
    const bigNode = {
      id: 'n1',
      nodeId: 'n1',
      moduleName: 'HTTP',
      moduleType: FlowNodeTypeEnum.httpRequest468,
      httpResult: { big: 'z'.repeat(70_000) }
    };

    // 1. Repo without deleteBySourceWithOffloadKeys (OceanBase) skips offload & writes inline
    const obWriter = new WorkflowNodeResponseWriter({
      ...scope,
      teamId,
      chatId: 'c-ob',
      chatItemDataId: 'c-ob',
      repo: { createMany }
    });
    await obWriter.record([bigNode]);
    await obWriter.flush();
    expect(m.uploadPayload).not.toHaveBeenCalled();
    expect(runInTransaction).not.toHaveBeenCalled();

    // 2. Capable repo commits createMany + confirmPersisted in tx & skips OutcomeUnknown retry
    const mkCapable = (chatId: string, cm = createMany) =>
      new WorkflowNodeResponseWriter({
        ...scope,
        teamId,
        chatId,
        chatItemDataId: chatId,
        repo: {
          createMany: cm,
          deleteBySourceWithOffloadKeys: vi.fn(),
          exceedsWriteRowSizeLimit: (item) =>
            Buffer.byteLength(JSON.stringify(item)) > 16 * 1024 * 1024
        }
      });
    const w1 = mkCapable('c1');
    await w1.record([bigNode]);
    await w1.flush();
    expect(runInTransaction).toHaveBeenCalledTimes(1);
    expect(m.confirmPersisted).toHaveBeenCalledTimes(1);

    m.runInTransaction.mockRejectedValueOnce(new DbTransactionOutcomeUnknownError(new Error('?')));
    const w2 = mkCapable('c2');
    await w2.record([bigNode]);
    await expect(w2.flush()).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
    expect(runInTransaction).toHaveBeenCalledTimes(2);

    // 3. Confirmed rollback falls back to lossless inline raw items (top-level & nested childrenResponses[].pluginOutput),
    //    per-row isolation saves healthy sibling when a >16 MiB authoritative row fails, and collector/writer latch OutcomeUnknown
    const persistedInline: Array<{ data: Record<string, unknown>; offloadKeys?: string[] }> = [];
    const inlineFallbackCm = vi.fn(
      async (arg: {
        items: Array<{ data: Record<string, unknown>; offloadKeys?: string[] }>;
        tx?: unknown;
      }) => {
        if (!arg.tx) persistedInline.push(...arg.items);
        return arg.items.length;
      }
    );
    m.confirmPersisted.mockRejectedValue(new Error('ttl confirm unavailable'));
    const top74k = 't'.repeat(74_000);
    const nested74k = 'n'.repeat(74_000);
    const wInline = mkCapable('c-inline-fb', inlineFallbackCm);
    await wInline.record([
      {
        id: 'p-top',
        nodeId: 'p-top',
        moduleName: 'Out',
        moduleType: FlowNodeTypeEnum.pluginOutput,
        textOutput: 'keep-lossless-inline',
        pluginOutput: { val: top74k }
      },
      {
        id: 'p-parent',
        nodeId: 'p-parent',
        moduleName: 'Parent',
        moduleType: FlowNodeTypeEnum.pluginModule,
        childrenResponses: [
          {
            id: 'p-child',
            nodeId: 'p-child',
            moduleName: 'ChildOut',
            moduleType: FlowNodeTypeEnum.pluginOutput,
            pluginOutput: { val: nested74k }
          }
        ]
      }
    ]);
    await wInline.flush();
    await wInline.close();
    expect(persistedInline).toHaveLength(2);
    expect(persistedInline[0].offloadKeys).toBeUndefined();
    expect(persistedInline[0].data).toMatchObject({
      id: 'p-top',
      textOutput: 'keep-lossless-inline',
      pluginOutput: { val: top74k }
    });
    expect(persistedInline[1].offloadKeys).toBeUndefined();
    expect(persistedInline[1].data).toMatchObject({
      id: 'p-parent',
      childrenResponses: [{ id: 'p-child', pluginOutput: { val: nested74k } }]
    });
    m.confirmPersisted.mockResolvedValue(1);

    // Real 17 MiB mixed batch: 17 MiB codeLog (upload fails) + 17 MiB pluginOutput (upload succeeds) + healthy sibling ->
    // 1 batch write: codeLog slimmed, healthy sibling keeps textOutput/customOutputs, pluginOutput confirms ONLY its key & hydrates 17 MiB
    const huge17MiB = 'x'.repeat(17 * 1024 * 1024);
    const mixedStore = new Map<string, unknown>();
    m.uploadPayload.mockImplementation(
      async ({ key, payload }: { key: string; payload: unknown }) => {
        if (key.endsWith('_codeLog.json.gz')) throw new Error('s3 codeLog upload failed');
        mixedStore.set(key, payload);
        return { key, rawBytes: 1, compressedBytes: 1 };
      }
    );
    m.readPayload.mockImplementation(async ({ key }: { key: string }) => mixedStore.get(key));
    m.confirmPersisted.mockClear();
    const mixedSaved: Array<{
      _id: string;
      data: Record<string, unknown>;
      offloadKeys?: string[];
    }> = [];
    const mixedCm = vi.fn(
      async (arg: {
        items: Array<{ _id: string; data: Record<string, unknown>; offloadKeys?: string[] }>;
      }) => {
        mixedSaved.push(...arg.items);
        return arg.items.length;
      }
    );
    const wMixed = mkCapable('c-mixed-17m', mixedCm);
    await wMixed.record([
      {
        id: 'log-17m',
        nodeId: 'log-17m',
        moduleName: 'Code',
        moduleType: FlowNodeTypeEnum.code,
        codeLog: huge17MiB
      },
      {
        id: 'plugin-17m',
        nodeId: 'plugin-17m',
        moduleName: 'Out',
        moduleType: FlowNodeTypeEnum.pluginOutput,
        pluginOutput: { val: huge17MiB }
      },
      {
        id: 'healthy-node',
        nodeId: 'healthy-node',
        moduleName: 'Ok',
        moduleType: FlowNodeTypeEnum.chatNode,
        textOutput: 'hello',
        customOutputs: { status: 'ok' }
      }
    ]);
    await wMixed.flush();
    expect(mixedCm).toHaveBeenCalledTimes(1);
    expect(mixedSaved).toHaveLength(3);
    expect(mixedSaved[0].data.codeLog).toBeUndefined();
    expect(mixedSaved[2].data).toMatchObject({
      id: 'healthy-node',
      textOutput: 'hello',
      customOutputs: { status: 'ok' }
    });
    const pluginKeys = mixedSaved[1].offloadKeys ?? [];
    expect(pluginKeys).toHaveLength(1);
    expect(m.confirmPersisted).toHaveBeenCalledWith(expect.objectContaining({ keys: pluginKeys }));
    const hydratedMixed = await hydrateNodeResponseRows({
      ...scope,
      rows: [mixedSaved[1]],
      source: {
        uploadPayload: m.uploadPayload,
        readPayload: m.readPayload
      }
    });
    expect(hydratedMixed[0].data).toMatchObject({ pluginOutput: { val: huge17MiB } });

    // Pre-filtered batch (17 MiB errorText + 74k pluginOutput + normal) still runs 3-retry primary loop & 4th-call inline fallback
    const errTextRows = [
      {
        id: 'err-17m',
        nodeId: 'err-17m',
        moduleName: 'Err',
        moduleType: FlowNodeTypeEnum.chatNode,
        errorText: huge17MiB
      },
      {
        id: 'plug-74k',
        nodeId: 'plug-74k',
        moduleName: 'Out',
        moduleType: FlowNodeTypeEnum.pluginOutput,
        pluginOutput: { val: top74k }
      },
      {
        id: 'norm-ok',
        nodeId: 'norm-ok',
        moduleName: 'Ok',
        moduleType: FlowNodeTypeEnum.chatNode,
        textOutput: 'keep-ok'
      }
    ];
    for (const persistentConfirmFail of [false, true]) {
      const saved: Array<{ data: Record<string, unknown>; offloadKeys?: string[] }> = [];
      let calls = 0;
      const cm = vi.fn(
        async (arg: {
          items: Array<{ data: Record<string, unknown>; offloadKeys?: string[] }>;
          tx?: unknown;
        }) => {
          calls += 1;
          if (persistentConfirmFail ? !arg.tx : calls === 2) saved.push(...arg.items);
          return arg.items.length;
        }
      );
      if (persistentConfirmFail) m.confirmPersisted.mockRejectedValue(new Error('ttl down'));
      else
        m.confirmPersisted
          .mockRejectedValueOnce(new Error('transient ttl fail'))
          .mockResolvedValue(1);
      const wRetry = mkCapable(`c-err17-${persistentConfirmFail}`, cm);
      await wRetry.record(errTextRows);
      await wRetry.flush();
      expect(calls).toBe(persistentConfirmFail ? 4 : 2);
      expect(saved).toHaveLength(3);
      expect(saved[0].data.errorText).toBeUndefined();
      expect(saved[1].offloadKeys?.length ?? 0).toBe(persistentConfirmFail ? 0 : 1);
      expect(saved[2].data).toMatchObject({ id: 'norm-ok', textOutput: 'keep-ok' });
      const hydrated = await hydrateNodeResponseRows({
        ...scope,
        rows: [saved[1]],
        source: { uploadPayload: m.uploadPayload, readPayload: m.readPayload }
      });
      expect(hydrated[0].data).toMatchObject({ pluginOutput: { val: top74k } });
    }
    m.confirmPersisted.mockResolvedValue(1);

    // Real 17 MiB authoritative upload failure + healthy sibling -> healthy sibling persists losslessly before throwing 503
    m.uploadPayload.mockRejectedValue(new Error('s3 down'));
    const savedHealthyIds: string[] = [];
    const isoCm = vi.fn(async (arg: { items: Array<{ data: Record<string, unknown> }> }) => {
      savedHealthyIds.push(...arg.items.map((it) => String(it.data.id)));
      return arg.items.length;
    });
    const wIso = mkCapable('c-iso', isoCm);
    await wIso.record([
      {
        id: 'oversized-nested',
        nodeId: 'oversized-nested',
        moduleName: 'Parent',
        moduleType: FlowNodeTypeEnum.pluginModule,
        childrenResponses: [
          {
            id: 'huge-child',
            nodeId: 'huge-child',
            moduleName: 'Out',
            moduleType: FlowNodeTypeEnum.pluginOutput,
            pluginOutput: { huge: huge17MiB }
          }
        ]
      },
      {
        id: 'healthy-sibling',
        nodeId: 'healthy-sibling',
        moduleName: 'Ok',
        moduleType: FlowNodeTypeEnum.chatNode,
        textOutput: 'keep-me'
      }
    ]);
    await expect(wIso.flush()).rejects.toBeInstanceOf(WorkflowPersistenceFatalError);
    await expect(wIso.close()).rejects.toBeInstanceOf(WorkflowPersistenceFatalError);
    expect(savedHealthyIds).toEqual(['healthy-sibling']);
    m.uploadPayload.mockResolvedValue({ key: 'k', rawBytes: 1, compressedBytes: 1 });

    // Persistent DB outage on 5 rows and 500 rows never amplifies into per-row loop (strictly <= 4 createMany calls)
    for (const rowCount of [5, 500]) {
      const downCm = vi.fn().mockRejectedValue(new Error('mongo primary down'));
      const wDown = new WorkflowNodeResponseWriter({
        ...scope,
        teamId,
        chatId: `c-down-${rowCount}`,
        chatItemDataId: `c-down-${rowCount}`,
        batchSize: rowCount,
        repo: { createMany: downCm, deleteBySourceWithOffloadKeys: vi.fn() }
      });
      await wDown.record(
        Array.from({ length: rowCount }, (_, i) => ({
          id: `n-${i}`,
          nodeId: `n-${i}`,
          moduleName: 'Chat',
          moduleType: FlowNodeTypeEnum.chatNode,
          textOutput: 'small'
        }))
      );
      await wDown.close();
      expect(downCm.mock.calls.length).toBeLessThanOrEqual(4);
    }

    // 5 ordinary nodes auto-flush hitting OutcomeUnknown latches on both collector & writer with 0 replay
    const unknownAutoErr = new DbTransactionOutcomeUnknownError(new Error('ack-lost'));
    m.uploadPayload.mockClear();
    const autoCm = vi.fn().mockResolvedValue(5);
    m.runInTransaction.mockRejectedValueOnce(unknownAutoErr);
    const wAuto = mkCapable('c-auto-unk', autoCm);
    const sinkAuto = createWorkflowEntryNodeResponseSink({ writer: wAuto });
    const collector = createAgentNodeResponseCollector({ nodeResponseSink: sinkAuto });
    for (let i = 0; i < 5; i++) {
      collector.appendNodeResponse({
        id: `ord-${i}`,
        nodeId: `ord-${i}`,
        moduleName: 'Chat',
        moduleType: FlowNodeTypeEnum.chatNode,
        textOutput: i === 0 ? 'o'.repeat(70_000) : 'small'
      });
    }
    await expect(collector.flush()).rejects.toBe(unknownAutoErr);
    await expect(sinkAuto.close()).rejects.toBe(unknownAutoErr);
    expect(m.uploadPayload).toHaveBeenCalledTimes(1);
    expect(autoCm).not.toHaveBeenCalled();

    // 64 MiB exact boundary succeeds upload & round-trip; 64 MiB + 1 B rejects before TTL/upload
    const realSrc = new S3ChatResponseOffloadSource();
    const s3Store = new Map<string, Buffer>();
    m.uploadObject.mockImplementation(async ({ key, body }: { key: string; body: Buffer }) => {
      s3Store.set(key, body);
      return { key };
    });
    m.getFileStream.mockImplementation(async (key: string) => {
      const buf = s3Store.get(key);
      return buf ? Readable.from([buf]) : undefined;
    });
    const exact64MiB = 'a'.repeat(64 * 1024 * 1024 - 2);
    const kExact = buildChatResponseOffloadKey({
      ...scope,
      kind: 'response',
      rowId: 'r64',
      slot: 'textOutput'
    });
    await expect(
      realSrc.uploadPayload({ key: kExact, payload: exact64MiB })
    ).resolves.toMatchObject({ rawBytes: 64 * 1024 * 1024 });
    expect(await realSrc.readPayload({ key: kExact })).toBe(exact64MiB);

    m.uploadObject.mockClear();
    m.scheduleS3Deletion.mockClear();
    const over64MiB = `${exact64MiB}a`;
    await expect(realSrc.uploadPayload({ key: kExact, payload: over64MiB })).rejects.toThrow(
      /exceeds max size/
    );
    expect(m.scheduleS3Deletion).not.toHaveBeenCalled();
    expect(m.uploadObject).not.toHaveBeenCalled();
    const overItems: Array<{
      _id: string;
      data: Record<string, unknown>;
      offloadKeys?: string[];
    }> = [{ _id: 'r65', data: { id: 'r65', textOutput: over64MiB } }];
    const overOff = await offloadNodeResponseItems({ ...scope, items: overItems, source: realSrc });
    expect(overOff.uploadedKeys).toEqual([]);
    expect(overOff.items[0].offloadKeys).toBeUndefined();

    expect(isUnrecoverableWorkflowPersistenceError(new WorkflowPersistenceFatalError())).toBe(true);
    expect(
      isUnrecoverableWorkflowPersistenceError(new DbTransactionOutcomeUnknownError(new Error('x')))
    ).toBe(true);
    expect(isUnrecoverableWorkflowPersistenceError(new Error('normal error'))).toBe(false);

    // 4. processError/getSseErrorResponse map ApiHttpError(503) & outLink error sanitization (incl. 500 WorkflowTransportError)
    const err503 = new ApiHttpError(503, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE);
    expect(processError({ error: err503 })).toMatchObject({ code: 503, httpStatus: 503 });
    expect(JSON.parse(getSseErrorResponse(err503).data)).toMatchObject({
      code: 503,
      httpStatus: 503,
      message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    });
    expect(
      serializeWorkflowTransportError(new ServerConfigError('default model broken')).isUserError
    ).toBe(false);
    const transport500 = new WorkflowTransportError(
      serializeWorkflowTransportError(
        new ServerConfigError(ModelErrEnum.unExist, 'internal model secret')
      )
    );
    expect(transport500).toMatchObject({
      code: 513000,
      httpStatus: 500,
      statusText: 'modelUnExist',
      isUserError: false
    });
    expect(sanitizeOutLinkError(transport500)).toMatchObject({
      httpStatus: 500,
      message: PUBLIC_OUTLINK_ERROR_TEXT
    });
    const transport4xx = new WorkflowTransportError(
      serializeWorkflowTransportError(AppErrEnum.unExist)
    );
    expect(transport4xx.httpStatus).toBeLessThan(500);
    expect(sanitizeOutLinkError(transport4xx)).toBe(transport4xx);
    const transport503 = new WorkflowTransportError(serializeWorkflowTransportError(err503));
    expect(transport503).toMatchObject({
      httpStatus: 503,
      message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    });
    expect(sanitizeOutLinkError(transport503)).toBe(transport503);
    expect(sanitizeOutLinkError(new ServerConfigError('internal model key'))).toMatchObject({
      message: PUBLIC_OUTLINK_ERROR_TEXT
    });
    expect(sanitizeOutLinkError(new Error('mongodb://internal:27017'))).toMatchObject({
      message: PUBLIC_OUTLINK_ERROR_TEXT
    });
    expect(sanitizeOutLinkError(new UserError('friendly user hint'))).toMatchObject({
      message: 'friendly user hint'
    });
    expect(sanitizeOutLinkError(AppErrEnum.unExist)).toBe(AppErrEnum.unExist);

    // 5. Subagent offload/hydrate round-trip + invalid key 503
    const source = makeMem();
    const rowId = createEntityId();
    const input = [{ text: { content: 'ask'.repeat(40) } }];
    const steps = [{ text: { content: 'ans'.repeat(40) } }];
    const off = await offloadSubagentRunPayload({
      ...scope,
      rowId,
      input,
      steps,
      thresholdBytes: 32,
      source
    });
    expect(off.offloadKey).toBeDefined();
    expect(off.steps).toEqual([]);
    const run = {
      _id: rowId,
      teamId,
      subSessionId: createEntityId(),
      targetAppId: sourceId,
      rootSourceType: sourceType,
      rootSourceId: sourceId,
      rootChatId: 'c1',
      rootChatItemDataId: 'd1',
      runSeq: 1,
      input: [],
      steps: [],
      offloadKey: off.offloadKey
    };
    expect((await hydrateSubagentRuns({ ...scope, runs: [run], source }))[0].steps).toEqual(steps);
    await expect(
      hydrateSubagentRuns({
        ...scope,
        runs: [{ ...run, offloadKey: 'chat-response-offload/app/other/subagent/bad.json.gz' }],
        source
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    });
  });
});

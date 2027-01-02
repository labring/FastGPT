import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbRuntimeModule from '@fastgpt/dal/db/runtime';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import * as txModule from '@fastgpt/dal/db/transaction';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import * as sbConst from '@fastgpt/global/core/ai/sandbox/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import * as migSchema from '@fastgpt/global/migration/schema';
import { Types } from '@fastgpt/service/common/mongo';
import * as archiveMod from '@fastgpt/service/core/ai/sandbox/application/archive';
import * as leaseMod from '@fastgpt/service/core/ai/sandbox/application/lease';
import * as resourceModule from '@fastgpt/service/core/ai/sandbox/application/resource';
import * as idUtils from '@fastgpt/service/core/ai/sandbox/utils/id';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import * as taskMod from '@/migration/tasks/4190/20261225_isolate_external_sandbox_principals';

const s3 = vi.hoisted(() => ({ getFileMetadata: vi.fn(), downloadArchiveStream: vi.fn() }));
vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 3 }));
vi.mock('@fastgpt/service/common/s3/sources/sandbox', () => ({ getS3SandboxSource: () => s3 }));

type Id = Types.ObjectId;
type BoxOpts = { status?: string; tag?: string; size?: number; op?: Record<string, unknown> };
type CtxState = { ckpt?: Record<string, unknown>; fails: migSchema.SystemMigrationFailedRecord[] };
const { archived, running, stopped } = sbConst.SandboxInstanceStatusEnum;
const { api, share, feishu, wecom } = ChatSourceEnum;
const migId = taskMod.ISOLATE_EXTERNAL_SANDBOX_PRINCIPALS_MIGRATION_ID;
const sbUid = idUtils.resolveAppSandboxUserId;
const oid = (id?: string) => new Types.ObjectId(id);
const col = (n: string) => getSharedMongoConnection().connection.collection(n);
const [sbCol, chCol] = [() => col('agent_sandbox_instances_v3'), () => col('chats')];
const clearDb = () => Promise.all([sbCol().deleteMany({}), chCol().deleteMany({})]);
const ids = (docs: { _id: Id }[]) => docs.map((d) => d._id);
const findUid = async (id: Id) => (await sbCol().findOne({ _id: id }))?.userId;
const findUids = (docs: { _id: Id }[]) => Promise.all(docs.map((d) => findUid(d._id)));
const outUid = (id: Id, uid: string) => sbUid({ type: 'outlink', outLinkId: `${id}`, uid });
const chanUid = (appId: string, uid: string) => sbUid({ type: 'channel', appId, uid });
const delOp = { id: 'op-del', type: 'delete', phase: 'claimed' };
const markDel = (d: { _id: Id }[]) =>
  sbCol().updateMany({ _id: { $in: ids(d) } }, { $set: { operation: delOp } });
const noSuchKey = (m = 'NoSuchKey') => Object.assign(new Error(m), { code: 'NoSuchKey' });
const counts = ([s, m, k]: number[]) => ({ scannedCount: s, migratedCount: m, skippedCount: k });
const mkTarZst = (size: number, body?: Buffer) => {
  const h = Buffer.alloc(512);
  const oct = (v: number, n: number) => `${v.toString(8).padStart(n, '0')}\x00`;
  h.write('a.bin');
  h.write('0000644\x00', 100);
  h.write(oct(size, 11), 124);
  h.write('0', 156);
  h.write('ustar\x0000', 257);
  h.fill(0x20, 148, 156);
  const sum = h.reduce((s, v) => s + v, 0);
  h.write(`${oct(sum, 6)} `, 148);
  const pad = Buffer.alloc(body ? ((512 - (body.length % 512)) % 512) + 1024 : 0);
  const { ZSTD_c_compressionLevel: lvl, ZSTD_c_checksumFlag: chk } = zlib.constants;
  const opts = { params: { [lvl]: -5, [chk]: 1 } };
  return zlib.zstdCompressSync(Buffer.concat([h, body ?? Buffer.alloc(0), pad]), opts);
};
const [validZst, truncZst] = [mkTarZst(5, Buffer.from('hello')), mkTarZst(100)];
const largeZst = mkTarZst(4_300_000, Buffer.alloc(4_300_000, 0x61));
const bigZst = mkTarZst(4_200_000, randomBytes(4_200_000));
const bigBadZst = Buffer.from(bigZst);
bigBadZst[bigBadZst.length - 1] ^= 0xff;
const arcKey = (t: string) => `sandbox-archives/legacy/${t}.tar.zst`;
const mkArc = (t: string, sizeBytes = validZst.length) => ({
  objectKey: arcKey(t),
  generation: `gen-${t}`,
  format: 'tar.zst',
  sizeBytes,
  archivedAt: new Date()
});
type LenFn = (k: string) => number | undefined;
const useS3 = (get: (k: string) => Buffer, len: LenFn = (k) => get(k).length) => {
  s3.getFileMetadata.mockReset().mockImplementation(async (k) => ({ contentLength: len(k) }));
  s3.downloadArchiveStream.mockReset().mockImplementation(async (p) => Readable.from([get(p.key)]));
};
const spyDel = (onBeforeLease?: (sandboxId: string) => Promise<void>) => {
  const sig = new AbortController().signal;
  const lease = vi.spyOn(leaseMod, 'withSandboxLease').mockImplementation(async (p) => {
    p.signal?.throwIfAborted();
    await onBeforeLease?.(p.sandboxId);
    p.signal?.throwIfAborted();
    return p.fn({ signal: sig, assertValid: () => {} });
  });
  const del = vi.spyOn(resourceModule, 'deleteSandboxResourceWithinLease');
  del.mockImplementation(
    async ({ current: c }) => void (await sbCol().deleteOne({ _id: oid(c._id) }))
  );
  return { lease, del };
};
const createCtx = (init?: CtxState) => {
  const state: CtxState = structuredClone(init ?? { fails: [] });
  const setCkpt = (n: Record<string, unknown>) => void (state.ckpt = structuredClone(n));
  const ac = new AbortController();
  const context: SystemMigrationContext = {
    migrationId: migId,
    runId: 'test-run-id',
    signal: ac.signal,
    getCheckpoint: vi.fn(async (s) => (state.ckpt ? s.parse(state.ckpt) : undefined)),
    getFailedRecords: vi.fn(async () => structuredClone(state.fails)),
    reportFailedRecords: vi.fn(async (r) => void (state.fails = structuredClone(r))),
    saveCheckpoint: vi.fn(async (n, tx) => (tx ? tx.afterCommit(() => setCkpt(n)) : setCkpt(n))),
    reportProgress: vi.fn(async (p) => void migSchema.SystemMigrationProgressInputSchema.parse(p)),
    assertActive: vi.fn(async () => undefined),
    fail: vi.fn(async ({ message, failedRecords }): Promise<never> => {
      if (failedRecords) state.fails = structuredClone(failedRecords);
      throw new Error(message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };
  return { context, state, ac, exec: () => taskMod.isolateExternalSandboxPrincipals(context) };
};
const createSeeder = () => {
  const [teamId, tmbId, appId] = [oid(), oid(), oid()];
  const [sourceType, app] = [ChatSourceTypeEnum.app, `${appId}`];
  const box = (userId: string, o: BoxOpts = {}) => ({
    _id: oid(),
    provider: sbConst.SANDBOX_PROVIDER,
    sandboxId: idUtils.getRunningSandboxId({ sourceType, sourceId: app, userId }),
    sourceType,
    sourceId: app,
    teamId: `${teamId}`,
    userId,
    status: o.status ?? archived,
    lastActiveAt: new Date(),
    storage: o.tag ? { archive: mkArc(o.tag, o.size) } : undefined,
    operation: o.op ?? null
  });
  const chat = (outLinkUid: string, ps: { type: string; id?: Id; raw?: boolean }) => ({
    _id: oid(),
    chatId: `${oid()}`,
    sourceType,
    appId,
    outLinkUid,
    source: ps.type,
    ...(ps.raw ? {} : { publishSource: { type: ps.type, ...(ps.id ? { id: ps.id } : {}) } })
  });
  const insert = (b: Record<string, unknown>[], c: Record<string, unknown>[]) =>
    Promise.all([sbCol().insertMany(b), chCol().insertMany(c)]);
  return { tmbId, app, box, chat, insert };
};

describe('20261225_isolate_external_sandbox_principals migration', () => {
  beforeEach(async () => {
    await clearDb();
    useS3(() => validZst);
  });
  afterEach(() => vi.restoreAllMocks());

  it('registers as manual v4.19.0 legacy-Mongo task and fails fast on OceanBase', async () => {
    const reg = { version: '4.19.0', manual: true, requiresLegacyMongo: true };
    expect(systemMigrations.find(({ id }) => id === migId)).toMatchObject(reg);
    const ob = new dbRuntimeModule.DbRuntime({ dialect: 'oceanbase', mainWriteUrl: 'mysql://h/d' });
    vi.spyOn(dbRuntimeModule, 'getConfiguredDbRuntime').mockReturnValue(ob);
    const run = createCtx();
    await expect(run.exec()).rejects.toThrow('MongoDB primary');
    expect(run.context.reportProgress).not.toHaveBeenCalled();
  });

  it('migrates archived/large/hot/conflicting sandboxes, folds multi-channel & >10 API keys, preserves 24-hex/channel, and reruns idempotently', async () => {
    const { tmbId, app, box, chat, insert } = createSeeder();
    const [sId, mUid, u32, sh] = [oid(), `${tmbId}`, 'a1b2c3d4e5f60718293a4b5c6d7e8f90', 'vis'];
    const [iso, chIso, cNew] = [outUid(sId, 'iso'), chanUid(app, 'ch'), outUid(sId, 'conflict')];
    const boxes = [
      ...[mUid, iso, chIso, sh].map((u, i) => box(u, { tag: ['m', 'i', 'c', 's'][i] })),
      box(u32, { tag: 'large-rep', size: largeZst.length }),
      box('ext-api', { status: running }),
      box('conflict', { tag: 'legacy-keep' }),
      box(cNew, { status: running })
    ];
    await insert(boxes, [
      ...[sh, 'conflict'].map((u) => chat(u, { type: share, id: sId })),
      ...[feishu, wecom].map((type) => chat(u32, { type, id: oid() })),
      ...Array.from({ length: 15 }, () => chat('ext-api', { type: api, id: oid() }))
    ]);
    useS3((k) => (k.includes('/large-rep.') ? largeZst : validZst));
    const txSpy = vi.spyOn(txModule, 'runInTransaction');
    const findOneSpy = vi.spyOn(sbCol(), 'findOne');
    const arcSpy = vi.spyOn(archiveMod, 'archiveSandboxResource').mockImplementation(async (r) => {
      const $set = { status: archived, storage: { archive: mkArc('hot') } };
      await sbCol().updateOne({ sandboxId: r.sandboxId }, { $set });
      return { status: 'success', resource: { ...r, status: archived } };
    });
    const { lease, del } = spyDel();
    const first = createCtx();
    await expect(first.exec()).resolves.toEqual(counts([4, 4, 0]));
    const txOpts = { dialect: 'mongo', repos: [SystemMigrationStateRepoToken] };
    expect(txSpy).toHaveBeenCalledWith(expect.any(Function), txOpts);
    expect(arcSpy).toHaveBeenCalledTimes(1);
    const cSid = boxes[7]!.sandboxId;
    const lArg = { sandboxId: cSid, signal: first.context.signal, waitTimeoutMs: 30_000 };
    expect(lease).toHaveBeenCalledWith(expect.objectContaining(lArg));
    for (const sandboxId of [boxes[5]!.sandboxId, cSid]) {
      const opt = expect.objectContaining({ readPreference: 'primary' });
      expect(findOneSpy).toHaveBeenCalledWith(
        { provider: sbConst.SANDBOX_PROVIDER, sandboxId },
        opt
      );
    }
    expect(del.mock.calls.map(([p]) => p.current.sandboxId)).toEqual([cSid]);
    const done = { key: 'migrate', status: SystemMigrationStatusEnum.succeeded, current: 4 };
    expect(first.context.reportProgress).toHaveBeenLastCalledWith(done);
    const byId = new Map((await sbCol().find({}).toArray()).map((d) => [`${d._id}`, d]));
    const row = (i: number) => byId.get(`${boxes[i]!._id}`);
    const apiUid = sbUid({ type: 'appApiKey', appId: app, customUid: 'ext-api' });
    const exp = [mUid, iso, chIso, outUid(sId, sh), chanUid(app, u32), apiUid, cNew, undefined];
    expect(boxes.map((_, i) => row(i)?.userId)).toEqual(exp);
    const keys = ['s', 'hot', 'legacy-keep'].map(arcKey);
    expect([row(3), row(5), row(6)].map((r) => r?.storage?.archive?.objectKey)).toEqual(keys);
    expect(row(5)?.status).toBe(archived);
    await expect(createCtx().exec()).resolves.toEqual(counts([0, 0, 0]));
  });

  it('skips ambiguous/unbackfilled boxes, protects conflicts on bad archives, and recovers on retry', async () => {
    const { app, box, chat, insert } = createSeeder();
    const [sA, sB] = [oid(), oid()];
    expect(bigBadZst.length).toBeGreaterThan(4 * 1024 * 1024);
    const retry = box('retry-hot', { status: stopped });
    const m = (r: RegExp) => expect.stringMatching(r);
    const badCases: [string, number | undefined, unknown][] = [
      ['zero', 0, m(/non-positive sizeBytes/i)],
      ['miss', undefined, 'Sandbox archive object is missing in S3'],
      ['bad', undefined, expect.any(String)],
      ['mismatch', 999, m(/does not match metadata/i)],
      ['trunc', truncZst.length, m(/Unexpected end of data/i)],
      ['bigbad', bigBadZst.length, m(/checksum/i)],
      ['nolen', 999, m(/missing or does not match metadata/i)]
    ];
    const bad = badCases.map(([tag, size]) => box(`${tag}-u`, { tag, size }));
    const conflicts = bad.map((b) => box(outUid(sA, b.userId), { tag: 'keep' }));
    const teamKeep = box(chanUid(app, 'legacy-team'), { tag: 'keep-ch' });
    const ambNames = ['no-chat', 'no-psid', 'x-chan', 'x-api', 'm-share', 'legacy-team'];
    const amb = ambNames.map((u, i) => box(u, { tag: `s${i}` }));
    const shareUids = ['x-chan', 'x-api', 'm-share', retry.userId, ...bad.map((b) => b.userId)];
    await insert(
      [box('del-u', { op: delOp }), ...amb, teamKeep, retry, ...bad, ...conflicts],
      [
        ...Array.from({ length: 12 }, () => chat('no-psid', { type: api, id: oid() })),
        chat('no-psid', { type: api }),
        chat('x-chan', { type: feishu, id: oid() }),
        chat('x-api', { type: api, id: oid() }),
        chat('m-share', { type: share, id: sB }),
        chat('legacy-team', { type: 'team', raw: true }),
        ...shareUids.map((u) => chat(u, { type: share, id: sA }))
      ]
    );
    const { del } = spyDel();
    const arcErr = new Error('upstream 500 Authorization: Bearer sk-secret-999');
    vi.spyOn(archiveMod, 'archiveSandboxResource').mockRejectedValueOnce(arcErr);
    const bx = Buffer.from('x');
    const bufs: Record<string, Buffer> = { bad: bx, trunc: truncZst, bigbad: bigBadZst };
    let nolenReady = false;
    const pick = (k: string) => bufs[k.slice(k.lastIndexOf('/') + 1, -8)] ?? validZst;
    useS3(pick, (k) => {
      if (k.includes('/miss.')) throw noSuchKey('NoSuchKey https://m/b/k?X-Amz-Signature=s3-sec');
      if (k.includes('/nolen.')) return nolenReady ? validZst.length : undefined;
      return k.includes('/bad.') ? validZst.length : pick(k).length;
    });
    const first = createCtx();
    await expect(first.exec()).rejects.toThrow('failed to migrate');
    expect(del).not.toHaveBeenCalled();
    const tExp = [chanUid(app, 'legacy-team'), 'legacy-team'];
    expect(await findUids([teamKeep, amb[5]!])).toEqual(tExp);
    expect(await sbCol().countDocuments({ _id: { $in: ids(conflicts) } })).toBe(7);
    expect(await findUids(bad.slice(4))).toEqual(['trunc-u', 'bigbad-u', 'nolen-u']);
    const fails = new Map(first.state.fails.map((f) => [`${f.data.id}`, f.reason.message]));
    const expErrs = ['upstream 500 Authorization: Bearer ***', ...badCases.map((c) => c[2])];
    expect([retry, ...bad].map((b) => fails.get(`${b._id}`))).toEqual(expErrs);
    expect(Array.from(fails.values()).join(' ')).not.toMatch(/sk-secret-999|s3-sec/);
    bufs.bigbad = bigZst;
    nolenReady = true;
    const fixLen = { $set: { 'storage.archive.sizeBytes': validZst.length } };
    await sbCol().updateOne({ _id: bad[6]!._id }, fixLen);
    await markDel([retry, ...bad.slice(0, 5)]);
    const crashed = createCtx(first.state);
    vi.mocked(crashed.context.reportFailedRecords).mockRejectedValueOnce(new Error('pre-clear'));
    await expect(crashed.exec()).rejects.toThrow('pre-clear');
    const settled = createCtx(crashed.state);
    await expect(settled.exec()).resolves.toEqual(counts([15, 2, 13]));
    expect(settled.state.fails).toEqual([]);
    expect(await findUids(bad.slice(5))).toEqual([outUid(sA, 'bigbad-u'), outUid(sA, 'nolen-u')]);
    const delIds = del.mock.calls.map(([p]) => p.current.sandboxId);
    expect(delIds).toEqual(conflicts.slice(5).map((c) => c.sandboxId));
  });

  it('commits atomically, guards conflict deletion with _id fence on takeover, and bounds 201 failures at 200 cap', async () => {
    const { box, chat, insert } = createSeeder();
    const [sId, cap] = [oid(), 200];
    const seed = async (pfx: string, o: BoxOpts & { count: number }) => {
      const docs = Array.from({ length: o.count }, (_, i) => box(`${pfx}-${i}`, o));
      const chats = docs.map((d) => chat(d.userId, { type: share, id: sId }));
      await insert(docs, chats);
      return docs;
    };
    const [legacyL, cC] = [box('tk', { tag: 'l' }), box(outUid(sId, 'tk'), { status: running })];
    await insert([legacyL, cC], [chat('tk', { type: share, id: sId })]);
    let step = 0;
    const abRun = createCtx();
    const { del: tkDel } = spyDel(async (sid) => {
      if (step++ === 0) return void abRun.ac.abort(new Error('lease-lost'));
      await sbCol().deleteOne({ _id: cC._id });
      const mv = { $set: { userId: cC.userId, sandboxId: sid } };
      await sbCol().updateOne({ _id: legacyL._id }, mv);
    });
    await expect(abRun.exec()).rejects.toThrow('lease-lost');
    await expect(createCtx().exec()).resolves.toEqual(counts([1, 0, 0]));
    expect(tkDel).not.toHaveBeenCalled();
    expect(await findUid(legacyL._id)).toBe(cC.userId);
    vi.restoreAllMocks();
    await clearDb();

    const crashDocs = await seed('crash', { count: 4, tag: 'c' });
    const run1 = createCtx();
    let saves = 0;
    const save = run1.context.saveCheckpoint;
    const err = new Error('mid-batch crash');
    run1.context.saveCheckpoint = vi.fn(async (n, tx) =>
      ++saves === 2 ? Promise.reject(err) : save(n, tx)
    );
    await expect(run1.exec()).rejects.toThrow('mid-batch crash');
    expect(await findUid(crashDocs[1]!._id)).toBe('crash-1');
    await expect(createCtx(run1.state).exec()).resolves.toEqual(counts([4, 4, 0]));
    await clearDb();
    const docs = await seed('cap', { count: cap + 1, tag: 'missing' });
    s3.getFileMetadata.mockRejectedValue(noSuchKey());
    const cap1 = createCtx();
    await expect(cap1.exec()).rejects.toThrow(`limit (${cap})`);
    const repCalls = vi.mocked(cap1.context.reportFailedRecords).mock.calls;
    expect(repCalls.every(([r]) => r.length <= cap)).toBe(true);
    expect(cap1.state.fails).toHaveLength(cap);
    expect(cap1.state.ckpt).toMatchObject({ scanned: cap, completed: false });
    await markDel(docs.slice(0, cap - 1));
    s3.getFileMetadata.mockReset().mockRejectedValueOnce(noSuchKey());
    s3.getFileMetadata.mockResolvedValue({ contentLength: validZst.length });
    const cap2 = createCtx(cap1.state);
    await expect(cap2.exec()).rejects.toThrow('failed to migrate');
    const c2 = { scanned: cap + 1, migrated: 1, skipped: cap - 1, completed: false };
    expect(cap2.state.ckpt).toMatchObject(c2);
    const cap3 = createCtx(cap2.state);
    await expect(cap3.exec()).resolves.toEqual(counts([cap + 1, 2, cap - 1]));
    expect(cap3.state.fails).toEqual([]);
    const tail = [outUid(sId, `cap-${cap - 1}`), outUid(sId, `cap-${cap}`)];
    expect(await findUids(docs.slice(cap - 1))).toEqual(tail);
  });
});

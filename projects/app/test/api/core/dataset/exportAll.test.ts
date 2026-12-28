vi.mock('@fastgpt/service/common/rateLimit/interface/member', async (load) => ({
  ...(await load<typeof import('@fastgpt/service/common/rateLimit/interface/member')>()),
  assertMemberRateLimit: vi.fn()
}));
import { rm, stat } from 'node:fs/promises';
import { withDownloadTicket } from '@test/utils/exportDownload';
import signExport from '@/pages/api/core/dataset/exportAll/getDownloadTicket';
import downloadExport from '@/pages/api/core/dataset/exportAll';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import {
  DEFAULT_DATASET_BACKUP_EXPORT_BATCH_SIZE,
  iterateExportableDatasetBackupRows,
  resolveExportableDatasetBackupSchema
} from '@/service/core/dataset/exportBackup';
import type { CreateDatasetWriteInput } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { insertDatasetDataDoc, updateOneDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import * as multipart from '@fastgpt/service/common/file/multerCore';
import * as fileParseResource from '@fastgpt/service/worker/fileParseResource';
import {
  validateDatasetBackupFile,
  readXlsxRawText,
  XLSX_PARSE_LIMITS
} from '@fastgpt/service/worker/readFile/extension/xlsx';
import { getFakeUsers, getUser } from '@test/datas/users';
import { StreamCall } from '@test/utils/request';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDisableApiDatasetSuperAdmin } from '@test/utils/serviceEnv';
import { parseDatasetBackupRows } from '@fastgpt/service/core/dataset/read';
import { readXlsxRows } from '@test/utils/xlsx';

const handler = withDownloadTicket(signExport, downloadExport);

vi.mock('node:fs/promises', async (loadFs) => {
  const fs = await loadFs<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

vi.mock('@fastgpt/service/worker/readFile/extension/xlsx', async (load) => {
  const actual = await load<typeof import('@fastgpt/service/worker/readFile/extension/xlsx')>();
  return { ...actual, validateDatasetBackupFile: vi.fn(actual.validateDatasetBackupFile) };
});
type TestUser = { teamId: string; tmbId: string };
const defaultWorkerLimits = { ...XLSX_PARSE_LIMITS };

const expectRestoreLimitError = (
  response: Awaited<ReturnType<typeof StreamCall>>,
  message: RegExp
) => {
  expect(response.error).toMatchObject({
    name: 'UserConfigError',
    displayMessage: 'dataset:backup_export_limit_exceeded',
    message: expect.stringMatching(message)
  });
  expect(response.headers['Content-Disposition']).toBeUndefined();
  expect(response.buffer).toHaveLength(0);
};

const createDataset = async ({
  name,
  owner,
  type = DatasetTypeEnum.dataset,
  parentId,
  collectionPermissionEnabled,
  apiDatasetServer
}: {
  name: string;
  owner: TestUser;
  type?: DatasetTypeEnum;
  parentId?: string;
  collectionPermissionEnabled?: boolean;
  apiDatasetServer?: CreateDatasetWriteInput['apiDatasetServer'];
}) =>
  injectRepo(DatasetRepoToken).create({
    data: {
      name,
      type,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      parentId: parentId ? String(parentId) : null,
      collectionPermissionEnabled,
      apiDatasetServer,
      vectorModel: 'test',
      agentModel: 'test'
    }
  });

const createFileCollection = async ({
  name,
  owner,
  datasetId,
  type = DatasetCollectionTypeEnum.file
}: {
  name: string;
  owner: TestUser;
  datasetId: string;
  type?: DatasetCollectionTypeEnum;
}) => {
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name,
        nameSortKey: buildDatasetCollectionNameSortKey(name),
        type,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        datasetId
      }
    ]
  });
  // 启用态下每个 collection 都有 owner 行，保持与线上物化结果一致。
  await insertResourcePermissionDoc({
    resourceType: PerResourceTypeEnum.collection,
    teamId: owner.teamId,
    resourceId: String(collection._id),
    tmbId: owner.tmbId,
    permission: OwnerRoleVal
  });
  await insertDatasetDataDoc({
    teamId: owner.teamId,
    tmbId: owner.tmbId,
    datasetId,
    collectionId: collection._id,
    q: `${name}-q`,
    a: `${name}-a`
  });
  return collection;
};

const grantDataset = async ({
  datasetId,
  user,
  permission
}: {
  datasetId: string;
  user: TestUser;
  permission: number;
}) =>
  insertResourcePermissionDoc({
    resourceType: PerResourceTypeEnum.dataset,
    teamId: user.teamId,
    resourceId: datasetId,
    tmbId: user.tmbId,
    permission
  });

const grantCollection = async ({
  collectionId,
  user,
  permission = ReadRoleVal
}: {
  collectionId: string;
  user: TestUser;
  permission?: number;
}) =>
  insertResourcePermissionDoc({
    resourceType: PerResourceTypeEnum.collection,
    teamId: user.teamId,
    resourceId: collectionId,
    tmbId: user.tmbId,
    permission
  });

afterEach(() => {
  setDisableApiDatasetSuperAdmin(false);
  Object.assign(XLSX_PARSE_LIMITS, defaultWorkerLimits);
  vi.mocked(rm).mockReset();
  vi.restoreAllMocks();
});

it('cancels backup validation and removes the temporary backup on disconnect', async () => {
  const { owner } = await getFakeUsers(1);
  const dataset = await createDataset({ name: 'cancelled-backup', owner });
  const removeBackup = vi.mocked(rm);
  const response = await StreamCall(
    (req, res) => {
      vi.mocked(validateDatasetBackupFile).mockImplementationOnce(({ signal }) => {
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          res.destroy();
        });
      });
      return handler(req, res);
    },
    { auth: owner, query: { datasetId: String(dataset._id) } }
  );

  expect(response.error).toMatchObject({ message: 'XLSX download connection closed' });
  expect(response.headers['Content-Disposition']).toBeUndefined();
  expect(removeBackup).toHaveBeenCalledOnce();
  await expect(stat(removeBackup.mock.calls[0][0])).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preserves the validation error when temporary backup removal fails', async () => {
  const { owner } = await getFakeUsers(1);
  const dataset = await createDataset({ name: 'failed-backup', owner });
  const error = new Error('Backup validation failed');
  const removeBackup = vi.mocked(rm).mockRejectedValueOnce(new Error('Backup removal failed'));
  vi.mocked(validateDatasetBackupFile).mockRejectedValueOnce(error);

  try {
    const response = await StreamCall(handler, {
      auth: owner,
      query: { datasetId: String(dataset._id) }
    });
    expect(removeBackup).toHaveBeenCalledOnce();
    expect(response.error).toBe(error);
  } finally {
    const directory = removeBackup.mock.calls[0]?.[0];
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

it('round-trips sparse backups at the restore limits and rejects them before download beyond those limits', async () => {
  const { owner } = await getFakeUsers(1);
  const dataset = await createDataset({ name: 'sparse-backup', owner });
  const datasetId = String(dataset._id);
  const wide = await createFileCollection({ name: 'wide', owner, datasetId });
  const sparse = await createFileCollection({ name: 'sparse', owner, datasetId });
  const longAnswer = '长文本<&>'.repeat(6000);
  await updateOneDatasetDataDoc(
    { collectionId: wide._id },
    {
      $set: {
        a: longAnswer,
        indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'custom', text: 'Index' }]
      }
    }
  );
  await updateOneDatasetDataDoc({ collectionId: sparse._id }, { $set: { metadata: { count: 1 } } });

  const limits = { maxRows: 3, maxColumns: 4, maxCells: 6 };
  Object.assign(XLSX_PARSE_LIMITS, limits);
  const download = () => StreamCall(handler, { auth: owner, query: { datasetId } });
  const res = await download();

  expect(res.code).toBe(200);
  const restore = () =>
    readXlsxRawText(
      { extension: 'xlsx', buffer: res.buffer, encoding: 'utf-8' },
      { sparseRows: true }
    );
  const { xlsxRows = [] } = await restore();
  expect(xlsxRows).toHaveLength(3);
  expect(parseDatasetBackupRows({ rows: xlsxRows })).toMatchObject([
    { q: 'wide-q', a: longAnswer, indexes: ['Index'] },
    { q: 'sparse-q', a: 'sparse-a', metadata: { count: 1 } }
  ]);
  expect([...xlsxRows[0].values()]).toEqual(['q', 'a', 'index', 'metadata']);
  expect(xlsxRows[1].get(2)).toBe('Index');
  expect([...xlsxRows[2]]).toEqual([
    [0, 'sparse-q'],
    [1, 'sparse-a'],
    [3, '{"count":1}']
  ]);

  for (const [limit, error] of [
    ['maxRows', /maximum row limit of 2/],
    ['maxColumns', /maximum column limit of 3/],
    ['maxCells', /maximum data cell limit of 5/]
  ] as const) {
    Object.assign(XLSX_PARSE_LIMITS, limits, { [limit]: limits[limit] - 1 });
    await expect(restore()).rejects.toThrow(error);
    expectRestoreLimitError(await download(), error);
  }

  Object.assign(XLSX_PARSE_LIMITS, limits);
  const budget = vi.spyOn(fileParseResource, 'estimateFileParseMemoryBytes').mockReturnValue(1);
  const archiveError = /maximum uncompressed data limit of 1 bytes/;
  await expect(restore()).rejects.toThrow(archiveError);
  expectRestoreLimitError(await download(), archiveError);
  expect(budget).toHaveBeenLastCalledWith({ extension: 'xlsx', fileSizeBytes: res.buffer.length });
  budget.mockRestore();
  vi.spyOn(multipart, 'getMultipartFileSizeLimitBytes').mockReturnValue(res.buffer.length);
  expectRestoreLimitError(await download(), /reaches the upload limit/);
});

describe('export dataset respects collection permission', () => {
  it('exports only collections readable by the collaborator', async () => {
    const users = await getFakeUsers(1);
    const owner = users.owner;
    const member = users.members[0];
    const dataset = await createDataset({
      name: 'enabled-dataset',
      owner,
      collectionPermissionEnabled: true
    });
    const allowed = await createFileCollection({
      name: 'allowed',
      owner,
      datasetId: String(dataset._id)
    });
    const restricted = await createFileCollection({
      name: 'restricted',
      owner,
      datasetId: String(dataset._id)
    });
    await grantDataset({ datasetId: String(dataset._id), user: member, permission: WriteRoleVal });
    await grantCollection({ collectionId: String(allowed._id), user: member });

    // 签票后新增权限，不应扩大已申请备份的可读集合。
    const exportAfterGrant = withDownloadTicket(signExport, async (req, res) => {
      await grantCollection({ collectionId: String(restricted._id), user: member });
      return downloadExport(req, res);
    });
    const res = await StreamCall(exportAfterGrant, {
      auth: member,
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toEqual([
      ['q', 'a'],
      ['allowed-q', 'allowed-a']
    ]);
  });

  it('exports headers only when the collaborator can read no collection', async () => {
    const users = await getFakeUsers(1);
    const owner = users.owner;
    const member = users.members[0];
    const dataset = await createDataset({
      name: 'enabled-dataset-no-readable',
      owner,
      collectionPermissionEnabled: true
    });
    await createFileCollection({ name: 'hidden', owner, datasetId: String(dataset._id) });
    await grantDataset({ datasetId: String(dataset._id), user: member, permission: WriteRoleVal });

    const res = await StreamCall(handler, {
      auth: member,
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toEqual([['q', 'a']]);
  });

  it('keeps exporting everything when collection permission is disabled', async () => {
    const users = await getFakeUsers(1);
    const owner = users.owner;
    const member = users.members[0];
    const dataset = await createDataset({ name: 'closed-dataset', owner });
    await createFileCollection({ name: 'open-file', owner, datasetId: String(dataset._id) });
    await grantDataset({ datasetId: String(dataset._id), user: member, permission: WriteRoleVal });

    const res = await StreamCall(handler, {
      auth: member,
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toContainEqual(['open-file-q', 'open-file-a']);
  });

  it('omits index drafts from XLSX rows and header columns', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ name: 'training-dataset', owner });
    const datasetId = String(dataset._id);
    const collection = await createFileCollection({ name: 'training-file', owner, datasetId });
    await updateOneDatasetDataDoc(
      { collectionId: collection._id },
      {
        $set: {
          indexStatus: DatasetDataIndexStageEnum.index,
          indexes: [
            { type: DatasetDataIndexTypeEnum.custom, text: 'Indexed heading', dataId: 'saved' }
          ],
          draftIndexes: [
            { type: DatasetDataIndexTypeEnum.custom, text: 'Draft heading' },
            { type: DatasetDataIndexTypeEnum.custom, text: 'Another draft' }
          ]
        }
      }
    );

    const res = await StreamCall(handler, { auth: owner, query: { datasetId } });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toEqual([
      ['q', 'a', 'index'],
      ['training-file-q', 'training-file-a', 'Indexed heading']
    ]);
  });

  it('does not filter for the team owner', async () => {
    const users = await getFakeUsers(1);
    const owner = users.owner;
    const dataset = await createDataset({
      name: 'owner-dataset',
      owner,
      collectionPermissionEnabled: true
    });
    await createFileCollection({ name: 'owner-file', owner, datasetId: String(dataset._id) });

    const res = await StreamCall(handler, {
      auth: owner,
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toContainEqual(['owner-file-q', 'owner-file-a']);
  });

  it('filters collections for the team owner when disableSuperAdmin is on', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const users = await getFakeUsers(1);
    const teamOwner = users.owner;
    const member = users.members[0];
    const dataset = await createDataset({
      name: 'disable-super-admin-dataset',
      owner: member,
      collectionPermissionEnabled: true,
      apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
    });
    // 导出要求 dataset write，disableSuperAdmin 又关掉了团队 owner 旁路，必须显式授予。
    await grantDataset({
      datasetId: String(dataset._id),
      user: teamOwner,
      permission: WriteRoleVal
    });
    // 文件作者是 member：owner 行只属于 member，团队 owner 没有 collection ACL
    await createFileCollection({
      name: 'member-file',
      owner: member,
      datasetId: String(dataset._id)
    });

    const res = await StreamCall(handler, {
      auth: teamOwner,
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toEqual([['q', 'a']]);
  });

  it('keeps the team-owner bypass for ordinary datasets when disableSuperAdmin is on', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const users = await getFakeUsers(1);
    const teamOwner = users.owner;
    const member = users.members[0];
    const dataset = await createDataset({
      name: 'ordinary-dataset',
      owner: member,
      collectionPermissionEnabled: true
    });
    await createFileCollection({
      name: 'member-file',
      owner: member,
      datasetId: String(dataset._id)
    });

    const res = await StreamCall(handler, {
      auth: teamOwner,
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).toContainEqual(['member-file-q', 'member-file-a']);
  });

  it('exports all collections for a cross-team root user', async () => {
    const users = await getFakeUsers(1);
    const owner = users.owner;
    const foreignRoot = await getUser('cross-team-root');
    const dataset = await createDataset({
      name: 'root-dataset',
      owner,
      collectionPermissionEnabled: true
    });
    await createFileCollection({ name: 'root-file', owner, datasetId: String(dataset._id) });

    const deleting = await createFileCollection({
      name: 'deleting-file',
      owner,
      datasetId: dataset._id
    });
    await runInTransaction((tx) =>
      injectRepo(DatasetCollectionRepoToken).markForDeletion({
        teamId: String(owner.teamId),
        datasetId: String(dataset._id),
        collectionIds: [deleting._id],
        tx
      })
    );

    // root 可以跨团队：导出范围必须按 dataset 归属查，且 root 不需要文件 ACL。
    const res = await StreamCall(handler, {
      auth: { ...foreignRoot, isRoot: true },
      query: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    expect(readXlsxRows(res.buffer)).not.toContainEqual(['deleting-file-q', 'deleting-file-a']);
    expect(readXlsxRows(res.buffer)).toContainEqual(['root-file-q', 'root-file-a']);
  });

  it('excludes audio and video collections from full dataset export for both owners and ACL members', async () => {
    const users = await getFakeUsers(2);
    const owner = users.owner;
    const member = users.members[0];
    const dataset = await createDataset({
      name: 'mixed-media-dataset',
      owner,
      collectionPermissionEnabled: true
    });
    const datasetId = String(dataset._id);

    const fileCol = await createFileCollection({ name: 'doc-file', owner, datasetId });
    const audioCol = await createFileCollection({
      name: 'voice-clip',
      owner,
      datasetId,
      type: DatasetCollectionTypeEnum.audio
    });
    const videoCol = await createFileCollection({
      name: 'product-demo',
      owner,
      datasetId,
      type: DatasetCollectionTypeEnum.video
    });

    await grantDataset({ datasetId, user: member, permission: WriteRoleVal });
    await grantCollection({ collectionId: String(fileCol._id), user: member });
    await grantCollection({ collectionId: String(audioCol._id), user: member });
    await grantCollection({ collectionId: String(videoCol._id), user: member });

    const ownerRes = await StreamCall(handler, {
      auth: owner,
      query: { datasetId }
    });
    expect(ownerRes.code).toBe(200);
    const ownerRows = readXlsxRows(ownerRes.buffer);
    expect(ownerRows).toContainEqual(['doc-file-q', 'doc-file-a']);
    expect(ownerRows).not.toContainEqual(['voice-clip-q', 'voice-clip-a']);
    expect(ownerRows).not.toContainEqual(['product-demo-q', 'product-demo-a']);

    const memberRes = await StreamCall(handler, {
      auth: member,
      query: { datasetId }
    });
    expect(memberRes.code).toBe(200);
    const memberRows = readXlsxRows(memberRes.buffer);
    expect(memberRows).toContainEqual(['doc-file-q', 'doc-file-a']);
    expect(memberRows).not.toContainEqual(['voice-clip-q', 'voice-clip-a']);
    expect(memberRows).not.toContainEqual(['product-demo-q', 'product-demo-a']);
  });

  it('skips full batches of media chunks with bounded queries and still exports later regular documents with headers', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ name: 'cross-batch-media-export', owner });
    const datasetId = String(dataset._id);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    const datasetDataRepo = injectRepo(DatasetDataRepoToken);

    const [mediaCol, emptyAudioCol, emptyVideoCol] = await collectionRepo.createMany({
      items: [
        {
          name: 'heavy-video.mp4',
          nameSortKey: buildDatasetCollectionNameSortKey('heavy-video.mp4'),
          type: DatasetCollectionTypeEnum.video,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          datasetId
        },
        {
          name: 'empty-audio.mp3',
          nameSortKey: buildDatasetCollectionNameSortKey('empty-audio.mp3'),
          type: DatasetCollectionTypeEnum.audio,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          datasetId
        },
        {
          name: 'empty-video.mp4',
          nameSortKey: buildDatasetCollectionNameSortKey('empty-video.mp4'),
          type: DatasetCollectionTypeEnum.video,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          datasetId
        }
      ]
    });

    // 写入超过单个导出批次（500 条）的视频分块，确保首批全为媒体分块。
    const mediaChunkCount = DEFAULT_DATASET_BACKUP_EXPORT_BATCH_SIZE + 5;
    await datasetDataRepo.createMany({
      items: Array.from({ length: mediaChunkCount }, (_, idx) => ({
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        datasetId,
        collectionId: String(mediaCol._id),
        q: `[00:00 - 00:10] 视频片段 ${idx}`,
        a: '',
        chunkIndex: idx,
        metadata: { startSeconds: idx, endSeconds: idx + 10 }
      }))
    });

    // 在整批媒体之后插入普通文档（带自定义索引与 metadata），验证表头扫描和内容导出均跨批推进并后置计数。
    const [textCol] = await collectionRepo.createMany({
      items: [
        {
          name: 'later-doc.txt',
          nameSortKey: buildDatasetCollectionNameSortKey('later-doc.txt'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          datasetId
        }
      ]
    });
    await insertDatasetDataDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      datasetId,
      collectionId: textCol._id,
      q: 'later-doc-q',
      a: 'later-doc-a',
      indexes: [
        { type: DatasetDataIndexTypeEnum.default, dataId: 'default-id', text: 'later-doc-q' },
        { type: DatasetDataIndexTypeEnum.custom, dataId: 'custom-id', text: 'later-custom-index' }
      ],
      metadata: { source: 'after-media-batch' }
    });

    const dataFindSpy = vi.spyOn(
      connectionMongo.connection.model('dataset_datas').collection,
      'find'
    );
    const colFindSpy = vi.spyOn(connectionMongo.connection.model('dataset_collections'), 'find');
    try {
      const res = await StreamCall(handler, { auth: owner, query: { datasetId } });
      expect(res.code).toBe(200);

      const rows = readXlsxRows(res.buffer);
      expect(rows).toEqual([
        ['q', 'a', 'index', 'metadata'],
        [
          'later-doc-q',
          'later-doc-a',
          'later-custom-index',
          JSON.stringify({ source: 'after-media-batch' })
        ]
      ]);

      const isRecord = (val: unknown): val is Record<string, unknown> =>
        typeof val === 'object' && val !== null;
      const dataFindCalls: readonly unknown[][] = dataFindSpy.mock.calls;
      const colFindCalls: readonly unknown[][] = colFindSpy.mock.calls;

      // 1) 游标扫描仅投影 { _id, collectionId }，不含 collectionId $in/$nin，按有界批次推进（每轮至少 2 批）。
      const cursorScanCalls = dataFindCalls.filter(
        ([, options]) =>
          isRecord(options) &&
          JSON.stringify(options.projection) === JSON.stringify({ _id: 1, collectionId: 1 })
      );
      expect(cursorScanCalls.length).toBeGreaterThanOrEqual(4);
      expect(
        cursorScanCalls.some(
          ([filter]) => isRecord(filter) && isRecord(filter._id) && '$gt' in filter._id
        )
      ).toBe(true);
      for (const [filter, options] of cursorScanCalls) {
        expect(isRecord(options) ? options.limit : undefined).toBe(
          DEFAULT_DATASET_BACKUP_EXPORT_BATCH_SIZE + 1
        );
        expect(isRecord(filter) ? filter.collectionId : undefined).toBeUndefined();
      }

      // 2) 集合类型回表只查当前批次实际出现的集合 ID，无分块的媒体集合绝不进入查询参数。
      const typeLookupCalls = colFindCalls.filter(
        ([, proj]) => JSON.stringify(proj) === JSON.stringify({ _id: 1, type: 1 })
      );
      expect(typeLookupCalls.length).toBeGreaterThanOrEqual(2);
      for (const [filter] of typeLookupCalls) {
        const idFilter = isRecord(filter) ? filter._id : undefined;
        const count = isRecord(idFilter) && Array.isArray(idFilter.$in) ? idFilter.$in.length : 1;
        expect(count).toBeLessThanOrEqual(DEFAULT_DATASET_BACKUP_EXPORT_BATCH_SIZE);
        const serialized = JSON.stringify(filter);
        expect(serialized).not.toContain(String(emptyAudioCol._id));
        expect(serialized).not.toContain(String(emptyVideoCol._id));
      }

      // 3) 正文回表仅按放行的普通分块 ID 查询（跳过整批媒体分块，零媒体正文读取）。
      const contentFetchCalls = dataFindCalls.filter(
        ([, options]) =>
          isRecord(options) &&
          JSON.stringify(options.projection) ===
            JSON.stringify({ _id: 1, q: 1, a: 1, indexes: 1, metadata: 1 })
      );
      expect(contentFetchCalls).toHaveLength(2);
    } finally {
      dataFindSpy.mockRestore();
      colFindSpy.mockRestore();
    }
  });

  it('excludes cross-batch video chunks across >2000 distinct collections and avoids passing large ACL lists into cursor queries', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ name: 'many-collections-boundary', owner });
    const datasetId = String(dataset._id);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    const datasetDataRepo = injectRepo(DatasetDataRepoToken);

    // 复现跨 2,000 集合边界：1,999 个单分块文档 + 1 个跨第 4/5 批的 2 分块视频 + 1 个末尾文档。
    const prefixCount = 1999;
    const prefixCols = await collectionRepo.createMany({
      items: Array.from({ length: prefixCount }, (_, idx) => ({
        name: `doc-${idx}.txt`,
        nameSortKey: buildDatasetCollectionNameSortKey(`doc-${idx}.txt`),
        type: DatasetCollectionTypeEnum.file,
        teamId,
        tmbId,
        datasetId
      }))
    });
    const [videoCol, tailDocCol] = await collectionRepo.createMany({
      items: [
        {
          name: 'boundary-video.mp4',
          nameSortKey: buildDatasetCollectionNameSortKey('boundary-video.mp4'),
          type: DatasetCollectionTypeEnum.video,
          teamId,
          tmbId,
          datasetId
        },
        {
          name: 'tail-doc.txt',
          nameSortKey: buildDatasetCollectionNameSortKey('tail-doc.txt'),
          type: DatasetCollectionTypeEnum.file,
          teamId,
          tmbId,
          datasetId
        }
      ]
    });

    await datasetDataRepo.createMany({
      items: [
        ...prefixCols.map((col, idx) => ({
          teamId,
          tmbId,
          datasetId,
          collectionId: String(col._id),
          q: `doc-q-${idx}`,
          a: ''
        })),
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: String(videoCol._id),
          q: 'video-q-1',
          a: '',
          metadata: { startSeconds: 0, endSeconds: 10 }
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: String(videoCol._id),
          q: 'video-q-2',
          a: '',
          metadata: { startSeconds: 10, endSeconds: 20 }
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: String(tailDocCol._id),
          q: 'tail-doc-q',
          a: ''
        }
      ]
    });

    const readableCollectionIds = [
      ...prefixCols.map((c) => String(c._id)),
      String(videoCol._id),
      String(tailDocCol._id)
    ];

    const dataFindSpy = vi.spyOn(
      connectionMongo.connection.model('dataset_datas').collection,
      'find'
    );
    const colFindSpy = vi.spyOn(connectionMongo.connection.model('dataset_collections'), 'find');
    try {
      // 空权限集直接短路，零数据库查询。
      const emptyRows = await Array.fromAsync(
        iterateExportableDatasetBackupRows({
          teamId,
          datasetId,
          readableCollectionIds: []
        })
      );
      expect(emptyRows).toEqual([]);
      expect(dataFindSpy).not.toHaveBeenCalled();
      expect(colFindSpy).not.toHaveBeenCalled();

      const schema = await resolveExportableDatasetBackupSchema({
        teamId,
        datasetId,
        readableCollectionIds
      });
      expect(schema).toEqual({ maxIndexCount: 0, hasMetadata: false });

      const exportedRows = await Array.fromAsync(
        iterateExportableDatasetBackupRows({
          teamId,
          datasetId,
          readableCollectionIds
        })
      );
      expect(exportedRows).toHaveLength(prefixCount + 1);
      expect(exportedRows.some((row) => row.q.startsWith('video-q-'))).toBe(false);
      expect(exportedRows[0]?.q).toBe('doc-q-0');
      expect(exportedRows.at(-1)?.q).toBe('tail-doc-q');

      const isRecord = (val: unknown): val is Record<string, unknown> =>
        typeof val === 'object' && val !== null;
      const dataFindCalls: readonly unknown[][] = dataFindSpy.mock.calls;
      const cursorCalls = dataFindCalls.filter(
        ([, options]) =>
          isRecord(options) &&
          JSON.stringify(options.projection) === JSON.stringify({ _id: 1, collectionId: 1 })
      );
      expect(cursorCalls.length).toBeGreaterThanOrEqual(10);
      for (const [filter] of cursorCalls) {
        // 大 ACL 列表绝不拼进游标查询条件
        expect(isRecord(filter) ? filter.collectionId : undefined).toBeUndefined();
      }
    } finally {
      dataFindSpy.mockRestore();
      colFindSpy.mockRestore();
    }
  });

  it('handles mixed string/ObjectId chunk _id and uppercase string collectionId consistently across schema and rows', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ name: 'mixed-storage-id-export', owner });
    const datasetId = String(dataset._id);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);

    const [normalCol, deletingCol, videoCol] = await collectionRepo.createMany({
      items: [
        {
          name: 'normal.txt',
          nameSortKey: buildDatasetCollectionNameSortKey('normal.txt'),
          type: DatasetCollectionTypeEnum.file,
          teamId,
          tmbId,
          datasetId
        },
        {
          name: 'deleting.txt',
          nameSortKey: buildDatasetCollectionNameSortKey('deleting.txt'),
          type: DatasetCollectionTypeEnum.file,
          teamId,
          tmbId,
          datasetId
        },
        {
          name: 'clip.mp4',
          nameSortKey: buildDatasetCollectionNameSortKey('clip.mp4'),
          type: DatasetCollectionTypeEnum.video,
          teamId,
          tmbId,
          datasetId
        }
      ]
    });

    const rawCollection = connectionMongo.connection.collection<
      { _id: InstanceType<typeof connectionMongo.Types.ObjectId> | string } & Record<
        string,
        unknown
      >
    >('dataset_datas');
    const prefix = '6700000000000000000000';
    const teamOid = new connectionMongo.Types.ObjectId(teamId);
    const datasetOid = new connectionMongo.Types.ObjectId(datasetId);
    const tmbOid = new connectionMongo.Types.ObjectId(tmbId);

    // 写入 1 条小写字符串主键（尾号 99）与 2 条 ObjectId 主键（尾号 10/20），且普通/清理中/视频分块的 collectionId 均为大写字符串。
    await rawCollection.insertMany([
      {
        _id: `${prefix}99`,
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        collectionId: String(normalCol._id).toUpperCase(),
        q: 'normal-str-99',
        a: ''
      },
      {
        _id: new connectionMongo.Types.ObjectId(`${prefix}10`),
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        collectionId: String(normalCol._id).toUpperCase(),
        q: 'normal-oid-10',
        a: ''
      },
      {
        _id: new connectionMongo.Types.ObjectId(`${prefix}20`),
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        collectionId: String(normalCol._id).toUpperCase(),
        q: 'normal-oid-20',
        a: ''
      },
      {
        _id: new connectionMongo.Types.ObjectId(`${prefix}30`),
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        collectionId: String(deletingCol._id).toUpperCase(),
        q: 'deleting-upper-col',
        a: '',
        metadata: { fromDeleting: true }
      },
      {
        _id: new connectionMongo.Types.ObjectId(`${prefix}40`),
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        collectionId: String(videoCol._id).toUpperCase(),
        q: 'video-upper-col',
        a: '',
        metadata: { startSeconds: 0, endSeconds: 10 }
      }
    ]);

    const expectedNormalQs = ['normal-str-99', 'normal-oid-10', 'normal-oid-20'];
    const cases: Array<{
      readableCollectionIds?: string[];
      deletingCollectionIds?: string[];
      batchSize: number;
    }> = [
      // 1. 指定普通可读集合（默认批量与 batchSize=1 跨页）
      { readableCollectionIds: [String(normalCol._id)], batchSize: 500 },
      { readableCollectionIds: [String(normalCol._id)], batchSize: 1 },
      // 2. 指定全部集合 + 清理名单
      {
        readableCollectionIds: [
          String(normalCol._id),
          String(deletingCol._id),
          String(videoCol._id)
        ],
        deletingCollectionIds: [String(deletingCol._id)],
        batchSize: 500
      },
      // 3. 无 ACL 限制 + 清理名单（视频与清理中分块均须排除）
      {
        readableCollectionIds: undefined,
        deletingCollectionIds: [String(deletingCol._id)],
        batchSize: 500
      },
      {
        readableCollectionIds: undefined,
        deletingCollectionIds: [String(deletingCol._id)],
        batchSize: 1
      },
      // 4. 调用方传入大写名单同样一致
      {
        readableCollectionIds: [String(normalCol._id).toUpperCase()],
        deletingCollectionIds: [String(deletingCol._id).toUpperCase()],
        batchSize: 1
      }
    ];

    for (const testCase of cases) {
      const schema = await resolveExportableDatasetBackupSchema({
        teamId,
        datasetId,
        readableCollectionIds: testCase.readableCollectionIds,
        deletingCollectionIds: testCase.deletingCollectionIds,
        batchSize: testCase.batchSize
      });
      expect(schema).toEqual({ maxIndexCount: 0, hasMetadata: false });

      const rows = await Array.fromAsync(
        iterateExportableDatasetBackupRows({
          teamId,
          datasetId,
          readableCollectionIds: testCase.readableCollectionIds,
          deletingCollectionIds: testCase.deletingCollectionIds,
          batchSize: testCase.batchSize
        })
      );
      expect(rows.map((row) => row.q)).toEqual(expectedNormalQs);
    }
  });

  it('rejects exporting a folder', async () => {
    const users = await getFakeUsers(1);
    const owner = users.owner;
    const folder = await createDataset({
      name: 'export-folder',
      owner,
      type: DatasetTypeEnum.folder
    });
    const child = await createDataset({
      name: 'folder-child',
      owner,
      parentId: String(folder._id)
    });
    await createFileCollection({
      name: 'folder-child-file',
      owner,
      datasetId: String(child._id)
    });

    const res = await StreamCall(handler, {
      auth: owner,
      query: { datasetId: String(folder._id) }
    });

    expect(res.error).toBe(DatasetErrEnum.exportFolderNotSupported);
  });
});

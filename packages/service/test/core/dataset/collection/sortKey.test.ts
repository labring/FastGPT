import { describe, expect, it } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionListFilter } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { isValidPinyinNameSortKey } from '@fastgpt/service/common/string/sortKey';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  bulkRenameDatasetCollections,
  hasUnmigratedDatasetCollectionSortKey,
  queryDatasetCollectionListPage
} from '@fastgpt/service/core/dataset/collection/mongo/collectionQuery';

const sortByKey = (names: string[]) =>
  [...names].sort((a, b) => {
    const ka = buildDatasetCollectionNameSortKey(a);
    const kb = buildDatasetCollectionNameSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

const hasBlockingSortStage = (plan: unknown): boolean => {
  if (!plan || typeof plan !== 'object') return false;
  if (Array.isArray(plan)) return plan.some(hasBlockingSortStage);
  const record = plan as Record<string, unknown>;
  if (record.stage === 'SORT') return true;
  return Object.values(record).some(hasBlockingSortStage);
};

const collectIndexNames = (plan: unknown, acc = new Set<string>()): Set<string> => {
  if (!plan || typeof plan !== 'object') return acc;
  if (Array.isArray(plan)) {
    plan.forEach((item) => collectIndexNames(item, acc));
    return acc;
  }
  const record = plan as Record<string, unknown>;
  if (record.stage === 'IXSCAN' && typeof record.indexName === 'string') {
    acc.add(record.indexName);
  }
  Object.values(record).forEach((value) => collectIndexNames(value, acc));
  return acc;
};

describe('buildDatasetCollectionNameSortKey', () => {
  it('uses normal polyphone mode (non-surname) and orders A-Z (Chinese before English) -> digits -> symbols', () => {
    expect(
      buildDatasetCollectionNameSortKey('单据管理').startsWith('0:d:0:dan ju guan li\x1f')
    ).toBe(true);
    expect(
      buildDatasetCollectionNameSortKey('曾几何时').startsWith('0:c:0:ceng ji he shi\x1f')
    ).toBe(true);
    expect(buildDatasetCollectionNameSortKey('仇恨').startsWith('0:c:0:chou hen\x1f')).toBe(true);
    expect(isValidPinyinNameSortKey(buildDatasetCollectionNameSortKey('单据管理'))).toBe(true);

    expect(
      sortByKey([
        '📄文档',
        '_draft',
        '10号文件',
        '2号文件',
        'Zebra.md',
        '资料库',
        '单据管理',
        'Doc.md',
        'Apple.pdf',
        '安全规范'
      ])
    ).toEqual([
      '安全规范',
      'Apple.pdf',
      '单据管理',
      'Doc.md',
      '资料库',
      'Zebra.md',
      '10号文件',
      '2号文件',
      '_draft',
      '📄文档'
    ]);

    // 非汉字开头的混合文件名按规范化原名字典序比较，不因汉字转拼音插入空格而倒序
    expect(sortByKey(['A中说明', 'Ab说明', 'aB说明', 'A1说明'])).toEqual([
      'A1说明',
      'Ab说明',
      'aB说明',
      'A中说明'
    ]);
    expect(sortByKey(['2阿文档', '2B文档', '20文档'])).toEqual(['20文档', '2B文档', '2阿文档']);
    expect(sortByKey(['#中测试', '#b测试'])).toEqual(['#b测试', '#中测试']);
  });
});

describe('DatasetCollection nameSortKey persistence and collectionQuery', () => {
  const createBase = () => ({
    teamId: new Types.ObjectId(),
    tmbId: new Types.ObjectId(),
    datasetId: new Types.ObjectId(),
    parentId: null as Types.ObjectId | null,
    type: DatasetCollectionTypeEnum.file
  });

  const rawCollection = () => connectionMongo.connection.db!.collection('dataset_collections');

  it('keeps nameSortKey in sync across createMany, updateMetadataById, and bulkRenameDatasetCollections', async () => {
    const base = createBase();
    const repo = injectRepo(DatasetCollectionRepoToken);
    const repoBase = {
      teamId: String(base.teamId),
      tmbId: String(base.tmbId),
      datasetId: String(base.datasetId),
      parentId: null,
      type: base.type
    };

    const [single] = await repo.createMany({
      items: [
        {
          ...repoBase,
          name: '初始文档',
          nameSortKey: buildDatasetCollectionNameSortKey('初始文档')
        }
      ]
    });
    expect(
      (await rawCollection().findOne({ _id: new Types.ObjectId(single._id) }))?.nameSortKey
    ).toBe(buildDatasetCollectionNameSortKey('初始文档'));

    const inserted = await repo.createMany({
      items: [
        {
          ...repoBase,
          name: '批量文件A',
          nameSortKey: buildDatasetCollectionNameSortKey('批量文件A'),
          apiFileId: 'api-a'
        },
        {
          ...repoBase,
          name: '批量文件B',
          nameSortKey: buildDatasetCollectionNameSortKey('批量文件B'),
          apiFileId: 'api-b'
        }
      ]
    });
    const insertedRaw = await rawCollection()
      .find({ _id: { $in: inserted.map((doc) => new Types.ObjectId(doc._id)) } })
      .sort({ _id: 1 })
      .toArray();
    expect(insertedRaw.map((doc) => doc.nameSortKey)).toEqual([
      buildDatasetCollectionNameSortKey('批量文件A'),
      buildDatasetCollectionNameSortKey('批量文件B')
    ]);

    await repo.updateMetadataById({
      id: single._id,
      name: '安全手册',
      nameSortKey: buildDatasetCollectionNameSortKey('安全手册')
    });
    expect(
      (await rawCollection().findOne({ _id: new Types.ObjectId(single._id) }))?.nameSortKey
    ).toBe(buildDatasetCollectionNameSortKey('安全手册'));

    // 改名同步双写（如 datasetParse 队列写回网页标题）
    await repo.updateMetadataById({
      id: single._id,
      name: '单据中心',
      nameSortKey: buildDatasetCollectionNameSortKey('单据中心')
    });
    expect(
      (await rawCollection().findOne({ _id: new Types.ObjectId(single._id) }))?.nameSortKey
    ).toBe(buildDatasetCollectionNameSortKey('单据中心'));

    // Pro API 同步批量改名入口（须显式双写 nameSortKey）
    const renameRes = await bulkRenameDatasetCollections({
      teamId: String(base.teamId),
      datasetId: String(base.datasetId),
      items: [
        { collectionId: String(inserted[0]._id), apiFileId: 'api-a', name: '阿凡达' },
        { collectionId: String(inserted[1]._id), apiFileId: 'api-b', name: '007说明' }
      ]
    });
    expect(renameRes.modifiedCount).toBe(2);

    const renamed = await rawCollection()
      .find({
        _id: { $in: [new Types.ObjectId(inserted[0]._id), new Types.ObjectId(inserted[1]._id)] }
      })
      .sort({ nameSortKey: 1 })
      .toArray();
    expect(renamed.map((doc) => ({ name: doc.name, key: doc.nameSortKey }))).toEqual([
      { name: '阿凡达', key: buildDatasetCollectionNameSortKey('阿凡达') },
      { name: '007说明', key: buildDatasetCollectionNameSortKey('007说明') }
    ]);
  });

  it('uses fg_dataset_col_parent_name_sort index without blocking SORT for both asc and desc, and falls back when unmigrated docs exist', async () => {
    const datasetCollectionDef = coreMongoCollections.find(
      (col) => col.name === 'dataset_collections'
    );
    expect(datasetCollectionDef).toBeDefined();
    await syncMongoCollectionIndexes({
      client: connectionMongo,
      collections: [datasetCollectionDef!]
    });
    const base = createBase();
    await injectRepo(DatasetCollectionRepoToken).createMany({
      items: ['资料库', 'Apple', '安全规范', '123报告', '#置顶符号'].map((name) => ({
        teamId: String(base.teamId),
        tmbId: String(base.tmbId),
        datasetId: String(base.datasetId),
        parentId: null,
        type: base.type,
        name,
        nameSortKey: buildDatasetCollectionNameSortKey(name)
      }))
    });

    const filter: DatasetCollectionListFilter = {
      teamId: String(base.teamId),
      datasetId: String(base.datasetId),
      parentScope: { kind: 'root' }
    };
    const rawMatch = {
      teamId: base.teamId,
      datasetId: base.datasetId,
      parentId: null
    };
    const selectField = { _id: 1, name: 1 } as const;

    expect(await hasUnmigratedDatasetCollectionSortKey(filter)).toBe(false);

    const asc = await queryDatasetCollectionListPage({
      filter,
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      pageSize: 10
    });
    const desc = await queryDatasetCollectionListPage({
      filter,
      sortBy: 'name',
      sortOrder: 'desc',
      offset: 0,
      pageSize: 10
    });

    const expectedAsc = ['安全规范', 'Apple', '资料库', '123报告', '#置顶符号'];
    expect(asc.map((item) => item.name)).toEqual(expectedAsc);
    expect(desc.map((item) => item.name)).toEqual([...expectedAsc].reverse());

    // 验证正向与严格逆序扫描均命中 fg_dataset_col_parent_name_sort 且无阻塞排序
    for (const dir of [1, -1] as const) {
      const explain = await rawCollection()
        .find(rawMatch, { projection: selectField })
        .sort({ nameSortKey: dir, _id: dir })
        .limit(10)
        .explain('queryPlanner');
      const winningPlan = (explain as { queryPlanner?: { winningPlan?: unknown } }).queryPlanner
        ?.winningPlan;
      expect(collectIndexNames(winningPlan).has('fg_dataset_col_parent_name_sort')).toBe(true);
      expect(hasBlockingSortStage(winningPlan)).toBe(false);
    }

    // 写入一条缺失 nameSortKey 的存量记录，验证过渡探测触发旧 lower(name) 回落排序
    await rawCollection().insertOne({
      _id: new Types.ObjectId(),
      teamId: base.teamId,
      tmbId: base.tmbId,
      datasetId: base.datasetId,
      parentId: null,
      type: DatasetCollectionTypeEnum.file,
      name: 'beta',
      createTime: new Date(),
      updateTime: new Date()
    });

    expect(await hasUnmigratedDatasetCollectionSortKey(filter)).toBe(true);

    const fallbackAsc = await queryDatasetCollectionListPage({
      filter,
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      pageSize: 10
    });
    // 回落到 lower(name) 时 ASCII 符号/数字/英文全部排在中文之前
    expect(fallbackAsc.map((item) => item.name)).toEqual([
      '#置顶符号',
      '123报告',
      'Apple',
      'beta',
      '安全规范',
      '资料库'
    ]);

    // 空权限结果集直接短路
    expect(
      await queryDatasetCollectionListPage({
        filter: { ...filter, allowedCollectionIds: [] },
        sortBy: 'name',
        sortOrder: 'asc',
        offset: 0,
        pageSize: 10
      })
    ).toEqual([]);
  });
});

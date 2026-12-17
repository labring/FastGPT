import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type {
  DatasetCollectionTagV2FilterRecord,
  DatasetCollectionTagV2Repository
} from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { setTestProLicense } from '../../../utils/instanceConfig';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listTagPrefilterCandidatesMock = vi.hoisted(() =>
  vi.fn<DatasetCollectionRepository['listTagPrefilterCandidates']>()
);
const listIdsAndTypesByDatasetsAndIdsMock = vi.hoisted(() =>
  vi.fn<DatasetCollectionRepository['listIdsAndTypesByDatasetsAndIds']>()
);
const tagFindMock = vi.hoisted(() =>
  vi.fn<DatasetCollectionTagV2Repository['findForCollectionFilter']>()
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDatasetCollectionTagV2ContainerMock }, { createDalRepoContainerMock }, actual] =
    await Promise.all([
      import('@test/utils/datasetCollectionTagV2Fixture'),
      import('../../../utils/dalRepoMock'),
      importOriginal<typeof import('@fastgpt/dal/db/container')>()
    ]);
  const withTagV2 = createDatasetCollectionTagV2ContainerMock(actual, {
    findForCollectionFilter: tagFindMock
  });
  return createDalRepoContainerMock({
    actual: withTagV2,
    tokenName: 'DatasetCollectionRepository',
    overrides: {
      listTagPrefilterCandidates: listTagPrefilterCandidatesMock,
      listIdsAndTypesByDatasetsAndIds: listIdsAndTypesByDatasetsAndIdsMock
    }
  });
});

import {
  checkValue,
  filterCollectionByKeyValueTags,
  filterCollectionByMetadata
} from '../../../../core/dataset/search/filter/collectionFilter';

type MockTagInput = {
  _id: string;
  datasetId: string;
  tag: string;
  tagType: DatasetCollectionTagV2FilterRecord['tagType'] | string;
  fromMigration?: boolean;
};

const toFilterRecord = (tag: MockTagInput): DatasetCollectionTagV2FilterRecord => ({
  _id: tag._id,
  datasetId: tag.datasetId,
  tag: tag.tag,
  tagType:
    tag.tagType === UNKNOWN_ENUM_VALUE
      ? UNKNOWN_ENUM_VALUE
      : (Object.values(DatasetCollectionTagTypeEnum).find((t) => t === tag.tagType) ??
        DatasetCollectionTagTypeEnum.string),
  fromMigration: tag.fromMigration ?? false
});

const mockTagsAndCollections = ({
  tags = [],
  collections = []
}: {
  tags?: MockTagInput[];
  collections?: Array<{ _id: string; tags?: unknown[] }>;
}) => {
  tagFindMock.mockResolvedValue(tags.map(toFilterRecord));
  listTagPrefilterCandidatesMock.mockResolvedValue(collections);
  listIdsAndTypesByDatasetsAndIdsMock.mockImplementation(async ({ ids }) => {
    const idSet = new Set(ids);
    return collections
      .filter((col) => idSet.has(col._id))
      .map((col) => ({ _id: col._id, type: DatasetCollectionTypeEnum.file }));
  });
};

const filterTags = (params: { $and?: any[]; $or?: any[] }) =>
  filterCollectionByKeyValueTags({
    $and: params.$and ?? [],
    $or: params.$or ?? [],
    teamId: 'team-1',
    datasetIds: ['dataset-1']
  });

describe('filterCollectionByKeyValueTags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockTagsAndCollections({});
  });

  it('returns undefined without conditions', async () => {
    await expect(filterTags({})).resolves.toBeUndefined();
  });

  it.each([
    ['string', '$eq', 'Product A', 'Product A'],
    ['number', '$gte', 2, 2],
    ['datetime', '$lt', 1704153600000, 1704067200000]
  ])('filters %s tag values', async (tagType, op, target, stored) => {
    mockTagsAndCollections({
      tags: [{ _id: 'tag-1', datasetId: 'dataset-1', tag: 'field', tagType }],
      collections: [
        { _id: 'match', tags: [{ tagId: 'tag-1', value: stored }] },
        { _id: 'missing', tags: [] }
      ]
    });

    await expect(filterTags({ $and: [{ field: { [op]: target } }] })).resolves.toEqual(['match']);
  });

  it('requires every AND condition and one OR condition', async () => {
    mockTagsAndCollections({
      tags: [
        { _id: 'product', datasetId: 'dataset-1', tag: 'product', tagType: 'string' },
        { _id: 'version', datasetId: 'dataset-1', tag: 'version', tagType: 'number' },
        { _id: 'category', datasetId: 'dataset-1', tag: 'category', tagType: 'string' }
      ],
      collections: [
        {
          _id: 'match',
          tags: [
            { tagId: 'product', value: 'A' },
            { tagId: 'version', value: 2 },
            { tagId: 'category', value: 'manual' }
          ]
        },
        {
          _id: 'or-miss',
          tags: [
            { tagId: 'product', value: 'A' },
            { tagId: 'version', value: 2 }
          ]
        }
      ]
    });

    await expect(
      filterTags({
        $and: [{ product: { $eq: 'A' } }, { version: { $gte: 2 } }],
        $or: [{ category: { $eq: 'manual' } }]
      })
    ).resolves.toEqual(['match']);
  });

  it('matches absent tags on $empty and excludes them on $notEmpty', async () => {
    mockTagsAndCollections({
      tags: [{ _id: 'tag-1', datasetId: 'dataset-1', tag: 'field', tagType: 'string' }],
      collections: [
        { _id: 'empty', tags: [{ tagId: 'tag-1', value: '' }] },
        { _id: 'absent', tags: [] },
        { _id: 'filled', tags: [{ tagId: 'tag-1', value: 'hello' }] }
      ]
    });

    await expect(filterTags({ $and: [{ field: { $empty: true } }] })).resolves.toEqual([
      'empty',
      'absent'
    ]);
    await expect(filterTags({ $and: [{ field: { $notEmpty: true } }] })).resolves.toEqual([
      'filled'
    ]);
  });

  it('matches absent tags on negative operators: array $isNot, number $ne, datetime $ne', async () => {
    const timeTarget = '2026-09-11 12:00:00';
    const timeMatch = new Date(timeTarget).getTime();
    const timeDiff = timeMatch + 1000;

    mockTagsAndCollections({
      tags: [
        { _id: 'tag-arr', datasetId: 'dataset-1', tag: 'multi', tagType: 'array' },
        { _id: 'tag-num', datasetId: 'dataset-1', tag: 'count', tagType: 'number' },
        { _id: 'tag-time', datasetId: 'dataset-1', tag: 'date', tagType: 'datetime' }
      ],
      collections: [
        {
          _id: 'col-target',
          tags: [
            { tagId: 'tag-arr', value: ['A'] },
            { tagId: 'tag-num', value: 10 },
            { tagId: 'tag-time', value: timeMatch }
          ]
        },
        {
          _id: 'col-diff',
          tags: [
            { tagId: 'tag-arr', value: ['B'] },
            { tagId: 'tag-num', value: 20 },
            { tagId: 'tag-time', value: timeDiff }
          ]
        },
        { _id: 'col-absent', tags: [] }
      ]
    });

    // 多选 $isNot：未打标集合与打标但值不同的集合均应命中
    await expect(filterTags({ $and: [{ multi: { $isNot: ['A'] } }] })).resolves.toEqual([
      'col-diff',
      'col-absent'
    ]);

    // 数字 $ne：未打标集合与打标但值不同的集合均应命中
    await expect(filterTags({ $and: [{ count: { $ne: 10 } }] })).resolves.toEqual([
      'col-diff',
      'col-absent'
    ]);

    // 时间 $ne：未打标集合与打标但时间不同的集合均应命中
    await expect(filterTags({ $and: [{ date: { $ne: timeTarget } }] })).resolves.toEqual([
      'col-diff',
      'col-absent'
    ]);
  });

  it('only prefilters positive tags in MongoDB query and retains absent collections for negative condition', async () => {
    mockTagsAndCollections({
      tags: [
        { _id: 'cat-id', datasetId: 'dataset-1', tag: 'category', tagType: 'string' },
        { _id: 'status-id', datasetId: 'dataset-1', tag: 'status', tagType: 'string' }
      ],
      collections: [
        {
          _id: 'c1',
          tags: [
            { tagId: 'cat-id', value: 'tech' },
            { tagId: 'status-id', value: 'active' }
          ]
        },
        {
          _id: 'c2',
          tags: [{ tagId: 'cat-id', value: 'tech' }] // 未配置 status 标签
        },
        {
          _id: 'c3',
          tags: [
            { tagId: 'cat-id', value: 'tech' },
            { tagId: 'status-id', value: 'abandon' }
          ]
        }
      ]
    });

    const res = await filterTags({
      $and: [{ category: { $eq: 'tech' } }, { status: { $ne: 'abandon' } }]
    });
    expect(res).toEqual(['c1', 'c2']);

    // 验证仓储预筛仅按肯定条件的 tagId 粗筛，没有强制 status-id
    expect(listTagPrefilterCandidatesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-1',
        datasetId: 'dataset-1',
        requiredAllTagIds: ['cat-id']
      })
    );
  });

  it('keeps negative conditions satisfied when a dataset never defined the tag', async () => {
    // dataset-1 定义过 count 标签；dataset-2 从未使用该标签，二者都应满足 count != 10。
    const collectionsByDataset: Record<string, any[]> = {
      'dataset-1': [
        { _id: 'd1-diff', tags: [{ tagId: 'tag-num', value: 20 }] },
        { _id: 'd1-absent', tags: [] }
      ],
      'dataset-2': [{ _id: 'd2-untagged', tags: [] }]
    };
    tagFindMock.mockResolvedValue([
      toFilterRecord({ _id: 'tag-num', datasetId: 'dataset-1', tag: 'count', tagType: 'number' })
    ]);
    listTagPrefilterCandidatesMock.mockImplementation(
      async (params) => collectionsByDataset[String(params.datasetId)] ?? []
    );

    await expect(
      filterCollectionByKeyValueTags({
        $and: [{ count: { $ne: 10 } }],
        $or: [],
        teamId: 'team-1',
        datasetIds: ['dataset-1', 'dataset-2']
      })
    ).resolves.toEqual(['d1-diff', 'd1-absent', 'd2-untagged']);
  });

  it('rejects missing tags and treats migration metadata as unrelated to structured filtering', async () => {
    await expect(filterTags({ $and: [{ missing: { $eq: 'A' } }] })).resolves.toEqual([]);

    mockTagsAndCollections({
      tags: [
        {
          _id: 'carrier',
          datasetId: 'dataset-1',
          tag: 'renamed_tag',
          tagType: 'array',
          fromMigration: true
        }
      ],
      collections: [{ _id: 'legacy', tags: [{ tagId: 'carrier', value: ['A'] }] }]
    });
    // 即使标签被重命名为 renamed_tag，$fromMigration 依然通过 fromMigration: true 定位并匹配
    await expect(filterTags({ $and: [{ $fromMigration: { $contains: 'A' } }] })).resolves.toEqual([
      'legacy'
    ]);
  });

  it('matches only truly untagged collections on $fromMigration $empty (legacy null)', async () => {
    mockTagsAndCollections({
      tags: [], // 该知识库没有迁移承载标签
      collections: [
        { _id: 'col-untagged', tags: [] },
        { _id: 'col-other-tagged', tags: [{ tagId: 'other-tag', value: 'val' }] }
      ]
    });

    // 严格只匹配未打标集合
    await expect(filterTags({ $and: [{ $fromMigration: { $empty: true } }] })).resolves.toEqual([
      'col-untagged'
    ]);

    // OR 中包含 $empty 也能正确匹配未打标集合
    await expect(
      filterTags({
        $or: [{ $fromMigration: { $empty: true } }, { $fromMigration: { $contains: 'A' } }]
      })
    ).resolves.toEqual(['col-untagged']);
  });

  it('fails closed on unknown tagType across positive, negative, empty, and absent entries', async () => {
    mockTagsAndCollections({
      tags: [
        { _id: 'tag-unknown', datasetId: 'dataset-1', tag: 'future', tagType: UNKNOWN_ENUM_VALUE }
      ],
      collections: [
        { _id: 'present-val', tags: [{ tagId: 'tag-unknown', value: 'x' }] },
        { _id: 'present-empty', tags: [{ tagId: 'tag-unknown', value: '' }] },
        { _id: 'absent', tags: [] }
      ]
    });

    await expect(filterTags({ $and: [{ future: { $eq: 'x' } }] })).resolves.toEqual([]);
    await expect(filterTags({ $and: [{ future: { $ne: 'other' } }] })).resolves.toEqual([]);
    await expect(filterTags({ $and: [{ future: { $empty: true } }] })).resolves.toEqual([]);
    await expect(filterTags({ $and: [{ future: { $notEmpty: true } }] })).resolves.toEqual([]);
  });
});

describe('filterCollectionByMetadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setTestProLicense(false);
    mockTagsAndCollections({
      tags: [{ _id: 'tag-1', datasetId: 'dataset-1', tag: 'field', tagType: 'string' }],
      collections: [{ _id: 'match', tags: [{ tagId: 'tag-1', value: 'A' }] }]
    });
  });
  afterEach(() => {
    setTestProLicense(false);
  });

  it('honors explicit disabled capability even when the global edition allows filters', async () => {
    setTestProLicense(true);
    await expect(
      filterCollectionByMetadata({
        teamId: 'team-1',
        datasetIds: ['dataset-1'],
        collectionFilterMatch: '{}',
        metadataFilterEnabled: false
      })
    ).resolves.toBeUndefined();
    expect(listTagPrefilterCandidatesMock).not.toHaveBeenCalled();
    expect(tagFindMock).not.toHaveBeenCalled();
  });

  it('accepts structured conditions, defensively normalizes legacy strings, and returns undefined on malformed inputs', async () => {
    mockTagsAndCollections({
      tags: [
        { _id: 'tag-1', datasetId: 'dataset-1', tag: 'field', tagType: 'string' },
        {
          _id: 'carrier',
          datasetId: 'dataset-1',
          tag: 'renamed_tag',
          tagType: 'array',
          fromMigration: true
        }
      ],
      collections: [
        { _id: 'match', tags: [{ tagId: 'tag-1', value: 'A' }] },
        { _id: 'match-legacy', tags: [{ tagId: 'carrier', value: ['legacy-tag'] }] }
      ]
    });

    await expect(
      filterCollectionByMetadata({
        metadataFilterEnabled: true,
        teamId: 'team-1',
        datasetIds: ['dataset-1'],
        collectionFilterMatch: JSON.stringify({ tags: { $and: [{ field: { $eq: 'A' } }] } })
      })
    ).resolves.toEqual(['match']);

    // 防御性归一化直接调用的老版字符串
    await expect(
      filterCollectionByMetadata({
        metadataFilterEnabled: true,
        teamId: 'team-1',
        datasetIds: ['dataset-1'],
        collectionFilterMatch: JSON.stringify({ tags: { $and: ['legacy-tag'] } })
      })
    ).resolves.toEqual(['match-legacy']);

    // malformed JSON 优雅降级返回 undefined
    await expect(
      filterCollectionByMetadata({
        metadataFilterEnabled: true,
        teamId: 'team-1',
        datasetIds: ['dataset-1'],
        collectionFilterMatch: 'not-json{'
      })
    ).resolves.toBeUndefined();
  });
});

describe('checkValue', () => {
  it.each([
    ['$eq', 'Product A', 'Product A', 'string', true],
    ['$contains', 'foo', 'FOOBAR', 'string', true],
    ['$gte', 2, '2', 'number', true],
    ['$lt', 2, 1, 'datetime', true],
    ['$eq', '2026-09-11 11:35:00', new Date('2026-09-11 11:35:00').getTime(), 'datetime', true],
    ['$gt', '2026-09-11 11:35:00', new Date('2026-09-11 11:36:00').getTime(), 'datetime', true],
    ['$lt', '2026-09-11 11:35:00', new Date('2026-09-11 11:34:00').getTime(), 'datetime', true],
    [
      '$eq',
      '2026-09-11T11:35:00.000Z',
      new Date('2026-09-11T11:35:00.000Z').getTime(),
      'datetime',
      true
    ],
    ['$is', ['a', 'b'], ['b', 'a'], 'array', true],
    ['$in', ['a', 'b', 'c'], ['a', 'b'], 'array', true],
    ['$contains', 'a', ['a', 'b'], 'array', true],
    ['$contains', 'c', ['a', 'b'], 'array', false],
    ['$contains', ['a', 'b'], ['a', 'b', 'c'], 'array', true],
    ['$contains', ['a', 'c'], ['a', 'b'], 'array', false],
    ['$contains', [], ['a', 'b'], 'array', false],
    ['$notContains', 'c', ['a', 'b'], 'array', true],
    ['$notContains', 'a', ['a', 'b'], 'array', false],
    ['$notContains', ['c', 'd'], ['a', 'b'], 'array', true],
    ['$notContains', ['b', 'c'], ['a', 'b'], 'array', false],
    ['$notContains', [], ['a', 'b'], 'array', false],
    ['$empty', true, undefined, 'array', true],
    ['$unsupported', 'x', 'x', 'string', false],
    ['$eq', 'x', 'x', UNKNOWN_ENUM_VALUE, false],
    ['$ne', 'x', 'y', UNKNOWN_ENUM_VALUE, false],
    ['$empty', true, undefined, UNKNOWN_ENUM_VALUE, false],
    ['$empty', true, '', UNKNOWN_ENUM_VALUE, false],
    ['$notEmpty', true, 'x', UNKNOWN_ENUM_VALUE, false]
  ])('compares %s for %s values', (op, target, stored, tagType, expected) => {
    expect(checkValue({ op: op as any, target, storedVal: stored as any, tagType })).toBe(expected);
  });

  it('rejects invalid value shapes and unsafe regex patterns', () => {
    expect(checkValue({ op: '$eq', target: null, storedVal: 'x', tagType: 'string' })).toBe(false);
    expect(checkValue({ op: '$eq', target: 2, storedVal: Number.NaN, tagType: 'number' })).toBe(
      false
    );
    expect(
      checkValue({ op: '$eq', target: 'not-a-date', storedVal: 1789097700000, tagType: 'datetime' })
    ).toBe(false);
    expect(checkValue({ op: '$is', target: ['a'], storedVal: 'not-array', tagType: 'array' })).toBe(
      false
    );
    expect(
      checkValue({ op: '$regex', target: 'foo', storedVal: 'foobar', tagType: 'string' })
    ).toBe(true);
    expect(
      checkValue({ op: '$regex', target: '[invalid', storedVal: 'foobar', tagType: 'string' })
    ).toBe(false);
    expect(
      checkValue({ op: '$regex', target: '(a+)+$', storedVal: 'aaaaab', tagType: 'string' })
    ).toBe(false);
    expect(
      checkValue({ op: '$regex', target: '(a|aa)+$', storedVal: 'aaaaab', tagType: 'string' })
    ).toBe(false);
    expect(
      checkValue({ op: '$regex', target: 'a'.repeat(65), storedVal: 'aaaaa', tagType: 'string' })
    ).toBe(false);
    expect(
      checkValue({ op: '$regex', target: 'a', storedVal: 'x'.repeat(257), tagType: 'string' })
    ).toBe(false);
  });
});

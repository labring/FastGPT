import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum,
  getDatasetIndexMapData
} from '@fastgpt/global/core/dataset/data/constants';
import {
  getDatasetDataExternalIndexes,
  isDatasetDataEditableIndexType,
  isDatasetDataEditableStatus,
  isDatasetDataIndexed,
  isDatasetDataIndexActive,
  isDatasetDataProcessing,
  isDatasetDataFailed
} from '@fastgpt/global/core/dataset/data/utils';

const cases = [
  { status: undefined, processing: false, failed: false },
  { status: DatasetDataIndexStatusEnum.indexing, processing: true, failed: false },
  { status: DatasetDataIndexStatusEnum.indexed, processing: false, failed: false },
  { status: DatasetDataIndexStatusEnum.error, processing: false, failed: true },
  {
    status: DatasetDataIndexStatusEnum.rebuildIndexPending,
    processing: true,
    failed: false
  },
  {
    status: DatasetDataIndexStatusEnum.rebuildIndexRunning,
    processing: true,
    failed: false
  },
  { status: DatasetDataIndexStatusEnum.rebuildIndexFailed, processing: false, failed: true },
  {
    status: DatasetDataIndexStatusEnum.rebuildSynonymPending,
    processing: true,
    failed: false
  },
  {
    status: DatasetDataIndexStatusEnum.rebuildSynonymRunning,
    processing: true,
    failed: false
  },
  {
    status: DatasetDataIndexStatusEnum.rebuildSynonymFailed,
    processing: false,
    failed: true
  }
];

describe('isDatasetDataProcessing', () => {
  it.each(cases)('identifies the processing boundary for $status', ({ status, processing }) => {
    expect(isDatasetDataProcessing(status)).toBe(processing);
  });
});

describe('isDatasetDataFailed', () => {
  it.each(cases)('identifies data failure for $status', ({ status, failed }) => {
    expect(isDatasetDataFailed({ indexStatus: status })).toBe(failed);
  });
});

it.each(Object.values(DatasetDataIndexStageEnum))(
  'keeps %s in processing until the stage fails',
  (indexStatus) => {
    expect(isDatasetDataIndexActive({ indexStatus })).toBe(true);
    expect(isDatasetDataIndexActive({ indexStatus, indexError: true })).toBe(false);
    expect(isDatasetDataFailed({ indexStatus, indexError: true })).toBe(true);
  }
);

describe('isDatasetDataIndexed', () => {
  it.each([
    [undefined, true],
    [DatasetDataIndexStatusEnum.indexed, true],
    ...Object.values(DatasetDataIndexStatusEnum)
      .filter((status) => status !== DatasetDataIndexStatusEnum.indexed)
      .map((status) => [status, false] as const)
  ] as const)('treats %s as indexed=%s', (status, expected) => {
    expect(isDatasetDataIndexed(status)).toBe(expected);
  });
});

describe('getDatasetDataExternalIndexes', () => {
  // TD 2026101200346：FAQ 数据入库时恒写入 2 条 default 索引（分别由 q、a 生成），
  // 导出 CSV 前必须丢掉它们，否则表头恒多 2 个 index 列，且回导时会变成重复的自定义索引。
  it('drops the q/a system indexes of a row without custom indexes', () => {
    expect(
      getDatasetDataExternalIndexes([
        { type: DatasetDataIndexTypeEnum.default, text: 'question' },
        { type: DatasetDataIndexTypeEnum.default, text: 'answer' }
      ])
    ).toEqual([]);
  });

  it('keeps custom indexes and drops the system ones around them', () => {
    const custom = [
      { type: DatasetDataIndexTypeEnum.custom, text: 'tag-1' },
      { type: DatasetDataIndexTypeEnum.custom, text: 'tag-2' },
      { type: DatasetDataIndexTypeEnum.custom, text: 'tag-3' }
    ];

    expect(
      getDatasetDataExternalIndexes([
        { type: DatasetDataIndexTypeEnum.default, text: 'question' },
        ...custom,
        { type: DatasetDataIndexTypeEnum.default, text: 'answer' }
      ])
    ).toEqual(custom);
  });

  it('drops image embeddings, which are regenerated from the image input', () => {
    expect(
      getDatasetDataExternalIndexes([
        { type: DatasetDataIndexTypeEnum.imageEmbedding, text: 'image description' }
      ])
    ).toEqual([]);
  });

  // type 缺失是变更前创建的历史数据，schema 默认按 custom 处理，不能连用户索引一起丢掉。
  it('keeps indexes whose type is missing', () => {
    const legacy: Array<{ text: string; type?: DatasetDataIndexTypeEnum }> = [
      { text: 'legacy-index' }
    ];

    expect(getDatasetDataExternalIndexes(legacy)).toEqual(legacy);
  });

  it('tolerates a missing indexes field', () => {
    expect(getDatasetDataExternalIndexes(undefined)).toEqual([]);
  });
});

describe('isDatasetDataEditableStatus', () => {
  it('allows undefined (legacy indexed) and known terminal editable statuses while blocking processing and unknown values', () => {
    expect(isDatasetDataEditableStatus(undefined)).toBe(true);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.indexed)).toBe(true);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.error)).toBe(true);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.rebuildIndexFailed)).toBe(true);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.rebuildSynonymFailed)).toBe(true);

    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.indexing)).toBe(false);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.rebuildIndexPending)).toBe(false);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.rebuildIndexRunning)).toBe(false);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.rebuildSynonymPending)).toBe(
      false
    );
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.rebuildSynonymRunning)).toBe(
      false
    );
    expect(isDatasetDataEditableStatus(UNKNOWN_ENUM_VALUE)).toBe(false);
    // 即使绕过读边界直接传入未归一化字符串，白名单仍按只读保护
    expect(isDatasetDataEditableStatus('futureStatus')).toBe(false);
  });
});

describe('isDatasetDataEditableIndexType & getDatasetIndexMapData', () => {
  it('treats only known editable index types as editable and labels unknown index types neutrally', () => {
    expect(isDatasetDataEditableIndexType(DatasetDataIndexTypeEnum.custom)).toBe(true);
    expect(isDatasetDataEditableIndexType(DatasetDataIndexTypeEnum.summary)).toBe(true);
    expect(isDatasetDataEditableIndexType(DatasetDataIndexTypeEnum.question)).toBe(true);
    expect(isDatasetDataEditableIndexType(DatasetDataIndexTypeEnum.image)).toBe(true);

    expect(isDatasetDataEditableIndexType(DatasetDataIndexTypeEnum.default)).toBe(false);
    expect(isDatasetDataEditableIndexType(DatasetDataIndexTypeEnum.imageEmbedding)).toBe(false);
    expect(isDatasetDataEditableIndexType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isDatasetDataEditableIndexType(undefined)).toBe(false);
    expect(isDatasetDataEditableIndexType('futureIndex')).toBe(false);

    expect(getDatasetIndexMapData(DatasetDataIndexTypeEnum.custom).label).toBe(
      'common:data_index_custom'
    );
    expect(getDatasetIndexMapData(UNKNOWN_ENUM_VALUE)).toEqual({
      label: 'common:UnKnow',
      color: 'gray'
    });
  });
});

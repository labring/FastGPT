import { describe, expect, it } from 'vitest';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexStatusMap,
  getDatasetDataIndexStatusMapData
} from '@fastgpt/global/core/dataset/data/constants';
import {
  getPublicDatasetDataIndexStatus,
  isDatasetDataEditableStatus,
  isDatasetDataIndexActive
} from '@fastgpt/global/core/dataset/data/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DatasetDataItemSchema, DatasetDataSchema } from '@fastgpt/global/core/dataset/type';
import { GetDataListItemSchema } from '@fastgpt/global/openapi/core/dataset/data/api';
import { Types } from '@fastgpt/service/common/mongo';
import zhCN from '@fastgpt/web/i18n/zh-CN/dataset.json';
import zhHant from '@fastgpt/web/i18n/zh-Hant/dataset.json';
import en from '@fastgpt/web/i18n/en/dataset.json';
import koKR from '@fastgpt/web/i18n/ko-KR/dataset.json';

const buildItem = (extra: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(),
  teamId: new Types.ObjectId(),
  tmbId: new Types.ObjectId(),
  datasetId: new Types.ObjectId(),
  collectionId: new Types.ObjectId(),
  q: 'question',
  chunkIndex: 0,
  updateTime: new Date(),
  fullTextToken: '',
  indexes: [],
  ...extra
});

describe('indexStatus schema contract', () => {
  /** DS-04：schema 必须接受 indexStatus，否则 strict 模式下写入会静默失效。 */
  it.each(Object.values(DatasetDataIndexStageEnum))(
    'accepts %s on the mongo data schema',
    (indexStatus) => {
      expect(DatasetDataSchema.parse(buildItem({ indexStatus })).indexStatus).toBe(indexStatus);
    }
  );

  it.each(Object.values(DatasetDataIndexStageEnum))(
    'projects the stored %s stage into the public list contract',
    (indexStatus) => {
      const item = buildItem({ indexStatus, createTime: new Date() });
      const projected = getPublicDatasetDataIndexStatus({ indexStatus });
      expect(GetDataListItemSchema.parse({ ...item, indexStatus: projected }).indexStatus).toBe(
        projected
      );
    }
  );

  it('projects the stored phase and error marker without a collection snapshot', () => {
    const stage = DatasetDataIndexStageEnum;
    const status = DatasetDataIndexStatusEnum;
    expect(getPublicDatasetDataIndexStatus({ indexStatus: stage.index })).toBe(status.indexing);
    expect(getPublicDatasetDataIndexStatus({ indexStatus: stage.index, indexError: true })).toBe(
      status.error
    );
    expect(getPublicDatasetDataIndexStatus({ indexStatus: stage.rebuildIndexPending })).toBe(
      status.rebuildIndexPending
    );
    expect(getPublicDatasetDataIndexStatus({ indexStatus: stage.rebuildIndexRunning })).toBe(
      status.rebuildIndexRunning
    );
    expect(
      getPublicDatasetDataIndexStatus({
        indexStatus: stage.rebuildSynonymRunning,
        indexError: true
      })
    ).toBe(status.rebuildSynonymFailed);
    expect(getPublicDatasetDataIndexStatus({})).toBeUndefined();
  });

  it('preserves explicit unknown stored and API status as unknown while keeping missing undefined', () => {
    expect(DatasetDataSchema.parse(buildItem({ indexStatus: 'pending' })).indexStatus).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(getPublicDatasetDataIndexStatus({ indexStatus: UNKNOWN_ENUM_VALUE })).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(isDatasetDataIndexActive({ indexStatus: UNKNOWN_ENUM_VALUE })).toBe(true);
    expect(isDatasetDataIndexActive({ indexStatus: UNKNOWN_ENUM_VALUE, indexError: true })).toBe(
      true
    );
    expect(
      DatasetDataItemSchema.parse({
        id: new Types.ObjectId(),
        teamId: new Types.ObjectId(),
        datasetId: new Types.ObjectId(),
        collectionId: new Types.ObjectId(),
        updateTime: new Date(),
        sourceName: 'source',
        chunkIndex: 0,
        indexes: [],
        indexStatus: 'futureStatus',
        isOwner: true,
        q: 'question'
      }).indexStatus
    ).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('keeps the field optional in the data and API item schemas', () => {
    expect(DatasetDataSchema.parse(buildItem()).indexStatus).toBeUndefined();
    expect(
      DatasetDataItemSchema.parse({
        id: new Types.ObjectId(),
        teamId: new Types.ObjectId(),
        datasetId: new Types.ObjectId(),
        collectionId: new Types.ObjectId(),
        updateTime: new Date(),
        sourceName: 'source',
        chunkIndex: 0,
        indexes: [],
        isOwner: true,
        q: 'question'
      }).indexStatus
    ).toBeUndefined();

    expect(
      GetDataListItemSchema.parse({
        _id: new Types.ObjectId(),
        datasetId: new Types.ObjectId(),
        collectionId: new Types.ObjectId(),
        createTime: new Date(),
        q: 'question',
        indexStatus: DatasetDataIndexStatusEnum.indexing
      }).indexStatus
    ).toBe(DatasetDataIndexStatusEnum.indexing);
  });
});

describe('indexStatus display contract', () => {
  /** DS-11 / DS-14：两态都有展示信息，缺失字段按 indexed 展示。 */
  it('maps every status to a display entry and falls back to indexed', () => {
    Object.values(DatasetDataIndexStatusEnum).forEach((status) => {
      const info = getDatasetDataIndexStatusMapData(status);
      expect(DatasetDataIndexStatusMap[status]).toBe(info);
      expect(info.label).toBeTruthy();
    });

    expect(getDatasetDataIndexStatusMapData(undefined)).toBe(
      DatasetDataIndexStatusMap[DatasetDataIndexStatusEnum.indexed]
    );
    expect(getDatasetDataIndexStatusMapData(UNKNOWN_ENUM_VALUE)).toEqual({
      label: 'common:UnKnow',
      colorSchema: 'gray'
    });
    expect(isDatasetDataEditableStatus(undefined)).toBe(true);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.indexed)).toBe(true);
    expect(isDatasetDataEditableStatus(DatasetDataIndexStatusEnum.indexing)).toBe(false);
    expect(isDatasetDataEditableStatus(UNKNOWN_ENUM_VALUE)).toBe(false);
  });

  /** UI-07：新增状态文案在四个语言包中完整可用。 */
  it('provides status labels in all supported locales', () => {
    const locales: [string, Record<string, string>][] = [
      ['zh-CN', zhCN],
      ['zh-Hant', zhHant],
      ['en', en],
      ['ko-KR', koKR]
    ];

    locales.forEach(([locale, resource]) => {
      Object.values(DatasetDataIndexStatusEnum).forEach((status) => {
        // 展示文案的 key 由状态映射统一维护；同一阶段的 pending/running 可以复用一个文案。
        const key = DatasetDataIndexStatusMap[status].label.split(':')[1];
        expect(resource[key], `${locale} 缺少 ${key}`).toBeTruthy();
      });
    });
  });
});

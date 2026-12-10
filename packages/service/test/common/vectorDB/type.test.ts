import { describe, expect, it } from 'vitest';
import type { DbSession } from '@fastgpt/dal/db/types';
import type {
  FullTextStore,
  FullTextSearchProps,
  FullTextSearchItem
} from '@fastgpt/service/common/vectorDB/type';
import {
  InsertVectorControllerPropsSchema,
  GetVectorDataByTimeResponseSchema
} from '@fastgpt/service/common/vectorDB/type';

describe('vectorDB type schemas', () => {
  const baseInsert = {
    teamId: 'team1',
    datasetId: 'ds1',
    collectionId: 'col1',
    vectors: [[0.1, 0.2]]
  };

  it('TC-5.1 accepts optional texts on insert', () => {
    // 被测: InsertVectorControllerPropsSchema  等级: 3-High
    // (正常场景) texts 为可选字段:缺省时解析成功;提供时字段须被保留在结果中
    // (zod z.object 默认会 strip 未知键,故断言 data.texts 存在以验证字段被 schema 声明)。
    const bare = InsertVectorControllerPropsSchema.safeParse(baseInsert);
    expect(bare.success).toBe(true);

    const res = InsertVectorControllerPropsSchema.safeParse({
      ...baseInsert,
      texts: ['hello']
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.texts).toEqual(['hello']);
    }
  });

  it('TC-5.2 accepts getVectorDataByTime rows without dataId', () => {
    // 被测: GetVectorDataByTimeResponseSchema  等级: 3-High
    // (正常场景) 行对象仅含 id/teamId/datasetId,不含冗余 dataId 字段
    const res = GetVectorDataByTimeResponseSchema.safeParse([
      { id: '1', teamId: 't', datasetId: 'd' }
    ]);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data[0].id).toBe('1');
      expect(res.data[0].teamId).toBe('t');
    }
  });

  it('TC-5.3 FullTextStore type exposes search and compatibility write/delete hooks with DbSession', () => {
    // 被测: FullTextStore / FullTextSearchProps / FullTextSearchItem  等级: 3-High
    // (契约场景) FullTextStore 暴露 search 及兼容期 Mongo 全文写删接口（显式透传 DbSession）。
    const store: FullTextStore = {
      search: async () => [],
      write: async (_props, _tx?: DbSession) => {},
      deleteByDataId: async (_dataId, _tx?: DbSession) => {},
      deleteByDatasetIds: async (_props, _tx?: DbSession) => {},
      deleteByCollectionIds: async (_props, _tx?: DbSession) => {}
    };
    const keys = Object.keys(store);
    expect(keys).toEqual([
      'search',
      'write',
      'deleteByDataId',
      'deleteByDatasetIds',
      'deleteByCollectionIds'
    ]);
    const searchProps: FullTextSearchProps = {
      teamId: 't',
      datasetIds: ['d'],
      query: 'q',
      limit: 10,
      forbidCollectionIdList: []
    };
    expect(searchProps.teamId).toBe('t');
    const item: FullTextSearchItem = { dataId: 'd', collectionId: 'c', score: 1 };
    expect(item.dataId).toBe('d');
  });
});

import { describe, expect, it } from 'vitest';
import type {
  FullTextSearchProps,
  FullTextSearchItem
} from '@fastgpt/service/common/vectorDB/type';
import {
  assertNumericVectorIds,
  DeleteVectorControllerPropsSchema,
  InsertVectorControllerPropsSchema
} from '@fastgpt/service/common/vectorDB/type';

describe('vectorDB type schemas', () => {
  const baseInsert = {
    teamId: 'team1',
    datasetId: 'ds1',
    collectionId: 'col1',
    vectors: [[0.1, 0.2]]
  };

  it('cannot widen an invalid scoped delete or coerce ambiguous numeric IDs', () => {
    const scope = { teamId: 't', datasetId: 'd', collectionId: 'c' };
    expect(DeleteVectorControllerPropsSchema.safeParse({ ...scope, idList: [] }).success).toBe(
      false
    );
    expect(
      DeleteVectorControllerPropsSchema.safeParse({ teamId: 't', datasetId: 'd', idList: ['12'] })
        .success
    ).toBe(false);
    for (const id of ['0', '012', '1.0', '12x', '9223372036854775808']) {
      expect(() => assertNumericVectorIds([id])).toThrow('Invalid numeric');
    }
    expect(() => assertNumericVectorIds(['1', '9223372036854775807'])).not.toThrow();
  });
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

  it('TC-5.3 FullTextSearchProps and FullTextSearchItem types expose search contract', () => {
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

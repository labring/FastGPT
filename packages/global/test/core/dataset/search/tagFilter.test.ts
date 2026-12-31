import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionTagTypeEnum,
  DatasetTagFilterFieldEnum,
  DatasetTagFilterLogicEnum,
  DatasetTagFilterValueModeEnum,
  DatasetTagFilterVersionEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetTagFilterConditionSchema,
  DatasetTagFilterValueSchema,
  DatasetTagFilterVersionSchema,
  createEmptyTagFilterValue,
  formatCollectionFilterMatchParam,
  getNextDatasetTagFilterValue,
  getTagFilterOpsByCondition,
  intersectWorkflowTagOptions,
  isDatasetTagFilterOpen,
  isWorkflowTagFilterTagType,
  normalizeLegacyDatasetTagFilterValue,
  parseDatasetTagFilterState,
  parseDatasetTagFilterValue,
  pruneTagFilterConditions,
  resolveDatasetTagFilterVersion,
  serializeDatasetTagFilterValue
} from '@fastgpt/global/core/dataset/search/tagFilter';
// 自动过滤判定函数的定义文件是 normalizer，按定义文件引入而不是聚合入口。
import {
  isActiveAutoDatasetTagFilterValue,
  isAutoDatasetTagFilterValue
} from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';

describe('dataset tag filter version', () => {
  it('uses structured only when explicitly marked and does not infer from the filter value', () => {
    expect(
      resolveDatasetTagFilterVersion({
        version: DatasetTagFilterVersionEnum.structured,
        filterValue: 'legacy config'
      })
    ).toBe(DatasetTagFilterVersionEnum.structured);
    expect(
      resolveDatasetTagFilterVersion({ version: undefined, filterValue: 'legacy config' })
    ).toBe(DatasetTagFilterVersionEnum.legacy);
    expect(resolveDatasetTagFilterVersion({ version: undefined, filterValue: undefined })).toBe(
      DatasetTagFilterVersionEnum.structured
    );
    expect(resolveDatasetTagFilterVersion({ version: 'invalid', filterValue: undefined })).toBe(
      DatasetTagFilterVersionEnum.legacy
    );
    expect(normalizeLegacyDatasetTagFilterValue('{"tags":{}}')).toBe('{"tags":{}}');
    expect(normalizeLegacyDatasetTagFilterValue(createEmptyTagFilterValue())).toBe('');
  });

  it('falls back unknown version/condition enums while keeping logic and tagType guard strict', () => {
    expect(DatasetTagFilterVersionSchema.parse(DatasetTagFilterVersionEnum.structured)).toBe(
      DatasetTagFilterVersionEnum.structured
    );
    expect(DatasetTagFilterVersionSchema.parse('future-version')).toBe(
      DatasetTagFilterVersionEnum.legacy
    );
    expect(DatasetTagFilterVersionSchema.parse(undefined)).toBe(DatasetTagFilterVersionEnum.legacy);

    expect(
      DatasetTagFilterConditionSchema.parse({
        field: 'futureField',
        tag: 'status',
        tagType: 'boolean',
        op: '$eq',
        valueMode: 'futureMode',
        value: 'open'
      })
    ).toEqual({
      field: undefined,
      tag: 'status',
      tagType: undefined,
      op: '$eq',
      valueMode: undefined,
      value: 'open'
    });

    expect(isWorkflowTagFilterTagType(DatasetCollectionTagTypeEnum.string)).toBe(true);
    expect(isWorkflowTagFilterTagType(DatasetCollectionTagTypeEnum.array)).toBe(true);
    expect(isWorkflowTagFilterTagType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isWorkflowTagFilterTagType(undefined)).toBe(false);

    const invalidLogic = DatasetTagFilterValueSchema.safeParse({
      logic: 'invalid',
      conditions: []
    });
    expect(invalidLogic.success).toBe(false);
    if (!invalidLogic.success) {
      expect(invalidLogic.error.issues[0]?.path).toEqual(['logic']);
    }
    expect(parseDatasetTagFilterValue({ logic: 'invalid', conditions: [] })).toBeUndefined();

    // raw 含未知枚举值与扩展字段时，parseDatasetTagFilterState 同时产出归一化 parsed 与完整 raw：
    // 1. parsed 将未知枚举归一化为 undefined 且剥离扩展字段，UI 操作符查询必返回数组（不会在 list.map 崩溃）；
    // 2. raw 完整保留未知枚举与扩展字段供裁剪/局部回写；
    // 3. formatCollectionFilterMatchParam 直接传入 raw 与传入 parsed 结果完全一致。
    const rawWithUnknownEnums = {
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: true,
      conditions: [
        {
          field: 'futureField',
          tag: 'status',
          tagType: 'boolean',
          op: '$eq',
          valueMode: 'futureMode',
          value: 'open',
          futureExt: 1
        }
      ]
    };
    const parsedState = parseDatasetTagFilterState(rawWithUnknownEnums);
    expect(parsedState).toBeDefined();
    expect(parsedState!.raw).toEqual(rawWithUnknownEnums);
    const parsedWithUnknownEnums = parseDatasetTagFilterValue(rawWithUnknownEnums);
    expect(parsedWithUnknownEnums).toEqual({
      logic: DatasetTagFilterLogicEnum.AND,
      conditions: [
        {
          field: undefined,
          tag: 'status',
          tagType: undefined,
          op: '$eq',
          valueMode: undefined,
          value: 'open'
        }
      ]
    });
    expect(parsedState!.parsed).toEqual(parsedWithUnknownEnums);
    expect(Array.isArray(getTagFilterOpsByCondition(parsedWithUnknownEnums!.conditions[0]))).toBe(
      true
    );
    expect(getTagFilterOpsByCondition(parsedWithUnknownEnums!.conditions[0])).toEqual([]);
    expect(formatCollectionFilterMatchParam({ value: rawWithUnknownEnums })).toBe(
      formatCollectionFilterMatchParam({ value: parsedWithUnknownEnums })
    );
  });
});

describe('dataset tag filter options', () => {
  it('keeps supported tags shared by every dataset regardless of migration metadata', () => {
    expect(
      intersectWorkflowTagOptions([
        [
          {
            tag: 'default_tag',
            tagType: DatasetCollectionTagTypeEnum.array,
            options: ['legacy'],
            fromMigration: true
          },
          { tag: 'status', tagType: DatasetCollectionTagTypeEnum.array, options: ['open'] },
          { tag: 'title', tagType: DatasetCollectionTagTypeEnum.string, options: [] }
        ],
        [
          {
            tag: 'default_tag',
            tagType: DatasetCollectionTagTypeEnum.array,
            options: ['archived'],
            fromMigration: true
          },
          {
            tag: 'status',
            tagType: DatasetCollectionTagTypeEnum.array,
            options: ['closed', 'open']
          },
          { tag: 'only-second', tagType: DatasetCollectionTagTypeEnum.number, options: [] }
        ]
      ])
    ).toEqual([
      {
        tag: 'default_tag',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: ['legacy', 'archived']
      },
      { tag: 'status', tagType: DatasetCollectionTagTypeEnum.array, options: ['open', 'closed'] }
    ]);
  });

  it('limits file attributes to operations supported by the search payload', () => {
    expect(
      getTagFilterOpsByCondition({ field: DatasetTagFilterFieldEnum.createTime }).map(
        (item) => item.value
      )
    ).toEqual(['$gte', '$lte']);
    expect(
      getTagFilterOpsByCondition({ field: DatasetTagFilterFieldEnum.collectionId }).map(
        (item) => item.value
      )
    ).toEqual(['$in']);
    expect(
      getTagFilterOpsByCondition({ tagType: DatasetCollectionTagTypeEnum.array }).map(
        (item) => item.value
      )
    ).toEqual([
      '$is',
      '$isNot',
      '$contains',
      '$notContains',
      '$in',
      '$notIn',
      '$empty',
      '$notEmpty'
    ]);
  });
});

describe('serializeDatasetTagFilterValue', () => {
  it('serializes tag logic and top-level file constraints while dropping incomplete rows', () => {
    const result = serializeDatasetTagFilterValue({
      logic: DatasetTagFilterLogicEnum.OR,
      conditions: [
        {
          tag: 'status',
          tagType: DatasetCollectionTagTypeEnum.array,
          op: '$in',
          value: ['open']
        },
        {
          tag: 'category',
          tagType: DatasetCollectionTagTypeEnum.array,
          op: '$contains',
          value: ['AI', 'dev']
        },
        {
          field: DatasetTagFilterFieldEnum.createTime,
          op: '$gte',
          value: '2026-03-01T08:00:00'
        },
        {
          field: DatasetTagFilterFieldEnum.collectionId,
          op: '$in',
          value: 'id-1, id-2, id-1'
        },
        { tag: 'incomplete' },
        {
          tag: 'emptyArray',
          tagType: DatasetCollectionTagTypeEnum.array,
          op: '$contains',
          value: []
        }
      ]
    });

    expect(JSON.parse(result ?? '')).toEqual({
      tags: {
        $or: [{ status: { $in: ['open'] } }, { category: { $contains: ['AI', 'dev'] } }]
      },
      createTime: { $gte: expect.any(String) },
      collectionIds: ['id-1', 'id-2']
    });
    expect(serializeDatasetTagFilterValue(createEmptyTagFilterValue())).toBeUndefined();
  });
});

describe('formatCollectionFilterMatchParam', () => {
  it.each([
    { tags: { $and: [{ department: { $in: ['finance'] } }] } },
    '{"tags":{"$and":[{"department":{"$in":["finance"]}}]}}',
    undefined
  ])('resolves the whole filter before normalizing JSON or object payloads: %j', (payload) => {
    expect(
      formatCollectionFilterMatchParam({
        value: ['upstream', 'filterJson'],
        resolveReference: () => payload
      })
    ).toBe(payload ? '{"tags":{"$and":[{"department":{"$in":["finance"]}}]}}' : undefined);
  });

  it('resolves structured row references and normalizes legacy strings to $fromMigration conditions', () => {
    expect(
      formatCollectionFilterMatchParam({
        value: {
          logic: DatasetTagFilterLogicEnum.AND,
          conditions: [
            {
              tag: 'price',
              tagType: DatasetCollectionTagTypeEnum.number,
              op: '$gte',
              valueMode: DatasetTagFilterValueModeEnum.reference,
              value: ['node', 'price']
            }
          ]
        },
        resolveReference: () => 10
      })
    ).toBe(JSON.stringify({ tags: { $and: [{ price: { $gte: 10 } }] } }));

    // 引用未解析时生成 null 条件以在匹配时拒绝，防止静默丢弃扩大检索范围
    expect(
      formatCollectionFilterMatchParam({
        value: {
          logic: DatasetTagFilterLogicEnum.AND,
          conditions: [
            {
              tag: 'price',
              tagType: DatasetCollectionTagTypeEnum.number,
              op: '$gte',
              valueMode: DatasetTagFilterValueModeEnum.reference,
              value: ['node', 'unresolved']
            }
          ]
        },
        resolveReference: () => undefined
      })
    ).toBe(JSON.stringify({ tags: { $and: [{ price: { $gte: null } }] } }));

    const legacy = '{"tags":{"$and":["legacy"]}}';
    expect(formatCollectionFilterMatchParam({ value: legacy })).toBe(
      JSON.stringify({ tags: { $and: [{ $fromMigration: { $contains: 'legacy' } }] } })
    );
    expect(formatCollectionFilterMatchParam({ value: undefined })).toBeUndefined();
  });

  it('resolves embedded $ref inside search payloads', () => {
    const resolveReference = (ref: unknown) =>
      Array.isArray(ref) && ref[1] === 'price' ? 42 : undefined;

    // JSON 字符串中的 tags $ref 解析，同时保留非 tags 引用
    const payload = JSON.stringify({
      tags: { $and: [{ price: { $gte: ['$ref', 'node', 'price'] } }] },
      collectionIds: [['$ref', 'node', 'price']]
    });
    expect(
      formatCollectionFilterMatchParam({
        value: payload,
        resolveReference: resolveReference as any
      })
    ).toBe(
      JSON.stringify({
        tags: { $and: [{ price: { $gte: 42 } }] },
        collectionIds: [['$ref', 'node', 'price']]
      })
    );

    // 对象形式中的 tags $ref 解析
    expect(
      formatCollectionFilterMatchParam({
        value: { tags: { $or: [{ price: { $lt: ['$ref', 'node', 'price'] } }] } },
        resolveReference: resolveReference as any
      })
    ).toBe(JSON.stringify({ tags: { $or: [{ price: { $lt: 42 } }] } }));

    // 未能解出引用时原样保留原始文本
    const unresolved = '{"tags":{"$and":[{"price":{"$gte":["$ref","node","missing"]}}]}}';
    expect(
      formatCollectionFilterMatchParam({
        value: unresolved,
        resolveReference: () => undefined
      })
    ).toBe(unresolved);
  });
});

describe('pruneTagFilterConditions', () => {
  it('removes unavailable tags but keeps attributes and a usable empty row', () => {
    const result = pruneTagFilterConditions(
      {
        logic: DatasetTagFilterLogicEnum.AND,
        conditions: [
          { tag: 'gone', tagType: DatasetCollectionTagTypeEnum.number, op: '$eq', value: 1 },
          { field: DatasetTagFilterFieldEnum.createTime, op: '$gte', value: 1 }
        ]
      },
      []
    );

    expect(result.conditions).toEqual([
      { field: DatasetTagFilterFieldEnum.createTime, op: '$gte', value: 1 }
    ]);
    expect(parseDatasetTagFilterValue(result)).toEqual(result);
  });

  it('keeps interface-only string rows the page cannot render', () => {
    const stringCondition = {
      tag: 'title',
      tagType: DatasetCollectionTagTypeEnum.string,
      op: '$eq',
      value: 'guide'
    };

    const result = pruneTagFilterConditions(
      {
        logic: DatasetTagFilterLogicEnum.AND,
        conditions: [
          stringCondition,
          { tag: 'gone', tagType: DatasetCollectionTagTypeEnum.number, op: '$eq', value: 1 }
        ]
      },
      []
    );

    expect(result.conditions).toEqual([stringCondition]);
  });

  it('keeps the automatic filter marker unchanged when no dataset is selected', () => {
    const autoValue = {
      logic: DatasetTagFilterLogicEnum.AND,
      mode: 'auto' as const,
      conditions: []
    };

    // 空知识库时不得注入空手动行，否则会破坏「自动过滤 conditions 恒为空」的契约。
    expect(pruneTagFilterConditions(autoValue, [])).toBe(autoValue);

    const closedAutoValue = { ...autoValue, open: false };
    expect(pruneTagFilterConditions(closedAutoValue, [])).toBe(closedAutoValue);
  });

  it('preserves unknown tagType, unknown field, and extension fields without widening filter scope', () => {
    const rawWithMixed = {
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: true,
      conditions: [
        {
          tag: 'price',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$eq',
          valueMode: 'futureMode',
          value: 10,
          futureExt: 1
        },
        {
          tag: 'status',
          tagType: 'boolean',
          op: '$eq',
          value: 1,
          futureStatusExt: 'keep'
        }
      ]
    };
    const options = intersectWorkflowTagOptions([
      [
        { tag: 'price', tagType: DatasetCollectionTagTypeEnum.number, options: [] },
        { tag: 'status', tagType: UNKNOWN_ENUM_VALUE, options: [] }
      ]
    ]);
    const mixedState = parseDatasetTagFilterState(rawWithMixed);
    expect(mixedState).toBeDefined();

    // 静态库仍存在 price:number，status 为高版本未知 tagType：无行被裁剪，原引用与扩展字段均完整保留
    const kept = pruneTagFilterConditions(mixedState!.raw, options);
    expect(kept).toBe(mixedState!.raw);
    expect(kept).toEqual(rawWithMixed);

    // 仅含一条未知 tagType 条件且 options=[] 时，保留该行，后续检索序列化仍输出该条件而非退化为 undefined
    const unknownOnlyRaw = {
      logic: DatasetTagFilterLogicEnum.AND,
      conditions: [{ tag: 'status', tagType: 'boolean', op: '$eq', value: 1 }]
    };
    const unknownOnlyState = parseDatasetTagFilterState(unknownOnlyRaw);
    expect(unknownOnlyState).toBeDefined();
    const prunedUnknownOnly = pruneTagFilterConditions(unknownOnlyState!.raw, []);
    expect(prunedUnknownOnly).toBe(unknownOnlyState!.raw);
    expect(formatCollectionFilterMatchParam({ value: prunedUnknownOnly })).toBe(
      JSON.stringify({ tags: { $and: [{ status: { $eq: 1 } }] } })
    );

    // 混合已失效已知标签 + 未知 tagType + 未知 field：仅裁剪已失效的 gone:number
    const mixedObsoleteRaw = {
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: 'preserve',
      conditions: [
        { tag: 'gone', tagType: DatasetCollectionTagTypeEnum.number, op: '$eq', value: 1 },
        { tag: 'status', tagType: 'boolean', op: '$eq', value: 1, futureStatusExt: 'keep' },
        {
          field: 'futureField',
          tag: 'customFuture',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$eq',
          value: 2
        }
      ]
    };
    const mixedObsoleteState = parseDatasetTagFilterState(mixedObsoleteRaw);
    expect(mixedObsoleteState).toBeDefined();
    expect(pruneTagFilterConditions(mixedObsoleteState!.raw, [])).toEqual({
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: 'preserve',
      conditions: [
        { tag: 'status', tagType: 'boolean', op: '$eq', value: 1, futureStatusExt: 'keep' },
        {
          field: 'futureField',
          tag: 'customFuture',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$eq',
          value: 2
        }
      ]
    });
  });
});

describe('isDatasetTagFilterOpen & getNextDatasetTagFilterValue', () => {
  it('handles open state correctly in serialization and helpers', () => {
    const activeFilter = {
      logic: DatasetTagFilterLogicEnum.AND,
      conditions: [{ tag: 'status', op: '$empty' }]
    };
    expect(serializeDatasetTagFilterValue(activeFilter)).toBeDefined();
    expect(isDatasetTagFilterOpen(activeFilter)).toBe(true);

    const closedFilter = {
      ...activeFilter,
      open: false
    };
    expect(serializeDatasetTagFilterValue(closedFilter)).toBeUndefined();
    expect(formatCollectionFilterMatchParam({ value: closedFilter })).toBeUndefined();
    expect(isDatasetTagFilterOpen(closedFilter)).toBe(false);

    const explicitOpenFilter = {
      ...activeFilter,
      open: true
    };
    expect(isDatasetTagFilterOpen(explicitOpenFilter)).toBe(true);

    // Empty filter with open: true is open in UI
    const emptyOpenFilter = {
      ...createEmptyTagFilterValue(),
      open: true
    };
    expect(isDatasetTagFilterOpen(emptyOpenFilter)).toBe(true);

    // Variable reference mode array values (empty or selected tuple) are open in UI
    expect(isDatasetTagFilterOpen([])).toBe(true);
    expect(isDatasetTagFilterOpen(['node-1', 'output'])).toBe(true);

    // Empty filter without open is closed by default
    expect(isDatasetTagFilterOpen(createEmptyTagFilterValue())).toBe(false);
    expect(isDatasetTagFilterOpen(undefined)).toBe(false);

    // 自动过滤仅保存模式标记，默认开启；显式关闭仍视为关闭
    const autoFilter = {
      logic: DatasetTagFilterLogicEnum.AND,
      mode: 'auto' as const,
      conditions: []
    };
    expect(isAutoDatasetTagFilterValue(autoFilter)).toBe(true);
    expect(isAutoDatasetTagFilterValue({ ...autoFilter, mode: undefined })).toBe(false);
    // Plugin manifest inputs serialize auto markers to JSON strings; keep them recognizable
    // so workflow runtime params pass the original string through unchanged.
    const serializedAutoWithModel = JSON.stringify({
      ...autoFilter,
      collectionFilterModelId: 'model-123'
    });
    expect(isAutoDatasetTagFilterValue(serializedAutoWithModel)).toBe(true);
    expect(isAutoDatasetTagFilterValue('{"logic":"AND","conditions":[]}')).toBe(false);
    expect(isAutoDatasetTagFilterValue('not-json')).toBe(false);
    expect(formatCollectionFilterMatchParam({ value: serializedAutoWithModel })).toBe(
      serializedAutoWithModel
    );
    expect(formatCollectionFilterMatchParam({ value: autoFilter })).toBe(
      JSON.stringify(autoFilter)
    );
    expect(isDatasetTagFilterOpen(autoFilter)).toBe(true);
    expect(isDatasetTagFilterOpen({ ...autoFilter, open: false })).toBe(false);
    expect(isDatasetTagFilterOpen(serializedAutoWithModel)).toBe(true);
    expect(isDatasetTagFilterOpen(JSON.stringify({ ...autoFilter, open: false }))).toBe(false);
    // 关闭态 auto 标记（open:false）不应触发抽取/计费，也不应传给检索层。
    expect(isActiveAutoDatasetTagFilterValue(autoFilter)).toBe(true);
    expect(isActiveAutoDatasetTagFilterValue(serializedAutoWithModel)).toBe(true);
    expect(isActiveAutoDatasetTagFilterValue({ ...autoFilter, open: false })).toBe(false);
    expect(isActiveAutoDatasetTagFilterValue(JSON.stringify({ ...autoFilter, open: false }))).toBe(
      false
    );
    expect(formatCollectionFilterMatchParam({ value: { ...autoFilter, open: false } })).toBe(
      undefined
    );
    expect(
      formatCollectionFilterMatchParam({
        value: JSON.stringify({ ...autoFilter, open: false })
      })
    ).toBeUndefined();

    expect(
      getNextDatasetTagFilterValue({
        value: activeFilter,
        isReference: false,
        open: true
      })
    ).toEqual({
      ...activeFilter,
      open: true
    });
    expect(
      getNextDatasetTagFilterValue({
        value: activeFilter,
        isReference: true,
        open: true
      })
    ).toEqual([]);
    expect(
      getNextDatasetTagFilterValue({
        value: ['node-1', 'output'],
        isReference: true,
        open: false
      })
    ).toBeUndefined();

    // 切换 open 开关时原样保留高版本未知枚举与扩展字段
    const rawWithExtensions = {
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: true,
      conditions: [
        {
          tag: 'price',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$eq',
          valueMode: 'futureMode',
          value: 10,
          futureExt: 1
        },
        {
          tag: 'status',
          tagType: 'boolean',
          op: '$eq',
          value: 1
        }
      ]
    };
    expect(
      getNextDatasetTagFilterValue({
        value: rawWithExtensions,
        isReference: false,
        open: false
      })
    ).toEqual({
      ...rawWithExtensions,
      open: false
    });
  });
});

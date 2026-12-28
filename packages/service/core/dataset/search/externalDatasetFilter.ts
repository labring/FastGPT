import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';

type CanonicalExternalTagCondition =
  | { tag: string; op: string }
  | { tag: string; op: string; value: string | number | string[] };

const NO_VALUE_OPS = new Set(['$empty', '$notEmpty']);
const ALLOWED_TOP_KEYS = new Set(['collectionIds', 'tags', 'createTime']);
const UNSUPPORTED_LOCAL_TAG = '$fromMigration';

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item): item is string => typeof item === 'string');

const VALUE_OP_RULES: Readonly<
  Record<
    string,
    {
      validate: (value: unknown) => value is string | number | string[];
      expect: string;
    }
  >
> = (() => {
  const scalar = {
    validate: (v: unknown): v is string | number =>
      typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)),
    expect: 'a scalar value'
  };
  const contains = {
    validate: (v: unknown): v is string | string[] =>
      (typeof v === 'string' && v.length > 0) || (isStringArray(v) && v.length > 0),
    expect: 'a non-empty string or string array'
  };
  const nonEmptyString = {
    validate: (v: unknown): v is string => typeof v === 'string' && v.length > 0,
    expect: 'a non-empty string'
  };
  const stringList = {
    validate: isStringArray,
    expect: 'a string array'
  };

  return {
    $eq: scalar,
    $ne: scalar,
    $gt: scalar,
    $lt: scalar,
    $gte: scalar,
    $lte: scalar,
    $contains: contains,
    $notContains: contains,
    $startsWith: nonEmptyString,
    $endsWith: nonEmptyString,
    $regex: nonEmptyString,
    $is: stringList,
    $isNot: stringList,
    $in: stringList,
    $notIn: stringList
  };
})();

const throwUnsupportedFilter = (reason: string): never => {
  throw new UserConfigError(reason, i18nT('dataset:external_dataset_filter_unsupported'));
};

const canonicalizeTagCondition = ({
  tag,
  op,
  value,
  hasValue
}: {
  tag: unknown;
  op: unknown;
  value?: unknown;
  hasValue: boolean;
}): CanonicalExternalTagCondition => {
  if (typeof tag !== 'string' || !tag.trim() || tag === UNSUPPORTED_LOCAL_TAG) {
    return throwUnsupportedFilter(`Unsupported external dataset tag filter field "${String(tag)}"`);
  }
  if (typeof op !== 'string') {
    return throwUnsupportedFilter('Unsupported external dataset tag filter operator');
  }

  const normalizedTag = tag.trim();
  if (NO_VALUE_OPS.has(op)) {
    return { tag: normalizedTag, op };
  }

  const rule = Object.hasOwn(VALUE_OP_RULES, op) ? VALUE_OP_RULES[op] : undefined;
  if (!rule) {
    return throwUnsupportedFilter(`Unsupported external dataset tag filter operator "${op}"`);
  }
  if (!hasValue) {
    return throwUnsupportedFilter(`External dataset tag filter operator "${op}" requires a value`);
  }
  if (!rule.validate(value)) {
    return throwUnsupportedFilter(
      `External dataset tag filter operator "${op}" requires ${rule.expect}`
    );
  }
  return { tag: normalizedTag, op, value };
};

const normalizeTagConditionList = (
  list: unknown,
  dialect: 'canonical' | 'mongo'
): CanonicalExternalTagCondition[] | undefined => {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list)) {
    return throwUnsupportedFilter('External dataset tag filter group must be an array');
  }
  if (list.length === 0) return undefined;

  return list.map((item) => {
    if (!isPlainRecord(item)) {
      return throwUnsupportedFilter(
        'External dataset tag filter condition must be a structured object'
      );
    }

    if (dialect === 'canonical') {
      if (Object.keys(item).some((key) => key !== 'tag' && key !== 'op' && key !== 'value')) {
        return throwUnsupportedFilter(
          'External dataset tag filter condition contains unsupported properties'
        );
      }
      return canonicalizeTagCondition({
        tag: item.tag,
        op: item.op,
        value: item.value,
        hasValue: 'value' in item && item.value !== undefined
      });
    }

    // 工作流/Agent 经 formatCollectionFilterMatchParam 产出的单键 Mongo AST：{ [tag]: { [op]: value } }
    const tagEntries = Object.entries(item);
    if (tagEntries.length !== 1) {
      return throwUnsupportedFilter(
        'External dataset filter does not support multi-field local tag expressions'
      );
    }
    const [tagName, opExpr] = tagEntries[0];
    if (!isPlainRecord(opExpr)) {
      return throwUnsupportedFilter(
        `External dataset filter does not support local tag expression on "${tagName}"`
      );
    }
    const opEntries = Object.entries(opExpr);
    if (opEntries.length !== 1) {
      return throwUnsupportedFilter(
        `External dataset filter does not support compound operators on "${tagName}"`
      );
    }
    const [op, value] = opEntries[0];
    return canonicalizeTagCondition({ tag: tagName, op, value, hasValue: value !== undefined });
  });
};

const normalizeCreateTime = (raw: unknown): { gte?: string; lte?: string } | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    return throwUnsupportedFilter('External dataset createTime filter must be an object');
  }

  let gte: string | undefined;
  let lte: string | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null || value === '') continue;
    if (key === 'gte' || key === '$gte') {
      if (typeof value !== 'string') {
        return throwUnsupportedFilter('External dataset createTime.gte must be a string');
      }
      gte = value;
      continue;
    }
    if (key === 'lte' || key === '$lte') {
      if (typeof value !== 'string') {
        return throwUnsupportedFilter('External dataset createTime.lte must be a string');
      }
      lte = value;
      continue;
    }
    return throwUnsupportedFilter(`External dataset createTime filter does not support "${key}"`);
  }

  if (gte === undefined && lte === undefined) return undefined;
  return {
    ...(gte !== undefined ? { gte } : {}),
    ...(lte !== undefined ? { lte } : {})
  };
};

const normalizeTags = (
  raw: unknown
): { and?: CanonicalExternalTagCondition[]; or?: CanonicalExternalTagCondition[] } | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    return throwUnsupportedFilter('External dataset tags filter must be an object');
  }

  let andConditions: CanonicalExternalTagCondition[] | undefined;
  let orConditions: CanonicalExternalTagCondition[] | undefined;

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    if (key === 'and' || key === '$and') {
      const normalized = normalizeTagConditionList(value, key === 'and' ? 'canonical' : 'mongo');
      if (normalized) andConditions = [...(andConditions ?? []), ...normalized];
      continue;
    }
    if (key === 'or' || key === '$or') {
      const normalized = normalizeTagConditionList(value, key === 'or' ? 'canonical' : 'mongo');
      if (normalized) orConditions = [...(orConditions ?? []), ...normalized];
      continue;
    }
    return throwUnsupportedFilter(
      `External dataset tags filter does not support logic operator "${key}"`
    );
  }

  if (!andConditions && !orConditions) return undefined;
  return {
    ...(andConditions ? { and: andConditions } : {}),
    ...(orConditions ? { or: orConditions } : {})
  };
};

/**
 * 解析并规范化开放 API / Invoke 显式传入的外部知识库过滤条件（`DatasetSearchFilter` 去除 `collectionIds`）：
 * - 仅接受显式传入的 `filter` 参数；应用/工作流的本地 `collectionFilterMatch` 仅作用于原生库，不进入外部插件预检；
 * - 显式携带本地 Mongo `collectionIds`、`$fromMigration` 或无等价映射的字段/操作符时，在模型和插件调用前抛出 `UserConfigError`。
 */
export const parseExternalDatasetSearchFilter = (
  filter?: Record<string, unknown>
): Record<string, unknown> | undefined => {
  if (!filter || Object.keys(filter).length === 0) return undefined;

  if (Array.isArray(filter.collectionIds) && filter.collectionIds.length > 0) {
    return throwUnsupportedFilter(
      'Local collectionIds filter cannot be applied to external datasets'
    );
  }

  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue;
    if (!ALLOWED_TOP_KEYS.has(key)) {
      return throwUnsupportedFilter(
        `External dataset filter does not support local field "${key}"`
      );
    }
  }

  const createTime = normalizeCreateTime(filter.createTime);
  const tags = normalizeTags(filter.tags);
  if (!createTime && !tags) return undefined;

  return {
    ...(createTime ? { createTime } : {}),
    ...(tags ? { tags } : {})
  };
};

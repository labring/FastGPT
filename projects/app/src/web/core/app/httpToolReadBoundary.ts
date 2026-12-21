import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { HttpToolStaticBodyContentTypeReadSchema } from '@fastgpt/global/core/app/tool/httpTool/type';
import type { NodeToolConfigReadType } from '@fastgpt/global/core/workflow/type/node';

type HttpToolSetReadConfig = NonNullable<NodeToolConfigReadType['httpToolSet']>;
type InlineHttpToolSetReadConfig = Exclude<HttpToolSetReadConfig, { toolId: string }>;
type InlineHttpToolItem = InlineHttpToolSetReadConfig['toolList'][number];

const normalizeHttpToolItemReadBoundary = (item: InlineHttpToolItem): InlineHttpToolItem => {
  if (!isPlainRecord(item) || !('staticBody' in item) || !isPlainRecord(item.staticBody)) {
    return item;
  }
  if (!Object.hasOwn(item.staticBody, 'type') || item.staticBody.type === undefined) {
    return item;
  }
  const normalizedType = HttpToolStaticBodyContentTypeReadSchema.parse(item.staticBody.type);
  if (normalizedType === item.staticBody.type) {
    return item;
  }
  return {
    ...item,
    staticBody: {
      ...item.staticBody,
      type: normalizedType
    }
  };
};

const normalizeHttpToolSetReadBoundary = (
  httpToolSet: HttpToolSetReadConfig
): HttpToolSetReadConfig => {
  if (
    !isPlainRecord(httpToolSet) ||
    'toolId' in httpToolSet ||
    !Array.isArray(httpToolSet.toolList)
  ) {
    return httpToolSet;
  }

  let changed = false;
  const normalizedToolList: InlineHttpToolItem[] = [];
  for (const item of httpToolSet.toolList) {
    const normalizedItem = normalizeHttpToolItemReadBoundary(item);
    if (normalizedItem !== item) {
      changed = true;
    }
    normalizedToolList.push(normalizedItem);
  }

  if (!changed) {
    return httpToolSet;
  }

  return {
    ...httpToolSet,
    toolList: normalizedToolList
  };
};

const normalizeHttpToolNodeReadBoundary = <TNode extends { toolConfig?: NodeToolConfigReadType }>(
  node: TNode
): TNode => {
  if (!isPlainRecord(node) || !isPlainRecord(node.toolConfig) || !node.toolConfig.httpToolSet) {
    return node;
  }
  const normalizedHttpToolSet = normalizeHttpToolSetReadBoundary(node.toolConfig.httpToolSet);
  if (normalizedHttpToolSet === node.toolConfig.httpToolSet) {
    return node;
  }
  return {
    ...node,
    toolConfig: {
      ...node.toolConfig,
      httpToolSet: normalizedHttpToolSet
    }
  };
};

/**
 * 校验应用详情、版本或工作流快照的外层对象与必需 `nodes` 数组，并单次遍历归一化内联 HTTP 工具项的 `staticBody.type`。
 * 非对象响应或非数组 `nodes` 直接抛 `TypeError`；合法空数组、外部 `toolId` 引用、摘要项与扩展字段原样保留。
 */
export const normalizeAppNodesResponse = <
  TRes extends { nodes: { toolConfig?: NodeToolConfigReadType }[] }
>(
  response: TRes,
  label: string
): TRes => {
  const validRes = assertResponseObject(response, label);
  return {
    ...validRes,
    nodes: normalizeArrayResponse(validRes.nodes, normalizeHttpToolNodeReadBoundary)
  };
};

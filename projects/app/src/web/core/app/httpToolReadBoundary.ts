import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  HttpToolStaticBodyContentTypeReadSchema,
  type HttpToolConfigReadType
} from '@fastgpt/global/core/app/tool/httpTool/type';
import type { NodeToolConfigReadType } from '@fastgpt/global/core/workflow/type/node';

type HttpToolSetReadConfig = NonNullable<NodeToolConfigReadType['httpToolSet']>;
type InlineHttpToolSetReadConfig = Exclude<HttpToolSetReadConfig, { toolId: string }>;
type InlineHttpToolItem = InlineHttpToolSetReadConfig['toolList'][number];

const hasStaticBodyType = (
  toolList: readonly InlineHttpToolItem[]
): toolList is HttpToolConfigReadType[] =>
  toolList.some(
    (item) =>
      isPlainRecord(item) &&
      'staticBody' in item &&
      isPlainRecord(item.staticBody) &&
      Object.hasOwn(item.staticBody, 'type') &&
      item.staticBody.type !== undefined
  );

const normalizeHttpToolItemReadBoundary = (
  item: HttpToolConfigReadType
): HttpToolConfigReadType => {
  if (!isPlainRecord(item) || !isPlainRecord(item.staticBody)) {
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
    !Array.isArray(httpToolSet.toolList) ||
    !hasStaticBodyType(httpToolSet.toolList)
  ) {
    return httpToolSet;
  }

  let changed = false;
  const normalizedToolList = httpToolSet.toolList.map((item) => {
    const normalizedItem = normalizeHttpToolItemReadBoundary(item);
    if (normalizedItem !== item) {
      changed = true;
    }
    return normalizedItem;
  });

  if (!changed) {
    return httpToolSet;
  }

  return {
    ...httpToolSet,
    toolList: normalizedToolList
  };
};

/**
 * 归一化应用详情与版本响应节点中内联 HTTP 工具集项的 `staticBody.type`。
 * 仅对已存在的 `staticBody.type` 应用共享读契约，完整保留外部 `toolId` 引用、摘要项与其余扩展字段。
 */
export const normalizeHttpToolNodesReadBoundary = <
  TNode extends { toolConfig?: NodeToolConfigReadType }
>(
  nodes: TNode[]
): TNode[] => {
  let changed = false;
  const normalizedNodes = nodes.map((node) => {
    if (!isPlainRecord(node) || !isPlainRecord(node.toolConfig) || !node.toolConfig.httpToolSet) {
      return node;
    }
    const normalizedHttpToolSet = normalizeHttpToolSetReadBoundary(node.toolConfig.httpToolSet);
    if (normalizedHttpToolSet === node.toolConfig.httpToolSet) {
      return node;
    }
    changed = true;
    return {
      ...node,
      toolConfig: {
        ...node.toolConfig,
        httpToolSet: normalizedHttpToolSet
      }
    };
  });
  return changed ? normalizedNodes : nodes;
};

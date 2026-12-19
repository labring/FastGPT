import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import type { WorkflowModelCheckData } from '@fastgpt/global/core/workflow/model/type';
import { validateWorkflowForPublication } from './index';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  type WorkflowDocument
} from '@fastgpt/global/core/workflow/type/document';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { WorkflowCommandError, type WorkflowDiagnostic } from '../domain/diagnostic';
import { decompileStoreEdge } from '../edge/compiler';
import { decodeWorkflowNodeReferences } from '../reference/codec';

/**
 * 无损投影校验快照：保留失效引用和资源标记，不复用保存时的清理流程，不修改画布。
 * ReactFlow 未指定 handle 表示默认端口；显式无效 handle 转为诊断，其他节点和连线继续检查。
 */
export const createWorkflowCheckDocument = ({
  nodes,
  edges,
  appType,
  onlyNodeIds,
  chatConfig = {}
}: {
  nodes: { data: StoreNodeItemType & { isShowInContext?: unknown } }[];
  edges: {
    source: string;
    target: string;
    sourceHandle?: string | null;
    targetHandle?: string | null;
  }[];
  appType?: string;
  /** 编辑时只解码受影响的输入。其他节点只提供输出和作用域。 */
  onlyNodeIds?: ReadonlySet<string>;
  chatConfig?: AppChatConfigType;
}) => {
  const document: WorkflowDocument = {
    schemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    app: appType ? { appType } : {},
    chatConfig,
    // 先剥离画布回调，再将存储引用解码为 Core 校验使用的文档选择器。
    nodes: decodeWorkflowNodeReferences(
      nodes.map(({ data: original }) => {
        if (onlyNodeIds && !onlyNodeIds.has(original.nodeId)) return original;
        const { isShowInContext: _, ...data } = original;
        return {
          ...data,
          name: data.name ?? '',
          outputs: data.outputs.map(
            ({
              invalidCondition: _,
              ...output
            }: StoreNodeItemType['outputs'][number] & { invalidCondition?: unknown }) => output
          )
        };
      }),
      onlyNodeIds
    ),
    executionEdges: []
  };
  const diagnostics: WorkflowDiagnostic[] = [];
  const byId = new Map<string, StoreNodeItemType>();
  for (const node of document.nodes) if (!byId.has(node.nodeId)) byId.set(node.nodeId, node);
  for (const edge of edges) {
    const storeEdge = {
      source: edge.source,
      target: edge.target,
      sourceHandle:
        edge.sourceHandle ?? getHandleId({ nodeId: edge.source, type: 'source', key: 'right' }),
      targetHandle:
        edge.targetHandle ?? getHandleId({ nodeId: edge.target, type: 'target', key: 'left' })
    };
    try {
      const source = byId.get(edge.source);
      const target = byId.get(edge.target);
      document.executionEdges.push(
        decompileStoreEdge(storeEdge, source && target ? { nodes: [source, target] } : document)
      );
    } catch (error) {
      if (error instanceof WorkflowCommandError) {
        diagnostics.push(
          ...error.diagnostics.map((diagnostic) => ({
            ...diagnostic,
            params: { ...diagnostic.params, edge: storeEdge }
          }))
        );
      } else {
        diagnostics.push({
          code: WorkflowDiagnosticCodeEnum.edgeInvalid,
          severity: 'error',
          params: {
            edge: storeEdge,
            reason: error instanceof Error ? error.message : String(error)
          }
        });
      }
    }
  }
  return { document, diagnostics };
};

/** 画布和发布 API 共用完整快照检查，只有画布调试允许临时工具。 */
export const validateWorkflowSnapshot = (
  snapshot: Omit<Parameters<typeof createWorkflowCheckDocument>[0], 'onlyNodeIds'>,
  options?: { modelData?: WorkflowModelCheckData; allowDebugTools?: boolean }
) => {
  const { document, diagnostics } = createWorkflowCheckDocument(snapshot);
  diagnostics.push(
    ...validateWorkflowForPublication(document, {
      modelCheck: { templates: moduleTemplatesFlat, modelData: options?.modelData },
      allowDebugTools: options?.allowDebugTools
    })
  );
  return { document, diagnostics };
};

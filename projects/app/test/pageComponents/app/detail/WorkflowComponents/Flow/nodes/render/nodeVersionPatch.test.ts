import { describe, expect, it } from 'vitest';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { WorkflowCheckIssueCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  StoreNodeItemTypeSchema,
  type FlowNodeTemplateType
} from '@fastgpt/global/core/workflow/type/node';
import type { WorkflowNodeData } from '@fastgpt/global/core/workflow/editor/types';
import { checkWorkflowNodeResourceRules } from '@fastgpt/workflow-core/validation/resource';
import {
  buildVersionUpdateNodePatch,
  mergeNodeTemplateWithSystemTool
} from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/nodeVersionPatch';

const createNode = (overrides: Partial<WorkflowNodeData> = {}): WorkflowNodeData => ({
  nodeId: 'tool-node-1',
  flowNodeType: FlowNodeTypeEnum.tool,
  pluginId: 'systemTool-demo-compat',
  name: 'Demo Tool',
  intro: 'Demo tool intro',
  avatar: 'tool.svg',
  version: '1.0.0',
  inputs: [],
  outputs: [],
  toolConfig: {
    systemTool: {
      toolId: 'systemTool-demo-compat'
    }
  },
  pluginData: {
    name: 'Demo Tool',
    status: PluginStatusEnum.Normal,
    engines: { pluginServer: '>=1.3.0' },
    compatible: true
  },
  ...overrides
});

const createTemplate = (overrides: Partial<FlowNodeTemplateType> = {}): FlowNodeTemplateType => ({
  id: 'template-demo-compat',
  flowNodeType: FlowNodeTypeEnum.tool,
  pluginId: 'systemTool-demo-compat',
  name: 'Demo Tool',
  intro: 'Demo tool intro',
  avatar: 'tool.svg',
  version: '2.0.0',
  status: PluginStatusEnum.Normal,
  inputs: [],
  outputs: [],
  toolConfig: {
    systemTool: {
      toolId: 'systemTool-demo-compat'
    }
  },
  ...overrides
});

describe('nodeVersionPatch', () => {
  it('syncs incompatible pluginData when switching from a compatible version to an incompatible version', () => {
    const current = createNode();
    const template = createTemplate({
      version: '2.0.0',
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const patch = buildVersionUpdateNodePatch({
      current,
      template,
      savedNode: current
    });

    expect(patch).not.toHaveProperty('engines');
    expect(patch).not.toHaveProperty('compatible');
    expect(patch.pluginData).toMatchObject({
      name: 'Demo Tool',
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const parsed = StoreNodeItemTypeSchema.parse({
      ...current,
      ...patch,
      position: { x: 0, y: 0 }
    });
    expect(checkWorkflowNodeResourceRules({ data: parsed })).toEqual([
      { code: WorkflowCheckIssueCodeEnum.toolIncompatible }
    ]);
  });

  it('syncs incompatible pluginData when switching to keep-latest targeting an incompatible version', () => {
    const current = createNode();
    const template = createTemplate({
      version: '',
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const patch = buildVersionUpdateNodePatch({
      current,
      template,
      savedNode: current
    });

    expect(patch.version).toBe('');
    expect(patch.pluginData).toMatchObject({
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const parsed = StoreNodeItemTypeSchema.parse({
      ...current,
      ...patch,
      position: { x: 0, y: 0 }
    });
    expect(checkWorkflowNodeResourceRules({ data: parsed })).toEqual([
      { code: WorkflowCheckIssueCodeEnum.toolIncompatible }
    ]);
  });

  it('clears stale engines and marks compatible when switching from incompatible 2.0.0 to legacy compatible version', () => {
    const current = createNode({
      version: '2.0.0',
      pluginData: {
        name: 'Demo Tool',
        status: PluginStatusEnum.Normal,
        engines: { pluginServer: '>=1.4.0' },
        compatible: false
      }
    });
    const template = createTemplate({
      version: '0.9.0',
      status: PluginStatusEnum.Normal,
      compatible: true
    });

    const patch = buildVersionUpdateNodePatch({
      current,
      template,
      savedNode: current
    });

    expect(patch.pluginData).toMatchObject({
      name: 'Demo Tool',
      status: PluginStatusEnum.Normal,
      compatible: true
    });
    expect(patch.pluginData).not.toHaveProperty('engines');

    const parsed = StoreNodeItemTypeSchema.parse({
      ...current,
      ...patch,
      position: { x: 0, y: 0 }
    });
    expect(checkWorkflowNodeResourceRules({ data: parsed })).toEqual([]);
  });

  it('creates pluginData compatibility markers when switching a node with undefined pluginData', () => {
    const current = createNode({ pluginData: undefined });
    const template = createTemplate({
      version: '2.0.0',
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const patch = buildVersionUpdateNodePatch({
      current,
      template,
      savedNode: current
    });

    expect(patch.pluginData).toEqual({
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const parsed = StoreNodeItemTypeSchema.parse({
      ...current,
      ...patch,
      position: { x: 0, y: 0 }
    });
    expect(checkWorkflowNodeResourceRules({ data: parsed })).toEqual([
      { code: WorkflowCheckIssueCodeEnum.toolIncompatible }
    ]);
  });

  it('overrides stale pluginData compatibility in mergeNodeTemplateWithSystemTool and preserves it when template is absent', () => {
    const compatibleNode = createNode();
    const incompatibleTemplate = createTemplate({
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });
    expect(mergeNodeTemplateWithSystemTool(compatibleNode, incompatibleTemplate)).toMatchObject({
      status: PluginStatusEnum.Normal,
      engines: { pluginServer: '>=1.4.0' },
      compatible: false
    });

    const incompatibleNode = createNode({
      pluginData: {
        name: 'Demo Tool',
        status: PluginStatusEnum.Normal,
        engines: { pluginServer: '>=1.4.0' },
        compatible: false
      }
    });
    const legacyCompatibleTemplate = createTemplate({
      status: PluginStatusEnum.Normal,
      compatible: true
    });
    const mergedLegacy = mergeNodeTemplateWithSystemTool(
      incompatibleNode,
      legacyCompatibleTemplate
    );
    expect(mergedLegacy.compatible).toBe(true);
    expect(mergedLegacy.engines).toBeUndefined();

    const preserved = mergeNodeTemplateWithSystemTool(incompatibleNode, undefined);
    expect(preserved.compatible).toBe(false);
    expect(preserved.engines).toEqual({ pluginServer: '>=1.4.0' });
  });
});

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { DatasetTagFilterVersionEnum } from '@fastgpt/global/core/dataset/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';

const mocks = vi.hoisted(() => ({
  nodeData: undefined as { inputs: FlowNodeInputItemType[] } | undefined,
  updateNode: vi.fn(),
  nodeInputSelectProps: undefined as
    | {
        renderTypeList?: string[];
        selectedType?: string;
        onChange?: (type: string) => void;
      }
    | undefined
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/components/core/workflow/NodeInputSelect', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/web/components/core/workflow/NodeInputSelect')>();
  return {
    ...actual,
    default: (props: {
      renderTypeList?: string[];
      selectedType?: string;
      onChange?: (type: string) => void;
    }) => {
      mocks.nodeInputSelectProps = props;
      return null;
    }
  };
});
vi.mock('@/web/core/workflow/editor/react/useNode', () => ({
  useNode: () => mocks.nodeData,
  useNodeActions: () => ({ updateNode: mocks.updateNode })
}));
vi.mock('@/web/core/workflow/editor/session/workflowSession', () => ({
  useWorkflowRuntime: () => undefined
}));

import InputLabel from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderInput/Label';

/** 存量节点里的旧版过滤值：JSON 字符串，由旧版编辑器维护。 */
const legacyFilterValue = '{"tags":{"$and":["legacy"]}}';

const collectionFilterInput: FlowNodeInputItemType = {
  key: NodeInputKeyEnum.collectionFilterMatch,
  label: 'workflow:tag_filter',
  renderTypeList: [
    FlowNodeInputTypeEnum.datasetTagFilter,
    FlowNodeInputTypeEnum.datasetTagFilterAuto,
    FlowNodeInputTypeEnum.off,
    FlowNodeInputTypeEnum.reference
  ],
  selectedType: FlowNodeInputTypeEnum.datasetTagFilter,
  value: legacyFilterValue,
  valueType: WorkflowIOValueTypeEnum.string
};

const versionInput: FlowNodeInputItemType = {
  key: NodeInputKeyEnum.collectionFilterVersion,
  label: '',
  renderTypeList: [FlowNodeInputTypeEnum.hidden],
  value: DatasetTagFilterVersionEnum.legacy
};

const structuredVersionInput: FlowNodeInputItemType = {
  ...versionInput,
  value: DatasetTagFilterVersionEnum.structured
};

/** 升级后的节点使用新版结构化过滤值。 */
const structuredFilterInput: FlowNodeInputItemType = {
  ...collectionFilterInput,
  value: { logic: 'AND', conditions: [], open: true }
};

const renderLabel = (input: FlowNodeInputItemType = collectionFilterInput) =>
  renderToStaticMarkup(
    React.createElement(
      ChakraProvider,
      null,
      React.createElement(InputLabel, { nodeId: 'node-1', input })
    )
  );

describe('tag filter input label version check', () => {
  beforeEach(() => {
    mocks.updateNode.mockClear();
    mocks.nodeInputSelectProps = undefined;
    mocks.nodeData = { inputs: [collectionFilterInput, versionInput] };
  });

  it('does not offer the automatic mode before the node is upgraded', () => {
    renderLabel();

    expect(mocks.nodeInputSelectProps?.renderTypeList).toContain(
      FlowNodeInputTypeEnum.datasetTagFilter
    );
    expect(mocks.nodeInputSelectProps?.renderTypeList).not.toContain(
      FlowNodeInputTypeEnum.datasetTagFilterAuto
    );
    expect(mocks.nodeInputSelectProps?.renderTypeList).not.toContain(
      FlowNodeInputTypeEnum.reference
    );
  });

  it('keeps the legacy filter value when the automatic mode is requested', () => {
    renderLabel();

    mocks.nodeInputSelectProps?.onChange?.(FlowNodeInputTypeEnum.datasetTagFilterAuto);

    // 旧版节点不接受新模式：过滤值与版本都不改写。
    expect(mocks.updateNode).not.toHaveBeenCalled();
    expect(mocks.nodeData?.inputs[0].value).toBe(legacyFilterValue);
    expect(mocks.nodeData?.inputs[1].value).toBe(DatasetTagFilterVersionEnum.legacy);
  });

  it('offers the automatic mode after the node is upgraded', () => {
    mocks.nodeData = { inputs: [structuredFilterInput, structuredVersionInput] };
    renderLabel(structuredFilterInput);

    expect(mocks.nodeInputSelectProps?.renderTypeList).toContain(
      FlowNodeInputTypeEnum.datasetTagFilterAuto
    );
  });
});

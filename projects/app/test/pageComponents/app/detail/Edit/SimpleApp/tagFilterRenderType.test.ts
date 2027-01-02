import { describe, expect, it } from 'vitest';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import { DatasetTagFilterVersionEnum } from '@fastgpt/global/core/dataset/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { materializeNode } from '@/global/core/workflow/materializeNode';
import { form2AppWorkflow } from '@/pageComponents/app/detail/Edit/SimpleApp/utils';

type CollectionFilterMatch = NonNullable<AppFormEditFormType['dataset']['collectionFilterMatch']>;

const buildForm = (collectionFilterMatch: CollectionFilterMatch) => {
  const form = getDefaultAppForm();
  form.dataset.datasets = [
    {
      datasetId: 'dataset-id',
      avatar: 'dataset.svg',
      name: 'Dataset',
      vectorModel: { model: 'embedding-model' }
    }
  ];
  form.aiSettings.modelId = 'llm-id';
  form.dataset.collectionFilterMatch = collectionFilterMatch;
  return form;
};

const getSearchNode = (nodes: StoreNodeItemType[]) => {
  const node = nodes.find((item) => item.flowNodeType === FlowNodeTypeEnum.datasetSearchNode);
  if (!node) throw new Error('dataset search node is missing');
  return node;
};

const getFilterInput = (inputs: FlowNodeInputItemType[]) => {
  const input = inputs.find((item) => item.key === NodeInputKeyEnum.collectionFilterMatch);
  if (!input) throw new Error('collection filter input is missing');
  return input;
};

const materialize = (node: StoreNodeItemType) =>
  materializeNode({ storeNode: node, isTool: false, translate: (key: string) => key });

const autoValue = { logic: 'AND', mode: 'auto', conditions: [] } as const;

describe('simple app tag filter render type', () => {
  it('writes the automatic render type when the simple app enables the automatic tag filter', () => {
    const workflow = form2AppWorkflow(
      buildForm({ logic: 'AND', mode: 'auto', conditions: [] }),
      (key: string) => key
    );
    const node = getSearchNode(workflow.nodes);

    // 表单转图就写明自动控件类型，不再依赖归一化时的默认值。
    expect(getFilterInput(node.inputs).selectedType).toBe(
      FlowNodeInputTypeEnum.datasetTagFilterAuto
    );
    // 物化后仍是自动：不会被固化成手动输入。
    expect(getFilterInput(materialize(node).inputs).selectedType).toBe(
      FlowNodeInputTypeEnum.datasetTagFilterAuto
    );
  });

  it('keeps the manual render type for manual tag filter conditions', () => {
    const workflow = form2AppWorkflow(
      buildForm({ logic: 'AND', conditions: [] }),
      (key: string) => key
    );
    const node = getSearchNode(workflow.nodes);

    expect(getFilterInput(node.inputs).selectedType).toBe(FlowNodeInputTypeEnum.datasetTagFilter);
    expect(getFilterInput(materialize(node).inputs).selectedType).toBe(
      FlowNodeInputTypeEnum.datasetTagFilter
    );
  });

  it('normalizes a stored automatic value to the automatic render type when materializing', () => {
    const workflow = form2AppWorkflow(
      buildForm({ logic: 'AND', conditions: [] }),
      (key: string) => key
    );
    const node = getSearchNode(workflow.nodes);

    // 存量节点只有自动值标记，控件类型仍缺省或停留在手动输入。
    const storedAutoNode: StoreNodeItemType = {
      ...node,
      inputs: node.inputs.map((input) =>
        input.key === NodeInputKeyEnum.collectionFilterMatch
          ? {
              ...input,
              value: autoValue,
              selectedType: FlowNodeInputTypeEnum.datasetTagFilter
            }
          : input
      )
    };

    expect(getFilterInput(materialize(storedAutoNode).inputs).selectedType).toBe(
      FlowNodeInputTypeEnum.datasetTagFilterAuto
    );
  });

  it('does not normalize the legacy nodes to the automatic render type', () => {
    const workflow = form2AppWorkflow(
      buildForm({ logic: 'AND', conditions: [] }),
      (key: string) => key
    );
    const node = getSearchNode(workflow.nodes);

    // 旧版节点升级前只保留旧编辑器：自动模式不在旧版结构上开放。
    const legacyNode: StoreNodeItemType = {
      ...node,
      inputs: node.inputs.map((input) => {
        if (input.key === NodeInputKeyEnum.collectionFilterVersion) {
          return { ...input, value: DatasetTagFilterVersionEnum.legacy };
        }
        if (input.key === NodeInputKeyEnum.collectionFilterMatch) {
          return { ...input, value: autoValue };
        }
        return input;
      })
    };

    expect(getFilterInput(materialize(legacyNode).inputs).selectedType).toBe(
      FlowNodeInputTypeEnum.datasetTagFilter
    );
  });
});

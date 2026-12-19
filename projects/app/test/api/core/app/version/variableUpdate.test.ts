import { expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import handler from '@/pages/api/core/app/version/publish';
import { hydrateRuntime, serializeRuntime } from '@/web/core/workflow/editor/codec';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import type { PublishAppBodyType } from '@fastgpt/global/openapi/core/app/version/api';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

it('保存草稿、发布和重开保留三种清空操作', async () => {
  const auth = await getRootUser();
  const app = await MongoApp.create({
    name: 'Clear values',
    type: AppTypeEnum.workflow,
    teamId: auth.teamId,
    tmbId: auth.tmbId
  });
  const variables = [
    WorkflowIOValueTypeEnum.string,
    WorkflowIOValueTypeEnum.number,
    WorkflowIOValueTypeEnum.arrayString
  ].map((valueType) => ({
    key: valueType,
    label: valueType,
    type: VariableInputEnum.internal,
    valueType,
    description: ''
  }));
  const rows = variables.map(({ key, valueType }) => ({
    variable: [VARIABLE_NODE_ID, key],
    valueType,
    renderType: FlowNodeInputTypeEnum.input,
    ...(valueType === WorkflowIOValueTypeEnum.string
      ? {}
      : valueType === WorkflowIOValueTypeEnum.number
        ? { numberOperator: 'clear' }
        : { arrayMode: 'clear' })
  }));
  const workflow = migrateWorkflowToCurrent({
    chatConfig: { variables },
    nodes: [
      {
        nodeId: 'update',
        name: 'Update',
        flowNodeType: FlowNodeTypeEnum.variableUpdate,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.updateList,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            valueType: WorkflowIOValueTypeEnum.any,
            value: rows
          }
        ]
      },
      {
        nodeId: 'start',
        name: 'Start',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        inputs: [],
        outputs: []
      }
    ],
    edges: [
      {
        source: 'start',
        target: 'update',
        sourceHandle: 'start-source-right',
        targetHandle: 'update-target-left'
      }
    ]
  });
  const query = { appId: String(app._id) };
  let document = workflow;
  for (const isPublish of [false, true]) {
    const response = await Call<PublishAppBodyType>(handler, {
      auth,
      query,
      body: { ...document, isPublish }
    });
    expect(response.code, JSON.stringify(response)).toBe(200);
    const saved = isPublish
      ? await getAppLatestVersion(query.appId)
      : await getAppDraftWorkflow(query.appId);
    const editor = hydrateRuntime({ input: saved, t: ((key: string) => key) as TFunction });
    const reopened = serializeRuntime(editor);
    editor.dispose();
    document = reopened;
    expect(
      reopened.nodes[0].inputs.find(({ key }) => key === NodeInputKeyEnum.updateList)?.value
    ).toEqual(rows);
    expect(reopened.chatConfig.variables).toMatchObject(variables);
  }
});

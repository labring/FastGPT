import handler from '@/pages/api/core/app/detail';
import { onCreateApp } from '@/pages/api/core/app/create';
import publishHandler from '@/pages/api/core/app/version/publish';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  GetAppDetailQueryType,
  GetAppDetailResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { PublishAppBodyType } from '@fastgpt/global/openapi/core/app/version/api';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { findOneAppVersionDoc, updateManyAppVersionDocs } from '@test/utils/appVersionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { getFakeUsers, getUser } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

describe('get app detail api', () => {
  it('returns the draft by default and the current release when requested', async () => {
    const [owner] = (await getFakeUsers(1)).members;
    const appId = await onCreateApp({
      name: 'detail nodes app',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [
            {
              key: 'query',
              label: 'Query',
              renderTypeList: [FlowNodeInputTypeEnum.input]
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: { welcomeText: 'hello' }
    });
    const draft = await Call<PublishAppBodyType>(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        autoSave: true,
        nodes: [
          {
            nodeId: 'draft-start',
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            name: 'Draft',
            inputs: [],
            outputs: []
          }
        ],
        chatConfig: { welcomeText: 'draft' }
      }
    });
    expect(draft.code).toBe(200);

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      {
        auth: owner,
        headers: {},
        query: { appId }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.nodes.map((node) => node.nodeId)).toEqual(['draft-start']);
    expect(res.data).not.toHaveProperty('modules');

    const published = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(handler, { auth: owner, query: { appId, version: 'published' } });
    expect(published.code).toBe(200);
    expect(published.data.nodes.map(({ nodeId }) => nodeId)).toEqual(['start-1']);
    expect(published.data.chatConfig.welcomeText).toBe('hello');
  });

  it.each([
    {
      flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
      inputKey: NodeInputKeyEnum.datasetSelectList
    },
    { flowNodeType: FlowNodeTypeEnum.agent, inputKey: NodeInputKeyEnum.datasetSelectList },
    { flowNodeType: FlowNodeTypeEnum.agent, inputKey: NodeInputKeyEnum.datasetParams }
  ])(
    '保存 $flowNodeType 的 $inputKey 仅存 ID，详情接口实时补全展示信息',
    async ({ flowNodeType, inputKey }) => {
      const owner = await getUser(`detail-dataset-${getNanoid(6)}`);
      const embeddingModel = getModelTestDefaults().embedding;
      const datasetRepo = injectRepo(DatasetRepoToken);
      const dataset = await datasetRepo.create({
        data: {
          name: 'Dataset before rename',
          avatar: '/icon/old-dataset.svg',
          vectorModelId: embeddingModel.modelId,
          vectorModel: embeddingModel.model,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        }
      });
      const datasetId = String(dataset._id);
      const appId = await onCreateApp({
        name: 'Dataset detail hydration',
        type: AppTypeEnum.workflow,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        nodes: []
      });
      const datasets = [
        {
          datasetId,
          name: 'Stale name',
          avatar: '/icon/stale-dataset.svg',
          vectorModel: { modelId: 'stale-model-id', model: 'stale-model' },
          error: 'resource_missing'
        }
      ];
      const isDatasetParams = inputKey === NodeInputKeyEnum.datasetParams;
      const saved = await Call<PublishAppBodyType>(publishHandler, {
        auth: owner,
        query: { appId },
        body: {
          isPublish: false,
          nodes: [
            {
              nodeId: 'dataset-node',
              flowNodeType,
              name: 'Dataset',
              inputs: [
                {
                  key: inputKey,
                  label: 'Datasets',
                  renderTypeList: [
                    isDatasetParams
                      ? FlowNodeInputTypeEnum.selectDatasetParamsModal
                      : FlowNodeInputTypeEnum.selectDataset
                  ],
                  value: isDatasetParams ? { datasets, similarity: 0.5, limit: 5 } : datasets
                }
              ],
              outputs: []
            }
          ]
        }
      });
      expect(saved.code, JSON.stringify(saved)).toBe(200);

      const version = await findOneAppVersionDoc({ appId }, { sort: { time: -1, _id: -1 } });
      expect(version?.nodes[0].inputs.find((input) => input.key === inputKey)?.value).toEqual(
        isDatasetParams ? { datasets: [{ datasetId }], similarity: 0.5, limit: 5 } : [{ datasetId }]
      );

      await datasetRepo.updateConfigById({
        id: datasetId,
        data: { name: 'Current dataset name', avatar: '/icon/current-dataset.svg' }
      });
      const detail = await Call<
        Record<string, never>,
        GetAppDetailQueryType,
        GetAppDetailResponseType
      >(handler, { auth: owner, headers: {}, query: { appId } });
      expect(detail.code, JSON.stringify(detail)).toBe(200);
      const detailValue = detail.data.nodes[0].inputs.find(
        (input) => input.key === inputKey
      )?.value;
      const hydratedDatasets = isDatasetParams
        ? (detailValue as { datasets: unknown[] }).datasets
        : detailValue;
      expect(hydratedDatasets).toEqual([
        {
          datasetId,
          name: 'Current dataset name',
          avatar: '/icon/current-dataset.svg',
          type: DatasetTypeEnum.dataset,
          vectorModel: { modelId: embeddingModel.modelId, model: embeddingModel.model }
        }
      ]);
    }
  );

  it.each([undefined, 'published'] as const)(
    'does not expose %s workflow configuration to a read-only collaborator',
    async (version) => {
      const owner = await getUser(`detail-owner-${getNanoid(6)}`);
      const reader = await getUser(`detail-reader-${getNanoid(6)}`, owner.teamId);
      const appId = await onCreateApp({
        name: 'private workflow config',
        intro: '',
        type: AppTypeEnum.workflow,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        nodes: [
          {
            nodeId: 'start-1',
            flowNodeType: 'workflowStart',
            name: 'Start',
            inputs: [],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {
          instruction: 'private instruction',
          scheduledTriggerConfig: {
            cronString: '0 9 * * *',
            timezone: 'Asia/Shanghai',
            defaultPrompt: 'private prompt'
          }
        }
      });
      await insertResourcePermissionDoc({
        resourceType: PerResourceTypeEnum.app,
        teamId: owner.teamId,
        resourceId: appId,
        tmbId: reader.tmbId,
        permission: ReadPermissionVal
      });

      const res = await Call<
        Record<string, never>,
        GetAppDetailQueryType,
        GetAppDetailResponseType
      >(handler, {
        auth: reader,
        headers: {},
        query: { appId, version }
      });

      expect(res.code).toBe(200);
      expect(res.data.nodes).toEqual([]);
      expect(res.data.edges).toEqual([]);
      expect(res.data.chatConfig).toEqual({});
    }
  );

  it('falls back unrecognized node and Agent tool metadataLocale to en across detail and auto-save', async () => {
    const owner = await getUser(`detail-locale-${getNanoid(6)}`);
    const appId = await onCreateApp({
      name: 'Agent metadataLocale fallback',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          name: 'Start',
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'tool-1',
          flowNodeType: FlowNodeTypeEnum.tool,
          name: 'Tool',
          pluginId: 'systemTool-missing-locale-node',
          metadataLocale: 'zh-CN',
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'agent-1',
          flowNodeType: FlowNodeTypeEnum.agent,
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [
                {
                  id: 'systemTool-missing-locale-tool',
                  metadataLocale: 'zh-CN',
                  config: {}
                }
              ]
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });
    const updated = await updateManyAppVersionDocs(
      { appId },
      {
        $set: {
          'nodes.1.metadataLocale': 'ja-JP',
          'nodes.2.inputs.0.value.0.metadataLocale': 'ja-JP'
        }
      }
    );
    expect(updated.modifiedCount).toBeGreaterThan(0);

    const detailRes = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(handler, {
      auth: owner,
      headers: {},
      query: { appId }
    });

    expect(detailRes.code).toBe(200);
    expect(detailRes.data.nodes.find((node) => node.nodeId === 'tool-1')?.metadataLocale).toBe(
      'en'
    );
    const detailTools = detailRes.data.nodes
      .find((node) => node.nodeId === 'agent-1')
      ?.inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value;
    expect(detailTools).toMatchObject([
      {
        id: 'systemTool-missing-locale-tool',
        metadataLocale: 'en'
      }
    ]);

    const editedNodes = detailRes.data.nodes.map((node) =>
      node.nodeId === 'start-1' ? { ...node, name: 'Start renamed' } : node
    );
    const saveRes = await Call<PublishAppBodyType>(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        isPublish: false,
        autoSave: true,
        nodes: editedNodes,
        edges: detailRes.data.edges,
        chatConfig: detailRes.data.chatConfig
      }
    });

    expect(saveRes.code).toBe(200);
    const draft = await findOneAppVersionDoc({ appId, isAutoSave: true });
    expect(draft?.nodes.find((node) => node.nodeId === 'tool-1')?.metadataLocale).toBe('en');
    const savedTools = draft?.nodes
      .find((node) => node.nodeId === 'agent-1')
      ?.inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value;
    expect(savedTools).toMatchObject([
      {
        id: 'systemTool-missing-locale-tool',
        metadataLocale: 'en'
      }
    ]);
  });

  it('succeeds when a legacy app document persists updateTime as null', async () => {
    const owner = await getUser(`detail-null-update-${getNanoid(6)}`);
    const legacyApp = await insertAppDoc({
      name: 'Legacy Null UpdateTime Detail App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      updateTime: null
    });

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      {
        auth: owner,
        headers: {},
        query: { appId: String(legacyApp._id) }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data._id).toBe(String(legacyApp._id));
    expect(res.data.updateTime).toEqual(new Date(0));
  });
});

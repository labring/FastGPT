import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  HttpToolSetRuntimeConfigSchema,
  type StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSecretValue } from '@fastgpt/service/common/secret/utils';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { beforeUpdateAppFormat } from '@fastgpt/service/core/app/controller';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { extractAppResources } from '@fastgpt/service/core/app/resource/utils';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { APP_COLLECTION_NAME, insertAppDoc } from '@test/utils/appFixture';
import { createAppVersionDoc, getAppVersionCollection } from '@test/utils/appVersionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { checkAppResourceReadPermissions } from '@fastgpt/service/support/permission/app/resource';
import { resolveAppResourcesByPermission } from '@fastgpt/service/core/app/resource/service';
import {
  getAppDraftWorkflow,
  getAppLatestVersion,
  getAppPublishedWorkflowMap,
  getAppVersionById
} from '@fastgpt/service/core/app/version/controller';
import {
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { getUser } from '@test/datas/users';
import { getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getClientToolPreviewNode: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/tool/utils/client', () => mocks);

describe('beforeUpdateAppFormat', () => {
  it('encrypts Agent selected tool credentials even when previews are unavailable', async () => {
    const tools = ['mcpTool', 'httpTool', 'mcpToolSet', 'httpToolSet'].map((key) => ({
      id: `mcp-unavailable-${key}`,
      config: {},
      toolConfig: {
        [key]: {
          headerSecret: {
            Authorization: { value: `plain-${key}` },
            Reference: { ref: ['VARIABLE_NODE_ID', 'token'] }
          },
          toolList: [{ name: 'child', headerSecret: { 'X-Key': { value: `child-${key}` } } }]
        }
      }
    }));
    const businessValue = { headerSecret: 'ordinary-business-value' };
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent-1',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          { key: NodeInputKeyEnum.selectedTools, label: '', renderTypeList: [], value: tools },
          { key: 'business', label: '', renderTypeList: [], value: businessValue }
        ],
        outputs: []
      }
    ];
    tools.forEach(() => mocks.getClientToolPreviewNode.mockRejectedValueOnce(new Error('missing')));

    await beforeUpdateAppFormat({ nodes });

    tools.forEach((tool, index) => {
      const key = ['mcpTool', 'httpTool', 'mcpToolSet', 'httpToolSet'][index];
      const config = tool.toolConfig[key as keyof typeof tool.toolConfig];
      expect(
        getSecretValue({ storeSecret: { Authorization: config.headerSecret.Authorization } })
      ).toEqual({
        Authorization: `plain-${key}`
      });
      expect(config.headerSecret.Reference).toEqual({ ref: ['VARIABLE_NODE_ID', 'token'] });
      expect(getSecretValue({ storeSecret: config.toolList[0].headerSecret })).toEqual({
        'X-Key': `child-${key}`
      });
    });
    expect(JSON.stringify(nodes)).not.toContain('plain-mcpTool');
    expect(JSON.stringify(nodes)).not.toContain('child-httpToolSet');
    expect(nodes[0].inputs[1].value).toEqual(businessValue);

    const encrypted = JSON.stringify(tools);
    tools.forEach(() => mocks.getClientToolPreviewNode.mockRejectedValueOnce(new Error('missing')));
    await beforeUpdateAppFormat({ nodes });
    expect(JSON.stringify(tools)).toBe(encrypted);
  });

  it.each(['mcpToolSet', 'httpToolSet'] as const)(
    'encrypts node-local %s auth and preserves it on repeat saves',
    async (toolSetKey) => {
      const nodes = [
        {
          flowNodeType: FlowNodeTypeEnum.toolSet,
          inputs: [],
          toolConfig: {
            [toolSetKey]: {
              ...(toolSetKey === 'mcpToolSet'
                ? { url: 'https://mcp.example.com' }
                : {
                    apiSchemaUrl: 'https://api.example.com/openapi.json',
                    customHeaders: '{}'
                  }),
              headerSecret: { 'X-API-Key': { value: 'temporary-secret' } },
              toolList: []
            }
          }
        } as StoreNodeItemType
      ];

      await beforeUpdateAppFormat({ nodes });

      const toolSet = nodes[0].toolConfig?.[toolSetKey];
      if (!toolSet) throw new Error('Toolset config is missing');
      const encryptedValue = toolSet.headerSecret?.['X-API-Key'];
      expect(encryptedValue).toMatchObject({ secret: expect.any(String) });
      expect(JSON.stringify(nodes)).not.toContain('temporary-secret');
      expect(getSecretValue({ storeSecret: toolSet.headerSecret ?? undefined })).toEqual({
        'X-API-Key': 'temporary-secret'
      });

      await beforeUpdateAppFormat({ nodes });

      const savedAgain = nodes[0].toolConfig?.[toolSetKey];
      if (!savedAgain) throw new Error('Toolset config is missing');
      expect(savedAgain.headerSecret?.['X-API-Key']?.secret).toBe(encryptedValue?.secret);
    }
  );

  it('encrypts HTTP per-tool secrets only for complete runtime configs', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://api.example.com/openapi.json',
            customHeaders: '{}',
            headerSecret: { 'X-API-Key': { value: 'summary-secret' } },
            toolList: [{ name: 'search', description: 'Summary only' }]
          }
        }
      },
      {
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        toolConfig: {
          httpToolSet: {
            customHeaders: '{}',
            headerSecret: { 'X-API-Key': { value: 'collection-secret' } },
            toolList: [
              {
                name: 'search',
                description: 'Runtime tool',
                path: '/search',
                method: 'GET',
                headerSecret: { Authorization: { value: 'tool-secret' } }
              }
            ]
          }
        }
      }
    ] as StoreNodeItemType[];

    await beforeUpdateAppFormat({ nodes });

    const summaryConfig = nodes[0].toolConfig?.httpToolSet;
    if (!summaryConfig || 'toolId' in summaryConfig) throw new Error('HTTP summary config missing');
    expect(summaryConfig.toolList).toEqual([{ name: 'search', description: 'Summary only' }]);
    expect(getSecretValue({ storeSecret: summaryConfig.headerSecret ?? undefined })).toEqual({
      'X-API-Key': 'summary-secret'
    });

    const runtimeConfig = HttpToolSetRuntimeConfigSchema.safeParse(
      nodes[1].toolConfig?.httpToolSet
    );
    expect(runtimeConfig.success).toBe(true);
    if (!runtimeConfig.success) throw new Error('HTTP runtime config missing');
    expect(getSecretValue({ storeSecret: runtimeConfig.data.headerSecret ?? undefined })).toEqual({
      'X-API-Key': 'collection-secret'
    });
    expect(
      getSecretValue({ storeSecret: runtimeConfig.data.toolList[0].headerSecret ?? undefined })
    ).toEqual({ Authorization: 'tool-secret' });
  });

  it.each([
    ['systemTool-weather', true],
    ['business-app-id', false]
  ])('预览不可用时仅清理已确认身份的系统工具：%s', async (id, shouldClear) => {
    mocks.getClientToolPreviewNode.mockRejectedValueOnce(new Error('Tool unavailable'));
    const systemInput = {
      type: SystemToolSecretInputTypeEnum.system,
      value: { apiKey: { value: 'temporary-or-business-value' } }
    };
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            value: [{ id, config: { [NodeInputKeyEnum.systemInputConfig]: systemInput } }]
          }
        ]
      }
    ] as StoreNodeItemType[];

    await beforeUpdateAppFormat({ nodes });
    expect('value' in systemInput).toBe(!shouldClear);
  });

  it.each([SystemToolSecretInputTypeEnum.system, SystemToolSecretInputTypeEnum.team])(
    '保存前清理 %s 类型中的临时密钥值',
    async (type) => {
      const nodes = [
        {
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [
            {
              key: NodeInputKeyEnum.systemInputConfig,
              value: {
                type,
                value: {
                  apiKey: {
                    value: 'temporary-secret',
                    secret: ''
                  }
                }
              },
              inputList: [{ key: 'apiKey', inputType: 'secret' }]
            }
          ]
        } as StoreNodeItemType
      ];

      await beforeUpdateAppFormat({ nodes, teamId: 'team-1' });

      expect(nodes[0].inputs[0].value).toEqual({ type });
    }
  );

  it('即使系统输入被标记为引用，也不能保留临时密钥值', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            selectedType: FlowNodeInputTypeEnum.reference,
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            value: {
              type: SystemToolSecretInputTypeEnum.system,
              value: {
                apiKey: {
                  value: 'temporary-secret',
                  secret: ''
                }
              }
            },
            inputList: [{ key: 'apiKey', inputType: 'secret' }]
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.system
    });
  });

  it('保存前仅加密 manual 类型的临时密钥值', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            value: {
              type: SystemToolSecretInputTypeEnum.manual,
              value: {
                apiKey: {
                  value: 'temporary-secret',
                  secret: ''
                },
                region: 'cn'
              }
            },
            inputList: [
              { key: 'apiKey', inputType: 'secret' },
              { key: 'region', inputType: 'input' }
            ]
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    const value = nodes[0].inputs[0].value as any;
    expect(value.type).toBe(SystemToolSecretInputTypeEnum.manual);
    expect(value.value.apiKey).toEqual({ secret: expect.any(String) });
    expect(value.value.region).toBe('cn');
  });

  it('保存 Agent 嵌套工具配置前加密手动密钥', async () => {
    mocks.getClientToolPreviewNode.mockResolvedValueOnce({
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [
        {
          key: NodeInputKeyEnum.systemInputConfig,
          inputList: [{ key: 'apiKey', inputType: 'secret' }]
        }
      ]
    });
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            value: [
              {
                id: 'system-tool',
                config: {
                  system_input_config: {
                    type: SystemToolSecretInputTypeEnum.manual,
                    value: {
                      apiKey: { value: 'nested-secret', secret: '' }
                    }
                  }
                }
              }
            ]
          }
        ]
      }
    ] as StoreNodeItemType[];

    await beforeUpdateAppFormat({ nodes, teamId: 'team-1' });

    const config = (nodes[0].inputs[0].value as any)[0].config;
    expect(config.system_input_config.value.apiKey).toEqual({ secret: expect.any(String) });
  });

  it('保存 Agent 嵌套团队工具配置时把 teamId 传给预览接口', async () => {
    mocks.getClientToolPreviewNode.mockResolvedValueOnce({ inputs: [] });
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            value: [
              {
                id: 'systemTool-weather',
                source: 'teamId:team-1',
                config: {}
              }
            ]
          }
        ]
      }
    ] as StoreNodeItemType[];

    await beforeUpdateAppFormat({ nodes, teamId: 'team-1' });

    expect(mocks.getClientToolPreviewNode).toHaveBeenCalledWith({
      appId: 'systemTool-weather',
      versionId: undefined,
      source: 'teamId:team-1',
      lang: 'en',
      teamId: 'team-1'
    });
  });

  it('保存 Agent 嵌套调试工具配置时把 tmbId 传给预览接口', async () => {
    mocks.getClientToolPreviewNode.mockResolvedValueOnce({ inputs: [] });
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent-debug-tool',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-weather',
                source: 'debug:tmbId:tmb-1',
                config: {}
              }
            ]
          }
        ],
        outputs: []
      }
    ];

    await beforeUpdateAppFormat({ nodes, teamId: 'team-1', tmbId: 'tmb-1' });

    expect(mocks.getClientToolPreviewNode).toHaveBeenCalledWith({
      appId: 'systemTool-weather',
      versionId: undefined,
      source: 'debug:tmbId:tmb-1',
      lang: 'en',
      teamId: 'team-1',
      tmbId: 'tmb-1'
    });
  });

  it.each([FlowNodeTypeEnum.datasetSearchNode, FlowNodeTypeEnum.agent])(
    '保存 %s 知识库选择项时仅保留 datasetId',
    async (flowNodeType) => {
      const nodes = [
        {
          nodeId: 'dataset-node',
          flowNodeType,
          name: 'Dataset',
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: 'Datasets',
              renderTypeList: [
                FlowNodeInputTypeEnum.selectDataset,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.selectDataset,
              value: [
                {
                  datasetId: 'dataset-1',
                  avatar: 'avatar.png',
                  name: 'Deleted Dataset',
                  vectorModel: {
                    modelId: 'embedding-model-id',
                    model: 'text-embedding'
                  },
                  error: 'resource_missing',
                  isDeleted: true
                }
              ]
            }
          ],
          outputs: []
        } as StoreNodeItemType
      ];

      await beforeUpdateAppFormat({ nodes });

      expect(nodes[0].inputs[0].value).toEqual([
        {
          datasetId: 'dataset-1'
        }
      ]);
    }
  );

  it('保存前兼容旧版单对象知识库选择项并过滤展示字段', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.selectDataset,
            value: {
              datasetId: 'dataset-legacy',
              avatar: 'avatar.png',
              name: 'Legacy Dataset',
              vectorModel: {
                model: 'text-embedding'
              }
            }
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toEqual([
      {
        datasetId: 'dataset-legacy'
      }
    ]);
  });

  it('保存前兼容已压缩的知识库选择项数组', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.selectDataset,
            value: [
              {
                datasetId: 'dataset-1'
              },
              {
                datasetId: 'dataset-2'
              }
            ]
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toEqual([
      {
        datasetId: 'dataset-1'
      },
      {
        datasetId: 'dataset-2'
      }
    ]);
  });

  it('保存前过滤 Agent datasetParams 中的知识库展示字段并保留检索参数', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetParams,
            value: {
              datasets: [
                ['source-node', 'datasets'],
                {
                  datasetId: 'dataset-1',
                  avatar: 'avatar.png',
                  name: 'Deleted Dataset',
                  vectorModel: {
                    model: 'text-embedding'
                  },
                  isDeleted: true
                }
              ],
              similarity: 0.5,
              limit: 5
            }
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toEqual({
      datasets: [
        {
          datasetId: 'dataset-1'
        }
      ],
      similarity: 0.5,
      limit: 5
    });
  });

  it.each([
    { referenceValue: ['sourceNode', 'datasets'] },
    {
      referenceValue: [
        ['source-a', 'datasets'],
        ['source-b', 'datasets']
      ]
    }
  ])('保存前保留知识库选择输入的引用模式值 %#', async ({ referenceValue }) => {
    const nodes = [
      {
        nodeId: 'dataset-node',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        name: 'Dataset',
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            label: 'Datasets',
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.reference,
            value: referenceValue
          }
        ],
        outputs: []
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toBe(referenceValue);
  });

  it('允许保存尚未选择知识库的工作流草稿', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.selectDataset,
            value: undefined
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toEqual([]);
  });

  it.each([FlowNodeTypeEnum.datasetSearchNode, FlowNodeTypeEnum.agent])(
    '保存 %s 时过滤非法知识库选择项并保留有效项',
    async (flowNodeType) => {
      const nodes = [
        {
          flowNodeType,
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              renderTypeList: [
                FlowNodeInputTypeEnum.selectDataset,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.selectDataset,
              value: [
                ['source-a', 'datasets'],
                ['source-b', 'datasets'],
                {
                  name: 'Invalid Dataset'
                },
                {
                  datasetId: 'dataset-1',
                  name: 'Dataset'
                }
              ]
            }
          ]
        } as StoreNodeItemType
      ];

      await beforeUpdateAppFormat({ nodes, teamId: 'team-1' });

      expect(nodes[0].inputs[0].value).toEqual([{ datasetId: 'dataset-1' }]);
    }
  );

  it('保存前移除 Agent Skill 的编辑态删除标记并保留展示快照字段', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.skills,
            renderTypeList: [FlowNodeInputTypeEnum.selectSkill, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.selectSkill,
            value: [
              {
                skillId: 'skill-1',
                name: 'Deleted Skill',
                description: 'Snapshot description',
                avatar: 'skill-avatar.png',
                isDeleted: true
              },
              {
                skillId: 'skill-2',
                name: 'Normal Skill',
                description: '',
                isDeleted: false
              }
            ]
          }
        ]
      } as StoreNodeItemType
    ];

    await beforeUpdateAppFormat({ nodes });

    expect(nodes[0].inputs[0].value).toEqual([
      {
        skillId: 'skill-1',
        name: 'Deleted Skill',
        description: 'Snapshot description',
        avatar: 'skill-avatar.png'
      },
      {
        skillId: 'skill-2',
        name: 'Normal Skill',
        description: ''
      }
    ]);
  });

  it('保存前校验非法 skill source 时抛出 400 入参校验错误', async () => {
    const invalidNodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.skills,
            renderTypeList: [FlowNodeInputTypeEnum.selectSkill],
            selectedType: FlowNodeInputTypeEnum.selectSkill,
            value: [{ skillId: 'skill-bad', source: 'invalid-source' }]
          }
        ]
      } as StoreNodeItemType
    ];
    const error = await beforeUpdateAppFormat({ nodes: invalidNodes }).catch((err) => err);
    expect(getZodParseErrorInputSource(error)).toEqual({ inputSource: 'body' });
  });
});

describe('checkAppResourceReadPermissions', () => {
  it('发布应用时校验静态绑定的 Agent Skill 读权限', async () => {
    const owner = await getUser(`publish-skill-owner-${getNanoid(6)}`);
    const member = await getUser(`publish-skill-member-${getNanoid(6)}`, owner.teamId);
    const skill = await insertAgentSkillDoc({
      name: 'Protected Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.skills,
            value: [
              {
                skillId: String(skill._id)
              }
            ]
          }
        ]
      } as StoreNodeItemType
    ];

    await expect(
      checkAppResourceReadPermissions({
        resources: extractAppResources({ nodes }),
        tmbId: member.tmbId
      })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);

    await expect(
      checkAppResourceReadPermissions({
        resources: extractAppResources({ nodes }),
        tmbId: owner.tmbId
      })
    ).resolves.toBeUndefined();
  });

  it('缺失 inheritPermission 的历史 App 和 Dataset 继续继承父级读权限', async () => {
    const owner = await getUser(`legacy-inherit-owner-${getNanoid(6)}`);
    const member = await getUser(`legacy-inherit-member-${getNanoid(6)}`, owner.teamId);
    const [appFolder, datasetFolder] = await Promise.all([
      insertAppDoc({
        name: 'App folder',
        type: AppTypeEnum.folder,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      }),
      injectRepo(DatasetRepoToken).create({
        data: {
          name: 'Dataset folder',
          type: DatasetTypeEnum.folder,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        }
      })
    ]);
    const childAppId = new Types.ObjectId();
    const childDatasetId = new Types.ObjectId();

    // 绕过 Schema 默认值，模拟升级前未写 inheritPermission 的历史数据。
    await Promise.all([
      connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne({
        _id: childAppId,
        name: 'Legacy child app',
        type: AppTypeEnum.workflow,
        parentId: appFolder._id,
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId)
      }),
      connectionMongo.connection.collection('datasets').insertOne({
        _id: childDatasetId,
        name: 'Legacy child dataset',
        type: DatasetTypeEnum.dataset,
        parentId: new Types.ObjectId(datasetFolder._id),
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId)
      }),
      insertResourcePermissionDocs([
        {
          resourceType: PerResourceTypeEnum.app,
          resourceId: appFolder._id,
          teamId: owner.teamId,
          tmbId: member.tmbId,
          permission: ReadPermissionVal
        },
        {
          resourceType: PerResourceTypeEnum.dataset,
          resourceId: datasetFolder._id,
          teamId: owner.teamId,
          tmbId: member.tmbId,
          permission: ReadPermissionVal
        }
      ])
    ]);

    await expect(
      checkAppResourceReadPermissions({
        resources: [
          { type: 'agent', id: String(childAppId) },
          { type: 'dataset', id: String(childDatasetId) }
        ],
        tmbId: member.tmbId
      })
    ).resolves.toBeUndefined();
  });

  it('uses the existing model collaborator permissions for model resources', async () => {
    const owner = await getUser(`model-resource-owner-${getNanoid(6)}`);
    const member = await getUser(`model-resource-member-${getNanoid(6)}`, owner.teamId);
    const modelId = String(new Types.ObjectId());
    const previousHandle = getCachedSystemModelHandle()!;
    const previousModels = previousHandle.getAllModels();
    const previousDefaults = getModelTestDefaults();
    const model = {
      ...previousDefaults.llm!,
      modelId,
      model: `model-${modelId}`,
      isActive: true
    };
    setModelTestSnapshot({
      models: [...previousModels, model],
      revision: previousHandle.revision + 1
    });

    try {
      await insertResourcePermissionDoc({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: modelId,
        permission: ReadPermissionVal
      });

      await expect(
        checkAppResourceReadPermissions({
          resources: [{ type: 'model', id: modelId }],
          tmbId: member.tmbId
        })
      ).rejects.toBe(ERROR_ENUM.unAuthModel);
      await expect(
        checkAppResourceReadPermissions({
          resources: [{ type: 'model', id: modelId }],
          tmbId: owner.tmbId
        })
      ).resolves.toBeUndefined();
    } finally {
      setModelTestSnapshot({
        models: previousModels,
        defaultModels: previousDefaults,
        revision: previousHandle.revision
      });
    }
  });
});

describe('resolveAppResourcesByPermission', () => {
  it('does not recheck resources already present in the draft baseline', async () => {
    const owner = await getUser(`draft-resource-owner-${getNanoid(6)}`);
    const member = await getUser(`draft-resource-member-${getNanoid(6)}`, owner.teamId);
    const workflowApp = await insertAppDoc({
      name: 'Workflow app',
      type: AppTypeEnum.workflow,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const toolset = await insertAppDoc({
      name: 'Protected toolset',
      type: AppTypeEnum.mcpToolSet,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const baselineResource = { type: 'tool' as const, id: String(toolset._id) };
    await createAppVersionDoc({
      appId: workflowApp._id,
      tmbId: owner.tmbId,
      nodes: [],
      edges: [],
      resources: [baselineResource]
    });

    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [baselineResource],
        tmbId: member.tmbId,
        blockOnUnauthorized: true
      })
    ).resolves.toEqual([baselineResource]);

    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [{ type: 'tool', id: String(workflowApp._id) }],
        tmbId: member.tmbId,
        blockOnUnauthorized: false
      })
    ).resolves.toEqual([]);

    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [baselineResource, { type: 'tool', id: String(workflowApp._id) }],
        tmbId: member.tmbId,
        blockOnUnauthorized: true
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('treats an invalid stored snapshot as empty for permission checks', async () => {
    const owner = await getUser(`invalid-draft-resource-owner-${getNanoid(6)}`);
    const member = await getUser(`invalid-draft-resource-member-${getNanoid(6)}`, owner.teamId);
    const workflowApp = await insertAppDoc({
      name: 'Workflow app with invalid snapshot',
      type: AppTypeEnum.workflow,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const protectedToolset = await insertAppDoc({
      name: 'Protected toolset',
      type: AppTypeEnum.mcpToolSet,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    await getAppVersionCollection().insertOne({
      _id: new Types.ObjectId(),
      appId: workflowApp._id,
      tmbId: owner.tmbId,
      time: new Date(),
      nodes: [],
      edges: [],
      resources: [{ invalid: true }]
    });

    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [{ type: 'tool', id: String(protectedToolset._id) }],
        tmbId: member.tmbId,
        blockOnUnauthorized: true
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('filters unauthorized resources from an unmigrated draft (missing resources) to prevent bypass', async () => {
    const owner = await getUser(`unmigrated-draft-owner-${getNanoid(6)}`);
    const member = await getUser(`unmigrated-draft-member-${getNanoid(6)}`, owner.teamId);
    const stranger = await getUser(`unmigrated-draft-stranger-${getNanoid(6)}`);
    const workflowApp = await insertAppDoc({
      name: 'Workflow app with unmigrated draft',
      type: AppTypeEnum.workflow,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const protectedToolset = await insertAppDoc({
      name: 'Protected toolset',
      type: AppTypeEnum.mcpToolSet,
      modules: [],
      edges: [],
      teamId: stranger.teamId,
      tmbId: stranger.tmbId
    });

    // 模拟尚未跑迁移的历史草稿：未包含 resources 字段，但 nodes 中已引用受保护工具
    await getAppVersionCollection().insertOne({
      _id: new Types.ObjectId(),
      appId: workflowApp._id,
      tmbId: member.tmbId,
      nodes: [
        {
          flowNodeType: FlowNodeTypeEnum.toolSet,
          pluginId: String(protectedToolset._id),
          inputs: []
        }
      ],
      edges: []
    });

    const targetResource = { type: 'tool' as const, id: String(protectedToolset._id) };

    // 发布时必须被阻断，不能当成 kept 绕过
    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [targetResource],
        tmbId: member.tmbId,
        blockOnUnauthorized: true
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);

    // 保存时无权限项不应进入快照
    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [targetResource],
        tmbId: member.tmbId,
        blockOnUnauthorized: false
      })
    ).resolves.toEqual([]);
  });

  it('retains authorized resources from an unmigrated draft based on app owner permissions', async () => {
    const owner = await getUser(`owner-baseline-${getNanoid(6)}`);
    const member = await getUser(`member-baseline-${getNanoid(6)}`, owner.teamId);
    const workflowApp = await insertAppDoc({
      name: 'Workflow app owned by owner',
      type: AppTypeEnum.workflow,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const toolset = await insertAppDoc({
      name: 'Toolset with owner permission',
      type: AppTypeEnum.mcpToolSet,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });

    // 仅授权 owner 拥有该工具集的权限，member 无个人权限
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.app,
      resourceId: toolset._id,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      permission: ReadPermissionVal
    });

    // 模拟历史草稿（未包含 resources），由 member 创建但包含 owner 有权访问的工具
    await getAppVersionCollection().insertOne({
      _id: new Types.ObjectId(),
      appId: workflowApp._id,
      tmbId: member.tmbId,
      nodes: [
        {
          flowNodeType: FlowNodeTypeEnum.toolSet,
          pluginId: String(toolset._id),
          inputs: []
        }
      ],
      edges: []
    });

    const toolResource = { type: 'tool' as const, id: String(toolset._id) };

    // 增量鉴权基线按 app.tmbId（owner）过滤，该工具应作为合法 baseline 进入 kept，member 发布时不被阻断
    await expect(
      resolveAppResourcesByPermission({
        appId: String(workflowApp._id),
        extracted: [toolResource],
        tmbId: member.tmbId,
        blockOnUnauthorized: true
      })
    ).resolves.toEqual([toolResource]);
  });
});

describe('legacy AppVersion workflow compatibility', () => {
  it('loads a v4.8.6 version without tmbId via pinned version pointer, latest version, and draft workflow', async () => {
    const owner = await getUser(`legacy-v486-owner-${getNanoid(6)}`);
    const legacyVersionId = new Types.ObjectId();
    const app = await insertAppDoc({
      name: 'Legacy v4.8.6 workflow plugin',
      type: AppTypeEnum.workflowTool,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      publishedVersionId: legacyVersionId
    });

    // 模拟 v4.8.6 发布形态：仅写入 appId 与工作流，不含 tmbId / resources / referenceSnapshots
    await getAppVersionCollection().insertOne({
      _id: legacyVersionId,
      appId: app._id,
      nodes: [
        {
          nodeId: 'v486-input',
          name: 'Plugin Input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      isPublish: true,
      versionName: 'v4.8.6'
    });

    const byPinnedPointer = await getAppVersionById({
      appId: String(app._id),
      versionId: String(legacyVersionId)
    });
    expect(byPinnedPointer.versionId).toBe(String(legacyVersionId));
    expect(byPinnedPointer.versionName).toBe('v4.8.6');
    expect(byPinnedPointer.nodes.map((node) => node.nodeId)).toEqual(['v486-input']);
    expect(byPinnedPointer.resources).toEqual([]);

    const latest = await getAppLatestVersion(String(app._id));
    expect(latest.versionId).toBe(String(legacyVersionId));
    expect(latest.nodes.map((node) => node.nodeId)).toEqual(['v486-input']);

    const draft = await getAppDraftWorkflow(String(app._id));
    expect(draft.versionId).toBe(String(legacyVersionId));
    expect(draft.nodes.map((node) => node.nodeId)).toEqual(['v486-input']);
  });

  it('recovers skills from resourceRefs on non-array resources, preserves explicit empty array, and keeps batch workflow rows', async () => {
    const owner = await getUser(`legacy-bad-res-owner-${getNanoid(6)}`);
    const corruptedResVersionId = new Types.ObjectId();
    const explicitEmptyResVersionId = new Types.ObjectId();
    const app = await insertAppDoc({
      name: 'Legacy corrupted resources app',
      type: AppTypeEnum.workflow,
      modules: [],
      edges: [],
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      publishedVersionId: corruptedResVersionId
    });
    const appDoc = await injectRepo(AppRepoToken).findById({ id: String(app._id) });
    expect(appDoc).not.toBeNull();

    const agentNode = {
      nodeId: 'agent-node',
      name: 'Agent',
      flowNodeType: FlowNodeTypeEnum.appModule,
      pluginId: 'linked-agent-id',
      inputs: [],
      outputs: []
    };

    // 非数组 resources + 有效 resourceRefs.skillIds：应回退提取节点与历史 skill，且批量工作流读取不丢行
    await getAppVersionCollection().insertOne({
      _id: corruptedResVersionId,
      appId: app._id,
      tmbId: owner.tmbId,
      time: new Date('2026-06-05T00:00:00.000Z'),
      nodes: [agentNode],
      edges: [],
      isPublish: true,
      resources: 'corrupted-not-array',
      resourceRefs: { skillIds: ['legacy-skill-id'] }
    });

    // 显式空数组 resources: [] + resourceRefs.skillIds：必须保留显式空快照语义，不回退提取
    await getAppVersionCollection().insertOne({
      _id: explicitEmptyResVersionId,
      appId: app._id,
      tmbId: owner.tmbId,
      time: new Date('2026-06-04T00:00:00.000Z'),
      nodes: [agentNode],
      edges: [],
      isPublish: true,
      resources: [],
      resourceRefs: { skillIds: ['ignored-skill-id'] }
    });

    const recovered = await getAppVersionById({
      appId: String(app._id),
      versionId: String(corruptedResVersionId)
    });
    expect(recovered.nodes.map((node) => node.nodeId)).toEqual(['agent-node']);
    expect(recovered.resources).toEqual([
      { type: 'agent', id: 'linked-agent-id' },
      { type: 'skill', id: 'legacy-skill-id' }
    ]);

    const explicitEmpty = await getAppVersionById({
      appId: String(app._id),
      versionId: String(explicitEmptyResVersionId)
    });
    expect(explicitEmpty.resources).toEqual([]);

    const workflowMap = await getAppPublishedWorkflowMap(appDoc ? [appDoc] : []);
    expect(workflowMap.get(String(app._id))?.nodes.map((node) => node.nodeId)).toEqual([
      'agent-node'
    ]);
  });
});

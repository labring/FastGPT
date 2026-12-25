import {
  AppChatConfigInputSchema,
  AppListItemSchema,
  AppQuestionGuideInputSchema,
  AppTTSConfigInputSchema,
  CreateAppBodySchema,
  CreateAppRequestBodySchema,
  GetAppDetailResponseSchema,
  GetReferencedAppsQuerySchema,
  OpenAPIAppChatConfigReadSchema,
  OpenAPIAppChatConfigSchema,
  OpenAPIAppScheduledTriggerConfigSchema,
  UpdateAppBodySchema
} from '@fastgpt/global/openapi/core/app/common/api';
import {
  CreateAppFolderBodySchema,
  GetAppFolderPathQuerySchema
} from '@fastgpt/global/openapi/core/app/folder/api';
import {
  GetToolPathQuerySchema,
  GetToolSetChildrenResponseSchema
} from '@fastgpt/global/openapi/core/app/tool/api';
import { ToolSetListItemSchema } from '@fastgpt/global/openapi/core/app/toolSet/api';
import { InitChatResponseSchema } from '@fastgpt/global/openapi/core/chat/controler/api';
import { InitOutLinkChatResponseSchema } from '@fastgpt/global/openapi/core/chat/outLink/api';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTemplateTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { openAPIDocument } from '@fastgpt/global/openapi/provider/devapi';
import {
  PublishAppBodySchema,
  PublishAppRequestBodySchema
} from '@fastgpt/global/openapi/core/app/version/api';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { z } from 'zod';
import { describe, expect, it } from 'vitest';

const currentNode = {
  nodeId: 'start-1',
  flowNodeType: 'workflowStart',
  name: 'Start',
  inputs: [
    {
      key: 'query',
      label: 'Query',
      renderTypeList: ['input'],
      defaultToAgentGenerated: true
    }
  ],
  outputs: []
};

it.each([
  ['/core/app/detail', 'get'],
  ['/core/app/version/detail', 'get'],
  ['/core/app/version/publish', 'post']
] as const)('documents a reference snapshot in the %s response', (path, method) => {
  expect(JSON.stringify(openAPIDocument.paths?.[path]?.[method]?.responses)).toContain(
    JSON.stringify({
      example: [
        { reference: ['removed-node', 'result'], sourceLabel: '历史代码节点', outputLabel: '结果' }
      ]
    }).slice(1, -1)
  );
});

describe('UpdateAppBodySchema', () => {
  it('rejects workflow fields', () => {
    expect(UpdateAppBodySchema.safeParse({ nodes: [] }).success).toBe(false);
  });
});

describe('CreateAppBodySchema', () => {
  it('accepts canonical workflow payload', () => {
    expect(
      CreateAppBodySchema.safeParse({
        name: 'canonical app',
        type: 'simple',
        nodes: [currentNode],
        edges: [],
        chatConfig: {}
      }).success
    ).toBe(true);
  });

  it('preserves reference snapshots through create request migration', () => {
    const referenceSnapshots = [
      {
        reference: ['deleted-node', 'output'],
        sourceLabel: 'Deleted node'
      }
    ];
    const result = CreateAppRequestBodySchema.parse({
      name: 'snapshot app',
      type: AppTypeEnum.workflow,
      modules: [currentNode],
      edges: [],
      referenceSnapshots
    });

    expect(result.referenceSnapshots).toEqual(referenceSnapshots);
  });

  it('preserves empty scheduled trigger compatibility', () => {
    expect(OpenAPIAppScheduledTriggerConfigSchema.parse({})).toBeUndefined();
  });

  it('validates scheduledTriggerConfig on write boundaries while keeping historical reads tolerant', () => {
    expect(
      AppChatConfigInputSchema.safeParse({
        scheduledTriggerConfig: {
          cronString: '0 */0 * * *',
          timezone: 'Asia/Shanghai',
          defaultPrompt: ''
        }
      }).success
    ).toBe(false);

    expect(
      AppChatConfigInputSchema.safeParse({
        scheduledTriggerConfig: {
          cronString: '0 0 * * *',
          timezone: 'Invalid/Zone',
          defaultPrompt: ''
        }
      }).success
    ).toBe(false);

    expect(
      PublishAppBodySchema.safeParse({
        nodes: [currentNode],
        edges: [],
        chatConfig: {
          scheduledTriggerConfig: {
            cronString: '0 */0 * * *',
            timezone: 'UTC',
            defaultPrompt: ''
          }
        }
      }).success
    ).toBe(false);

    const disabledByEmpty = AppChatConfigInputSchema.parse({
      scheduledTriggerConfig: {
        cronString: '   ',
        timezone: 'Asia/Shanghai',
        defaultPrompt: ''
      }
    });
    expect(disabledByEmpty.scheduledTriggerConfig?.cronString).toBe('');

    const validInput = AppChatConfigInputSchema.parse({
      scheduledTriggerConfig: {
        cronString: '0 */2 * * *',
        timezone: 'Asia/Shanghai',
        defaultPrompt: 'ping'
      }
    });
    expect(validInput.scheduledTriggerConfig).toEqual({
      cronString: '0 */2 * * *',
      timezone: 'Asia/Shanghai',
      defaultPrompt: 'ping'
    });

    // 存量 v4 表达式（含重复周日 0,7、全覆盖 */1、1-7、1-30,L、0-6,7 与 # 约束）重新保存仍合法，v5 专有或旧版不可执行语法写入拒绝以保障回滚兼容。
    for (const legacyCron of [
      '0 9 */1 * 1-5',
      '0 9 1 * 1-7',
      '0 9 * * 0,7',
      '0 9 1-30,L * MON-FRI',
      '0 9 1 * 0-6,7',
      '0 9 1 * MON#2'
    ]) {
      expect(
        AppChatConfigInputSchema.safeParse({
          scheduledTriggerConfig: {
            cronString: legacyCron,
            timezone: 'UTC',
            defaultPrompt: ''
          }
        }).success
      ).toBe(true);
    }
    for (const v5OnlyCron of ['0 H * * *', '0 9 LW * *', '@annually', '0 9 31 2 MON']) {
      expect(
        AppChatConfigInputSchema.safeParse({
          scheduledTriggerConfig: {
            cronString: v5OnlyCron,
            timezone: 'UTC',
            defaultPrompt: ''
          }
        }).success
      ).toBe(false);
    }

    // 历史已落库版本读取仍需容忍脏表达式，避免详情页与版本历史读取报错。
    expect(
      OpenAPIAppChatConfigSchema.safeParse({
        scheduledTriggerConfig: {
          cronString: '0 */0 * * *',
          timezone: 'UTC',
          defaultPrompt: ''
        }
      }).success
    ).toBe(true);
  });

  it('normalizes null optional chat config fields', () => {
    const responseConfig = OpenAPIAppChatConfigSchema.parse({
      variables: null,
      questionGuide: null,
      scheduledTriggerConfig: null
    });
    const inputConfig = AppChatConfigInputSchema.parse({
      questionGuide: null,
      ttsConfig: null
    });

    expect(responseConfig.variables).toBeUndefined();
    expect(responseConfig.questionGuide).toBeUndefined();
    expect(responseConfig.scheduledTriggerConfig).toBeUndefined();
    expect(inputConfig.questionGuide).toBeUndefined();
    expect(inputConfig.ttsConfig).toBeUndefined();
  });

  it('preserves legacy chat model references until the post-deploy backfill finishes', () => {
    const result = CreateAppBodySchema.parse({
      name: 'legacy chat config',
      type: 'simple',
      chatConfig: {
        questionGuide: { open: true, model: 'legacy-llm' },
        ttsConfig: { type: 'model', model: 'legacy-tts', voice: 'alloy' }
      }
    });

    expect(result.chatConfig?.questionGuide?.model).toBe('legacy-llm');
    expect(result.chatConfig?.ttsConfig?.model).toBe('legacy-tts');
  });

  it('migrates legacy workflow before validation', () => {
    const result = CreateAppRequestBodySchema.parse({
      name: 'legacy app',
      type: 'simple',
      modules: [
        {
          ...currentNode,
          inputs: [
            {
              ...currentNode.inputs[0],
              llmModelType: 'chat'
            }
          ]
        },
        {
          nodeId: 'legacy-system-config',
          flowNodeType: 'userGuide',
          name: 'Legacy system config',
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: { _id: 'legacy-chat-config' }
    });

    expect(result.nodes).toHaveLength(1);
    expect(result.nodes?.[0].inputs[0]).not.toHaveProperty('llmModelType');
    expect(result.chatConfig).not.toHaveProperty('_id');
  });

  it('strips unsupported request fields after migration', () => {
    const result = CreateAppRequestBodySchema.parse({
      name: 'app with extra field',
      type: 'simple',
      modules: [currentNode],
      edges: [],
      chatConfig: {},
      unsupported: true
    });

    expect(result).not.toHaveProperty('unsupported');
    expect(result.nodes).toHaveLength(1);
  });

  it('rejects legacy workflow when migration fails instead of creating an empty app', () => {
    const result = CreateAppRequestBodySchema.safeParse({
      name: 'invalid legacy app',
      type: 'simple',
      modules: [{ flowType: 'legacy', moduleId: 'legacy-module' }],
      edges: []
    });

    expect(result.success).toBe(false);
  });
});

describe('PublishAppBodySchema', () => {
  it.each([
    { reference: ['removed-node'] },
    { reference: ['removed-node', ''] },
    { reference: ['', 'result'] }
  ])('rejects a snapshot without both reference IDs ($reference)', ({ reference }) => {
    const referenceSnapshots = [{ reference }];
    const workflow = { nodes: [currentNode], edges: [], referenceSnapshots };
    expect(PublishAppRequestBodySchema.safeParse(workflow).success).toBe(false);
    expect(
      CreateAppRequestBodySchema.safeParse({
        name: 'Invalid snapshot',
        type: 'workflow',
        ...workflow
      }).success
    ).toBe(false);
  });

  it('accepts current NodeIO and strips unknown workflow fields', () => {
    expect(
      PublishAppBodySchema.safeParse({ nodes: [currentNode], edges: [], chatConfig: {} }).success
    ).toBe(true);

    const result = PublishAppBodySchema.parse({
      nodes: [
        {
          ...currentNode,
          unsupportedNodeField: true,
          inputs: [{ ...currentNode.inputs[0], unsupportedInputField: true }]
        }
      ],
      edges: [],
      chatConfig: {}
    });

    expect(result).not.toHaveProperty('nodes.0.unsupportedNodeField');
    expect(result).not.toHaveProperty('nodes.0.inputs.0.unsupportedInputField');
  });

  it('documents toolset App runtime roots without weakening normal workflow validation', () => {
    const toolsetNode = {
      ...currentNode,
      flowNodeType: 'toolSet',
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          toolList: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }]
        }
      }
    };

    expect(PublishAppRequestBodySchema.safeParse({ nodes: [toolsetNode] }).success).toBe(true);
    expect(PublishAppBodySchema.safeParse({ nodes: [toolsetNode] }).success).toBe(false);
  });
});

describe('persisted workflow node tool secrets', () => {
  const parseCreateNode = (node: StoreNodeItemType) =>
    CreateAppRequestBodySchema.safeParse({
      name: 'tool secret app',
      type: 'simple',
      nodes: [node],
      edges: []
    }).success;

  it.each([
    {
      nodeType: 'external MCP tool reference',
      flowNodeType: 'tool',
      toolConfig: {
        mcpTool: { toolId: 'mcp-app/search', headerSecret: { Authorization: { value: 'secret' } } }
      },
      pluginId: undefined
    },
    {
      nodeType: 'external HTTP tool set',
      flowNodeType: 'toolSet',
      toolConfig: {
        httpToolSet: {
          toolId: 'http-app',
          headerSecret: { Authorization: { value: 'secret' } },
          toolList: []
        }
      },
      pluginId: 'http-app'
    }
  ])('rejects a secret on $nodeType', ({ flowNodeType, toolConfig, pluginId }) => {
    const node = {
      ...currentNode,
      flowNodeType,
      pluginId,
      toolConfig
    } as StoreNodeItemType;

    expect(parseCreateNode(node)).toBe(false);
  });

  it.each([
    {
      toolSetKey: 'mcpToolSet',
      config: {
        url: 'https://mcp.example.com',
        headerSecret: { Authorization: { value: 'secret' } },
        toolList: [{ name: 'search', description: 'Search' }]
      }
    },
    {
      toolSetKey: 'httpToolSet',
      config: {
        apiSchemaUrl: 'https://api.example.com/openapi.json',
        headerSecret: { Authorization: { value: 'secret' } },
        toolList: [{ name: 'search', description: 'Search' }]
      }
    }
  ] as const)('keeps a secret on a node-local $toolSetKey', ({ toolSetKey, config }) => {
    const toolConfig = {
      [toolSetKey]: config
    };
    const node = {
      ...currentNode,
      flowNodeType: 'toolSet',
      toolConfig
    } as StoreNodeItemType;

    expect(parseCreateNode(node)).toBe(true);
  });

  it.each([
    {
      toolSetKey: 'mcpToolSet',
      config: {
        url: 'https://mcp.example.com',
        toolList: [
          {
            name: 'search',
            description: 'Search',
            inputSchema: { type: 'object' }
          }
        ]
      }
    },
    {
      toolSetKey: 'httpToolSet',
      config: {
        baseUrl: 'https://api.example.com',
        apiSchemaStr: '{"openapi":"3.0.0"}',
        toolList: [
          {
            name: 'search',
            description: 'Search',
            path: '/search',
            method: 'GET',
            inputSchema: { type: 'object' }
          }
        ]
      }
    }
  ] as const)(
    'rejects a full $toolSetKey runtime config on independent workflow nodes',
    ({ toolSetKey, config }) => {
      const node = {
        ...currentNode,
        flowNodeType: 'toolSet',
        toolConfig: { [toolSetKey]: config }
      } as StoreNodeItemType;

      expect(parseCreateNode(node)).toBe(false);
    }
  );

  it.each([
    {
      appType: 'toolSet',
      toolSetKey: 'mcpToolSet',
      config: {
        url: 'https://mcp.example.com',
        headerSecret: { Authorization: { value: 'secret' } },
        toolList: [
          {
            name: 'search',
            description: 'Search',
            inputSchema: { type: 'object' },
            unsupportedToolField: true
          }
        ],
        unsupportedRuntimeField: true
      }
    },
    {
      appType: 'httpToolSet',
      toolSetKey: 'httpToolSet',
      config: {
        baseUrl: 'https://api.example.com',
        apiSchemaStr: '{"openapi":"3.0.0"}',
        headerSecret: { Authorization: { value: 'secret' } },
        toolList: [
          {
            name: 'search',
            description: 'Search',
            path: '/search',
            method: 'GET',
            inputSchema: { type: 'object' }
          }
        ],
        unsupportedRuntimeField: true
      }
    }
  ] as const)(
    'accepts and cleans a full $toolSetKey runtime config on its source App root',
    ({ appType, toolSetKey, config }) => {
      const result = CreateAppRequestBodySchema.safeParse({
        name: 'toolset app',
        type: appType,
        nodes: [
          {
            ...currentNode,
            flowNodeType: 'toolSet',
            toolConfig: { [toolSetKey]: config }
          }
        ],
        edges: []
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      const parsedConfig = result.data.nodes?.[0].toolConfig?.[toolSetKey];
      expect(parsedConfig).not.toHaveProperty('unsupportedRuntimeField');
      expect(parsedConfig?.toolList?.[0]).not.toHaveProperty('unsupportedToolField');
    }
  );

  it.each([
    {
      appType: 'httpToolSet',
      toolSetKey: 'mcpToolSet',
      config: {
        url: 'https://mcp.example.com',
        toolList: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }]
      }
    },
    {
      appType: 'toolSet',
      toolSetKey: 'httpToolSet',
      config: {
        toolList: [
          {
            name: 'search',
            description: 'Search',
            path: '/search',
            method: 'GET',
            inputSchema: { type: 'object' }
          }
        ]
      }
    }
  ] as const)(
    'rejects a full $toolSetKey config on a mismatched source App',
    ({ appType, toolSetKey, config }) => {
      expect(
        CreateAppRequestBodySchema.safeParse({
          name: 'mismatched toolset app',
          type: appType,
          nodes: [
            {
              ...currentNode,
              flowNodeType: 'toolSet',
              toolConfig: { [toolSetKey]: config }
            }
          ],
          edges: []
        }).success
      ).toBe(false);
    }
  );

  it('rejects a full MCP runtime config outside the source App root node', () => {
    expect(
      CreateAppRequestBodySchema.safeParse({
        name: 'toolset app',
        type: 'toolSet',
        nodes: [
          currentNode,
          {
            ...currentNode,
            nodeId: 'toolset-2',
            flowNodeType: 'toolSet',
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [
                  { name: 'search', description: 'Search', inputSchema: { type: 'object' } }
                ]
              }
            }
          }
        ],
        edges: []
      }).success
    ).toBe(false);
  });
});

describe('legacy chat model input schemas', () => {
  it('keeps modelId optional in parsed configuration types', () => {
    // 显式类型赋值让类型检查覆盖字段可省略性，运行时同时验证缺省字段不会被补出。
    const questionGuide: z.infer<typeof AppQuestionGuideInputSchema> = { open: true };
    const ttsConfig: z.infer<typeof AppTTSConfigInputSchema> = { type: 'model' };
    expect(AppQuestionGuideInputSchema.parse(questionGuide)).toStrictEqual(questionGuide);
    expect(AppTTSConfigInputSchema.parse(ttsConfig)).toStrictEqual(ttsConfig);
  });

  it.each([null, undefined])('normalizes empty modelId (%s) to undefined', (modelId) => {
    expect(AppQuestionGuideInputSchema.parse({ open: true, modelId }).modelId).toBeUndefined();
    expect(AppTTSConfigInputSchema.parse({ type: 'model', modelId }).modelId).toBeUndefined();
  });

  it.each([42, false, {}, []])('rejects invalid modelId (%j)', (modelId) => {
    expect(AppQuestionGuideInputSchema.safeParse({ open: true, modelId }).success).toBe(false);
    expect(AppTTSConfigInputSchema.safeParse({ type: 'model', modelId }).success).toBe(false);
  });

  it('preserves deprecated model references for runtime compatibility', () => {
    expect(AppQuestionGuideInputSchema.parse({ open: true, model: 'legacy-llm' })).toMatchObject({
      model: 'legacy-llm'
    });
    expect(
      AppTTSConfigInputSchema.parse({ type: 'model', model: 'legacy-tts', voice: 'alloy' })
    ).toMatchObject({ model: 'legacy-tts' });
  });

  it('keeps canonical modelId references unchanged', () => {
    expect(AppQuestionGuideInputSchema.parse({ open: true, modelId: 'llm-id' })).toMatchObject({
      modelId: 'llm-id'
    });
    expect(
      AppTTSConfigInputSchema.parse({ type: 'model', modelId: 'tts-id', voice: 'alloy' })
    ).toMatchObject({ modelId: 'tts-id' });
  });
});

describe('App, folder, tool, toolSet, and chat controller enum read/write boundaries', () => {
  it('enforces write-strict enums and preserves CreateAppToolReferenceSchema.strict()', () => {
    expect(
      CreateAppBodySchema.safeParse({
        name: 'bad type',
        type: 'future_app_type'
      }).success
    ).toBe(false);
    expect(UpdateAppBodySchema.safeParse({ type: 'future_app_type' }).success).toBe(false);
    expect(AppTTSConfigInputSchema.safeParse({ type: 'future_tts' }).success).toBe(false);
    expect(
      GetReferencedAppsQuerySchema.safeParse({
        resourceType: 'future_resource',
        resourceId: '68ad85a7463006c963799a05'
      }).success
    ).toBe(false);
    expect(
      CreateAppFolderBodySchema.safeParse({ name: 'bad', type: AppTypeEnum.simple }).success
    ).toBe(false);
    expect(CreateAppFolderBodySchema.safeParse({ name: 'ok', type: 'toolFolder' }).success).toBe(
      true
    );
    expect(GetAppFolderPathQuerySchema.safeParse({ type: 'ancestors' }).success).toBe(false);
    expect(GetToolPathQuerySchema.safeParse({ type: 'ancestors' }).success).toBe(false);

    // CreateAppBodyBaseSchema.chatConfig 移除 .strict() 后应剔除未知字段而非整体拒收。
    const parsedCreate = CreateAppBodySchema.parse({
      name: 'tolerant chatConfig',
      type: AppTypeEnum.simple,
      chatConfig: { welcomeText: 'hi', futureChatField: true }
    });
    expect(parsedCreate.chatConfig).toEqual({ welcomeText: 'hi' });
  });

  it('degrades unknown app type, version, and ttsConfig.type safely across OpenAPI read schemas', () => {
    const appId = '64a000000000000000000001';
    const teamId = '64a000000000000000000002';
    const tmbId = '64a000000000000000000003';
    const permission = {
      role: 0,
      isOwner: true,
      hasManagePer: true,
      hasWritePer: true,
      hasReadPer: true,
      hasManageRole: true,
      hasWriteRole: true,
      hasReadRole: true,
      hasReadChatLogPer: true,
      hasReadChatLogRole: true
    };
    const listItem = AppListItemSchema.parse({
      _id: appId,
      tmbId,
      avatar: '/a.png',
      type: 'future_app_type',
      name: 'Future App',
      intro: '',
      createTime: '2026-01-01T00:00:00.000Z',
      updateTime: '2026-01-01T00:00:00.000Z',
      permission,
      sourceMember: { name: 'Owner', avatar: '/u.png', status: 'active' },
      private: false
    });
    expect(listItem.type).toBe(UNKNOWN_ENUM_VALUE);

    const detail = GetAppDetailResponseSchema.parse({
      _id: appId,
      teamId,
      tmbId,
      name: 'Future Detail',
      type: 'future_app_type',
      version: 'v3',
      avatar: '/a.png',
      intro: '',
      updateTime: '2026-01-01T00:00:00.000Z',
      chatConfig: {
        ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
      },
      permission
    });
    expect(detail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(detail.version).toBeUndefined();
    expect(detail.chatConfig.ttsConfig?.type).toBe('none');
    expect(
      OpenAPIAppChatConfigReadSchema.parse({ ttsConfig: { type: 'future_tts' } }).ttsConfig?.type
    ).toBe('none');
    expect(
      OpenAPIAppChatConfigSchema.safeParse({ ttsConfig: { type: 'future_tts' } }).success
    ).toBe(false);

    expect(GetToolSetChildrenResponseSchema.parse({ type: 'future_toolset', tools: [] }).type).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(
      ToolSetListItemSchema.parse({
        id: 't1',
        avatar: '/t.png',
        name: 'Tool 1',
        intro: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        templateType: FlowNodeTemplateTypeEnum.teamApp,
        appType: 'future_toolset',
        isTool: true,
        isFolder: false
      }).appType
    ).toBe(UNKNOWN_ENUM_VALUE);

    const initChat = InitChatResponseSchema.parse({
      chatId: 'chat-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      appId,
      title: 'Hello',
      app: {
        name: 'Future App',
        intro: '',
        type: 'future_app_type',
        pluginInputs: [],
        chatConfig: {
          ttsConfig: { type: 'future_tts' }
        }
      }
    });
    expect(initChat.app.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(initChat.app.chatConfig?.ttsConfig?.type).toBe('none');

    const initOutLink = InitOutLinkChatResponseSchema.parse({
      branding: { enabled: false, showBrand: false },
      uploadLimits: { maxUploadFileSize: 50, maxUploadFileCount: 10 },
      chatId: 'chat-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      appId,
      title: 'Share',
      app: {
        name: 'Future Shared App',
        intro: '',
        type: 'future_app_type',
        pluginInputs: [],
        chatConfig: {
          ttsConfig: { type: 'future_tts' }
        }
      }
    });
    expect(initOutLink.app.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(initOutLink.app.chatConfig?.ttsConfig?.type).toBe('none');
  });
});

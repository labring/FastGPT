import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { AppVersionRepository } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import {
  SystemPluginToolReadSchema,
  type SystemPluginToolDTO,
  type SystemPluginToolRepository
} from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  SystemToolSecretMaskedValue,
  SystemToolSystemSecretStatusEnum
} from '@fastgpt/global/core/app/tool/systemTool/constants';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { PluginStatusEnum, type PluginStatusType } from '@fastgpt/global/core/plugin/type';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import { resetDalRepoOverrides } from '../../../../utils/dalRepoMock';

const mocks = vi.hoisted(() => ({
  listTools: vi.fn(),
  listPluginVersions: vi.fn(),
  getTool: vi.fn(),
  findByPluginId: vi.fn<SystemPluginToolRepository['findByPluginId']>(),
  findByPluginIds: vi.fn<SystemPluginToolRepository['findByPluginIds']>(),
  listAllSystemTools: vi.fn<SystemPluginToolRepository['listAll']>(),
  listNonAutoSaveNamesByAppId: vi.fn<AppVersionRepository['listNonAutoSaveNamesByAppId']>(),
  findAppById: vi.fn<AppRepository['findById']>(),
  getAppLatestVersion: vi.fn(),
  getAppVersionById: vi.fn(),
  checkIsLatestVersion: vi.fn()
}));

const { appOverrides, systemToolOverrides, appVersionOverrides } = vi.hoisted(
  (): {
    appOverrides: Partial<Pick<AppRepository, 'findById'>>;
    systemToolOverrides: Partial<
      Pick<SystemPluginToolRepository, 'findByPluginId' | 'findByPluginIds' | 'listAll'>
    >;
    appVersionOverrides: Partial<Pick<AppVersionRepository, 'listNonAutoSaveNamesByAppId'>>;
  } => ({ appOverrides: {}, systemToolOverrides: {}, appVersionOverrides: {} })
);

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: {
    listTools: mocks.listTools,
    listPluginVersions: mocks.listPluginVersions,
    getTool: mocks.getTool
  },
  withPluginClientLocale: (_lang: string | undefined, fn: () => Promise<unknown>) => fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../../utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withApp = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appOverrides
  });
  const withSystemTool = createDalRepoContainerMock({
    actual: withApp,
    tokenName: 'SystemPluginToolRepository',
    overrides: systemToolOverrides
  });
  return createDalRepoContainerMock({
    actual: withSystemTool,
    tokenName: 'AppVersionRepository',
    overrides: appVersionOverrides
  });
});

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion,
  getAppVersionById: mocks.getAppVersionById,
  checkIsLatestVersion: mocks.checkIsLatestVersion
}));

import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';

const createPluginTool = ({
  pluginId,
  name,
  tags = [],
  hasSecret = false,
  source = 'system'
}: {
  pluginId: string;
  name: string;
  tags?: string[];
  hasSecret?: boolean;
  source?: string;
}) => ({
  source,
  isToolset: false,
  hasSecret,
  type: 'tool',
  name: { en: name, 'zh-CN': name },
  description: { en: `${name} intro`, 'zh-CN': `${name} intro` },
  pluginId,
  version: '1.0.0',
  etag: `${pluginId}-etag`,
  icon: `${pluginId}.svg`,
  tags
});

const createSystemToolDto = (
  overrides: Partial<SystemPluginToolDTO> & Pick<SystemPluginToolDTO, 'pluginId'>
): SystemPluginToolDTO => ({
  _id: createEntityId(),
  status: PluginStatusEnum.Normal,
  originCost: 0,
  currentCost: 0,
  hasTokenFee: false,
  systemKeyCost: 0,
  ...overrides
});

const createToolConfig = ({
  pluginId,
  pluginOrder,
  tags,
  secretsVal,
  status
}: {
  pluginId: string;
  pluginOrder: number;
  tags: string[];
  secretsVal?: Record<string, unknown>;
  status?: PluginStatusType;
}): SystemPluginToolDTO =>
  createSystemToolDto({
    pluginId: `systemTool-${pluginId}`,
    pluginOrder,
    status: status ?? PluginStatusEnum.Normal,
    ...(secretsVal !== undefined ? { secretsVal } : {}),
    customConfig: {
      name: pluginId,
      version: '1.0.0',
      tags
    }
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findByPluginId.mockResolvedValue(null);
  mocks.findByPluginIds.mockResolvedValue([]);
  mocks.listAllSystemTools.mockResolvedValue([]);
  mocks.listNonAutoSaveNamesByAppId.mockResolvedValue([]);
  appOverrides.findById = mocks.findAppById;
  systemToolOverrides.findByPluginId = mocks.findByPluginId;
  systemToolOverrides.findByPluginIds = mocks.findByPluginIds;
  systemToolOverrides.listAll = mocks.listAllSystemTools;
  appVersionOverrides.listNonAutoSaveNamesByAppId = mocks.listNonAutoSaveNamesByAppId;
});

afterEach(() => {
  resetDalRepoOverrides(appOverrides);
  resetDalRepoOverrides(systemToolOverrides);
  resetDalRepoOverrides(appVersionOverrides);
});

describe('SystemToolRepo.getSystemToolList', () => {
  it('sorts by tag matched count before plugin order when tags are provided', async () => {
    mocks.listTools.mockResolvedValue([
      createPluginTool({ pluginId: 'low-order-single-match', name: 'Low order single match' }),
      createPluginTool({ pluginId: 'high-order-two-match', name: 'High order two match' }),
      createPluginTool({ pluginId: 'second-order-single-match', name: 'Second order single match' })
    ]);
    mocks.listAllSystemTools.mockResolvedValue([
      createToolConfig({
        pluginId: 'low-order-single-match',
        pluginOrder: 1,
        tags: ['search']
      }),
      createToolConfig({
        pluginId: 'high-order-two-match',
        pluginOrder: 100,
        tags: ['search', 'finance']
      }),
      createToolConfig({
        pluginId: 'second-order-single-match',
        pluginOrder: 2,
        tags: ['search']
      })
    ]);

    const tools = await SystemToolRepo.getInstance().getSystemToolList({
      tags: ['search', 'custom-tag', 'finance']
    });

    expect(mocks.listTools).toHaveBeenCalledWith({
      op: undefined,
      sources: undefined,
      tags: ['search', 'finance']
    });
    expect(tools.map((tool) => tool.id)).toEqual([
      'systemTool-high-order-two-match',
      'systemTool-low-order-single-match',
      'systemTool-second-order-single-match'
    ]);
  });

  it('merges configured workflow tools with system tools', async () => {
    mocks.listTools.mockResolvedValue([createPluginTool({ pluginId: 'normal', name: 'Normal' })]);
    const workflowConfig = createToolConfig({ pluginId: 'workflow', pluginOrder: 0, tags: [] });
    mocks.listAllSystemTools.mockResolvedValue([
      {
        ...workflowConfig,
        customConfig: { ...workflowConfig.customConfig, associatedPluginId: 'app-1' }
      }
    ]);

    const tools = await SystemToolRepo.getInstance().getSystemToolList({ sources: ['system'] });

    expect(tools.map((tool) => tool.id)).toEqual(['systemTool-normal', 'systemTool-workflow']);
  });

  it('keeps list plugin metadata unchanged across UI locales', async () => {
    const name = { en: 'Search', 'zh-CN': '搜索' };
    const intro = { en: 'Find documents', 'zh-CN': '查找文档' };
    const readmeUrls = { en: 'https://example.com/en.md', 'zh-CN': 'https://example.com/zh.md' };
    mocks.listTools.mockResolvedValue([
      {
        ...createPluginTool({ pluginId: 'search', name: 'Search' }),
        name,
        description: intro,
        readmeUrls
      }
    ]);
    mocks.listAllSystemTools.mockResolvedValue([]);

    const repo = SystemToolRepo.getInstance();
    const english = await repo.getSystemToolList({ lang: 'en' });
    const chinese = await repo.getSystemToolList({ lang: 'zh-CN' });

    expect(english[0]).toMatchObject({ name, intro, readmeUrls });
    expect(chinese[0]).toMatchObject({ name, intro, readmeUrls });
  });

  it('keeps plugin order sorting when no tags are provided', async () => {
    mocks.listTools.mockResolvedValue([
      createPluginTool({ pluginId: 'third', name: 'Third' }),
      createPluginTool({ pluginId: 'first', name: 'First' }),
      createPluginTool({ pluginId: 'second', name: 'Second' })
    ]);
    mocks.listAllSystemTools.mockResolvedValue([
      createToolConfig({ pluginId: 'third', pluginOrder: 3, tags: [] }),
      createToolConfig({ pluginId: 'first', pluginOrder: 1, tags: [] }),
      createToolConfig({ pluginId: 'second', pluginOrder: 2, tags: [] })
    ]);

    const tools = await SystemToolRepo.getInstance().getSystemToolList({});

    expect(tools.map((tool) => tool.id)).toEqual([
      'systemTool-first',
      'systemTool-second',
      'systemTool-third'
    ]);
  });

  it('sets system secret status from list hasSecret and saved secrets', async () => {
    mocks.listTools.mockResolvedValue([
      createPluginTool({ pluginId: 'no-secret', name: 'No secret' }),
      createPluginTool({ pluginId: 'need-secret', name: 'Need secret', hasSecret: true }),
      createPluginTool({
        pluginId: 'configured-secret',
        name: 'Configured secret',
        hasSecret: true
      })
    ]);
    mocks.listAllSystemTools.mockResolvedValue([
      createToolConfig({ pluginId: 'no-secret', pluginOrder: 1, tags: [] }),
      createToolConfig({ pluginId: 'need-secret', pluginOrder: 2, tags: [] }),
      createToolConfig({
        pluginId: 'configured-secret',
        pluginOrder: 3,
        tags: [],
        secretsVal: { apiKey: 'configured' }
      })
    ]);

    const tools = await SystemToolRepo.getInstance().getSystemToolList({});
    const statusMap = new Map(tools.map((tool) => [tool.id, tool.systemSecretStatus]));

    expect(statusMap.get('systemTool-no-secret')).toBe(SystemToolSystemSecretStatusEnum.none);
    expect(statusMap.get('systemTool-need-secret')).toBe(
      SystemToolSystemSecretStatusEnum.unconfigured
    );
    expect(statusMap.get('systemTool-configured-secret')).toBe(
      SystemToolSystemSecretStatusEnum.configured
    );
    expect(mocks.getTool).not.toHaveBeenCalled();
  });

  it('keeps debug tools visible as normal even when system config is soon offline', async () => {
    mocks.listTools.mockResolvedValue([
      createPluginTool({
        pluginId: 'getTime',
        name: 'Get Time',
        hasSecret: true,
        source: 'debug:tmbId:tmb-1'
      })
    ]);
    mocks.listAllSystemTools.mockResolvedValue([
      createToolConfig({
        pluginId: 'getTime',
        pluginOrder: 1,
        tags: [],
        status: PluginStatusEnum.SoonOffline,
        secretsVal: { apiKey: 'production-secret' }
      })
    ]);

    const tools = await SystemToolRepo.getInstance().getSystemToolList({
      sources: ['system', 'debug:tmbId:tmb-1']
    });

    expect(tools[0]).toMatchObject({
      id: 'systemTool-getTime',
      source: 'debug:tmbId:tmb-1',
      status: PluginStatusEnum.Normal
    });
    expect(tools[0].hasSystemSecret).toBe(false);
  });
});

describe('SystemToolRepo.getSystemToolDetail', () => {
  it('keeps the full child ID in detail and display lookups even if the first segment also exists', async () => {
    const pluginId = 'systemTool-search/catalog/search';
    const source = 'teamId:team-1';
    const name = { en: 'Catalog search', 'zh-CN': '目录搜索' };
    const toolset = {
      ...createPluginTool({ pluginId: 'search', name: 'Search', source }),
      isToolset: true,
      children: [
        { id: 'catalog', name: { en: 'Catalog' } },
        { id: 'catalog/search', name }
      ]
    };
    mocks.getTool.mockResolvedValueOnce(toolset);
    mocks.listTools.mockResolvedValueOnce([toolset]);

    const repo = SystemToolRepo.getInstance();
    await expect(repo.getSystemToolDetail({ pluginId, source })).resolves.toMatchObject({
      id: pluginId,
      name,
      isToolSet: false
    });
    await expect(repo.getSystemToolDisplayInfo({ pluginId, source })).resolves.toMatchObject({
      id: pluginId,
      name,
      isToolSet: false
    });
    expect(mocks.getTool).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'search' }));
  });

  it('returns app version id and label for workflow tools', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-workflow-tool',
        status: 'Normal',
        currentCost: 0,
        hasTokenFee: true,
        systemKeyCost: 0,
        pluginOrder: 0,
        originCost: 0,
        customConfig: {
          name: 'Workflow Tool',
          avatar: 'configured-workflow-tool.svg',
          intro: 'Workflow intro',
          version: 'workflow-version',
          tags: [],
          associatedPluginId: 'app-id',
          author: 'Custom Author',
          userGuide: 'Guide'
        }
      })
    );
    mocks.findAppById.mockResolvedValue({ _id: 'app-id', avatar: 'app.svg' } as any);
    mocks.getAppLatestVersion.mockResolvedValue({
      versionId: 'latest-version',
      versionName: 'Latest Version',
      nodes: [
        {
          nodeId: 'plugin-input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          name: 'Plugin Input',
          inputs: [
            {
              key: 'query',
              label: 'Query',
              valueType: WorkflowIOValueTypeEnum.string,
              toolDescription: 'Search query',
              defaultToAgentGenerated: true,
              required: true,
              renderTypeList: [FlowNodeInputTypeEnum.input]
            },
            {
              key: 'internal',
              label: 'Internal',
              valueType: WorkflowIOValueTypeEnum.string,
              defaultValue: 'internal default',
              renderTypeList: [FlowNodeInputTypeEnum.hidden]
            }
          ],
          outputs: []
        },
        {
          nodeId: 'plugin-output',
          flowNodeType: FlowNodeTypeEnum.pluginOutput,
          name: 'Plugin Output',
          inputs: [
            {
              key: 'result',
              label: 'Result',
              valueType: WorkflowIOValueTypeEnum.string,
              description: 'Search result',
              required: true,
              renderTypeList: [FlowNodeInputTypeEnum.input]
            }
          ],
          outputs: []
        }
      ]
    });
    mocks.checkIsLatestVersion.mockResolvedValue(true);

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-workflow-tool'
    });

    expect(tool.author).toBe('Custom Author');
    expect(tool.avatar).toBe('configured-workflow-tool.svg');
    expect(tool.hasTokenFee).toBe(true);
    expect(tool.version).toBe('latest-version');
    expect(tool.versionLabel).toBe('Latest Version');
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: {
        query: {
          type: 'string',
          title: 'Query',
          description: 'Search query',
          toolDescription: 'Search query',
          isToolParam: true,
          'x-fastgpt-node-input': {
            valueType: WorkflowIOValueTypeEnum.string,
            toolDescription: 'Search query',
            renderTypeList: [FlowNodeInputTypeEnum.input]
          }
        },
        internal: {
          type: 'string',
          title: 'Internal',
          description: 'Internal',
          default: 'internal default',
          'x-fastgpt-node-input': {
            valueType: WorkflowIOValueTypeEnum.string,
            defaultValue: 'internal default',
            renderTypeList: [FlowNodeInputTypeEnum.hidden]
          }
        }
      },
      required: ['query']
    });
    expect(tool.outputSchema).toEqual({
      type: 'object',
      properties: {
        result: {
          type: 'string',
          title: 'Result',
          description: 'Search result',
          'x-fastgpt-node-output': {
            type: 'static',
            valueType: WorkflowIOValueTypeEnum.string
          }
        }
      },
      required: ['result']
    });
    expect(tool).not.toHaveProperty('inputs');
    expect(tool).not.toHaveProperty('outputs');
  });

  it('returns plugin client schemas directly for system tools', async () => {
    const inputSchema = {
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name' }
      },
      required: ['city']
    };
    const outputSchema = {
      type: 'object',
      properties: {
        weather: { type: 'string' }
      }
    };
    const secretSchema = {
      type: 'object',
      properties: {
        apiKey: { type: 'string', isSecret: true }
      },
      required: ['apiKey']
    };

    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        status: 'Normal',
        currentCost: 1,
        hasTokenFee: false,
        systemKeyCost: 2,
        customConfig: {}
      })
    );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: true,
      name: { en: 'Weather', 'zh-CN': '天气' },
      description: { en: 'Weather intro', 'zh-CN': '天气简介' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: [],
      inputSchema,
      outputSchema,
      secretSchema,
      children: [
        {
          id: 'forecast',
          name: { en: 'Forecast', 'zh-CN': '预报' },
          description: { en: 'Forecast intro', 'zh-CN': '预报简介' },
          inputSchema,
          outputSchema
        }
      ]
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-weather'
    });

    expect(tool.inputSchema).toBe(inputSchema);
    expect(tool.outputSchema).toBe(outputSchema);
    expect(tool.secretSchema).toBe(secretSchema);
    expect(tool.children?.[0]).toMatchObject({
      id: 'forecast',
      inputSchema,
      outputSchema
    });
    expect(tool).not.toHaveProperty('inputs');
    expect(tool).not.toHaveProperty('outputs');
    expect(tool).not.toHaveProperty('secrets');
  });

  it('keeps detail plugin metadata unchanged across UI locales', async () => {
    const name = { en: 'Search', 'zh-CN': '搜索' };
    const intro = { en: 'Find documents', 'zh-CN': '查找文档' };
    const childName = { en: 'Search pages', 'zh-CN': '搜索页面' };
    const childDescription = { en: 'Search page index', 'zh-CN': '搜索页面索引' };
    const readmeUrls = { en: 'https://example.com/en.md', 'zh-CN': 'https://example.com/zh.md' };
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-search',
        currentCost: 0,
        hasTokenFee: false,
        systemKeyCost: 0,
        customConfig: {}
      })
    );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: true,
      name,
      description: intro,
      readmeUrls,
      readmeUrl: 'https://example.com/legacy.md',
      pluginId: 'search',
      version: '1.0.0',
      icon: 'search.svg',
      tags: [],
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      children: [
        {
          id: 'pages',
          name: childName,
          description: childDescription,
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: {} }
        }
      ]
    });

    const repo = SystemToolRepo.getInstance();
    const english = await repo.getSystemToolDetail({ pluginId: 'systemTool-search', lang: 'en' });
    const chinese = await repo.getSystemToolDetail({
      pluginId: 'systemTool-search',
      lang: 'zh-CN'
    });

    expect(english).toMatchObject({ name, intro, readmeUrls });
    expect(english.readmeUrl).toBe('https://example.com/legacy.md');
    expect(english.children?.[0]).toMatchObject({
      name: childName,
      description: childDescription
    });
    expect(chinese).toMatchObject({ name, intro, readmeUrls });
    expect(chinese.children?.[0]).toMatchObject({
      name: childName,
      description: childDescription
    });
  });

  it('uses the parent tool secret for toolset child details', async () => {
    const parentSecrets = { apiKey: 'parent-secret' };
    mocks.findByPluginId
      .mockResolvedValueOnce(
        createSystemToolDto({
          pluginId: 'systemTool-weather/forecast',
          currentCost: 1,
          systemKeyCost: 2,
          secretsVal: { apiKey: 'stale-child-secret' },
          customConfig: {}
        })
      )
      .mockResolvedValueOnce(
        createSystemToolDto({
          pluginId: 'systemTool-weather',
          secretsVal: parentSecrets,
          customConfig: {}
        })
      );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: true,
      name: { en: 'Weather', 'zh-CN': '天气' },
      description: { en: 'Weather intro', 'zh-CN': '天气简介' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: [],
      hasSecret: true,
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', isSecret: true } }
      },
      children: [
        {
          id: 'forecast',
          name: { en: 'Forecast', 'zh-CN': '预报' },
          description: { en: 'Forecast intro', 'zh-CN': '预报简介' }
        }
      ]
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-weather/forecast'
    });

    expect(tool.secretsVal).toEqual(parentSecrets);
    expect(tool.hasSystemSecret).toBe(true);
  });

  it('masks configured system secrets for administrator details', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        secretsVal: { apiKey: { secret: encryptSecret('production-secret') } },
        customConfig: {}
      })
    );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: false,
      name: { en: 'Weather', 'zh-CN': '天气' },
      description: { en: 'Weather intro', 'zh-CN': '天气简介' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: [],
      hasSecret: true,
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', isSecret: true } }
      }
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-weather',
      maskSecrets: true
    });

    expect(tool.secretsVal).toEqual({ apiKey: SystemToolSecretMaskedValue });
  });

  it('masks legacy inputListVal values without exposing the plaintext', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        inputListVal: { apiKey: 'legacy-secret' },
        customConfig: {}
      })
    );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: false,
      name: { en: 'Weather', 'zh-CN': '天气' },
      description: { en: 'Weather intro', 'zh-CN': '天气简介' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: [],
      hasSecret: true,
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', isSecret: true } }
      }
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-weather',
      maskSecrets: true
    });

    expect(tool.secretsVal).toEqual({ apiKey: SystemToolSecretMaskedValue });
  });

  it('treats an explicit null parent secret as disabled for toolset children', async () => {
    mocks.findByPluginId
      .mockResolvedValueOnce(
        createSystemToolDto({
          pluginId: 'systemTool-weather/forecast',
          secretsVal: { apiKey: 'stale-child-secret' },
          customConfig: {}
        })
      )
      .mockResolvedValueOnce(
        createSystemToolDto({
          pluginId: 'systemTool-weather',
          secretsVal: null,
          customConfig: {}
        })
      );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: true,
      name: { en: 'Weather', 'zh-CN': '天气' },
      description: { en: 'Weather intro', 'zh-CN': '天气简介' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: [],
      hasSecret: true,
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', isSecret: true } }
      },
      children: [
        {
          id: 'forecast',
          name: { en: 'Forecast', 'zh-CN': '预报' },
          description: { en: 'Forecast intro', 'zh-CN': '预报简介' }
        }
      ]
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-weather/forecast'
    });

    expect(tool.secretsVal).toBeUndefined();
    expect(tool.hasSystemSecret).toBe(false);
  });

  it('hides configured system secrets from debug details', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        secretsVal: { apiKey: 'production-secret' },
        customConfig: {}
      })
    );
    mocks.getTool.mockResolvedValue({
      source: 'debug:tmbId:tmb-1',
      isToolset: false,
      name: { en: 'Weather', 'zh-CN': '天气' },
      description: { en: 'Weather intro', 'zh-CN': '天气简介' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: [],
      hasSecret: true,
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', isSecret: true } }
      }
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-weather',
      source: 'debug:tmbId:tmb-1'
    });

    expect(tool.hasSystemSecret).toBe(false);
    expect(tool.secretsVal).toBeUndefined();
    expect(tool.systemSecretStatus).toBe(SystemToolSystemSecretStatusEnum.unconfigured);
  });

  it('omits null schemas returned by plugin client', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-perplexity',
        status: 'Normal',
        currentCost: 0,
        hasTokenFee: false,
        systemKeyCost: 0,
        customConfig: {}
      })
    );
    mocks.findByPluginIds.mockResolvedValue([]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: true,
      name: { en: 'Perplexity' },
      description: { en: 'Perplexity intro' },
      pluginId: 'perplexity',
      version: '0.0.1',
      icon: 'perplexity.svg',
      tags: [],
      inputSchema: null,
      outputSchema: null,
      secretSchema: null,
      children: [
        {
          id: 'search',
          name: { en: 'Search' },
          description: { en: 'Search intro' },
          inputSchema: null,
          outputSchema: null
        }
      ]
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: 'systemTool-perplexity'
    });

    expect(tool).not.toHaveProperty('inputSchema');
    expect(tool).not.toHaveProperty('outputSchema');
    expect(tool).not.toHaveProperty('secretSchema');
    expect(tool.children?.[0]).not.toHaveProperty('inputSchema');
    expect(tool.children?.[0]).not.toHaveProperty('outputSchema');
  });

  it.each([
    {
      name: 'plugin_not_found error code without HTTP status',
      error: Object.assign(new Error('Failed to get tool detail'), {
        code: 'plugin.runtime.plugin_not_found'
      }),
      includeDisabled: false
    },
    {
      name: 'legacy HTTP 404 without structured error code',
      error: Object.assign(new Error('Failed to get tool detail'), {
        status: 404
      }),
      includeDisabled: false
    },
    {
      name: 'includeDisabled retained detail HTTP 404',
      error: Object.assign(new Error('Failed to get tool detail'), {
        status: 404,
        code: 'plugin.runtime.plugin_not_found'
      }),
      includeDisabled: true
    }
  ])(
    'maps plugin client 404 ($name) to PluginErrEnum.unExist',
    async ({ error, includeDisabled }) => {
      mocks.findByPluginId.mockResolvedValue(null);
      mocks.getTool.mockRejectedValueOnce(error);

      await expect(
        SystemToolRepo.getInstance().getSystemToolDetail({
          pluginId: 'commercial-missing-tool',
          lang: 'en',
          includeDisabled
        })
      ).rejects.toBe(PluginErrEnum.unExist);
    }
  );

  it.each([
    {
      name: 'HTTP 500 server error',
      error: Object.assign(new Error('Failed to get tool detail'), { status: 500 })
    },
    {
      name: 'HTTP 401 unauthorized error',
      error: Object.assign(new Error('Unauthorized'), { status: 401 })
    },
    {
      name: 'other plugin error code without HTTP status',
      error: Object.assign(new Error('Plugin runtime error'), {
        code: 'plugin.runtime.bad_gateway'
      })
    },
    {
      name: 'network timeout error',
      error: Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' })
    },
    {
      name: 'plain error without status or error code',
      error: new Error('Failed to get tool detail')
    }
  ])('propagates non-404 errors ($name) unchanged', async ({ error }) => {
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.getTool.mockRejectedValueOnce(error);

    await expect(
      SystemToolRepo.getInstance().getSystemToolDetail({
        pluginId: 'commercial-missing-tool',
        lang: 'en'
      })
    ).rejects.toBe(error);
  });
});

describe('SystemToolRepo.getSystemToolWorkflowRuntime', () => {
  it('rejects uninstalled workflow tools before loading app version', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'commercial-workflow-tool',
        status: PluginStatusEnum.Offline,
        currentCost: 2,
        customConfig: {
          name: 'Workflow Tool',
          avatar: 'workflow.svg',
          associatedPluginId: 'app-id'
        }
      })
    );

    await expect(
      SystemToolRepo.getInstance().getSystemToolWorkflowRuntime({
        pluginId: 'commercial-workflow-tool',
        version: 'version-id'
      })
    ).rejects.toBe(PluginErrEnum.unExist);

    expect(mocks.getAppVersionById).not.toHaveBeenCalled();
  });

  it('keeps running a linked legacy workflow while its published version is being migrated', async () => {
    const pluginId = 'commercial-legacy';
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId,
        customConfig: { name: 'Legacy', associatedPluginId: 'app-id' }
      })
    );
    const nodes = [
      { nodeId: 'start', flowNodeType: FlowNodeTypeEnum.pluginInput, inputs: [], outputs: [] }
    ];
    mocks.getAppVersionById.mockResolvedValueOnce({ nodes, edges: [] });

    const runtime = await SystemToolRepo.getInstance().getSystemToolWorkflowRuntime({ pluginId });
    expect(runtime.nodes).toEqual(nodes);
  });

  it('returns workflow app chatConfig for runtime variable initialization', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'commercial-workflow-tool',
        currentCost: 2,
        systemKeyCost: 3,
        hasTokenFee: true,
        customConfig: {
          name: 'Workflow Tool',
          avatar: 'workflow.svg',
          associatedPluginId: 'app-id'
        }
      })
    );
    mocks.getAppVersionById.mockResolvedValue({
      versionId: 'version-id',
      nodes: [],
      edges: [],
      chatConfig: {
        variables: [
          {
            key: 'counter',
            type: 'numberInput',
            valueType: WorkflowIOValueTypeEnum.number,
            defaultValue: 0
          }
        ]
      }
    });

    const runtime = await SystemToolRepo.getInstance().getSystemToolWorkflowRuntime({
      pluginId: 'commercial-workflow-tool',
      version: 'version-id'
    });

    expect(runtime).toMatchObject({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.svg',
      currentCost: 2,
      systemKeyCost: 3,
      hasTokenFee: true,
      associatedPluginId: 'app-id',
      chatConfig: {
        variables: [
          {
            key: 'counter',
            defaultValue: 0
          }
        ]
      }
    });
    expect(mocks.getAppVersionById).toHaveBeenCalledWith({
      appId: 'app-id',
      versionId: 'version-id'
    });
  });
});

describe('SystemToolRepo.getSystemToolDisplayInfo', () => {
  it('returns workflow tool display metadata without loading app version schemas', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-workflow-tool',
        status: 'Normal',
        currentCost: 3,
        hasTokenFee: true,
        systemKeyCost: 4,
        pluginOrder: 5,
        originCost: 6,
        hideTags: ['wecom'],
        promoteTags: ['wecom'],
        customConfig: {
          name: 'Workflow Tool',
          avatar: 'workflow.svg',
          intro: 'Workflow intro',
          version: 'workflow-version',
          tags: ['workflow'],
          associatedPluginId: 'app-id',
          author: 'Custom Author',
          userGuide: 'Guide'
        }
      })
    );

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'systemTool-workflow-tool'
    });

    expect(tool).toMatchObject({
      id: 'systemTool-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.svg',
      intro: 'Workflow intro',
      version: 'workflow-version',
      currentCost: 3,
      systemKeyCost: 4,
      hasTokenFee: true
    });
    expect(tool).not.toHaveProperty('inputSchema');
    expect(tool).not.toHaveProperty('outputSchema');
    expect(tool).not.toHaveProperty('secretSchema');
    expect(mocks.findAppById).not.toHaveBeenCalled();
    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
    expect(mocks.getTool).not.toHaveBeenCalled();
    expect(mocks.listTools).not.toHaveBeenCalled();
  });

  it('returns toolset child display metadata without child schemas', async () => {
    const inputSchema = {
      type: 'object',
      properties: {
        city: { type: 'string' }
      }
    };
    const outputSchema = {
      type: 'object',
      properties: {
        weather: { type: 'string' }
      }
    };

    mocks.findByPluginId.mockResolvedValue(null);
    mocks.listTools.mockResolvedValue([
      {
        source: 'system',
        isToolset: true,
        name: { en: 'Weather' },
        description: { en: 'Weather intro' },
        pluginId: 'weather',
        version: '1.0.0',
        icon: 'weather.svg',
        tags: ['life'],
        hasSecret: false,
        children: [
          {
            id: 'forecast',
            name: { en: 'Forecast' },
            description: { en: 'Forecast intro' },
            icon: 'forecast.svg',
            inputSchema,
            outputSchema
          }
        ]
      }
    ]);
    mocks.findByPluginIds.mockResolvedValue([
      createSystemToolDto({
        pluginId: 'systemTool-weather/forecast',
        currentCost: 2,
        systemKeyCost: 1,
        customConfig: {
          name: 'Forecast',
          version: '1.0.0'
        }
      })
    ]);

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'systemTool-weather/forecast'
    });

    expect(tool).toMatchObject({
      id: 'systemTool-weather/forecast',
      name: { en: 'Forecast' },
      intro: { en: 'Forecast intro' },
      avatar: 'forecast.svg',
      currentCost: 2,
      systemKeyCost: 1
    });
    expect(tool).not.toHaveProperty('inputSchema');
    expect(tool).not.toHaveProperty('outputSchema');
    expect(tool).not.toHaveProperty('secretSchema');
    expect(mocks.getTool).not.toHaveBeenCalled();
  });

  it('returns parent toolset children without schemas', async () => {
    const inputSchema = {
      type: 'object',
      properties: {
        city: { type: 'string' }
      }
    };
    const outputSchema = {
      type: 'object',
      properties: {
        weather: { type: 'string' }
      }
    };

    mocks.findByPluginId.mockResolvedValue(null);
    mocks.listTools.mockResolvedValue([
      {
        source: 'system',
        isToolset: true,
        name: { en: 'Weather' },
        description: { en: 'Weather intro' },
        pluginId: 'weather',
        version: '1.0.0',
        icon: 'weather.svg',
        tags: ['life'],
        hasSecret: false,
        children: [
          {
            id: 'forecast',
            name: { en: 'Forecast' },
            description: { en: 'Forecast intro' },
            icon: 'forecast.svg',
            inputSchema,
            outputSchema
          }
        ]
      }
    ]);
    mocks.findByPluginIds.mockResolvedValue([]);

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'systemTool-weather'
    });

    expect(tool.children?.[0]).toMatchObject({
      id: 'forecast',
      name: { en: 'Forecast' },
      description: { en: 'Forecast intro' },
      icon: 'forecast.svg'
    });
    expect(tool.children?.[0]).not.toHaveProperty('inputSchema');
    expect(tool.children?.[0]).not.toHaveProperty('outputSchema');
    expect(mocks.getTool).not.toHaveBeenCalled();
  });

  it('keeps debug tool display status normal when reading by raw plugin id', async () => {
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.findByPluginIds
      .mockResolvedValueOnce([
        createSystemToolDto({
          pluginId: 'systemTool-weather',
          status: PluginStatusEnum.Offline,
          currentCost: 2,
          systemKeyCost: 1,
          customConfig: {
            name: 'Configured Weather'
          }
        })
      ])
      .mockResolvedValueOnce([]);
    mocks.listTools.mockResolvedValue([
      {
        source: 'debug:tmbId:tmb-1',
        isToolset: false,
        name: { en: 'Weather' },
        description: { en: 'Weather intro' },
        pluginId: 'weather',
        version: '1.0.0',
        icon: 'weather.svg',
        tags: ['life'],
        hasSecret: false
      }
    ]);

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'weather',
      source: 'debug:tmbId:tmb-1'
    });

    expect(tool).toMatchObject({
      id: 'weather',
      source: 'debug:tmbId:tmb-1',
      status: PluginStatusEnum.Normal,
      currentCost: 2,
      systemKeyCost: 1
    });
  });

  it('keeps debug toolset child display status normal when reading by raw plugin id', async () => {
    const childConfig = createSystemToolDto({
      pluginId: 'systemTool-weather/forecast',
      status: PluginStatusEnum.Offline,
      currentCost: 3,
      systemKeyCost: 2,
      customConfig: {}
    });

    mocks.findByPluginIds.mockResolvedValueOnce([childConfig]).mockResolvedValueOnce([
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        status: PluginStatusEnum.Normal,
        customConfig: {}
      }),
      childConfig
    ]);
    mocks.listTools.mockResolvedValue([
      {
        source: 'debug:tmbId:tmb-1',
        isToolset: true,
        name: { en: 'Weather' },
        description: { en: 'Weather intro' },
        pluginId: 'weather',
        version: '1.0.0',
        icon: 'weather.svg',
        tags: ['life'],
        hasSecret: false,
        children: [
          {
            id: 'forecast',
            name: { en: 'Forecast' },
            description: { en: 'Forecast intro' },
            icon: 'forecast.svg'
          }
        ]
      }
    ]);

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'weather/forecast',
      source: 'debug:tmbId:tmb-1'
    });

    expect(tool).toMatchObject({
      id: 'weather/forecast',
      source: 'debug:tmbId:tmb-1',
      status: PluginStatusEnum.Normal,
      currentCost: 3,
      systemKeyCost: 2
    });
  });

  it('keeps parent toolset display lightweight when list omits child icons', async () => {
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.listTools.mockResolvedValue([
      {
        source: 'system',
        isToolset: true,
        name: { en: 'Weather' },
        description: { en: 'Weather intro' },
        pluginId: 'weather',
        version: '1.0.0',
        icon: 'weather.svg',
        tags: ['life'],
        hasSecret: false,
        children: [
          {
            id: 'forecast',
            name: { en: 'Forecast' },
            description: { en: 'Forecast intro' }
          }
        ]
      }
    ]);
    mocks.findByPluginIds.mockResolvedValue([]);

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'systemTool-weather'
    });

    expect(tool.children?.[0]).toMatchObject({
      id: 'forecast',
      icon: undefined
    });
    expect(tool.children?.[0]).not.toHaveProperty('inputSchema');
    expect(tool.children?.[0]).not.toHaveProperty('outputSchema');
    expect(mocks.getTool).not.toHaveBeenCalled();
  });

  it('normalizes legacy null customConfig.avatar to undefined in getSystemToolDisplayInfo', async () => {
    mocks.findByPluginId.mockResolvedValue(
      SystemPluginToolReadSchema.parse({
        _id: createEntityId(),
        pluginId: 'commercial-legacy-tool',
        status: 1,
        customConfig: {
          name: 'Legacy Workflow Tool',
          avatar: null,
          version: 'v1',
          associatedPluginId: '507f1f77bcf86cd799439011'
        }
      })
    );

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfo({
      pluginId: 'commercial-legacy-tool'
    });

    expect(tool.avatar).toBeUndefined();
  });

  it('fills parent toolset children icons from detail for expanded child templates', async () => {
    const inputSchema = {
      type: 'object',
      properties: {
        city: { type: 'string' }
      }
    };
    const outputSchema = {
      type: 'object',
      properties: {
        weather: { type: 'string' }
      }
    };

    mocks.findByPluginId.mockResolvedValue(null);
    mocks.listTools.mockResolvedValue([
      {
        source: 'system',
        isToolset: true,
        name: { en: 'Weather' },
        description: { en: 'Weather intro' },
        pluginId: 'weather',
        version: '1.0.0',
        icon: 'weather.svg',
        tags: ['life'],
        hasSecret: false,
        children: [
          {
            id: 'forecast',
            name: { en: 'Forecast' },
            description: { en: 'Forecast intro' }
          }
        ]
      }
    ]);
    mocks.getTool.mockResolvedValue({
      source: 'system',
      isToolset: true,
      name: { en: 'Weather' },
      description: { en: 'Weather intro' },
      pluginId: 'weather',
      version: '1.0.0',
      icon: 'weather.svg',
      tags: ['life'],
      hasSecret: false,
      children: [
        {
          id: 'forecast',
          name: { en: 'Forecast' },
          description: { en: 'Forecast intro' },
          icon: 'forecast.svg',
          inputSchema,
          outputSchema
        }
      ]
    });
    mocks.findByPluginIds.mockResolvedValue([]);

    const tool = await SystemToolRepo.getInstance().getSystemToolDisplayInfoWithChildIcons({
      pluginId: 'systemTool-weather'
    });

    expect(tool.children?.[0]).toMatchObject({
      id: 'forecast',
      icon: 'forecast.svg'
    });
    expect(tool.children?.[0]).not.toHaveProperty('inputSchema');
    expect(tool.children?.[0]).not.toHaveProperty('outputSchema');
    expect(mocks.getTool).toHaveBeenCalledWith({
      pluginId: 'weather',
      source: 'system'
    });
  });
});

describe('SystemToolRepo.getSystemToolRuntime', () => {
  it('keeps hidden system tools runnable for existing applications', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        status: PluginStatusEnum.Hidden,
        currentCost: 1,
        systemKeyCost: 2,
        customConfig: {}
      })
    );
    mocks.getTool.mockResolvedValue({
      pluginId: 'weather',
      version: '1.0.0',
      permission: []
    });

    await expect(
      SystemToolRepo.getInstance().getSystemToolRuntime({
        pluginId: 'systemTool-weather',
        source: 'system'
      })
    ).resolves.toMatchObject({
      id: 'systemTool-weather',
      version: '1.0.0'
    });

    expect(mocks.getTool).toHaveBeenCalledWith({
      pluginId: 'weather',
      version: undefined,
      source: 'system',
      fallbackLatestVersion: true
    });
  });

  it('rejects uninstalled system tools before calling plugin runtime', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        status: PluginStatusEnum.Offline,
        currentCost: 1,
        systemKeyCost: 2,
        customConfig: {}
      })
    );

    await expect(
      SystemToolRepo.getInstance().getSystemToolRuntime({
        pluginId: 'systemTool-weather',
        source: 'system'
      })
    ).rejects.toBe(PluginErrEnum.unExist);

    expect(mocks.getTool).not.toHaveBeenCalled();
  });

  it('rejects toolset children when parent system tool is uninstalled', async () => {
    mocks.findByPluginId.mockResolvedValueOnce(null).mockResolvedValueOnce(
      createSystemToolDto({
        pluginId: 'systemTool-toolset',
        status: PluginStatusEnum.Offline,
        currentCost: 1,
        systemKeyCost: 2,
        customConfig: {}
      })
    );
    mocks.findByPluginIds.mockResolvedValueOnce([]);

    await expect(
      SystemToolRepo.getInstance().getSystemToolRuntime({
        pluginId: 'systemTool-toolset/child',
        source: 'system'
      })
    ).rejects.toBe(PluginErrEnum.unExist);

    expect(mocks.getTool).not.toHaveBeenCalled();
  });

  it('does not return configured system secrets for debug source', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        currentCost: 1,
        systemKeyCost: 2,
        secretsVal: { apiKey: 'prod-secret' },
        customConfig: {}
      })
    );
    mocks.getTool.mockResolvedValue({
      pluginId: 'weather',
      version: '1.0.0',
      permission: []
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolRuntime({
      pluginId: 'systemTool-weather',
      source: 'debug:tmbId:tmb-1'
    });

    expect(mocks.getTool).toHaveBeenCalledWith({
      pluginId: 'weather',
      version: undefined,
      source: 'debug:tmbId:tmb-1',
      fallbackLatestVersion: true
    });
    expect(tool.secretsVal).toBeUndefined();
  });

  it('keeps configured system secrets for production source', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        currentCost: 1,
        systemKeyCost: 2,
        secretsVal: { apiKey: 'prod-secret' },
        customConfig: {}
      })
    );
    mocks.getTool.mockResolvedValue({
      pluginId: 'weather',
      version: '1.0.0',
      permission: []
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolRuntime({
      pluginId: 'systemTool-weather',
      source: 'system'
    });

    expect(tool.secretsVal).toEqual({ apiKey: 'prod-secret' });
  });

  it('decrypts encrypted system secrets before production runtime', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        currentCost: 1,
        systemKeyCost: 2,
        secretsVal: { apiKey: { secret: encryptSecret('encrypted-prod-secret') } },
        customConfig: {}
      })
    );
    mocks.getTool.mockResolvedValue({
      pluginId: 'weather',
      version: '1.0.0',
      permission: []
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolRuntime({
      pluginId: 'systemTool-weather',
      source: 'system'
    });

    expect(tool.secretsVal).toEqual({ apiKey: 'encrypted-prod-secret' });
  });

  it('reads legacy inputListVal values for production runtime', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-weather',
        currentCost: 1,
        systemKeyCost: 2,
        inputListVal: { apiKey: 'legacy-prod-secret' },
        customConfig: {}
      })
    );
    mocks.getTool.mockResolvedValue({
      pluginId: 'weather',
      version: '1.0.0',
      permission: []
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolRuntime({
      pluginId: 'systemTool-weather',
      source: 'system'
    });

    expect(tool.secretsVal).toEqual({ apiKey: 'legacy-prod-secret' });
  });

  it('uses the parent system secret for toolset child runtime', async () => {
    mocks.findByPluginId
      .mockResolvedValueOnce(
        createSystemToolDto({
          pluginId: 'systemTool-weather/forecast',
          secretsVal: { apiKey: 'stale-child-secret' },
          customConfig: {}
        })
      )
      .mockResolvedValueOnce(
        createSystemToolDto({
          pluginId: 'systemTool-weather',
          secretsVal: { apiKey: 'parent-secret' },
          customConfig: {}
        })
      );
    mocks.getTool.mockResolvedValue({
      pluginId: 'weather',
      version: '1.0.0',
      permission: []
    });

    const tool = await SystemToolRepo.getInstance().getSystemToolRuntime({
      pluginId: 'systemTool-weather/forecast',
      source: 'system'
    });

    expect(tool.secretsVal).toEqual({ apiKey: 'parent-secret' });
  });

  it('keeps debug runtime fail-closed for workflow tool secrets', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'systemTool-workflow-tool',
        secretsVal: { apiKey: 'production-secret' },
        customConfig: {
          associatedPluginId: 'app-id'
        }
      })
    );

    const tool = await SystemToolRepo.getInstance().getSystemToolRuntime({
      pluginId: 'systemTool-workflow-tool',
      source: 'debug:tmbId:tmb-1'
    });

    expect(tool.secretsVal).toBeUndefined();
  });

  it.each([
    {
      name: 'plugin_not_found error code without HTTP status',
      error: Object.assign(new Error('Failed to get tool detail'), {
        code: 'plugin.runtime.plugin_not_found'
      })
    },
    {
      name: 'legacy HTTP 404 without structured error code',
      error: Object.assign(new Error('Failed to get tool detail'), {
        status: 404
      })
    }
  ])('maps plugin client 404 ($name) to PluginErrEnum.unExist', async ({ error }) => {
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.getTool.mockRejectedValueOnce(error);

    await expect(
      SystemToolRepo.getInstance().getSystemToolRuntime({
        pluginId: 'commercial-missing-tool'
      })
    ).rejects.toBe(PluginErrEnum.unExist);
  });

  it.each([
    {
      name: 'HTTP 500 server error',
      error: Object.assign(new Error('Failed to get tool detail'), { status: 500 })
    },
    {
      name: 'HTTP 401 unauthorized error',
      error: Object.assign(new Error('Unauthorized'), { status: 401 })
    },
    {
      name: 'network timeout error',
      error: Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' })
    }
  ])('propagates non-404 runtime errors ($name) unchanged', async ({ error }) => {
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.getTool.mockRejectedValueOnce(error);

    await expect(
      SystemToolRepo.getInstance().getSystemToolRuntime({
        pluginId: 'commercial-missing-tool'
      })
    ).rejects.toBe(error);
  });
});

describe('SystemToolRepo.getVersions', () => {
  it('returns app version ids and names for workflow tools', async () => {
    const sortedAppVersions = [
      {
        _id: '507f1f77bcf86cd799439012',
        versionName: 'Workflow v2'
      },
      {
        _id: '507f1f77bcf86cd799439013',
        versionName: 'Workflow v1'
      }
    ];

    mocks.findByPluginId.mockResolvedValue(
      createSystemToolDto({
        pluginId: 'commercial-workflow-tool',
        customConfig: {
          associatedPluginId: '507f1f77bcf86cd799439011'
        }
      })
    );
    mocks.listNonAutoSaveNamesByAppId.mockResolvedValue(sortedAppVersions);

    const versions = await SystemToolRepo.getInstance().getVersions({
      pluginId: 'commercial-workflow-tool'
    });

    expect(versions).toEqual([
      {
        version: '507f1f77bcf86cd799439012',
        versionDescription: 'Workflow v2'
      },
      {
        version: '507f1f77bcf86cd799439013',
        versionDescription: 'Workflow v1'
      }
    ]);
    expect(mocks.listNonAutoSaveNamesByAppId).toHaveBeenCalledWith({
      appId: '507f1f77bcf86cd799439011'
    });
  });

  it('lists commercial plugin versions from commercial source', async () => {
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.listPluginVersions.mockResolvedValue([
      { version: '2.0.0', versionDescription: { en: 'Release', 'zh-CN': '发布' } },
      { version: '1.0.0' }
    ]);

    const versions = await SystemToolRepo.getInstance().getVersions({
      pluginId: 'commercial-search'
    });

    expect(mocks.listPluginVersions).toHaveBeenCalledWith({
      pluginId: 'search',
      source: 'commercial'
    });
    expect(versions).toEqual([
      { version: '2.0.0', versionDescription: { en: 'Release', 'zh-CN': '发布' } },
      { version: '1.0.0', versionDescription: undefined }
    ]);
  });
});

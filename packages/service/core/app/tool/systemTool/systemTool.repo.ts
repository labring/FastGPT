import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import {
  listRetainedTools,
  getRetainedToolDetail
} from '../../../../thirdProvider/fastgptPlugin/lifecycle';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { translateApiMessageWithParams } from '../../../../common/i18n/request';
import {
  jsonSchema2SecretInput,
  nodeInputs2JsonSchema,
  nodeOutputs2JsonSchema
} from '@fastgpt/global/core/app/jsonschema';
import { createUnpublishedWorkflowToolError } from '../workflowTool/utils';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import {
  isDebugToolSource,
  isTeamPluginSource,
  splitCombineToolId,
  splitToolsetToolPluginId
} from '@fastgpt/global/core/app/tool/utils';
import { PluginStatusEnum, type PluginStatusType } from '@fastgpt/global/core/plugin/type';
import {
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  pluginTagList,
  type PluginTagType,
  type PluginListParamsType,
  type PluginPermissionEnumType,
  type ToolDetailType as SDKToolDetailType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { pluginClient, withPluginClientLocale } from '../../../../thirdProvider/fastgptPlugin';
import {
  getPluginServerVersion,
  isInstalledPluginCompatible
} from '../../../../thirdProvider/fastgptPlugin/version';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import {
  getAppVersionById,
  getAppLatestVersion,
  checkIsLatestVersion
} from '../../version/controller';
import type {
  SystemToolListItemType,
  SystemToolDetailType
} from '@fastgpt/global/core/app/tool/systemTool/type';
import type {
  SystemToolVersionType,
  SystemToolChildDetailType
} from '@fastgpt/global/core/app/tool/systemTool/type/base';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import type { SystemPluginToolCollectionType } from '@fastgpt/global/core/plugin/tool/type';
import type { AppToolRuntimeType } from '@fastgpt/global/core/app/tool/type';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  decryptSystemToolSecrets,
  getSystemToolSecretKeys,
  maskSystemToolSecrets
} from './secrets';

type SystemToolRuntimeType = {
  id: string;
  version?: string;
  currentCost: number;
  systemKeyCost: number;
  secretsVal?: Record<string, any>;
  permissions?: PluginPermissionEnumType[];
};

type SystemToolDisplayChildType = Pick<
  SystemToolChildDetailType,
  'id' | 'name' | 'status' | 'description' | 'icon' | 'currentCost' | 'systemKeyCost'
>;

type SystemToolDisplayInfoType = Pick<
  SystemToolListItemType,
  | 'id'
  | 'version'
  | 'status'
  | 'source'
  | 'isToolSet'
  | 'avatar'
  | 'name'
  | 'intro'
  | 'author'
  | 'tags'
  | 'userGuide'
  | 'readmeUrl'
  | 'courseUrl'
  | 'pluginOrder'
  | 'originCost'
  | 'currentCost'
  | 'systemKeyCost'
  | 'hasTokenFee'
  | 'hasSystemSecret'
  | 'systemSecretStatus'
  | 'hideTags'
  | 'promoteTags'
  | 'engines'
  | 'compatible'
> & {
  children?: SystemToolDisplayChildType[];
};

const getChildIconMap = (children?: { id: string; icon?: string }[]) =>
  new Map(
    (children ?? []).flatMap((child) => (child.icon ? ([[child.id, child.icon]] as const) : []))
  );

const workflowToolNodes2JsonSchema = ({ nodes }: { nodes: StoreNodeItemType[] }) => {
  const pluginInput = nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput);
  const pluginOutput = nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginOutput);

  return {
    inputSchema: nodeInputs2JsonSchema({
      inputs: pluginInput?.inputs ?? [],
      includeNodeMetadata: true,
      // 保留 hidden 输入的 schema metadata/defaultValue，runtime 会在模型和外部参数边界过滤它们。
      filterInternalInputs: false
    }),
    outputSchema: nodeOutputs2JsonSchema({
      outputs:
        pluginOutput?.inputs.map((item) => ({
          id: item.key,
          type: FlowNodeOutputTypeEnum.static,
          key: item.key,
          valueType: item.valueType,
          label: item.label || item.key,
          description: item.description,
          required: item.required,
          valueDesc: item.valueDesc,
          defaultValue: item.defaultValue,
          customFieldConfig: item.customInputConfig,
          deprecated: item.deprecated
        })) ?? [],
      includeNodeMetadata: true
    })
  };
};

const getPluginClientSource = ({
  idSource,
  runtimeSource = 'system'
}: {
  idSource?: string;
  runtimeSource?: string;
}) => {
  if (isDebugToolSource(runtimeSource)) return runtimeSource;
  if (idSource === AppToolSourceEnum.commercial) return AppToolSourceEnum.commercial;
  return runtimeSource || 'system';
};

const normalizeOptionalJsonSchema = <T>(schema: T | null | undefined) => schema ?? undefined;

const isIsolatedPluginSource = (source?: string) =>
  isDebugToolSource(source) || isTeamPluginSource(source);

const getSystemToolConfigIds = (pluginId: string) => {
  const systemToolPrefix = `${AppToolSourceEnum.systemTool}-`;
  const commercialPrefix = `${AppToolSourceEnum.commercial}-`;

  if (pluginId.startsWith(systemToolPrefix)) {
    const rawPluginId = pluginId.slice(systemToolPrefix.length);
    return Array.from(new Set([pluginId, rawPluginId]));
  }

  if (pluginId.startsWith(commercialPrefix)) {
    const rawPluginId = pluginId.slice(commercialPrefix.length);
    return Array.from(new Set([pluginId, rawPluginId, SystemToolCodec.getDBPluginId(rawPluginId)]));
  }

  return Array.from(new Set([SystemToolCodec.getDBPluginId(pluginId), pluginId]));
};

const getFirstSystemToolConfig = (
  configMap: Map<string, SystemPluginToolCollectionType>,
  pluginId: string
) =>
  getSystemToolConfigIds(pluginId)
    .map((id) => configMap.get(id))
    .find(Boolean);

const getSystemToolConfig = async (pluginId: string) => {
  const configIds = getSystemToolConfigIds(pluginId);
  const systemPluginToolRepo = injectRepo(SystemPluginToolRepoToken);
  if (configIds[0] === pluginId) {
    const exactConfig = await systemPluginToolRepo.findByPluginId({ pluginId });
    if (exactConfig) return exactConfig;
  }

  return getFirstSystemToolConfig(
    new Map(
      (await systemPluginToolRepo.findByPluginIds({ pluginIds: configIds })).map((item) => [
        item.pluginId,
        item
      ])
    ),
    pluginId
  );
};

const parseSystemToolId = ({ pluginId, source }: { pluginId: string; source?: string }) => {
  const parsed = (() => {
    try {
      return splitCombineToolId(pluginId);
    } catch (error) {
      if (!isIsolatedPluginSource(source)) throw error;
      return { source: undefined, pluginId };
    }
  })();

  return { source: parsed.source, ...splitToolsetToolPluginId(parsed.pluginId) };
};

const getVisiblePluginStatus = ({
  status,
  source
}: {
  status?: PluginStatusType;
  source?: string;
}): PluginStatusType => {
  if (isIsolatedPluginSource(source)) return PluginStatusEnum.Normal;
  return status ?? PluginStatusEnum.Normal;
};

const assertSystemToolRunnable = ({
  tool,
  source
}: {
  tool?: SystemPluginToolCollectionType | null;
  source?: string;
}) => {
  if (isIsolatedPluginSource(source)) return;
  if (tool?.status === PluginStatusEnum.Offline) {
    return Promise.reject(PluginErrEnum.unExist);
  }
};

const getParentSystemToolConfig = async ({
  pluginId,
  idSource,
  parentPluginId
}: {
  pluginId: string;
  idSource?: string;
  parentPluginId: string;
}) => {
  if (!pluginId.includes('/')) return;
  if (idSource === AppToolSourceEnum.systemTool || idSource === AppToolSourceEnum.commercial) {
    return getSystemToolConfig(`${idSource}-${parentPluginId}`);
  }
};

/**
 * SystemTool Repo
 * 系统工具仓储层
 * 1. 管理系统工具的来源：plugin service 获取 / mongo 中存的
 * 2. @unimplement 对于业务层透明的缓存
 */
export class SystemToolRepo {
  private static _instance: SystemToolRepo;
  private constructor() {}

  public static getInstance(): SystemToolRepo {
    if (!SystemToolRepo._instance) {
      SystemToolRepo._instance = new SystemToolRepo();
    }
    return SystemToolRepo._instance;
  }

  // TODO: 缓存
  private async getSystemToolRecord(pluginId: string): Promise<SystemPluginToolCollectionType> {
    const rec = await injectRepo(SystemPluginToolRepoToken).findByPluginId({ pluginId });
    if (!rec) {
      return Promise.reject(new Error(`System tool not found: ${pluginId}`));
    }
    return rec;
  }

  // TODO: 缓存
  private async getAllSystemToolRecords(): Promise<SystemPluginToolCollectionType[]> {
    return injectRepo(SystemPluginToolRepoToken).listAll();
  }

  /**
   * listTools 的子工具 DTO 可能只保留名称/描述，不带 icon；展开工具集展示子工具列表时
   * 补读 detail 拿头像。detail 里的 schema 只用于取 icon，不会继续透传到展示结构。
   */
  private async getToolsetChildIconMap({
    pluginId,
    source,
    lang
  }: {
    pluginId: string;
    source: string;
    lang?: `${LangEnum}`;
  }): Promise<Map<string, string>> {
    try {
      const detail = await withPluginClientLocale(lang, () =>
        pluginClient.getTool({ pluginId, source })
      );
      return getChildIconMap(detail.children);
    } catch {
      return new Map();
    }
  }

  /** 获取系统工具列表，归一化为一个相同的列表类型，业务层做 pick */
  getSystemToolList = async ({
    op,
    sources,
    tags,
    lang,
    includeDisabled
  }: {
    includeDisabled?: boolean;
    tags?: string[];
    op?: PluginListParamsType['op'];
    sources?: PluginListParamsType['sources'];
    lang?: `${LangEnum}`;
  }): Promise<SystemToolListItemType[]> => {
    // 1. get all tools from plugin by sources
    // 仅将 SDK 声明的静态标签传给插件服务。动态标签在本地处理。
    const filteredTags = tags?.filter((tag): tag is PluginTagType =>
      pluginTagList.some((item) => item.id === tag)
    );
    const [tools, DBPlugins, serverVersion] = await Promise.all([
      withPluginClientLocale(lang, () =>
        includeDisabled
          ? listRetainedTools()
          : pluginClient.listTools({
              op,
              sources,
              tags: filteredTags
            })
      ),
      this.getAllSystemToolRecords(),
      getPluginServerVersion()
    ]);

    // 2. 加载数据库中的插件配置，将所有插件 normalize
    const DBPluginsMap = new Map(DBPlugins.map((plugin) => [plugin.pluginId, plugin]));

    const formattedTools = tools.map((tool) => {
      const isTeamSource = isTeamPluginSource(tool.source);
      const item = SystemToolCodec.attachToolConfig({
        tool,
        config: isTeamSource ? undefined : getFirstSystemToolConfig(DBPluginsMap, tool.pluginId),
        source: tool.source
      });

      return {
        ...item,
        compatible: isInstalledPluginCompatible({
          engines: item.engines,
          serverVersion
        }),
        status: getVisiblePluginStatus({
          status:
            'installationStatus' in tool && tool.installationStatus === 'disabled'
              ? PluginStatusEnum.Offline
              : item.status,
          source: tool.source
        })
      };
    });

    /** 工作流插件，admin 后台配的 */
    const DBWorkflowPlugins =
      !sources || sources.includes('system')
        ? DBPlugins.filter((item) => item.customConfig?.associatedPluginId)
        : [];

    const concatTools = [
      ...formattedTools,
      ...DBWorkflowPlugins.map(SystemToolCodec.fromDBTypeToListItemType)
    ];

    concatTools.sort(createSystemToolSorter(tags));

    return concatTools;
  };

  /** 获取单一插件的 Detail 信息 */
  getSystemToolDetail = async ({
    pluginId,
    version,
    source: toolSource = 'system',
    lang,
    fallbackLatestVersion = false,
    maskSecrets = false,
    includeDisabled = false
  }: {
    pluginId: string;
    version?: string;
    source?: string;
    lang?: `${LangEnum}`;
    fallbackLatestVersion?: boolean;
    maskSecrets?: boolean;
    includeDisabled?: boolean;
  }): Promise<SystemToolDetailType> => {
    const isIsolatedSource = isIsolatedPluginSource(toolSource);
    const {
      parentId: parentPluginId,
      toolName: childPluginId,
      source: idSource
    } = parseSystemToolId({
      pluginId,
      source: toolSource
    });
    const getChildToolDetail = !!childPluginId;

    const dbTool = isTeamPluginSource(toolSource) ? undefined : await getSystemToolConfig(pluginId);

    if (!isIsolatedSource && !childPluginId && dbTool?.customConfig?.associatedPluginId) {
      // 说明是 workflow 工具，需要拿这个 app
      const associatedPluginId = dbTool.customConfig.associatedPluginId;
      const app = await injectRepo(AppRepoToken).findById({ id: associatedPluginId });
      if (!app) return Promise.reject(PluginErrEnum.unExist);
      const appVersion = version
        ? await getAppVersionById({
            appId: associatedPluginId,
            versionId: version,
            app
          })
        : await getAppLatestVersion(associatedPluginId, app);
      if (!appVersion.versionId) throw createUnpublishedWorkflowToolError();

      const isLatest = await checkIsLatestVersion({
        appId: associatedPluginId,
        versionId: appVersion.versionId
      });

      const { inputSchema, outputSchema } = workflowToolNodes2JsonSchema({
        nodes: appVersion.nodes
      });

      return {
        id: pluginId,
        name: dbTool.customConfig.name ?? '',
        status: getVisiblePluginStatus({ status: dbTool.status, source: toolSource }),
        version: appVersion.versionId,
        versionLabel: appVersion.versionName,
        intro: dbTool.customConfig.intro ?? '',
        tags: dbTool.customConfig.tags ?? [],
        author: dbTool.customConfig.author ?? getSystemInstanceConfig().site.name ?? '',
        avatar: dbTool.customConfig.avatar ?? app.avatar ?? undefined,
        hasSystemSecret: false,
        systemSecretStatus: SystemToolCodec.getSystemSecretStatus({ hasSecret: false }),
        inputSchema,
        outputSchema,
        isToolSet: false,
        currentCost: dbTool.currentCost ?? 0,
        hasTokenFee: dbTool.hasTokenFee ?? false,
        systemKeyCost: dbTool.systemKeyCost ?? 0,
        pluginOrder: dbTool.pluginOrder ?? 0,
        hideTags: dbTool.hideTags ?? [],
        promoteTags: dbTool.promoteTags ?? [],
        source: 'system',
        isLatestVersion: isLatest,
        associatedPluginId: dbTool.customConfig.associatedPluginId ?? undefined,
        originCost: dbTool.originCost ?? 0,
        userGuide: dbTool.customConfig.userGuide ?? undefined
      } satisfies SystemToolDetailType;
    }

    // System tool
    const pluginSource = getPluginClientSource({ idSource, runtimeSource: toolSource });
    const [tool, serverVersion]: [SDKToolDetailType, string | undefined] = await Promise.all([
      withPluginClientLocale(lang, () =>
        includeDisabled
          ? getRetainedToolDetail(parentPluginId, version)
          : pluginClient.getTool({
              pluginId: parentPluginId,
              version,
              source: pluginSource,
              ...(fallbackLatestVersion ? { fallbackLatestVersion: true } : {})
            })
      ),
      getPluginServerVersion()
    ]);

    const getToolParent = tool.isToolset && !getChildToolDetail;

    const child = getChildToolDetail
      ? tool.children?.find((item) => item.id === childPluginId)
      : undefined;

    if (getChildToolDetail && !child) return Promise.reject(PluginErrEnum.unExist);

    const childrenPluginIds = getToolParent
      ? (tool.children?.flatMap((item) => getSystemToolConfigIds(`${pluginId}/${item.id}`)) ?? [])
      : [];

    const dbChildren =
      isTeamPluginSource(toolSource) || childrenPluginIds.length === 0
        ? []
        : await injectRepo(SystemPluginToolRepoToken).findByPluginIds({
            pluginIds: childrenPluginIds
          });

    const dbChildrenMap = new Map(dbChildren.map((item) => [item.pluginId, item]));
    const children = tool.isToolset
      ? tool.children?.map((item) => {
          const dbChild = getFirstSystemToolConfig(dbChildrenMap, `${pluginId}/${item.id}`);
          const inputSchema = normalizeOptionalJsonSchema(item.inputSchema);
          const outputSchema = normalizeOptionalJsonSchema(item.outputSchema);

          return {
            id: item.id,
            name: item.name,
            status: getVisiblePluginStatus({
              status: dbChild?.status,
              source: toolSource
            }),
            description: item.description,
            systemKeyCost: dbChild?.systemKeyCost ?? 0,
            currentCost: dbChild?.currentCost ?? 0,
            icon: item.icon,
            ...(inputSchema !== undefined ? { inputSchema } : {}),
            ...(outputSchema !== undefined ? { outputSchema } : {})
          } satisfies SystemToolChildDetailType;
        })
      : undefined;

    const secretSchema = normalizeOptionalJsonSchema(tool.secretSchema);
    const inputSchema = normalizeOptionalJsonSchema(
      childPluginId ? child!.inputSchema : tool.inputSchema
    );
    const outputSchema = normalizeOptionalJsonSchema(
      childPluginId ? child!.outputSchema : tool.outputSchema
    );
    const secrets = jsonSchema2SecretInput({ jsonSchema: secretSchema });
    const secretKeys = getSystemToolSecretKeys(secrets);
    const parentDbTool = isTeamPluginSource(toolSource)
      ? undefined
      : await getParentSystemToolConfig({
          pluginId,
          idSource,
          parentPluginId
        });
    const secretConfig = parentDbTool ?? dbTool;
    const configuredSecretsVal = isIsolatedSource
      ? undefined
      : SystemToolCodec.getConfiguredSecretsVal(secretConfig);
    const hasSystemSecret = !isIsolatedSource && !!configuredSecretsVal;
    const visibleSecretsVal =
      maskSecrets && !isIsolatedSource
        ? maskSystemToolSecrets({
            secretsVal: configuredSecretsVal,
            secretKeys
          })
        : configuredSecretsVal;

    const toolDetail: SystemToolDetailType = {
      id: pluginId,
      author: tool.author ?? getSystemInstanceConfig().site.name ?? '',
      avatar: childPluginId ? (child?.icon ?? tool.icon) : tool.icon,
      currentCost: dbTool?.currentCost ?? 0,
      hasSystemSecret,
      systemSecretStatus: SystemToolCodec.getSystemSecretStatus({
        hasSecret: !!secrets?.length,
        hasSystemSecret
      }),
      secretsVal: visibleSecretsVal,
      hasTokenFee: dbTool?.hasTokenFee ?? false,
      intro:
        dbTool?.customConfig?.intro ??
        (childPluginId ? (child!.description ?? '') : tool.description),
      isToolSet: tool.isToolset && !childPluginId,
      ...(children ? { children } : {}),
      name: dbTool?.customConfig?.name ?? (childPluginId ? child!.name : tool.name),

      status: getVisiblePluginStatus({
        status: dbTool?.status,
        source: isIsolatedSource ? toolSource : undefined
      }),
      systemKeyCost: dbTool?.systemKeyCost ?? 0,
      tags: dbTool?.customConfig?.tags ?? tool.tags ?? [],
      source: tool.source,
      userGuide: dbTool?.customConfig?.userGuide,
      // courseUrl: dbTool?.customConfig?.courseUrl ?? tool.tutorialUrl,
      courseUrl: tool.tutorialUrl,
      readmeUrl: tool.readmeUrl,
      readmeUrls: tool.readmeUrls,
      version: tool.version,
      hideTags: dbTool?.hideTags ?? [],
      promoteTags: dbTool?.promoteTags ?? [],
      pluginOrder: dbTool?.pluginOrder,
      ...(secretSchema !== undefined ? { secretSchema } : {}),
      isLatestVersion: tool.isLatestVersion,
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(tool.engines !== undefined ? { engines: tool.engines } : {}),
      compatible: isInstalledPluginCompatible({
        engines: tool.engines,
        serverVersion
      }),
      permissions: tool.permission
    };

    return toolDetail;
  };

  /**
   * 获取系统工具的轻量展示信息，仅用于路径、模板列表这类 UI 元数据场景。
   *
   * 这个方法刻意不返回 input/output/secret schema，也不会为工作流工具加载 app
   * version 生成 workflow JSON Schema；需要运行或配置详情时仍使用 getSystemToolDetail。
   */
  getSystemToolDisplayInfo = async ({
    pluginId,
    source = 'system',
    lang
  }: {
    pluginId: string;
    source?: string;
    lang?: `${LangEnum}`;
  }): Promise<SystemToolDisplayInfoType> => {
    const isIsolatedSource = isIsolatedPluginSource(source);
    const {
      parentId: parentPluginId,
      toolName: childPluginId,
      source: idSource
    } = parseSystemToolId({ pluginId, source });

    const exactDbTool = isTeamPluginSource(source)
      ? undefined
      : await getSystemToolConfig(pluginId);
    if (!isIsolatedSource && !childPluginId && exactDbTool?.customConfig?.associatedPluginId) {
      return {
        id: pluginId,
        version: exactDbTool.customConfig.version ?? '',
        status: getVisiblePluginStatus({ status: exactDbTool.status, source }),
        source: 'system',
        isToolSet: false,
        avatar: exactDbTool.customConfig.avatar ?? undefined,
        name: exactDbTool.customConfig.name ?? '',
        intro: exactDbTool.customConfig.intro ?? '',
        author: exactDbTool.customConfig.author ?? getSystemInstanceConfig().site.name ?? '',
        tags: exactDbTool.customConfig.tags ?? [],
        userGuide: exactDbTool.customConfig.userGuide,
        pluginOrder: exactDbTool.pluginOrder ?? 0,
        originCost: exactDbTool.originCost ?? 0,
        currentCost: exactDbTool.currentCost ?? 0,
        systemKeyCost: exactDbTool.systemKeyCost ?? 0,
        hasTokenFee: exactDbTool.hasTokenFee ?? false,
        hasSystemSecret: false,
        systemSecretStatus: SystemToolCodec.getSystemSecretStatus({ hasSecret: false }),
        hideTags: exactDbTool.hideTags ?? [],
        promoteTags: exactDbTool.promoteTags ?? []
      };
    }

    const pluginSource = getPluginClientSource({ idSource, runtimeSource: source });
    const [tools, serverVersion] = await Promise.all([
      withPluginClientLocale(lang, () =>
        pluginClient.listTools({
          sources: [pluginSource]
        })
      ),
      getPluginServerVersion()
    ]);
    const tool = tools.find((item) => item.pluginId === parentPluginId);
    if (!tool) return Promise.reject(PluginErrEnum.unExist);

    const { parentId: requestedParentPluginId } = splitToolsetToolPluginId(pluginId);
    const parentConfigIds = getSystemToolConfigIds(requestedParentPluginId);
    const childConfigIds =
      tool.children?.flatMap((child) =>
        getSystemToolConfigIds(`${requestedParentPluginId}/${child.id}`)
      ) ?? [];
    const dbTools = isTeamPluginSource(source)
      ? []
      : await injectRepo(SystemPluginToolRepoToken).findByPluginIds({
          pluginIds: [...parentConfigIds, ...childConfigIds]
        });
    const dbToolsMap = new Map(dbTools.map((item) => [item.pluginId, item]));
    const parentConfig = !childPluginId
      ? (exactDbTool ?? getFirstSystemToolConfig(dbToolsMap, requestedParentPluginId))
      : getFirstSystemToolConfig(dbToolsMap, requestedParentPluginId);
    const parent = SystemToolCodec.attachToolConfig({
      tool,
      config: parentConfig
    });
    parent.status = getVisiblePluginStatus({
      status: parent.status,
      source: isIsolatedSource ? source : undefined
    });
    parent.compatible = isInstalledPluginCompatible({
      engines: parent.engines,
      serverVersion
    });
    const listChildIconMap = getChildIconMap(tool.children);

    const children =
      tool.children?.map<SystemToolDisplayChildType>((item) => {
        const childIcon = listChildIconMap.get(item.id);
        const childConfig = getFirstSystemToolConfig(
          dbToolsMap,
          `${requestedParentPluginId}/${item.id}`
        );

        return {
          id: item.id,
          name: item.name,
          status: getVisiblePluginStatus({
            status: childConfig?.status,
            source: isIsolatedSource ? source : undefined
          }),
          description: item.description,
          icon: childIcon,
          currentCost: childConfig?.currentCost ?? 0,
          systemKeyCost: childConfig?.systemKeyCost ?? 0
        };
      }) ?? [];

    if (childPluginId) {
      const child = children.find((item) => item.id === childPluginId);
      if (!child) return Promise.reject(PluginErrEnum.unExist);

      return {
        ...parent,
        id: pluginId,
        isToolSet: false,
        avatar: child.icon ?? parent.avatar,
        name: child.name,
        intro: child.description ?? '',
        status: child.status,
        currentCost: child.currentCost,
        systemKeyCost: child.systemKeyCost
      };
    }

    return {
      ...parent,
      id: pluginId,
      children: parent.isToolSet ? children : undefined
    };
  };

  /**
   * 获取工具集展开后的子工具展示信息。仅展开列表需要子工具自己的 icon，因此在这个入口
   * 对 listTools 缺失的 child icon 补读 detail，避免路径、面包屑等轻量场景额外拉取 detail。
   */
  getSystemToolDisplayInfoWithChildIcons = async ({
    pluginId,
    source = 'system',
    lang
  }: {
    pluginId: string;
    source?: string;
    lang?: `${LangEnum}`;
  }): Promise<SystemToolDisplayInfoType> => {
    const parent = await this.getSystemToolDisplayInfo({ pluginId, source, lang });
    const missingChildIcon = parent.children?.some((child) => !child.icon) === true;
    if (!parent.isToolSet || !parent.children || !missingChildIcon) return parent;

    const {
      parentId: parentPluginId,
      toolName: childPluginId,
      source: idSource
    } = parseSystemToolId({ pluginId, source });
    if (!parentPluginId || childPluginId) return parent;

    const pluginSource = getPluginClientSource({ idSource, runtimeSource: source });
    const childIconMap = await this.getToolsetChildIconMap({
      pluginId: parentPluginId,
      source: pluginSource,
      lang
    });
    if (childIconMap.size === 0) return parent;

    return {
      ...parent,
      children: parent.children.map((child) => {
        const icon = childIconMap.get(child.id);
        return child.icon || !icon
          ? child
          : {
              ...child,
              icon
            };
      })
    };
  };

  getVersions = async ({
    pluginId,
    source = 'system',
    lang
  }: {
    pluginId: string;
    source?: string;
    lang?: `${LangEnum}`;
  }): Promise<SystemToolVersionType[]> => {
    const { parentId: parentToolId, source: idSource } = parseSystemToolId({ pluginId, source });
    const tool = isTeamPluginSource(source) ? undefined : await getSystemToolConfig(pluginId);
    if (tool?.customConfig?.associatedPluginId) {
      const { associatedPluginId } = tool.customConfig;
      const appVersions = await injectRepo(AppVersionRepoToken).listNonAutoSaveNamesByAppId({
        appId: associatedPluginId
      });

      return appVersions.map((item) => ({
        version: item._id,
        versionDescription: item.versionName
      }));
    }

    const versions = await withPluginClientLocale(lang, () =>
      pluginClient.listPluginVersions({
        pluginId: parentToolId,
        source: getPluginClientSource({ idSource, runtimeSource: source })
      })
    );

    return versions.map((item) => ({
      version: item.version,
      versionDescription: item.versionDescription
    }));
  };

  getSystemToolRuntime = async ({
    pluginId,
    version,
    source = 'system'
  }: {
    pluginId: string;
    version?: string;
    source?: string;
  }): Promise<SystemToolRuntimeType> => {
    const { parentId: parentPluginId, source: idSource } = parseSystemToolId({ pluginId, source });
    const pluginSource = getPluginClientSource({ idSource, runtimeSource: source });
    const isIsolatedSource = isIsolatedPluginSource(pluginSource);

    const dbTool = isTeamPluginSource(pluginSource)
      ? undefined
      : await getSystemToolConfig(pluginId);
    await assertSystemToolRunnable({ tool: dbTool, source: pluginSource });
    const parentDbTool = isTeamPluginSource(pluginSource)
      ? undefined
      : await getParentSystemToolConfig({
          pluginId,
          idSource,
          parentPluginId
        });
    await assertSystemToolRunnable({ tool: parentDbTool, source: pluginSource });

    if (isIsolatedSource || !dbTool?.customConfig?.associatedPluginId) {
      const [tool, serverVersion] = await Promise.all([
        pluginClient.getTool({
          pluginId: parentPluginId,
          version,
          source: pluginSource,
          fallbackLatestVersion: true
        }),
        getPluginServerVersion()
      ]);

      if (!isInstalledPluginCompatible({ engines: tool.engines, serverVersion })) {
        const requiredRange = tool.engines?.pluginServer?.trim() || '*';
        const currentVersion = serverVersion ?? 'unknown';
        const displayKey = i18nT('app:toolkit_plugin_version_too_low_detail');
        const translated = translateApiMessageWithParams({
          message: displayKey,
          params: {
            requiredRange,
            currentVersion
          }
        });
        return Promise.reject(
          new UserError(
            `Plugin version is too low, please upgrade (requires fastgpt-plugin ${requiredRange}, current ${currentVersion})`,
            translated !== displayKey ? translated : undefined
          )
        );
      }

      return {
        id: pluginId,
        version: tool.version,
        currentCost: dbTool?.currentCost ?? 0,
        systemKeyCost: dbTool?.systemKeyCost ?? 0,
        secretsVal: isIsolatedSource
          ? undefined
          : decryptSystemToolSecrets(
              SystemToolCodec.getConfiguredSecretsVal(parentDbTool ?? dbTool)
            ),
        permissions: tool.permission
      };
    }

    return {
      id: pluginId,
      version,
      currentCost: dbTool.currentCost ?? 0,
      systemKeyCost: dbTool.systemKeyCost ?? 0,
      secretsVal: isIsolatedSource
        ? undefined
        : decryptSystemToolSecrets(SystemToolCodec.getConfiguredSecretsVal(parentDbTool ?? dbTool))
    };
  };

  async getSystemToolWorkflowRuntime({
    pluginId,
    version
  }: {
    pluginId: string;
    version?: string;
  }): Promise<AppToolRuntimeType> {
    // 1. pluginId 必须 commercial- 开头
    if (!pluginId.startsWith('commercial-')) {
      return Promise.reject('Invalid pluginId');
    }

    const tool = await this.getSystemToolRecord(pluginId);
    await assertSystemToolRunnable({ tool });

    if (!tool || !tool.customConfig?.associatedPluginId) {
      return Promise.reject('Plugin is not associated with a app');
    }

    const { associatedPluginId } = tool.customConfig;

    const appVersion = await getAppVersionById({
      appId: associatedPluginId,
      versionId: version
    });

    // 迁移中的旧应用仍可运行原有工作流，仅拦截没有版本也没有旧图的关联。
    if (!appVersion.versionId && appVersion.nodes.length === 0) {
      throw createUnpublishedWorkflowToolError();
    }

    return {
      avatar: tool.customConfig.avatar ?? '',
      chatConfig: appVersion.chatConfig,
      edges: appVersion.edges,
      id: pluginId,
      name: tool.customConfig.name ?? '',
      nodes: appVersion.nodes,
      currentCost: tool.currentCost,
      systemKeyCost: tool.systemKeyCost,
      hasTokenFee: tool.hasTokenFee,
      associatedPluginId
    };
  }
}

const getTagMatchedCount = (tool: SystemToolListItemType, tags?: string[]) => {
  if (!tags?.length) return 0;

  const targetTags = new Set(tags);
  return [...new Set(tool.tags)].filter((tag) => targetTags.has(tag)).length;
};

const createSystemToolSorter =
  (tags?: string[]) => (a: SystemToolListItemType, b: SystemToolListItemType) => {
    const orderDiff = (a.pluginOrder ?? 999) - (b.pluginOrder ?? 999);
    if (!tags?.length) return orderDiff;

    const matchedCountDiff = getTagMatchedCount(b, tags) - getTagMatchedCount(a, tags);
    return matchedCountDiff || orderDiff;
  };

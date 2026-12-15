import {
  type AppTTSConfigType,
  type AppWhisperConfigType,
  type AppAutoExecuteConfigType,
  type AppQGConfigType
} from './type';
import type { AppFileSelectConfigType } from './type/config.schema';
import { documentFileExtensions } from '../../common/file/constants';
import type { ChatFileTypeEnum } from '../chat/constants';
import type z from 'zod';
import { strictEnum } from '../../common/zod/enum';

export enum AppTypeEnum {
  folder = 'folder',
  toolFolder = 'toolFolder',
  simple = 'simple',
  chatAgent = 'chatAgent',
  workflow = 'advanced',
  workflowTool = 'plugin',
  mcpToolSet = 'toolSet', // 'mcp'
  httpToolSet = 'httpToolSet',
  hidden = 'hidden',

  // deprecated
  tool = 'tool',
  httpPlugin = 'httpPlugin'
}

export const AppFolderTypeList = [
  AppTypeEnum.folder,
  AppTypeEnum.toolFolder,
  AppTypeEnum.httpPlugin
];

export const ToolTypeList = [
  AppTypeEnum.mcpToolSet,
  AppTypeEnum.httpToolSet,
  AppTypeEnum.workflowTool
];
export const AppTypeList = [AppTypeEnum.simple, AppTypeEnum.chatAgent, AppTypeEnum.workflow];

/** 支持发布为全局 MCP 和单应用 MCP 工具的应用类型。 */
export const McpPublishAppTypes: readonly AppTypeEnum[] = [
  ...AppTypeList,
  AppTypeEnum.workflowTool
];

export const ENTRY_POINT_VARIABLE_KEY = 'system_entryPoint';

export const APP_LIST_SORT_VALUES = ['updateTimeDesc', 'createTimeDesc', 'createTimeAsc'] as const;

/** 应用、知识库和技能列表共用的排序值及逐项文档说明。 */
export const AppListSortSchema = strictEnum(APP_LIST_SORT_VALUES, {
  reason: '列表排序基础枚举，供 OpenAPI 入参强校验及前端本地筛选回退派生复用'
}).meta({
  default: 'updateTimeDesc',
  example: 'updateTimeDesc',
  description: '列表排序，缺省按最近修改倒序',
  'x-enumDescriptions': {
    updateTimeDesc: '按修改时间倒序，最近修改的排在前面（默认）',
    createTimeDesc: '按创建时间倒序，最新创建的排在前面',
    createTimeAsc: '按创建时间升序，最早创建的排在前面'
  }
});
export type AppListSortEnum = z.infer<typeof AppListSortSchema>;
export const AppListSortEnum = AppListSortSchema.enum;

export type AppListSortField = 'updateTime' | 'createTime';
export type AppListSortDirection = 1 | -1;
export type AppListSortSpec = readonly [field: AppListSortField, direction: AppListSortDirection];

/** 列表排序枚举到领域字段与方向的框架无关单一来源（供仓储排序与合并列表内存排序共用）。 */
export const APP_LIST_SORT_SPEC_MAP: Record<AppListSortEnum, AppListSortSpec> = {
  [AppListSortEnum.updateTimeDesc]: ['updateTime', -1],
  [AppListSortEnum.createTimeDesc]: ['createTime', -1],
  [AppListSortEnum.createTimeAsc]: ['createTime', 1]
};

/** 解析列表排序枚举对应的字段与方向，缺省按 `updateTime` 倒序。 */
export const getAppListSortSpec = (sort?: AppListSortEnum): AppListSortSpec =>
  APP_LIST_SORT_SPEC_MAP[sort ?? AppListSortEnum.updateTimeDesc];

export const defaultTTSConfig: AppTTSConfigType = { type: 'web' };

export const defaultAutoExecuteConfig: AppAutoExecuteConfigType = {
  open: false,
  defaultPrompt: ''
};

export const defaultWhisperConfig: AppWhisperConfigType = {
  open: false,
  autoSend: false,
  autoTTSResponse: false
};

export const defaultQGConfig: AppQGConfigType = {
  open: false,
  customPrompt: ''
};

export const defaultChatInputGuideConfig = {
  open: false,
  textList: [],
  customUrl: ''
};

export const defaultAppSelectFileConfig: AppFileSelectConfigType = {
  maxFiles: 10,
  canSelectFile: false,
  canSelectImg: false,
  canSelectVideo: false,
  canSelectAudio: false,
  canSelectCustomFileExtension: false,
  customFileExtensionList: []
};

export enum AppTemplateTypeEnum {
  recommendation = 'recommendation',
  writing = 'writing',
  imageGeneration = 'image-generation',
  webSearch = 'web-search',
  roleplay = 'roleplay',
  officeServices = 'office-services',

  // special type
  contribute = 'contribute'
}

export const defaultFileExtensionTypes = {
  canSelectFile: [...documentFileExtensions],
  canSelectImg: ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg'],
  canSelectVideo: ['.mp4', '.mov', '.avi', '.mpeg', '.webm'],
  canSelectAudio: ['.mp3', '.wav', '.ogg', '.m4a', '.amr', '.mpga'],
  canSelectCustomFileExtension: []
};
export type FileExtensionKeyType = keyof typeof defaultFileExtensionTypes;
export const getUploadFileType = ({
  canSelectFile,
  canSelectImg,
  canSelectVideo,
  canSelectAudio,
  canSelectCustomFileExtension,
  customFileExtensionList
}: {
  canSelectFile?: boolean;
  canSelectImg?: boolean;
  canSelectVideo?: boolean;
  canSelectAudio?: boolean;
  canSelectCustomFileExtension?: boolean;
  customFileExtensionList?: string[];
}) => {
  const types: string[] = [];
  if (canSelectFile) {
    types.push(...defaultFileExtensionTypes.canSelectFile);
  }
  if (canSelectImg) {
    types.push(...defaultFileExtensionTypes.canSelectImg);
  }
  if (canSelectVideo) {
    types.push(...defaultFileExtensionTypes.canSelectVideo);
  }
  if (canSelectAudio) {
    types.push(...defaultFileExtensionTypes.canSelectAudio);
  }
  if (canSelectCustomFileExtension && customFileExtensionList) {
    types.push(...customFileExtensionList);
  }
  return types.join(', ');
};

/** 判断聊天上传文件是否符合应用文件选择配置 */
export const isChatFileAllowedBySelectConfig = ({
  filename,
  contentType,
  fileType,
  fileSelectConfig
}: {
  filename: string;
  contentType?: string;
  fileType: `${ChatFileTypeEnum}`;
  fileSelectConfig: AppFileSelectConfigType;
}) => {
  const allowedExtensions = getUploadFileType(fileSelectConfig)
    .split(',')
    .map((extension) => {
      const normalized = extension.trim().toLowerCase();
      return normalized ? (normalized.startsWith('.') ? normalized : `.${normalized}`) : '';
    })
    .filter(Boolean);
  const normalizedFilename = filename.trim().toLowerCase();
  const lastDotIndex = normalizedFilename.lastIndexOf('.');
  const extension = lastDotIndex >= 0 ? normalizedFilename.slice(lastDotIndex) : '';

  if (extension) return allowedExtensions.includes(extension);

  const mimeCategory = contentType?.trim().toLowerCase().split('/')[0];
  if (mimeCategory === 'image' || mimeCategory === 'audio' || mimeCategory === 'video') {
    return (
      fileSelectConfig[
        mimeCategory === 'image'
          ? 'canSelectImg'
          : mimeCategory === 'audio'
            ? 'canSelectAudio'
            : 'canSelectVideo'
      ] === true
    );
  }

  if (contentType?.trim()) return false;

  return fileType === 'image'
    ? fileSelectConfig.canSelectImg === true
    : fileType === 'video'
      ? fileSelectConfig.canSelectVideo === true
      : fileType === 'audio'
        ? fileSelectConfig.canSelectAudio === true
        : fileSelectConfig.canSelectFile === true;
};

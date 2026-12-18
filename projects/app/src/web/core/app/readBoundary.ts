import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { normalizeFolderListItem } from '@/web/common/folder/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import type { FolderAccessMode } from '@fastgpt/global/common/parentFolder/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  AppStorageVersionOptionalReadSchema,
  AppTTSConfigTypeReadSchema,
  AppTemplateUserGuideReadSchema,
  AppTypeReadSchema,
  type AppChatConfigType,
  type AppDetailType,
  type AppTemplateUserGuideReadType,
  type AppTypeRead
} from '@fastgpt/global/core/app/type';
import type { GetToolSetChildrenResponseType } from '@fastgpt/global/openapi/core/app/tool/api';
import {
  ToolSetAppTypeReadSchema,
  type ToolSetAppTypeRead
} from '@fastgpt/global/openapi/core/app/toolSet/api';
import {
  UserTagsReadSchema,
  type SourceMemberType,
  type UserTagsType
} from '@fastgpt/global/support/user/type';

const ClientTemplateUserGuideReadSchema = optionalNullToUndefined(
  AppTemplateUserGuideReadSchema.extend({
    content: optionalNullToUndefined(AppTemplateUserGuideReadSchema.shape.content),
    link: optionalNullToUndefined(AppTemplateUserGuideReadSchema.shape.link)
  })
).catch(undefined);

/**
 * 归一化对话配置中的可选 `ttsConfig.type`：
 * 跨版本未知语音播报模式必须回退为 `'none'`（严禁回退 `'unknown'`，避免非 `'none'` 判定误启用 TTS）。
 */
export const normalizeOptionalChatConfigTts = <T extends AppChatConfigType | undefined>(
  chatConfig: T
): T => {
  if (!isPlainRecord(chatConfig) || chatConfig.ttsConfig === undefined) {
    return chatConfig;
  }

  if (!isPlainRecord(chatConfig.ttsConfig)) {
    const { ttsConfig: _ignored, ...rest } = chatConfig;
    return rest as T;
  }

  return {
    ...chatConfig,
    ttsConfig: {
      ...chatConfig.ttsConfig,
      type: AppTTSConfigTypeReadSchema.parse(chatConfig.ttsConfig.type)
    }
  } as T;
};

/** 归一化应用列表项的 `type`、`folderAccessMode` 与 `sourceMember`。 */
export const normalizeAppListItem = <
  T extends {
    type: AppTypeRead;
    folderAccessMode?: FolderAccessMode;
    sourceMember?: { status: SourceMemberType['status'] };
  }
>(
  item: T
): T => {
  const normalized = normalizeFolderListItem(item, 'app');
  return {
    ...normalized,
    type: AppTypeReadSchema.parse(normalized.type)
  };
};

/** 归一化应用详情响应的 `type`、可选 `version` 及 `chatConfig.ttsConfig`。 */
export const normalizeAppDetail = <T extends AppDetailType>(detail: T): T => {
  const validDetail = assertResponseObject(detail, 'app detail');
  const nextType = AppTypeReadSchema.parse(validDetail.type);
  const nextChatConfig = normalizeOptionalChatConfigTts(validDetail.chatConfig);

  if (validDetail.version !== undefined) {
    const nextVersion = AppStorageVersionOptionalReadSchema.parse(validDetail.version);
    const { version: _version, ...rest } = validDetail;
    return {
      ...rest,
      type: nextType,
      ...(nextVersion !== undefined ? { version: nextVersion } : {}),
      ...(nextChatConfig !== undefined ? { chatConfig: nextChatConfig } : {})
    } as T;
  }

  return {
    ...validDetail,
    type: nextType,
    ...(nextChatConfig !== undefined ? { chatConfig: nextChatConfig } : {})
  };
};

/** 归一化引用应用概要项的 `type` 与可选 `sourceMember`。 */
export const normalizeReferencedAppItem = <
  T extends {
    type: AppTypeRead;
    sourceMember?: { status: SourceMemberType['status'] };
  }
>(
  item: T
): T => {
  const validItem = assertResponseObject(item, 'referenced app');
  return {
    ...validItem,
    type: AppTypeReadSchema.parse(validItem.type),
    ...(validItem.sourceMember !== undefined
      ? {
          sourceMember: normalizeSourceMember(validItem.sourceMember, 'referenced app sourceMember')
        }
      : {})
  };
};

/** 归一化模板列表项/详情项中的 `type`、`userGuide`、`promoteTags` 与 `hideTags`。 */
export const normalizeAppTemplateItem = <
  T extends {
    type: AppTypeRead;
    userGuide?: AppTemplateUserGuideReadType;
    promoteTags?: UserTagsType[];
    hideTags?: UserTagsType[];
  }
>(
  item: T
): T => {
  const validItem = assertResponseObject(item, 'app template');
  const {
    userGuide: rawUserGuide,
    promoteTags: rawPromoteTags,
    hideTags: rawHideTags,
    ...rest
  } = validItem;
  const normalizedUserGuide =
    rawUserGuide !== undefined ? ClientTemplateUserGuideReadSchema.parse(rawUserGuide) : undefined;
  const normalizedPromoteTags =
    rawPromoteTags !== undefined ? UserTagsReadSchema.parse(rawPromoteTags) : undefined;
  const normalizedHideTags =
    rawHideTags !== undefined ? UserTagsReadSchema.parse(rawHideTags) : undefined;

  return {
    ...rest,
    type: AppTypeReadSchema.parse(validItem.type),
    ...(normalizedUserGuide !== undefined ? { userGuide: normalizedUserGuide } : {}),
    ...(normalizedPromoteTags !== undefined ? { promoteTags: normalizedPromoteTags } : {}),
    ...(normalizedHideTags !== undefined ? { hideTags: normalizedHideTags } : {})
  } as T;
};

/** 归一化 `getToolSetChildren` 响应体的 `type` 与 `tools` 数组边界。 */
export const normalizeToolSetChildrenResponse = (
  response: GetToolSetChildrenResponseType
): GetToolSetChildrenResponseType => {
  const validResponse = assertResponseObject(response, 'toolSet children');
  return {
    ...validResponse,
    type: AppTypeReadSchema.parse(validResponse.type),
    tools: normalizeArrayResponse(validResponse.tools, (tool) =>
      assertResponseObject(tool, 'toolSet child')
    )
  };
};

/** 归一化 `listV2` 工具集子工具条目的 `appType` 与可选 `sourceMember`。 */
export const normalizeToolSetListItem = <
  T extends {
    appType: ToolSetAppTypeRead;
    sourceMember?: { status: SourceMemberType['status'] };
  }
>(
  item: T
): T => {
  const validItem = assertResponseObject(item, 'toolSet list item');
  return {
    ...validItem,
    appType: ToolSetAppTypeReadSchema.parse(validItem.appType),
    ...(validItem.sourceMember !== undefined
      ? {
          sourceMember: normalizeSourceMember(
            validItem.sourceMember,
            'toolSet list item sourceMember'
          )
        }
      : {})
  };
};

/** 归一化聊天初始化响应（`init` / `outLink/init`）中的 `app.type` 与 `app.chatConfig.ttsConfig`。 */
export const normalizeInitChatAppField = <
  T extends {
    app: {
      type: AppTypeRead;
      chatConfig?: AppChatConfigType;
    };
  }
>(
  response: T,
  label: string
): T => {
  const validResponse = assertResponseObject(response, label);
  const validApp = assertResponseObject(validResponse.app, `${label} app`);
  const nextChatConfig = normalizeOptionalChatConfigTts(validApp.chatConfig);

  return {
    ...validResponse,
    app: {
      ...validApp,
      type: AppTypeReadSchema.parse(validApp.type),
      ...(nextChatConfig !== undefined ? { chatConfig: nextChatConfig } : {})
    }
  };
};

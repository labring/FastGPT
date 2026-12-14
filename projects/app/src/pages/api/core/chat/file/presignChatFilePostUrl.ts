import { getChatSourceConfig } from '@fastgpt/service/core/chat/config';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import type { CreatePostPresignedUrlResponseType } from '@fastgpt/global/common/file/s3/type';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { PresignChatFilePostUrlSchema } from '@fastgpt/global/openapi/core/chat/file/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createAuthorizedChatFileUploadUrl } from '@/service/core/chat/file/upload';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { homeChatFileSelectConfig } from '@fastgpt/global/core/chat/setting/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { AppFileSelectConfigType } from '@fastgpt/global/core/app/type/config.schema';

/**
 * 合并应用级文件上传配置和文件变量配置。
 * 文件变量可以独立声明允许的文件类型；发布后的上传授权必须同时识别这两种配置，
 * 否则工具运行页虽能渲染文件输入，预签名接口仍会误判为未开启文件上传。
 */
const getPublishedFileSelectConfig = ({
  chatConfig,
  nodes = []
}: {
  chatConfig?: {
    fileSelectConfig?: AppFileSelectConfigType;
    variables?: Array<
      AppFileSelectConfigType & { type?: VariableInputEnum; canLocalUpload?: boolean }
    >;
  };
  nodes?: Array<{
    flowNodeType?: string;
    inputs?: FlowNodeInputItemType[];
  }>;
}): AppFileSelectConfigType | undefined => {
  type FileInputConfig = AppFileSelectConfigType & { canLocalUpload?: boolean };

  const fileVariables: FileInputConfig[] =
    chatConfig?.variables?.filter(
      (item) => item.type === VariableInputEnum.file && item.canLocalUpload !== false
    ) ?? [];
  const pluginFileInputs: FileInputConfig[] = nodes
    .filter((node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput)
    .flatMap((node) => node.inputs ?? [])
    .filter(
      (input) =>
        input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect) &&
        input.canLocalUpload !== false
    );
  const formFileInputs: FileInputConfig[] = nodes
    .filter((node) => node.flowNodeType === FlowNodeTypeEnum.formInput)
    .flatMap((node) => node.inputs ?? [])
    .filter((input) => input.key === NodeInputKeyEnum.userInputForms && Array.isArray(input.value))
    .flatMap((input) => input.value as unknown[])
    .filter(
      (input): input is FileInputConfig & { type: FlowNodeInputTypeEnum } =>
        !!input &&
        typeof input === 'object' &&
        (input as { type?: unknown }).type === FlowNodeInputTypeEnum.fileSelect &&
        (input as FileInputConfig).canLocalUpload !== false
    );
  const localFileInputs = [...fileVariables, ...pluginFileInputs, ...formFileInputs];

  if (!localFileInputs.length) return chatConfig?.fileSelectConfig;

  return {
    ...chatConfig?.fileSelectConfig,
    canSelectFile:
      !!chatConfig?.fileSelectConfig?.canSelectFile ||
      localFileInputs.some((item) => item.canSelectFile ?? true),
    canSelectImg:
      !!chatConfig?.fileSelectConfig?.canSelectImg ||
      localFileInputs.some((item) => item.canSelectImg),
    canSelectVideo:
      !!chatConfig?.fileSelectConfig?.canSelectVideo ||
      localFileInputs.some((item) => item.canSelectVideo),
    canSelectAudio:
      !!chatConfig?.fileSelectConfig?.canSelectAudio ||
      localFileInputs.some((item) => item.canSelectAudio),
    canSelectCustomFileExtension:
      !!chatConfig?.fileSelectConfig?.canSelectCustomFileExtension ||
      localFileInputs.some((item) => item.canSelectCustomFileExtension),
    customFileExtensionList: [
      ...(chatConfig?.fileSelectConfig?.customFileExtensionList ?? []),
      ...localFileInputs.flatMap((item) => item.customFileExtensionList ?? [])
    ]
  };
};

async function handler(req: ApiRequestProps): Promise<CreatePostPresignedUrlResponseType> {
  const {
    customUid,
    authProxy,
    filename,
    contentType,
    declaredExtension,
    declaredFilename,
    size,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  } = parseApiInput({
    req,
    bodySchema: PresignChatFilePostUrlSchema
  }).body;

  const authRes = await authChatTargetCrud({
    allowMissingChat: true,
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });
  if (!authRes.uid) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const fileSelectConfig = await (async () => {
    if (authRes.sourceType === ChatSourceTypeEnum.app) {
      const app =
        authRes.app ?? (await injectRepo(AppRepoToken).findById({ id: authRes.sourceId }));
      if (!app) return Promise.reject(AppErrEnum.unExist);

      if (app.type === AppTypeEnum.hidden) {
        const isHomeApp = await injectRepo(ChatSettingRepoToken).existsByTeamAndApp({
          teamId: String(authRes.teamId),
          appId: String(authRes.sourceId)
        });
        if (isHomeApp) return homeChatFileSelectConfig;
      }

      const { chatConfig, nodes } = await getChatSourceConfig({
        sourceType: authRes.sourceType,
        sourceId: authRes.sourceId,
        app
      });
      return getPublishedFileSelectConfig({ chatConfig, nodes });
    }

    const { chatConfig } = await getChatSourceConfig({
      sourceType: authRes.sourceType,
      sourceId: authRes.sourceId
    });
    return chatConfig.fileSelectConfig;
  })();

  return createAuthorizedChatFileUploadUrl({
    sourceType: authRes.sourceType,
    sourceId: authRes.sourceId,
    chatId,
    teamId: authRes.teamId,
    uid: authRes.uid,
    fileSelectConfig,
    filename,
    contentType,
    declaredExtension,
    declaredFilename,
    size
  });
}

export default NextAPI(handler);

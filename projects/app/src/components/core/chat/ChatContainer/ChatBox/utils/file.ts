import { ChatFileTypeEnum, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  isAuxiliaryGenerationSourceType,
  isUnrestrictedChatFileUploadSourceType
} from '@fastgpt/global/common/chat/source';
import { isChatFileAllowedBySelectConfig as isGlobalChatFileAllowedBySelectConfig } from '@fastgpt/global/core/app/constants';
import { hasEnabledFileSelect } from '@fastgpt/global/core/app/utils';
import type { AppFileSelectConfigType } from '@fastgpt/global/core/app/type/config.schema';
import { ChatTypeEnum } from '../constants';
import { getChatFileTypeByFilename } from '@fastgpt/global/core/chat/file/utils';

/**
 * 决定 Chat 文件上传使用正式策略还是客户端草稿策略。
 * 只有编辑态测试使用临时配置；Home Chat 和辅助生成会话都使用服务端授权的正式配置。
 */
export const resolveChatFileUploadMode = ({
  chatType,
  sourceType
}: {
  chatType: ChatTypeEnum;
  sourceType: ChatSourceTypeEnum;
}): 'runtime' | 'draft' => {
  if (isAuxiliaryGenerationSourceType(sourceType)) {
    return 'runtime';
  }
  if (chatType === ChatTypeEnum.test) return 'draft';
  return 'runtime';
};

export const getUploadChatFileType = (file: Pick<File, 'name' | 'type'>) => {
  const mime = file.type?.trim().toLowerCase() || '';
  if (mime.startsWith('image/')) return ChatFileTypeEnum.image;
  if (mime.startsWith('audio/')) return ChatFileTypeEnum.audio;
  if (mime.startsWith('video/')) return ChatFileTypeEnum.video;
  return getChatFileTypeByFilename(file.name);
};

/**
 * 按 Chat 文件选择配置判断拖拽或粘贴文件是否允许上传。
 *
 * 允许任意文件类型的来源（如 Skill 编辑调试）只要开启任一文件选择能力即放行；
 * 普通来源优先使用文件名后缀，与文件选择器的 accept 和服务端上传策略保持一致，
 * 只有文件名没有后缀时才根据 MIME 大类兼容剪贴板或浏览器生成的匿名媒体文件。
 */
export const isChatFileAllowedBySelectConfig = ({
  file,
  fileSelectConfig,
  sourceType
}: {
  file: Pick<File, 'name' | 'type'>;
  fileSelectConfig: AppFileSelectConfigType;
  sourceType?: ChatSourceTypeEnum;
}) => {
  if (isUnrestrictedChatFileUploadSourceType(sourceType)) {
    return hasEnabledFileSelect(fileSelectConfig);
  }

  return isGlobalChatFileAllowedBySelectConfig({
    filename: file.name,
    contentType: file.type,
    fileType: getUploadChatFileType(file),
    fileSelectConfig
  });
};

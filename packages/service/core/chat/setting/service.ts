import type { ChatSettingModelType } from '@fastgpt/global/core/chat/setting/type';
import { MongoChatSetting } from './schema';

/** 读取团队对话首页已配置的工具列表（用于密钥回显鉴权与运行时校验，隔离路由层直连 Model）。 */
export const getChatSettingSelectedTools = async ({
  teamId,
  appId
}: {
  teamId: string;
  appId?: string;
}): Promise<ChatSettingModelType['selectedTools'] | undefined> => {
  const filter = appId ? { teamId, appId } : { teamId };
  const chatSetting = await MongoChatSetting.findOne(filter, 'selectedTools').lean();
  return chatSetting?.selectedTools;
};

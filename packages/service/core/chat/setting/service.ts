import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import type { ChatSettingModelType } from '@fastgpt/global/core/chat/setting/type';

/** 读取团队对话首页已配置的工具列表（用于密钥回显鉴权与运行时校验，隔离路由层直连 Model）。 */
export const getChatSettingSelectedTools = async ({
  teamId,
  appId
}: {
  teamId: string;
  appId?: string;
}): Promise<ChatSettingModelType['selectedTools'] | undefined> => {
  const repo = injectRepo(ChatSettingRepoToken);
  const chatSetting = appId
    ? await repo.findSelectedToolsByTeamAndApp({ teamId, appId })
    : await repo.findByTeam({ teamId });
  return chatSetting?.selectedTools;
};

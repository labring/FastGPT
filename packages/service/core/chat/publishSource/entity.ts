import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { getChatSourceByPublishChannel } from '@fastgpt/global/core/chat/utils';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';

/** 按本页实际渠道集合批量取名；只投影名称与归属，绝不读取密钥或渠道凭证配置。 */
export const getChatPublishSourceNames = async ({
  teamId,
  appId,
  sources
}: {
  teamId: string;
  appId: string;
  sources: Partial<ChatPublishSourceType>[];
}) => {
  const ids = (types: ChatSourceEnum[]) =>
    [
      ...new Set(sources.filter((s) => s.type && types.includes(s.type)).map((s) => String(s.id)))
    ].filter((id) => isValidEntityId(id));
  const apiIds = ids([ChatSourceEnum.api]);
  const mcpIds = ids([ChatSourceEnum.mcp]);
  const outLinkIds = ids([
    ChatSourceEnum.share,
    ChatSourceEnum.mcpPublish,
    ChatSourceEnum.feishu,
    ChatSourceEnum.wecom,
    ChatSourceEnum.wechat,
    ChatSourceEnum.official_account,
    ChatSourceEnum.dingtalk
  ]);
  const [apiKeys, mcpKeys, outLinks] = await Promise.all([
    apiIds.length
      ? injectRepo(OpenApiRepoToken).findNamesByTeamAndIds({ teamId, ids: apiIds })
      : [],
    mcpIds.length
      ? injectRepo(McpKeyRepoToken).findNamesByTeamAppAndIds({ teamId, appId, ids: mcpIds })
      : [],
    outLinkIds.length
      ? injectRepo(OutLinkRepoToken).findNamesByTeamAppAndIds({ teamId, appId, ids: outLinkIds })
      : []
  ]);
  return new Map<string, string>([
    ...apiKeys.map((item) => [`${ChatSourceEnum.api}:${item._id}`, item.name] as const),
    ...mcpKeys.map((item) => [`${ChatSourceEnum.mcp}:${item._id}`, item.name] as const),
    ...outLinks.flatMap((item) =>
      // 未知历史渠道不映射为 online 等有效来源，交由调用方回退历史 sourceName。
      item.type === UNKNOWN_ENUM_VALUE
        ? []
        : ([[`${getChatSourceByPublishChannel(item.type)}:${item._id}`, item.name]] as const)
    )
  ]);
};

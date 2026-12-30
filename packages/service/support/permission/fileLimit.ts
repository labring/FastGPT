import { getTeamFileUploadLimits } from '../wallet/sub/service';

/** 在完成团队鉴权后解析统一的单文件业务上限，返回值固定为字节。 */
export const getTeamFileSizeLimitBytes = async ({ teamId }: { teamId: string }) => {
  const { maxUploadFileSize } = await getTeamFileUploadLimits(teamId);
  return maxUploadFileSize * 1024 ** 2;
};

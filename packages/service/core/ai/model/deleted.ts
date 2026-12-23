import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { DbSession } from '@fastgpt/dal/db/types';

/** 查找当前团队可追溯的已删除模型。传入 ID 时仅点查对应记录。 */
export const findDeletedModelSummaries = ({
  modelIds,
  teamId,
  tx
}: {
  modelIds?: readonly string[];
  teamId: string;
  tx?: DbSession;
}) =>
  injectRepo(AIModelRepoToken).listDeletedSummaries({
    teamId,
    modelIds,
    tx
  });

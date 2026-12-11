import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';

/** 查找当前团队可追溯的已删除模型。传入 ID 时仅点查对应记录。 */
export const findDeletedModelSummaries = ({
  modelIds,
  teamId,
  session
}: {
  modelIds?: readonly string[];
  teamId: string;
  session?: ClientSession;
}) =>
  injectRepo(AIModelRepoToken).listDeletedSummaries({
    teamId,
    modelIds,
    tx: session ? bridgeClientSessionToDbSession(session, 'main') : undefined
  });

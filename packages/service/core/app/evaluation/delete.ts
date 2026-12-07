import { injectRepo } from '@fastgpt/dal/db/container';
import { EvalItemRepoToken } from '@fastgpt/dal/db/repos/evalItem/repo';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import type { DbSession } from '@fastgpt/dal/db/types';

/**
 * 删除团队下的评估及其评估项。
 * 评估项只保存 evalId，因此必须先按游标分批清理子项，再删除父记录，确保失败重试时仍可定位子项。
 */
export const deleteEvaluationsByTeamId = async (teamId: string, tx?: DbSession) => {
  const evaluationRepo = injectRepo(EvaluationRepoToken);
  const evalItemRepo = injectRepo(EvalItemRepoToken);

  let afterId: string | undefined;
  while (true) {
    const batch = await evaluationRepo.findIdsBatchByTeamId({
      teamId,
      afterId,
      tx
    });
    if (batch.ids.length > 0) {
      await evalItemRepo.deleteByEvalIds({
        evalIds: batch.ids,
        tx
      });
    }
    if (!batch.nextCursor) {
      break;
    }
    afterId = batch.nextCursor;
  }

  await evaluationRepo.deleteByTeamId({ teamId, tx });
};

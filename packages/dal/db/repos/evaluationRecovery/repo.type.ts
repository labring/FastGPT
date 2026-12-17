import type { EvaluationDTO } from '../evaluation/repo.type';

export type EvaluationRecoveryCandidate = Pick<EvaluationDTO, '_id' | 'teamId' | 'errorMessage'>;

export type EvaluationRecoveryRepository = {
  /** 旧版 Admin 只接受可直接执行的 ID，不能把欠费任务交给它。 */
  iterateRunnableIds: () => AsyncGenerator<string>;
  /** 定时补建包含正常任务和指定的暂停原因；充值后只查该团队的暂停任务。 */
  iterateRecoveryCandidates: (params: {
    pausedError: string;
    teamId?: string;
  }) => AsyncGenerator<EvaluationRecoveryCandidate>;
};

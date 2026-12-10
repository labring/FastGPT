import {
  buildModelIssueUpdatePipeline,
  modelIssuesUpdate
} from '@fastgpt/dal/db/mongo/modelIssueUpdate';
import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import type { PipelineStage } from './index';

/** 旧 App 写入口复用 DAL 的 Mongo 更新表达式，待 App 仓储迁移后由仓储直接执行。 */
export const updateMongoModelIssues = <Fields extends object, Result>({
  fields,
  issues,
  unset,
  write
}: {
  fields: Fields;
  issues?: AppModelIssue[];
  unset?: Record<string, ''>;
  write: (update: {
    $set: Fields & { modelIssues?: AppModelIssue[] };
    $unset?: Record<string, ''>;
  }) => PromiseLike<Result>;
}) => {
  const update = modelIssuesUpdate(fields, issues);
  return write(unset ? { ...update, $unset: { ...update.$unset, ...unset } } : update);
};

/** 在现有 App 条件更新内原子合并扫描条目。 */
export const mergeMongoModelIssues = <Result>({
  patch,
  write
}: {
  patch: Parameters<typeof buildModelIssueUpdatePipeline>[0];
  write: (pipeline: PipelineStage[]) => PromiseLike<Result>;
}) => write(buildModelIssueUpdatePipeline(patch));

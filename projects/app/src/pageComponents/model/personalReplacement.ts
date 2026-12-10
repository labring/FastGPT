import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { DatasetModelSlot } from '@fastgpt/global/core/ai/model/issue';
import type {
  ModelIssueCategory,
  ModelIssueResourceItem,
  ReplacePersonalModelReferencesBody
} from '@fastgpt/global/openapi/core/ai/model/references';

export const maxPersonalReplacementItems = 200;
type Replacement = { from: string; to: string; slot?: DatasetModelSlot };
type ModelIssue = ModelIssueResourceItem['issues'][number];
export type PersonalReplacementSelection = Map<string, Map<string, Replacement>>;

/** 一个源 ID 可以同时出现在同一知识库的语言和视觉槽位，两个选择独立保存。 */
export const modelIssueKey = ({ modelId, slot }: ModelIssue) => `${slot ?? 'app'}:${modelId}`;

/** 只有已知状态和目标类型的条目才能生成精确的替换映射。 */
export const getPersonalReplacementModelType = (
  category: ModelIssueCategory,
  issue: ModelIssue
) => {
  if (issue.status === UNKNOWN_ENUM_VALUE) return;
  if (category !== 'dataset') return issue.type;
  if (issue.slot === undefined) return;
  return issue.slot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm;
};

/** 更新单个异常槽位的目标，最后一个目标清空时移除资源条目。 */
export const selectPersonalReplacement = ({
  selection,
  category,
  resourceId,
  issue,
  to
}: {
  selection: PersonalReplacementSelection;
  category: ModelIssueCategory;
  resourceId: string;
  issue: ModelIssue;
  to: string;
}): PersonalReplacementSelection => {
  if (to && !getPersonalReplacementModelType(category, issue)) return selection;
  const current = selection.get(resourceId);
  if (!current && (!to || selection.size >= maxPersonalReplacementItems)) return selection;
  const key = modelIssueKey(issue);
  const next = new Map(selection);
  const resource = new Map(current);
  if (to) resource.set(key, { from: issue.modelId, to, ...(issue.slot && { slot: issue.slot }) });
  else resource.delete(key);
  if (resource.size > 0) next.set(resourceId, resource);
  else next.delete(resourceId);
  return next;
};

/** 按资源封装精确映射，App 只传模型 ID，知识库同时传槽位。 */
export const buildPersonalReplacement = (
  category: ModelIssueCategory,
  selection: PersonalReplacementSelection
): ReplacePersonalModelReferencesBody =>
  category === 'dataset'
    ? {
        resourceType: 'dataset',
        items: [...selection].map(([datasetId, replacements]) => ({
          datasetId,
          replacements: [...replacements.values()]
        }))
      }
    : {
        resourceType: 'app',
        items: [...selection].map(([appId, replacements]) => ({
          appId,
          replacements: [...replacements.values()].map(({ from, to }) => ({ from, to }))
        }))
      };

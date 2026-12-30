import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import type { WorkflowType } from '../ChatAgent/utils';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';

export type AppForm2WorkflowFnType = ({
  nodes,
  chatConfig,
  scheduledTasks
}: {
  nodes: StoreNodeItemType[];
  chatConfig: AppChatConfigType;
  /** 载入版本的定时任务；缺省按空列表处理。 */
  scheduledTasks?: ScheduledTaskClientItemType[];
}) => AppFormEditFormType;

export type Form2WorkflowFnType = (
  data: AppFormEditFormType,
  t: any
) => WorkflowType & {
  chatConfig: AppChatConfigType;
};

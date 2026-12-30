/**
 * 定时任务入口行（系统配置抽屉原位替换旧「定时执行」行）：
 * 展示「定时任务」+「已启用 n 个任务」，点击打开双栏定时任务配置窗口。
 * 数据来自编辑器工作副本，全部操作只改工作副本，不做网络请求。
 */

import React, { useState } from 'react';
import type { FlexProps } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';
import AppConfigItem, { AppConfigItemAction } from '../AppConfigItem';
import ScheduledTaskModal from './index';

const ScheduledTaskEntry = ({
  tasks,
  onChangeTasks,
  appVariables,
  fileUploadEnabled,
  ...rest
}: {
  /** 编辑器工作副本中的任务列表。 */
  tasks: ScheduledTaskClientItemType[];
  /** 提交新的工作副本任务列表。 */
  onChangeTasks: (tasks: ScheduledTaskClientItemType[]) => void;
  appVariables: VariableItemType[];
  fileUploadEnabled?: boolean;
} & Omit<FlexProps, 'children'>) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const enabledCount = tasks.filter((task) => task.enabled).length;

  return (
    <>
      <AppConfigItem
        icon={'core/app/schedulePlan'}
        label={t('app:scheduled_task')}
        tip={<QuestionTip ml={1} label={t('app:scheduled_task_tip')} />}
        action={
          <AppConfigItemAction
            tooltip={t('app:scheduled_task_open_tooltip')}
            onClick={() => setIsOpen(true)}
          >
            {t('app:scheduled_task_enabled_count', { n: enabledCount })}
          </AppConfigItemAction>
        }
        {...rest}
      />
      {isOpen && (
        <ScheduledTaskModal
          tasks={tasks}
          onChangeTasks={onChangeTasks}
          appVariables={appVariables}
          fileUploadEnabled={fileUploadEnabled}
          onClose={() => setIsOpen(false)}
        />
      )}
    </>
  );
};

export default React.memo(ScheduledTaskEntry);

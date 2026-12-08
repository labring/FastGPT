import React, { useMemo } from 'react';
import { useTranslation } from 'next-i18next';
import { useContextSelector } from 'use-context-selector';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import { getAgentToolRuntimeStatus } from '@fastgpt/global/core/app/formEdit/utils';
import {
  PluginStatusEnum,
  PluginStatusMap,
  type PluginStatusType
} from '@fastgpt/global/core/plugin/type';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { getAgentToolSource, isDebugToolSource } from '@fastgpt/global/core/app/tool/utils';
import {
  getAgentToolIdentityKey,
  getPromptRefToolId
} from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import DebugToolTag from '@fastgpt/web/components/core/plugin/tool/DebugToolTag';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { AppContext } from '@/pageComponents/app/detail/context';
import { getPluginToolSecretList } from '@/web/core/plugin/team/api';
import { getToolErrorMessage } from '@/web/core/workflow/check/message';
import FormResourceCard from './FormResourceCard';

type BoundTeamSecretTarget = {
  identityKey: string;
  toolId: string;
  source?: string;
  version?: string;
  secretId: string;
};

/**
 * 渲染已选工具卡片列表（支持独立 ChatAgent 表单与工作流 Agent 节点复用）。
 * 复用通用 FormResourceCard 统一卡片尺寸、溢出截断、状态呈现与悬浮绝对定位操作按钮。
 */
const SelectedToolCardList = React.memo(function SelectedToolCardList({
  selectedTools,
  onConfigTool,
  onRemoveTool,
  cardHeight = '46px',
  avatarSize = '28px',
  compact = false
}: {
  selectedTools: SelectedToolItemType[];
  onConfigTool: (tool: SelectedToolItemType) => void;
  onRemoveTool: (id: string, source?: string) => void;
  cardHeight?: number | string;
  avatarSize?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const appId = useContextSelector(AppContext, (v) => v?.appId) || undefined;

  const teamSecretTargets = useMemo<BoundTeamSecretTarget[]>(
    () =>
      selectedTools.reduce<BoundTeamSecretTarget[]>((acc, item) => {
        const secretInput = item.inputs?.find(
          (input) => input.key === NodeInputKeyEnum.systemInputConfig
        );
        const secretValue = secretInput?.value as
          | { type?: SystemToolSecretInputTypeEnum; secretId?: string }
          | undefined;
        const secretId =
          secretValue?.type === SystemToolSecretInputTypeEnum.team &&
          typeof secretValue.secretId === 'string'
            ? secretValue.secretId.trim()
            : '';
        const toolId = item.pluginId || item.id;
        if (!secretId || !toolId) return acc;

        acc.push({
          identityKey: getAgentToolIdentityKey(item),
          toolId,
          source: getAgentToolSource(item),
          version: item.version,
          secretId
        });
        return acc;
      }, []),
    [selectedTools]
  );

  const teamSecretCheckKey = useMemo(
    () =>
      teamSecretTargets
        .map(
          (item) =>
            `${item.identityKey}:${item.toolId}:${item.source ?? ''}:${item.version ?? ''}:${item.secretId}`
        )
        .join('|'),
    [teamSecretTargets]
  );

  const { data: invalidTeamSecretMap = {} } = useRequest(
    async () => {
      if (teamSecretTargets.length === 0) return {} as Record<string, boolean>;

      const results = await Promise.all(
        teamSecretTargets.map(async (target) => {
          const res = await getPluginToolSecretList({
            toolId: target.toolId,
            source: target.source,
            version: target.version,
            appId,
            selectedSecretId: target.secretId
          }).catch(() => null);
          const status = res?.selectedSecretStatus;
          const isInvalid =
            !!status && status.id === target.secretId && (!status.exists || !status.available);
          return [target.identityKey, isInvalid] as const;
        })
      );

      return Object.fromEntries(results);
    },
    {
      manual: false,
      refreshDeps: [teamSecretCheckKey, appId],
      errorToast: ''
    }
  );

  const statusLabelMap: Partial<Record<PluginStatusType, string>> = {
    [PluginStatusEnum.SoonOffline]: t('app:toolkit_status_soon_offline'),
    [PluginStatusEnum.Offline]: t('common:error.tool_not_exist')
  };

  return (
    <>
      {selectedTools.map((item) => {
        const identityKey = getAgentToolIdentityKey(item);
        const status = item.status ?? item.pluginData?.status;
        const runtimeStatus = getAgentToolRuntimeStatus(item);
        const toolError = getToolErrorMessage({
          status,
          error: item.pluginData?.error,
          t
        });
        const hasToolError = runtimeStatus === 'invalid' || runtimeStatus === 'offline';
        const isUnconfigured =
          runtimeStatus === 'waitingForConfig' || Boolean(invalidTeamSecretMap[identityKey]);
        const toolSource = getAgentToolSource(item);
        const isDebugTool = isDebugToolSource(toolSource);
        const isSoonOffline = status === PluginStatusEnum.SoonOffline;
        const hasStatusTag = isSoonOffline || isUnconfigured || isDebugTool;

        return (
          <FormResourceCard
            key={identityKey}
            compact={compact}
            avatar={
              <Avatar
                src={item.avatar}
                w={compact ? '18px' : avatarSize}
                h={compact ? '18px' : avatarSize}
                borderRadius={compact ? 'xs' : 'sm'}
              />
            }
            name={item.name}
            nameFontWeight={'medium'}
            isUnavailable={hasToolError}
            tooltipLabel={toolError || item.intro}
            errorText={toolError}
            statusContent={
              hasStatusTag ? (
                <>
                  {isSoonOffline && (
                    <MyTag colorSchema={PluginStatusMap[status].tagColor} type="borderFill">
                      {statusLabelMap[status]}
                    </MyTag>
                  )}
                  {isUnconfigured && (
                    <MyTag colorSchema="blue" type="fill">
                      {t('app:wait_for_config')}
                    </MyTag>
                  )}
                  {isDebugTool && <DebugToolTag />}
                </>
              ) : undefined
            }
            actions={
              <>
                {!hasToolError && (
                  <MyIconButton
                    icon="common/setting"
                    tip={t('app:tool_param_config')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onConfigTool(item);
                    }}
                  />
                )}
                <MyIconButton
                  icon="delete"
                  hoverBg="red.50"
                  hoverColor="red.600"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveTool(getPromptRefToolId(item), toolSource);
                  }}
                />
              </>
            }
            flexProps={
              compact
                ? undefined
                : {
                    h: cardHeight,
                    px: 3,
                    py: 0,
                    boxShadow: 'none',
                    borderRadius: 'md'
                  }
            }
          />
        );
      })}
    </>
  );
});

export default SelectedToolCardList;

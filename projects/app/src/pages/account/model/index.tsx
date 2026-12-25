import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Flex } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import AccountContainer from '@/pageComponents/account/AccountContainer';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { accountPageRootStyles, accountTitleTextStyles } from '@/pageComponents/account/styles';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useToast } from '@fastgpt/web/hooks/useToast';
import Badge from '@/components/Badge';
import ModelTable from '@/components/core/ai/ModelTable';
import ModelManagementContainer, {
  type ModelTabType
} from '@/pageComponents/model/ModelManagementContainer';
import ReplaceModelsModal, {
  loadModelReferenceStatus
} from '@/pageComponents/model/ReplaceModelsModal';
import { useModelQuery } from '@/web/core/ai/model/useModelQuery';
import { getTeamPlanEntitlements } from '@/web/support/user/team/api';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';

const ModelProvider = () => {
  const { t } = useSafeTranslation();
  const { feConfigs, initd } = useSystemStore();
  const { userInfo } = useUserStore();
  const { toast } = useToast();
  const router = useRouter();

  const isRoot = userInfo?.username === 'root';
  const canManageModel = Boolean(isRoot || userInfo?.team?.permission?.hasModelCreatePer);
  const isTeamOwner = Boolean(
    isRoot ||
    userInfo?.team?.permission?.isOwner ||
    userInfo?.team?.role === TeamMemberRoleEnum.owner
  );
  const teamId = userInfo?.team?.teamId;
  const tmbId = userInfo?.team?.tmbId;
  const [teamModelEntitlement, setTeamModelEntitlement] = useState<{
    teamId: string;
    canUseTeamModel?: boolean;
  }>();
  const [replaceSession, setReplaceSession] = useState<{ teamId: string; tmbId?: string }>();
  const [modelRefreshKey, setModelRefreshKey] = useState(0);

  // 开启团队模型时向服务端读取当前团队权威准入权益，避免前端从缺失字段推断许可或沿用旧团队状态。
  useEffect(() => {
    if (!initd || !feConfigs.isPlus || !feConfigs.enable_team_model || !teamId) return;

    let active = true;
    void getTeamPlanEntitlements()
      .then((result) => {
        if (!active) return;
        const canUseTeamModel =
          result && result.scope === 'entitlements' && typeof result.canUseTeamModel === 'boolean'
            ? result.canUseTeamModel
            : undefined;
        setTeamModelEntitlement({ teamId, canUseTeamModel });
      })
      .catch(() => {
        if (active) {
          setTeamModelEntitlement({ teamId, canUseTeamModel: undefined });
        }
      });

    return () => {
      active = false;
    };
  }, [feConfigs.enable_team_model, feConfigs.isPlus, initd, teamId]);

  const isEntitlementSettled = Boolean(teamId && teamModelEntitlement?.teamId === teamId);
  const isWaitingTeamModelEntitlement = Boolean(
    initd && feConfigs.isPlus && feConfigs.enable_team_model && (!teamId || !isEntitlementSettled)
  );
  // 商业套餐下以服务端有效权益为准，查询失败时按 fail-closed 隐藏管理页签。
  const showTeamModelManagement = Boolean(
    initd &&
    feConfigs.isPlus &&
    feConfigs.enable_team_model &&
    isEntitlementSettled &&
    teamModelEntitlement?.canUseTeamModel === true
  );
  // 仅在系统初始化及当前团队权益明确判定禁用时清理 URL，冷启动等待或查询失败不破坏原始链接。
  const isTeamModelExplicitlyDisabled = Boolean(
    initd &&
    feConfigs.isPlus &&
    (!feConfigs.enable_team_model ||
      (isEntitlementSettled && teamModelEntitlement?.canUseTeamModel === false))
  );
  const referenceStatusQuery = useModelQuery({
    enabled: Boolean(initd && feConfigs.isPlus && isTeamOwner && teamId),
    // 有意不监听目录变更，避免手工启停/编辑模型时高频触发全团队 exists 扫描；仅在页面进入与替换提交后刷新。
    observeCatalog: false,
    keepPreviousData: true,
    queryKey: 'model-reference-badges',
    read: loadModelReferenceStatus
  });
  const referenceStatus = referenceStatusQuery.data ?? referenceStatusQuery.previousData;
  const closeReplaceModal = () =>
    setReplaceSession((current) => (current === replaceSession ? undefined : current));
  const replaceAction =
    isTeamOwner && teamId ? (
      <Badge isDot dotSize="8px" count={referenceStatus?.hasAnyBadge ? 1 : 0}>
        <Button
          variant="whiteBase"
          h="36px"
          whiteSpace="nowrap"
          onClick={() => setReplaceSession({ teamId, tmbId })}
        >
          {t('config_model:replace_entry')}
        </Button>
      </Badge>
    ) : undefined;

  const modelTabList = useMemo<{ label: string; value: ModelTabType }[]>(
    () => [
      { label: t('config_model:active_model'), value: 'active_model' },
      { label: t('config_model:config_model'), value: 'config' },
      { label: t('config_model:channel'), value: 'channel' },
      { label: t('config_model:log'), value: 'channel_log' },
      { label: t('config_model:monitoring'), value: 'account_model' }
    ],
    [t]
  );

  const handleBeforeTabChange = useCallback(
    (targetTab: ModelTabType, options?: { silent?: boolean }) => {
      if (targetTab === 'active_model') return true;

      if (!canManageModel) {
        if (!options?.silent) {
          toast({
            status: 'warning',
            title: t('common:error_un_permission')
          });
        }
        return false;
      }
      return true;
    },
    [canManageModel, t, toast]
  );

  useEffect(() => {
    if (!initd || feConfigs.isPlus) return;
    void router.replace('/account/info');
  }, [feConfigs.isPlus, initd, router]);

  useEffect(() => {
    if (!router.isReady || !isTeamModelExplicitlyDisabled) return;
    if (router.query?.modelTab === undefined) return;

    const { modelTab: _removedTab, ...restQuery } = router.query;
    void router.replace(
      {
        pathname: router.pathname,
        query: restQuery
      },
      undefined,
      { shallow: true }
    );
  }, [isTeamModelExplicitlyDisabled, router]);

  if (replaceSession && (replaceSession.teamId !== teamId || replaceSession.tmbId !== tmbId)) {
    setReplaceSession(undefined);
  }

  if (!initd || !feConfigs.isPlus || isWaitingTeamModelEntitlement) {
    return <AccountContainer isLoading>{null}</AccountContainer>;
  }

  return (
    <AccountContainer>
      <Flex {...accountPageRootStyles} flexDirection={'column'}>
        {!showTeamModelManagement && (
          <Flex
            display={['none', 'flex']}
            h={'64px'}
            flexShrink={0}
            px={6}
            alignItems={'center'}
            borderBottom={'1px solid'}
            borderColor={'myGray.200'}
          >
            <Box as={'h1'} {...accountTitleTextStyles}>
              {t('common:model.provider_title')}
            </Box>
          </Flex>
        )}
        <Flex
          flex={'1 0 0'}
          minH={['calc(100dvh - 78px)', 0]}
          flexDirection={'column'}
          gap={4}
          py={6}
          pt={[4, 6]}
        >
          {showTeamModelManagement ? (
            <ModelManagementContainer
              channelType="team"
              scrollPositionKey="account-model-tabs"
              defaultTab="active_model"
              customTabs={modelTabList}
              onBeforeTabChange={handleBeforeTabChange}
              renderCustomTab={(tab, TabNode) =>
                tab === 'active_model' ? (
                  <ModelTable
                    key={modelRefreshKey}
                    permissionConfig
                    contentPx={6}
                    Tab={TabNode}
                    actions={replaceAction}
                  />
                ) : null
              }
            />
          ) : (
            <ModelTable
              key={modelRefreshKey}
              permissionConfig
              contentPx={6}
              actions={replaceAction}
            />
          )}
        </Flex>
      </Flex>
      {isTeamOwner &&
        replaceSession &&
        replaceSession.teamId === teamId &&
        replaceSession.tmbId === tmbId && (
          <ReplaceModelsModal
            statusQuery={referenceStatusQuery}
            onClose={closeReplaceModal}
            onSubmitted={() => {
              referenceStatusQuery.refresh();
              setModelRefreshKey((current) => current + 1);
            }}
          />
        )}
    </AccountContainer>
  );
};

export default ModelProvider;

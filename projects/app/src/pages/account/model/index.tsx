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
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';

const ModelProvider = () => {
  const { t } = useSafeTranslation();
  const { feConfigs, initd, subPlans } = useSystemStore();
  const { userInfo, teamPlanStatus, initTeamPlanStatus } = useUserStore();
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
  const hasCommercialStandardPlans = Boolean(subPlans?.standard);
  const [settledPlanTeamId, setSettledPlanTeamId] = useState<string>();
  const [replaceSession, setReplaceSession] = useState<{ teamId: string; tmbId?: string }>();
  const [modelRefreshKey, setModelRefreshKey] = useState(0);

  // 开启团队模型时刷新当前团队套餐，避免切换团队、开关商业套餐或管理员改配额后沿用旧缓存状态。
  useEffect(() => {
    if (!initd || !feConfigs.isPlus || !feConfigs.enable_team_model) return;
    if (!teamId || !initTeamPlanStatus) return;

    let active = true;
    void initTeamPlanStatus()
      .catch(() => undefined)
      .finally(() => {
        if (active) {
          setSettledPlanTeamId(teamId);
        }
      });

    return () => {
      active = false;
    };
  }, [feConfigs.enable_team_model, feConfigs.isPlus, initTeamPlanStatus, initd, teamId]);

  const isTeamPlanForCurrentTeam = Boolean(
    teamPlanStatus &&
    (!teamPlanStatus.standard?.teamId || !teamId || teamPlanStatus.standard.teamId === teamId)
  );
  const isWaitingTeamPlan = Boolean(
    feConfigs.enable_team_model &&
    hasCommercialStandardPlans &&
    teamId &&
    !isTeamPlanForCurrentTeam &&
    settledPlanTeamId !== teamId
  );
  // 商业套餐启用时，teamModelRequestsPerMinute 未配置或为 0 表示禁止使用团队模型，直接隐藏管理入口。
  const isTeamModelPlanSupported = isTeamPlanForCurrentTeam
    ? !teamPlanStatus?.standard || (teamPlanStatus.standard.teamModelRequestsPerMinute ?? 0) > 0
    : !hasCommercialStandardPlans;
  const showTeamModelManagement = Boolean(feConfigs.enable_team_model && isTeamModelPlanSupported);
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
    if (!router.isReady || isWaitingTeamPlan || showTeamModelManagement) return;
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
  }, [isWaitingTeamPlan, router, showTeamModelManagement]);

  if (replaceSession && (replaceSession.teamId !== teamId || replaceSession.tmbId !== tmbId)) {
    setReplaceSession(undefined);
  }

  if (!initd || !feConfigs.isPlus || isWaitingTeamPlan) {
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

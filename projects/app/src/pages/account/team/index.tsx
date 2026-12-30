'use client';
import { getStandardPlanConfigLevel } from '@fastgpt/global/support/wallet/sub/utils';
import { canManageTeamNotifications } from '@fastgpt/global/support/user/team/controller';
import NotificationBinding from '@/components/support/user/inform/NotificationBinding';
import AccountContainer from '@/pageComponents/account/AccountContainer';
import { Box, Flex, useDisclosure } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import TeamSelector from '@/pageComponents/account/TeamSelector';
import { useUserStore } from '@/web/support/user/useUserStore';
import React, { useMemo } from 'react';
import { useContextSelector } from 'use-context-selector';
import { useRouter } from 'next/router';
import FillRowTabs from '@fastgpt/web/components/common/Tabs/FillRowTabs';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { TeamContext, TeamModalContextProvider } from '@/pageComponents/account/team/context';
import dynamic from 'next/dynamic';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { accountPageRootStyles, accountTitleTextStyles } from '@/pageComponents/account/styles';

const UpdateContact = dynamic(() => import('@/components/support/user/inform/UpdateContactModal'));
const MemberTable = dynamic(() => import('@/pageComponents/account/team/MemberTable'));
const PermissionManage = dynamic(
  () => import('@/pageComponents/account/team/PermissionManage/index')
);
const AuditLog = dynamic(() => import('@/pageComponents/account/team/Audit/index'));
const GroupManage = dynamic(() => import('@/pageComponents/account/team/GroupManage/index'));
const OrgManage = dynamic(() => import('@/pageComponents/account/team/OrgManage/index'));

export enum TeamTabEnum {
  member = 'member',
  org = 'org',
  group = 'group',
  permission = 'permission',
  audit = 'audit'
}

const Team = () => {
  const router = useRouter();

  const { teamTab = TeamTabEnum.member } = router.query as { teamTab: `${TeamTabEnum}` };

  const { t } = useSafeTranslation();
  const { userInfo, teamPlanStatus } = useUserStore();
  const standardPlan = teamPlanStatus?.standard;
  const level = standardPlan?.currentSubLevel;
  const { subPlans, feConfigs } = useSystemStore();
  const notificationModal = useDisclosure();
  const planContent = useMemo(() => {
    const plan =
      level !== undefined ? subPlans?.standard?.[getStandardPlanConfigLevel(level)] : undefined;
    if (!plan) return;
    return {
      auditLogStoreDuration: standardPlan?.auditLogStoreDuration ?? plan.auditLogStoreDuration
    };
  }, [subPlans?.standard, level, standardPlan?.auditLogStoreDuration]);
  const { toast } = useToast();

  const { setEditTeamData, teamSize } = useContextSelector(TeamContext, (v) => v);

  const Tabs = useMemo(
    () => (
      <FillRowTabs
        w={['100%', 'auto']}
        size={'sm'}
        scrollPositionKey={'account-team-tabs'}
        list={[
          {
            label: t('account_team:total_team_members', { amount: teamSize }),
            value: TeamTabEnum.member
          },
          { label: t('account_team:org'), value: TeamTabEnum.org },
          { label: t('account_team:group'), value: TeamTabEnum.group },
          { label: t('account_team:permission'), value: TeamTabEnum.permission },
          ...(userInfo?.team.permission.hasManagePer
            ? [{ label: t('account_team:audit_log'), value: TeamTabEnum.audit }]
            : [])
        ]}
        value={teamTab}
        onChange={(e) => {
          if (
            userInfo?.username !== 'root' &&
            e === TeamTabEnum.audit &&
            planContent &&
            !planContent?.auditLogStoreDuration
          ) {
            toast({
              status: 'warning',
              title: t('common:not_permission')
            });
            return;
          }
          router.replace({
            query: {
              ...router.query,
              teamTab: e
            }
          });
        }}
      />
    ),
    [
      planContent,
      router,
      t,
      teamTab,
      teamSize,
      toast,
      userInfo?.team.permission.hasManagePer,
      userInfo?.username
    ]
  );

  return (
    <AccountContainer>
      <Flex {...accountPageRootStyles} flexDirection={'column'}>
        {/* header */}
        <Flex
          w={'100%'}
          h={'64px'}
          flexShrink={0}
          px={[4, 6]}
          gap={2}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
          bg={'white'}
          align={'center'}
          justify={'space-between'}
        >
          <Flex align={'center'} minW={0}>
            <Box as={'h1'} flexShrink={0} display={['none', 'block']} {...accountTitleTextStyles}>
              {t('account:team')}
            </Box>
            <Flex align={'center'} ml={[0, 6]} minW={0}>
              <TeamSelector height={'34px'} maxW="100%" />
            </Flex>
            {Boolean(userInfo?.team?.permission.isOwner) && (
              <Flex align={'center'} justify={'center'} ml={[0, 2]} flexShrink={0} p={'0.44rem'}>
                <MyIcon
                  name="edit"
                  w="18px"
                  cursor="pointer"
                  _hover={{
                    color: 'primary.500'
                  }}
                  onClick={() => {
                    if (!userInfo?.team) return;
                    setEditTeamData({
                      id: userInfo.team.teamId,
                      name: userInfo.team.teamName,
                      avatar: userInfo.team.teamAvatar ?? undefined
                    });
                  }}
                />
              </Flex>
            )}
          </Flex>

          {feConfigs.isPlus && userInfo && canManageTeamNotifications(userInfo.team) && (
            <>
              <NotificationBinding mode="notification_account" onOpen={notificationModal.onOpen} />
              {notificationModal.isOpen && (
                <UpdateContact mode="notification_account" onClose={notificationModal.onClose} />
              )}
            </>
          )}
        </Flex>

        {/* table */}
        <Box
          py={6}
          pt={[4, 6]}
          px={teamTab === TeamTabEnum.org ? 6 : 0}
          flex={['0 0 auto', '1 0 0']}
          minH={0}
          display={'flex'}
          flexDirection={'column'}
          overflow={['visible', 'hidden']}
        >
          {teamTab === TeamTabEnum.member && <MemberTable Tabs={Tabs} />}
          {teamTab === TeamTabEnum.org && <OrgManage Tabs={Tabs} />}
          {teamTab === TeamTabEnum.group && <GroupManage Tabs={Tabs} />}
          {teamTab === TeamTabEnum.permission && <PermissionManage Tabs={Tabs} />}
          {teamTab === TeamTabEnum.audit && <AuditLog Tabs={Tabs} />}
        </Box>
      </Flex>
    </AccountContainer>
  );
};

const Render = () => {
  const { userInfo } = useUserStore();

  return !!userInfo?.team ? (
    <TeamModalContextProvider>
      <Team />
    </TeamModalContextProvider>
  ) : null;
};

export default React.memo(Render);

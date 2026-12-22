import ShareBrandFeature from './ShareBrandFeature';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import type { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { getStandardPlanConfigLevel } from '@fastgpt/global/support/wallet/sub/utils';
import type { UnknownEnumValue } from '@fastgpt/global/common/zod/enum';
import { SubModeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import React, { useMemo } from 'react';
import { Box, Flex, Grid, Text } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import dynamic from 'next/dynamic';
import Markdown from '@/components/Markdown';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import { useUserStore } from '@/web/support/user/useUserStore';
import { formatFileSize } from '@fastgpt/global/common/file/tools';
import type { TeamPlanStandardType } from '@fastgpt/global/support/wallet/sub/type';
import { getFileUploadLimits } from '@fastgpt/global/common/file/limit';

const ModelPriceModal = dynamic(() =>
  import('@/components/core/ai/ModelTable').then((mod) => mod.ModelPriceModal)
);

const StandardPlanContentList = ({
  level,
  mode,
  standplan,
  shareBrandPlacement = 'last',
  highlightShareBrand = false,
  showShareBrandTip = highlightShareBrand
}: {
  level: `${StandardSubLevelEnum}` | UnknownEnumValue;
  mode: `${SubModeEnum}`;
  standplan?: TeamPlanStandardType;
  shareBrandPlacement?: 'first' | 'last';
  highlightShareBrand?: boolean;
  showShareBrandTip?: boolean;
}) => {
  const { t } = useSafeTranslation();

  const { subPlans, feConfigs } = useSystemStore();
  const { userInfo } = useUserStore();

  const planContent = useMemo(() => {
    const isWecomTeam = !!userInfo?.team?.isWecomTeam;
    const formatMode = isWecomTeam ? SubModeEnum.year : mode;

    // For wecom teams, free plan should use basic plan config
    const effectiveLevel = isWecomTeam && level === 'free' ? 'basic' : level;
    const plan = subPlans?.standard?.[getStandardPlanConfigLevel(effectiveLevel)];

    if (!plan) return;
    const uploadLimits = getFileUploadLimits({
      teamPlan: {
        maxUploadFileSize: standplan?.maxUploadFileSize,
        maxUploadFileCount: standplan?.maxUploadFileCount
      },
      plan,
      systemLimit: {
        uploadFileMaxSize: feConfigs.limit.uploadFileMaxSize,
        uploadFileMaxAmount: feConfigs.limit.uploadFileMaxAmount
      }
    });
    // For wecom free plan (trial), use WecomFreePlan constants

    return {
      price: plan.price * (formatMode === SubModeEnum.month ? 1 : 10),
      annualBonusPoints:
        formatMode === SubModeEnum.month
          ? 0
          : (standplan?.annualBonusPoints ?? plan.annualBonusPoints),
      totalPoints:
        standplan?.totalPoints ??
        (isWecomTeam
          ? (plan.wecom?.points ?? 2000)
          : plan.totalPoints * (formatMode === SubModeEnum.month ? 1 : 12)),
      requestsPerMinute: standplan?.requestsPerMinute ?? plan.requestsPerMinute,
      teamModelRequestsPerMinute:
        standplan?.teamModelRequestsPerMinute ?? plan.teamModelRequestsPerMinute,
      maxTeamMember: standplan?.maxTeamMember ?? plan.maxTeamMember,
      maxAppAmount: standplan?.maxAppAmount ?? plan.maxAppAmount,
      maxDatasetAmount: standplan?.maxDatasetAmount ?? plan.maxDatasetAmount,
      maxDatasetSize: standplan?.maxDatasetSize ?? plan.maxDatasetSize,
      websiteSyncPerDataset: standplan?.websiteSyncPerDataset ?? plan.websiteSyncPerDataset,
      chatHistoryStoreDuration:
        standplan?.chatHistoryStoreDuration ?? plan.chatHistoryStoreDuration,
      auditLogStoreDuration: standplan?.auditLogStoreDuration ?? plan.auditLogStoreDuration,
      appRegistrationCount: standplan?.appRegistrationCount ?? plan.appRegistrationCount,
      ticketResponseTime: standplan?.ticketResponseTime ?? plan.ticketResponseTime,
      customDomain: standplan?.customDomain ?? plan.customDomain,
      maxUploadFileSize: formatFileSize(uploadLimits.maxUploadFileSize * 1024 ** 2),
      maxUploadFileCount: uploadLimits.maxUploadFileCount,
      enableSandbox: standplan?.enableSandbox ?? plan.enableSandbox
    };
  }, [
    subPlans?.standard,
    level,
    mode,
    userInfo?.team?.isWecomTeam,
    standplan?.totalPoints,
    standplan?.annualBonusPoints,
    standplan?.requestsPerMinute,
    standplan?.teamModelRequestsPerMinute,
    standplan?.maxTeamMember,
    standplan?.maxAppAmount,
    standplan?.maxDatasetAmount,
    standplan?.maxDatasetSize,
    standplan?.websiteSyncPerDataset,
    standplan?.chatHistoryStoreDuration,
    standplan?.auditLogStoreDuration,
    standplan?.appRegistrationCount,
    standplan?.ticketResponseTime,
    standplan?.customDomain,
    standplan?.maxUploadFileSize,
    standplan?.maxUploadFileCount,
    standplan?.enableSandbox,
    feConfigs.limit.uploadFileMaxSize,
    feConfigs.limit.uploadFileMaxAmount
  ]);

  // 个人套餐使用团队实际权益；购买页没有订阅快照，继续展示套餐模板配置。
  const canHideShareBrand = standplan ? standplan.canHideShareBrand === true : undefined;

  return planContent ? (
    <Grid gap={4} fontSize={'sm'} fontWeight={500}>
      {shareBrandPlacement === 'first' && (
        <ShareBrandFeature
          level={getStandardPlanConfigLevel(level)}
          highlight={highlightShareBrand}
          showTip={showShareBrandTip}
          canHideShareBrand={canHideShareBrand}
        />
      )}
      <Flex alignItems={'center'}>
        <MyIcon
          name={'price/right'}
          w={'16px'}
          mr={3}
          color={planContent.annualBonusPoints ? '#BB182C' : 'primary.600'}
        />
        <Flex alignItems={'center'}>
          {planContent.annualBonusPoints ? (
            <>
              <Text fontWeight={'bold'} color={'myGray.600'} textDecoration={'line-through'} mr={1}>
                {planContent.totalPoints}
              </Text>
              <Text fontWeight={'bold'} color={'#DF531E'}>
                {planContent.totalPoints + planContent.annualBonusPoints}
              </Text>
              <Text color={'myGray.600'} ml={1}>
                {t('common:support.wallet.subscription.point')}
              </Text>
            </>
          ) : (
            <Box fontWeight={'bold'} color={'myGray.600'} display={'flex'}>
              <Text>{planContent.totalPoints}</Text>
              <Text ml={1}>{t('common:support.wallet.subscription.point')}</Text>
            </Box>
          )}
          <ModelPriceModal>
            {({ onOpen }) => (
              <QuestionTip ml={1} label={t('common:aipoint_desc')} onClick={onOpen} />
            )}
          </ModelPriceModal>
        </Flex>
      </Flex>
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box fontWeight={'bold'} color={'myGray.600'}>
          {t('common:n_dataset_size', {
            amount: planContent.maxDatasetSize
          })}
        </Box>
      </Flex>
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {t('common:n_team_members', {
            amount: planContent.maxTeamMember
          })}
        </Box>
      </Flex>
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {t('common:n_agent_amount', {
            amount: planContent.maxAppAmount
          })}
        </Box>
      </Flex>
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {t('common:n_dataset_amount', {
            amount: planContent.maxDatasetAmount
          })}
        </Box>
      </Flex>
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {t('common:n_chat_records_retain', {
            amount: planContent.chatHistoryStoreDuration
          })}
        </Box>
      </Flex>
      {!!planContent.auditLogStoreDuration && (
        <Flex alignItems={'center'}>
          <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
          <Box color={'myGray.600'}>
            {t('common:n_team_audit_day', {
              amount: planContent.auditLogStoreDuration
            })}
          </Box>
        </Flex>
      )}
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {t('common:n_team_qpm', {
            amount: planContent.requestsPerMinute
          })}
        </Box>
        <QuestionTip ml={1} label={t('common:qpm_desc')} />
      </Flex>
      {feConfigs.enable_team_model && !!planContent.teamModelRequestsPerMinute && (
        <Flex alignItems={'center'}>
          <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
          <Box color={'myGray.600'}>
            {t('common:n_team_model_qpm', {
              amount: planContent.teamModelRequestsPerMinute
            })}
          </Box>
          <QuestionTip ml={1} label={t('common:team_model_qpm_desc')} />
        </Flex>
      )}
      {!!planContent.websiteSyncPerDataset && (
        <Flex alignItems={'center'}>
          <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
          <Box fontWeight={'bold'} color={'myGray.600'}>
            {t('common:n_website_sync_max_pages', {
              amount: planContent.websiteSyncPerDataset
            })}
          </Box>
        </Flex>
      )}
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {planContent.ticketResponseTime
            ? t('common:worker_order_support_time', {
                amount: planContent.ticketResponseTime
              })
            : t('common:community_support')}
        </Box>
        {subPlans?.communitySupportTip && !planContent.ticketResponseTime && (
          <MyPopover
            trigger="hover"
            placement="bottom"
            offset={[0, 10]}
            Trigger={
              <Flex alignItems={'center'}>
                <MyIcon name={'help' as any} w={'16px'} color={'myGray.500'} ml={1} />
              </Flex>
            }
          >
            {() => (
              <Box maxW="300px" p={3}>
                <Markdown source={subPlans.communitySupportTip} />
              </Box>
            )}
          </MyPopover>
        )}
      </Flex>
      {!!planContent.appRegistrationCount && (
        <Flex alignItems={'center'}>
          <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
          <Box color={'myGray.600'}>
            {t('common:n_app_registration_amount', {
              amount: planContent.appRegistrationCount
            })}
          </Box>
        </Flex>
      )}
      {planContent.customDomain !== undefined && (
        <Flex alignItems={'center'}>
          <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
          <Box color={'myGray.600'}>
            {t('common:n_custom_domain_amount', {
              amount: planContent.customDomain
            })}
          </Box>
          <QuestionTip ml={1} label={t('common:n_custom_domain_amount_tip')} />
        </Flex>
      )}
      <Flex alignItems={'center'}>
        <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
        <Box color={'myGray.600'}>
          {t('common:n_max_upload_file_limit', {
            count: planContent.maxUploadFileCount,
            size: planContent.maxUploadFileSize
          })}
        </Box>
      </Flex>
      {planContent.enableSandbox && (
        <Flex alignItems={'center'}>
          <MyIcon name={'price/right'} w={'16px'} mr={3} color={'primary.600'} />
          <Box color={'myGray.600'}>{t('common:enable_sandbox')}</Box>
        </Flex>
      )}
      {shareBrandPlacement === 'last' && (
        <ShareBrandFeature
          level={getStandardPlanConfigLevel(level)}
          highlight={highlightShareBrand}
          showTip={showShareBrandTip}
          canHideShareBrand={canHideShareBrand}
        />
      )}
    </Grid>
  ) : null;
};

export default StandardPlanContentList;

import React from 'react';
import dynamic from 'next/dynamic';
import { Box, Button, Flex, Text, useDisclosure } from '@chakra-ui/react';
import { useQuery } from '@tanstack/react-query';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { ModelIssueCategory } from '@fastgpt/global/openapi/core/ai/model/references';
import { getModelIssues } from '@/web/core/ai/model/api';
import { useUserStore } from '@/web/support/user/useUserStore';

const PersonalModelReplaceModal = dynamic(() => import('./PersonalModelReplaceModal'));

const textByCategory = {
  agent: {
    notice: i18nT('config_model:personal_agent_notice'),
    action: i18nT('config_model:personal_agent_action')
  },
  tool: {
    notice: i18nT('config_model:personal_tool_notice'),
    action: i18nT('config_model:personal_tool_action')
  },
  dataset: {
    notice: i18nT('config_model:personal_dataset_notice'),
    action: i18nT('config_model:personal_dataset_action')
  }
};

/** 提示当前分类的可替换问题，页面搜索、目录与列表筛选不改变提示的范围。 */
const ModelIssuesBanner = ({
  category,
  onReplaced
}: {
  category: ModelIssueCategory;
  onReplaced?: () => void;
}) => {
  const teamId = useUserStore((state) => state.userInfo?.team.teamId);
  if (!teamId) return null;
  return (
    <TeamModelIssuesBanner
      key={`${teamId}:${category}`}
      teamId={teamId}
      category={category}
      onReplaced={onReplaced}
    />
  );
};

const TeamModelIssuesBanner = ({
  teamId,
  category,
  onReplaced
}: React.ComponentProps<typeof ModelIssuesBanner> & { teamId: string }) => {
  const { t } = useSafeTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const noticeQuery = useQuery({
    queryKey: ['modelIssues', teamId, category, 'notice'],
    queryFn: () => getModelIssues({ category, pageNum: 1, pageSize: 1 }),
    staleTime: 30_000
  });
  const total = noticeQuery.data?.total ?? 0;
  const message = textByCategory[category];

  return (
    <>
      <Box mt={4} flexShrink={0}>
        {total > 0 && (
          <Flex
            aria-live="polite"
            alignItems={'center'}
            px={1}
            mb={4}
            gap={1}
            borderRadius={'xs'}
            color={'myGray.900'}
            bg={'#FFF6ED'}
          >
            <Flex boxSize={'24px'} flexShrink={0} alignItems={'center'} justifyContent={'center'}>
              <MyIcon name={'common/warn'} w={'16px'} h={'16px'} />
            </Flex>
            <Box fontSize={'sm'} lineHeight={'20px'} fontWeight={'medium'} minW={0}>
              <Text as={'span'}>{t(message.notice, { count: total })}</Text>
              <Button
                variant={'link'}
                ml={1}
                color={'primary.700'}
                fontSize={'inherit'}
                fontWeight={'inherit'}
                verticalAlign={'baseline'}
                textDecoration={'underline'}
                onClick={onOpen}
              >
                {t(message.action)}
              </Button>
            </Box>
          </Flex>
        )}
      </Box>
      {isOpen && (
        <PersonalModelReplaceModal
          teamId={teamId}
          category={category}
          onClose={onClose}
          onReplaced={() => {
            void noticeQuery.refetch();
            onReplaced?.();
          }}
        />
      )}
    </>
  );
};

export default ModelIssuesBanner;

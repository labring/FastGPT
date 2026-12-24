import ScrollList, { type ScrollProps } from '@fastgpt/web/components/common/ScrollList';
import { Button, Flex, Table, Tbody, Td, Text, Th, Thead, Tr } from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import type { ModelImpactResourcesResponse } from '@fastgpt/global/openapi/core/ai/model/references';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

import Link from 'next/link';

const actionColumnWidth = '96px';

/** 滚动查看模型替换流程中的发布应用或知识库。 */
const ModelReferenceListModal = ({
  title,
  resourceType,
  list,
  isLoading,
  isLoadingMore,
  isEmpty,
  hiddenCount = 0,
  scrollProps,
  onRetry,
  onClose
}: {
  title: string;
  resourceType: 'app' | 'dataset';
  list: ModelImpactResourcesResponse['list'];
  isLoading: boolean;
  isLoadingMore: boolean;
  isEmpty: boolean;
  hiddenCount?: number;
  scrollProps: ScrollProps;
  onRetry?: () => void;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const isApp = resourceType === 'app';
  const viewLabel = t('config_model:personal_view');
  const rows = [...new Map(list.map((row) => [row.id, row])).values()];

  return (
    <MyModal
      title={title}
      aria-label={title}
      size={'md'}
      isCentered
      isLoading={isLoading}
      onClose={onClose}
      borderRadius={'semilg'}
      headerStyles={{ px: [4, 8] }}
      bodyStyles={{ px: [4, 8] }}
    >
      <ScrollList
        {...scrollProps}
        h={'auto'}
        maxH={'min(360px, 48vh)'}
        overflowY={'auto'}
        borderRadius={'sm'}
        flexShrink={0}
        showPaginationTip={false}
      >
        <Table
          variant={'unstyled'}
          aria-label={title}
          sx={{
            tableLayout: 'fixed',
            th: {
              h: '40px',
              px: 3,
              py: 0,
              bg: 'myGray.100',
              color: 'myGray.600',
              fontSize: 'xs',
              lineHeight: '16px',
              fontWeight: 'bold',
              letterSpacing: '0.58px'
            },
            td: {
              h: '52px',
              px: 3,
              py: '9px',
              borderBottom: 'sm',
              fontSize: 'sm',
              fontWeight: 'medium',
              letterSpacing: '0.1px',
              color: 'myGray.900'
            }
          }}
        >
          <Thead position={'sticky'} top={0} zIndex={1}>
            <Tr>
              <Th w={isApp ? `min(280px, calc((100% - ${actionColumnWidth}) * 2 / 3))` : undefined}>
                {isApp ? t('chat:all_apps.title') : t('common:core.dataset.Dataset')}
              </Th>
              {isApp && <Th>{t('common:Version')}</Th>}
              <Th w={actionColumnWidth}>{t('common:Action')}</Th>
            </Tr>
          </Thead>
          <Tbody>
            {rows.map(({ id, name, avatar, publishedVersionName }) => (
              <Tr key={id}>
                <Td>
                  <Flex align={'center'} minW={0} gap={2}>
                    <Avatar
                      src={avatar}
                      w={6}
                      h={6}
                      flexShrink={0}
                      borderRadius={'sm'}
                      overflow={'hidden'}
                    />
                    <MyTooltip label={name} showOnlyWhenOverflow>
                      <Text
                        flex={1}
                        minW={0}
                        overflow={'hidden'}
                        textOverflow={'ellipsis'}
                        whiteSpace={'nowrap'}
                        tabIndex={0}
                      >
                        {name}
                      </Text>
                    </MyTooltip>
                  </Flex>
                </Td>
                {isApp && <Td overflowWrap={'anywhere'}>{t(publishedVersionName ?? '—')}</Td>}
                <Td>
                  <Button
                    as={Link}
                    href={
                      isApp
                        ? { pathname: '/app/detail', query: { appId: id, version: 'published' } }
                        : { pathname: '/dataset/detail', query: { datasetId: id } }
                    }
                    prefetch={false}
                    target={'_blank'}
                    rel={'noopener noreferrer'}
                    aria-label={`${viewLabel} ${name}`}
                    variant={'whiteBase'}
                    size={'sm'}
                    px={2}
                    fontSize={'mini'}
                    lineHeight={'16px'}
                    letterSpacing={'0.5px'}
                    whiteSpace={'nowrap'}
                  >
                    {viewLabel}
                  </Button>
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
        {isEmpty && hiddenCount === 0 && (
          <Text py={4} textAlign={'center'} color={'myGray.500'}>
            {t('config_model:dashboard_no_data')}
          </Text>
        )}
        {hiddenCount > 0 && (
          <Text px={3} pt={3} color={'myGray.500'}>
            {t('common:related_apps_hidden', { count: hiddenCount })}
          </Text>
        )}
        {isLoadingMore && (
          <Text role={'status'} py={2} textAlign={'center'} fontSize={'xs'} color={'myGray.500'}>
            {t('common:is_requesting')}
          </Text>
        )}
        {onRetry && (
          <Flex role={'alert'} py={4} align={'center'} justify={'center'} gap={2}>
            <Text>{t('common:request_error')}</Text>
            <Button size={'xs'} variant={'whiteBase'} onClick={onRetry}>
              {t('config_model:retry')}
            </Button>
          </Flex>
        )}
      </ScrollList>
    </MyModal>
  );
};

export default ModelReferenceListModal;

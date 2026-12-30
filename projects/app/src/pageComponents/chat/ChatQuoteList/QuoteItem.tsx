import { Box, Flex, Link } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import type { IconNameType } from '@fastgpt/web/components/common/Icon/type';
import Markdown from '@/components/Markdown';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import type { DatasetDataMediaMetaType } from '@fastgpt/global/core/dataset/type';
import dynamic from 'next/dynamic';
import type { MediaSourceAuth } from '@/components/core/dataset/MediaSegmentPlayer/useCollectionMediaUrl';

const MediaSegmentPlayer = dynamic(() => import('@/components/core/dataset/MediaSegmentPlayer'), {
  ssr: false
});

const QuoteItem = ({
  icon,
  sourceName,
  sourceUrl,
  onViewSource,
  collectionId,
  mediaType,
  mediaMeta,
  mediaSourceAuth,
  canPlayMedia = false,
  onClick,
  alwaysShowCopy = false,
  statusTip,
  q,
  a
}: {
  icon: IconNameType;
  sourceName: string;
  sourceUrl?: string;
  onViewSource?: () => void;
  collectionId?: string;
  mediaType?: 'audio' | 'video';
  mediaMeta?: DatasetDataMediaMetaType;
  mediaSourceAuth?: MediaSourceAuth;
  canPlayMedia?: boolean;
  onClick?: () => void;
  alwaysShowCopy?: boolean;
  statusTip?: string;
  q: string;
  a?: string;
}) => {
  const { t } = useTranslation();
  const { copyData } = useCopyData();
  const hasStatusTip = Boolean(statusTip);
  const isDeleted = !hasStatusTip && !q;
  const mediaTitle = mediaMeta?.title;
  const mediaContent = q;

  return (
    <Box
      p={'12px'}
      pb={alwaysShowCopy && !hasStatusTip && !isDeleted ? '40px' : '12px'}
      position={'relative'}
      overflow={mediaType ? 'visible' : 'hidden'}
      borderRadius={'6px'}
      border={'1px solid transparent'}
      wordBreak={'break-all'}
      fontSize={'12px'}
      cursor={onClick ? 'pointer' : 'default'}
      sx={{
        '.markdown': {
          fontSize: '12px'
        },
        '.markdown *': {
          fontSize: '12px'
        }
      }}
      _hover={{
        bg: 'rgba(17, 24, 36, 0.05)',
        '& .hover-data': { visibility: 'visible' }
      }}
      onClick={onClick}
    >
      <Flex gap={2} alignItems={'center'} pb={'8px'} minW={0}>
        <Box
          alignItems={'center'}
          fontSize={mediaType ? '12px' : '10px'}
          fontWeight={500}
          display={'inline-flex'}
          minW={0}
          maxW={'100%'}
        >
          <Flex gap={mediaType ? 1.5 : 1} alignItems={'center'} minW={0} maxW={'100%'}>
            <MyIcon
              name={icon}
              flexShrink={0}
              w={mediaType ? '16px' : '12px'}
              h={mediaType ? '16px' : undefined}
            />
            <MyTooltip label={sourceName} showOnlyWhenOverflow>
              <Box
                className={'textEllipsis'}
                wordBreak={'break-all'}
                flex={'1 0 0'}
                minW={0}
                color={'myGray.900'}
              >
                {sourceName}
              </Box>
            </MyTooltip>
          </Flex>
        </Box>
        {onViewSource ? (
          <Box
            as={'button'}
            type={'button'}
            fontSize={'10px'}
            color={'primary.600'}
            flexShrink={0}
            ml={'auto'}
            cursor={'pointer'}
            _hover={{ textDecoration: 'underline' }}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              onViewSource();
            }}
          >
            {t('chat:external_source_view')}
          </Box>
        ) : (
          sourceUrl &&
          isValidHttpUrl(sourceUrl) && (
            <Link
              href={sourceUrl.trim()}
              isExternal
              rel={'noopener noreferrer'}
              fontSize={'10px'}
              color={'primary.600'}
              flexShrink={0}
              ml={'auto'}
              onClick={(e) => e.stopPropagation()}
            >
              {t('chat:external_source_view')}
            </Link>
          )
        )}
      </Flex>
      {hasStatusTip ? (
        <Flex
          gap={1}
          justifyContent={'center'}
          alignItems={'center'}
          h={'full'}
          py={2}
          px={2}
          borderRadius={'sm'}
          bg={'#FAFAFA'}
          color={'myGray.500'}
        >
          <MyIcon name="common/info" w={'14px'} color={'myGray.500'} flexShrink={0} />
          <Box>{statusTip}</Box>
        </Flex>
      ) : !isDeleted ? (
        <>
          {canPlayMedia && collectionId && mediaType && mediaMeta && (
            <Box mb={2} onClick={(e) => e.stopPropagation()}>
              <MediaSegmentPlayer
                mediaType={mediaType}
                mode={'slice'}
                collectionId={collectionId}
                sourceAuth={mediaSourceAuth}
                canDownloadSource={canPlayMedia}
                startSeconds={mediaMeta.startSeconds}
                endSeconds={mediaMeta.endSeconds}
                title={mediaMeta.title}
                hideHeader
                lazyLoad
              />
            </Box>
          )}
          {mediaMeta ? (
            <>
              {mediaTitle && (
                <Box
                  fontSize={'14px'}
                  fontWeight={'600'}
                  lineHeight={'20px'}
                  color={'#111824'}
                  mb={'4px'}
                >
                  {mediaTitle}
                </Box>
              )}
              <Markdown source={mediaContent} />
            </>
          ) : (
            <Markdown source={q} />
          )}
          {!!a && (
            <Box>
              <Markdown source={a} />
            </Box>
          )}
        </>
      ) : (
        <Flex
          gap={1}
          justifyContent={'center'}
          alignItems={'center'}
          h={'full'}
          py={2}
          bg={'#FAFAFA'}
          color={'myGray.500'}
        >
          <MyIcon name="common/info" w={'14px'} color={'myGray.500'} />
          {t('chat:chat.quote.deleted')}
        </Flex>
      )}
      {!hasStatusTip && !isDeleted && (
        <Flex
          className="hover-data"
          position={'absolute'}
          bottom={2}
          right={5}
          gap={1.5}
          visibility={alwaysShowCopy ? 'visible' : 'hidden'}
        >
          <MyTooltip label={t('common:Copy')}>
            <Flex
              alignItems={'center'}
              fontSize={'10px'}
              border={'1px solid'}
              borderColor={'myGray.200'}
              bg={'white'}
              rounded={'sm'}
              px={1}
              py={1}
              boxShadow={
                '0px 1px 2px 0px rgba(19, 51, 107, 0.05), 0px 0px 1px 0px rgba(19, 51, 107, 0.08)'
              }
              cursor={'pointer'}
              onClick={(e) => {
                e.stopPropagation();
                copyData([q, a].filter(Boolean).join('\n'));
              }}
            >
              <MyIcon name="copy" w={'14px'} color={'myGray.500'} />
            </Flex>
          </MyTooltip>
        </Flex>
      )}
    </Box>
  );
};

export default QuoteItem;

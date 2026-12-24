import { Box, Flex, Link } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import Markdown from '@/components/Markdown';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';

const QuoteItem = ({
  icon,
  sourceName,
  sourceUrl,
  onViewSource,
  onClick,
  alwaysShowCopy = false,
  q,
  a
}: {
  icon: string;
  sourceName: string;
  sourceUrl?: string;
  onViewSource?: () => void;
  onClick?: () => void;
  alwaysShowCopy?: boolean;
  q: string;
  a?: string;
}) => {
  const { t } = useTranslation();
  const { copyData } = useCopyData();
  const isDeleted = !q;

  return (
    <Box
      p={'12px'}
      pb={alwaysShowCopy ? '40px' : '12px'}
      position={'relative'}
      overflow={'hidden'}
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
      <Flex gap={2} alignItems={'center'} pb={'8px'}>
        <Box alignItems={'center'} fontSize={'10px'} fontWeight={500} display={'inline-flex'}>
          <Flex gap={1} minW={0}>
            <MyIcon name={icon as any} flexShrink={0} w={'12px'} />
            <MyTooltip label={sourceName} showOnlyWhenOverflow>
              <Box
                className={'textEllipsis'}
                wordBreak={'break-all'}
                flex={'1 0 0'}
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
      {!isDeleted ? (
        <>
          <Markdown source={q} />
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
    </Box>
  );
};

export default QuoteItem;

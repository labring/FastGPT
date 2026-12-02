import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import NextHead from '@/components/common/NextHead';
import { useSystemStore } from '@/web/common/system/useSystemStore';

/** S3 文件链接与沙盒预览链接失效/过期的统一公开提示页。 */
const LinkErrorPage = () => {
  const { t } = useSafeTranslation();
  const { feConfigs } = useSystemStore();
  const title = t('common:error.link_invalid_or_expired_title');
  const desc = t('common:error.link_invalid_or_expired_desc');

  return (
    <>
      <NextHead
        title={title}
        icon={getWebReqUrl(feConfigs?.favicon || '/favicon.ico')}
        robots="noindex, nofollow"
      />
      <Flex
        as="main"
        minH="100dvh"
        h="100%"
        w="100%"
        px={6}
        pb="6vh"
        direction="column"
        align="center"
        justify="center"
        bg="white"
        textAlign="center"
      >
        <Flex
          w="68px"
          h="68px"
          borderRadius="20px"
          align="center"
          justify="center"
          bgGradient="linear(to-b, #F2F6FF, #E8F0FF)"
          border="1px solid rgba(51, 112, 255, 0.14)"
        >
          <svg width="34" height="34" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <g
              transform="rotate(-45 16 16)"
              stroke="#3370FF"
              strokeWidth="2.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M13.5 11.8H9.5A4.2 4.2 0 0 0 9.5 20.2H13.5" />
              <path d="M18.5 11.8H22.5A4.2 4.2 0 0 1 22.5 20.2H18.5" />
            </g>
            <g stroke="#85ADFF" strokeWidth="2.1" strokeLinecap="round">
              <path d="M12 8V10.5M8 12H10.5" />
              <path d="M20 21.5V24M21.5 20H24" />
            </g>
          </svg>
        </Flex>
        <Box as="h1" mt={6} fontSize="22px" fontWeight={600} color="#111824" lineHeight="30px">
          {title}
        </Box>
        <Box as="p" mt="10px" maxW="440px" fontSize="14px" color="#667085" lineHeight="22px">
          {desc}
        </Box>
      </Flex>
    </>
  );
};

export default LinkErrorPage;

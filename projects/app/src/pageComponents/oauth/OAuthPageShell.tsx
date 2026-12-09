import React from 'react';
import { Box, Flex, Image, Text } from '@chakra-ui/react';
import I18nLngSelector from '@/components/Select/I18nLngSelector';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';

type OAuthPageShellProps = {
  children: React.ReactNode;
  compact?: boolean;
};

/** OAuth 独立授权页面外壳，复用登录页的顶部柔光渐变与居中白卡视觉规范。 */
const OAuthPageShell = ({ children, compact = false }: OAuthPageShellProps) => {
  const { feConfigs } = useSystemStore();
  const brandTitle = feConfigs?.systemTitle || 'FastGPT';

  return (
    <Flex
      alignItems={'center'}
      justifyContent={'center'}
      bg={'white'}
      minH={'100vh'}
      position={'relative'}
    >
      <Box position={'absolute'} top={'24px'} right={'24px'} zIndex={10}>
        <I18nLngSelector />
      </Box>

      <Flex
        position={'relative'}
        alignItems={'safe center'}
        justifyContent={'center'}
        w={'100%'}
        maxW={['100%', '1328px']}
        minH={['100vh', '720px']}
        bg={['transparent', 'white']}
        borderRadius={[0, '24px']}
        overflowX={'hidden'}
        overflowY={'auto'}
        px={[0, 6]}
        py={[0, 10]}
      >
        <Box
          position={'absolute'}
          top={['-190px', '-100px']}
          left={'50%'}
          w={['900px', '1230px']}
          h={['590px', '510px']}
          transform={'translateX(-50%)'}
          pointerEvents={'none'}
          bgImage={`url(${getWebReqUrl('/icon/login-gradient-bg.svg')})`}
          bgRepeat={'no-repeat'}
          bgPosition={'center top'}
          bgSize={'100% 100%'}
        />

        <Flex
          flexDirection={'column'}
          w={['100%', '580px']}
          bg={['transparent', 'white']}
          px={['24px', '90px']}
          py={compact ? ['40px', '72px'] : ['40px', '64px']}
          gap={'24px'}
          borderRadius={[0, '16px']}
          boxShadow={[
            'none',
            '0px 16px 40px rgba(30, 64, 175, 0.10), 0px 1px 3px rgba(15, 23, 42, 0.06)'
          ]}
          position={'relative'}
          zIndex={1}
        >
          <Flex alignItems={'center'} gap={'10px'}>
            <Flex
              w={'30px'}
              h={'30px'}
              borderRadius={'6px'}
              alignItems={'center'}
              justifyContent={'center'}
              bgGradient={'linear(to-b, rgba(249,249,249,0.4), rgba(233,233,233,0.4))'}
              border={'1px solid rgba(62,68,215,0.08)'}
              flexShrink={0}
            >
              <Image src={getWebReqUrl('/icon/logo.svg')} w={'22px'} h={'22px'} alt={brandTitle} />
            </Flex>
            <Text fontSize={'18px'} fontWeight={600} color={'#000000'} lineHeight={'26px'}>
              {brandTitle}
            </Text>
          </Flex>

          {children}
        </Flex>
      </Flex>
    </Flex>
  );
};

export default OAuthPageShell;

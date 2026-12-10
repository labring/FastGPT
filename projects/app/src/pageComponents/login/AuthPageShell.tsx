import React from 'react';
import { Box, Flex, type FlexProps } from '@chakra-ui/react';
import I18nLngSelector from '@/components/Select/I18nLngSelector';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';

type AuthPageShellProps = {
  children: React.ReactNode;
  cardProps?: FlexProps;
  outerProps?: FlexProps;
  containerProps?: FlexProps;
};

/**
 * 登录页与 OAuth 授权页共享的页面外壳：
 * 统一承载顶部柔光渐变背景、PC 端右上角语言切换器与居中白卡阴影。
 */
const AuthPageShell = ({ children, cardProps, outerProps, containerProps }: AuthPageShellProps) => {
  const { isPc } = useSystem();

  return (
    <Flex
      alignItems={'center'}
      justifyContent={'center'}
      bg={'white'}
      minH={'100vh'}
      position={'relative'}
      {...outerProps}
    >
      {isPc && (
        <Box position={'absolute'} top={'24px'} right={'24px'} zIndex={10}>
          <I18nLngSelector />
        </Box>
      )}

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
        {...containerProps}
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
          bg={['transparent', 'white']}
          borderRadius={[0, '16px']}
          boxShadow={[
            'none',
            '0px 16px 40px rgba(30, 64, 175, 0.10), 0px 1px 3px rgba(15, 23, 42, 0.06)'
          ]}
          position={'relative'}
          zIndex={1}
          {...cardProps}
        >
          {children}
        </Flex>
      </Flex>
    </Flex>
  );
};

export default AuthPageShell;

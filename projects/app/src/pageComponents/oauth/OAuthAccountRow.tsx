import React from 'react';
import { Box, Flex, Text } from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';

type OAuthAccountRowProps = {
  username: string;
  avatar?: string;
  disabled?: boolean;
  onSwitchAccount: () => void;
};

/** 当前登录账号展示行与「切换账号」入口，授权提交期间置灰禁用避免并发切换。 */
const OAuthAccountRow = ({
  username,
  avatar,
  disabled = false,
  onSwitchAccount
}: OAuthAccountRowProps) => {
  const { t } = useTranslation();
  const initial = username.trim().slice(0, 1).toUpperCase() || 'U';

  return (
    <Flex flexDirection={'column'} gap={'8px'} w={'100%'}>
      <Text fontSize={'14px'} fontWeight={500} color={'#485264'} lineHeight={'20px'}>
        {t('login:oauth_current_account')}
      </Text>
      <Flex alignItems={'center'} justifyContent={'space-between'} gap={'12px'} w={'100%'}>
        <Flex alignItems={'center'} gap={'8px'} flex={1} minW={0}>
          {avatar ? (
            <Avatar src={avatar} w={'36px'} h={'36px'} borderRadius={'50%'} flexShrink={0} />
          ) : (
            <Flex
              w={'36px'}
              h={'36px'}
              borderRadius={'50%'}
              bg={'#4E83FD'}
              color={'white'}
              alignItems={'center'}
              justifyContent={'center'}
              fontSize={'16px'}
              fontWeight={500}
              flexShrink={0}
            >
              {initial}
            </Flex>
          )}
          <MyTooltip label={username} showOnlyWhenOverflow>
            <Text
              flex={1}
              minW={0}
              fontSize={'14px'}
              fontWeight={500}
              color={'#485264'}
              lineHeight={'20px'}
              overflow={'hidden'}
              textOverflow={'ellipsis'}
              whiteSpace={'nowrap'}
            >
              {username}
            </Text>
          </MyTooltip>
        </Flex>

        <Box
          as={'button'}
          type={'button'}
          disabled={disabled}
          onClick={disabled ? undefined : onSwitchAccount}
          fontSize={'14px'}
          fontWeight={500}
          lineHeight={'20px'}
          color={disabled ? '#94A3B8' : '#3370FF'}
          cursor={disabled ? 'not-allowed' : 'pointer'}
          _hover={disabled ? undefined : { opacity: 0.8 }}
          flexShrink={0}
          bg={'transparent'}
          border={'none'}
          p={0}
        >
          {t('login:oauth_switch_account')}
        </Box>
      </Flex>
    </Flex>
  );
};

export default OAuthAccountRow;

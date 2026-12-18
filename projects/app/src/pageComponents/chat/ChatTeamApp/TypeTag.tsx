import React, { useMemo } from 'react';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { isKnownAppType, type AppTypeRead } from '@fastgpt/global/core/app/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { Box, Flex } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';

const AppTypeTag = ({ type }: { type: AppTypeRead }) => {
  const { t } = useTranslation();

  const map = useMemo(
    () => ({
      [AppTypeEnum.chatAgent]: {
        label: t('app:type.Chat_Agent_v2'),
        icon: 'core/app/type/simple',
        bg: '#DBF3FF',
        color: '#0884DD'
      },
      [AppTypeEnum.simple]: {
        label: t('app:type.Chat_Agent'),
        icon: 'core/app/type/simple',
        bg: '#DBF3FF',
        color: '#0884DD'
      },
      [AppTypeEnum.workflow]: {
        label: t('app:type.Workflow bot'),
        icon: 'core/app/type/workflow',
        bg: '#E4E1FC',
        color: '#6F5DD7'
      },
      [AppTypeEnum.workflowTool]: {
        label: t('app:toolType_workflow'),
        icon: 'core/app/type/plugin',
        bg: '#D0F5EE',
        color: '#007E7C'
      },
      [AppTypeEnum.httpPlugin]: {
        label: t('account_team:type.Http plugin'),
        icon: 'core/app/type/httpPlugin',
        bg: '#FFE4EE',
        color: '#E82F72'
      },
      [AppTypeEnum.httpToolSet]: {
        label: t('app:toolType_http'),
        icon: 'core/app/type/httpPlugin',
        bg: '#FFE4EE',
        color: '#E82F72'
      },
      [AppTypeEnum.mcpToolSet]: {
        label: t('app:toolType_mcp'),
        icon: 'core/app/type/mcpTools',
        bg: '',
        color: ''
      },
      [AppTypeEnum.tool]: undefined,
      [AppTypeEnum.folder]: undefined,
      [AppTypeEnum.hidden]: undefined
    }),
    [t]
  );

  if (!isKnownAppType(type)) {
    return (
      <Flex
        bg={'myGray.100'}
        color={'myGray.600'}
        gap={1}
        py={0.5}
        pl={2}
        pr={3}
        borderLeftRadius={'sm'}
        whiteSpace={'nowrap'}
      >
        <MyIcon name={'common/info'} w={'0.8rem'} color={'myGray.500'} />
        <Box fontSize={'mini'}>{t('app:type.Unknown')}</Box>
      </Flex>
    );
  }

  const data = map[type as keyof typeof map];

  return data ? (
    <Flex
      bg={'myGray.100'}
      color={'myGray.600'}
      gap={1}
      py={0.5}
      pl={2}
      pr={3}
      borderLeftRadius={'sm'}
      whiteSpace={'nowrap'}
    >
      <MyIcon name={data.icon as any} w={'0.8rem'} color={'myGray.500'} />
      <Box fontSize={'mini'}>{data.label}</Box>
    </Flex>
  ) : null;
};

export default AppTypeTag;

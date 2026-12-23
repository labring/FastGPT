import { Box, Flex, HStack, Tag } from '@chakra-ui/react';
import { DEFAULT_USER_AVATAR } from '@fastgpt/global/common/system/constants';
import type { PluginToolSecretListItemType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import MyAvatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React from 'react';

export const SecretRadioDot = ({
  isChecked,
  isDisabled
}: {
  isChecked: boolean;
  isDisabled?: boolean;
}) => (
  <Flex
    w={'16px'}
    h={'16px'}
    borderRadius={'50%'}
    border={'1px solid'}
    borderColor={isChecked ? 'primary.600' : 'myGray.300'}
    bg={isChecked ? 'primary.50' : 'white'}
    alignItems={'center'}
    justifyContent={'center'}
    flexShrink={0}
    opacity={isDisabled ? 0.5 : 1}
  >
    {isChecked && <Box w={'8px'} h={'8px'} borderRadius={'50%'} bg={'primary.600'} />}
  </Flex>
);

export type ToolSecretCardProps = {
  item: PluginToolSecretListItemType;
  showOwner?: boolean;
  /** 传入 onSelect 时以原生 button 渲染为单选卡片；否则渲染为管理列表项。 */
  onSelect?: () => void;
  isChecked?: boolean;
  /** 管理视角右侧操作区（支持 hover 与键盘焦点显现）。 */
  actions?: React.ReactNode;
};

/**
 * 工具密钥展示卡片（统一密钥管理弹窗与编排选择弹窗的名称截断 Tooltip、共享标签、归属人及缺字段告警）。
 */
const ToolSecretCard = ({
  item,
  showOwner = false,
  onSelect,
  isChecked = false,
  actions
}: ToolSecretCardProps) => {
  const { t } = useSafeTranslation();
  const isSelectable = typeof onSelect === 'function';
  const isDisabled = isSelectable && !item.available;
  const hasMissingFields = !item.available && item.missingRequiredKeys.length > 0;
  const missingFieldsTip = hasMissingFields
    ? t('app:tool_secret_missing_fields_tip', {
        fields: item.missingRequiredKeys.join(', ')
      })
    : undefined;

  const leftContent = (
    <HStack spacing={isSelectable ? 2.5 : 2} minW={0} flex={1}>
      {isSelectable && <SecretRadioDot isChecked={isChecked} isDisabled={isDisabled} />}
      <MyTooltip label={item.name} showOnlyWhenOverflow>
        <Box
          fontSize={'sm'}
          fontWeight={'500'}
          color={'myGray.900'}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          whiteSpace={'nowrap'}
          minW={0}
        >
          {item.name}
        </Box>
      </MyTooltip>
      {!showOwner && (
        <Tag
          size={'sm'}
          flexShrink={0}
          colorScheme={item.isShared ? 'green' : 'gray'}
          variant={'subtle'}
        >
          {item.isShared ? t('app:tool_secret_shared') : t('app:tool_secret_private')}
        </Tag>
      )}
      {!isSelectable && missingFieldsTip && (
        <MyTooltip label={missingFieldsTip}>
          <Flex alignItems={'center'} color={'amber.600'} flexShrink={0}>
            <MyIcon name={'common/warn'} w={'14px'} />
          </Flex>
        </MyTooltip>
      )}
    </HStack>
  );

  const ownerContent = showOwner ? (
    <HStack spacing={1.5} flexShrink={0}>
      <MyAvatar
        src={item.owner.avatar || DEFAULT_USER_AVATAR}
        w={'18px'}
        h={'18px'}
        borderRadius={'50%'}
      />
      <MyTooltip label={item.owner.name} showOnlyWhenOverflow>
        <Box
          fontSize={'xs'}
          color={'myGray.600'}
          maxW={isSelectable ? '110px' : '120px'}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          whiteSpace={'nowrap'}
        >
          {item.owner.name}
        </Box>
      </MyTooltip>
    </HStack>
  ) : null;

  if (isSelectable) {
    if (actions) {
      const selectableBody = (
        <Flex
          as={'button'}
          type={'button'}
          flex={1}
          minW={0}
          textAlign={'left'}
          alignItems={'center'}
          justifyContent={'space-between'}
          cursor={isDisabled ? 'not-allowed' : 'pointer'}
          aria-disabled={isDisabled}
          aria-pressed={isChecked}
          onClick={() => {
            if (isDisabled) return;
            onSelect();
          }}
          gap={2}
        >
          {leftContent}
          {ownerContent}
        </Flex>
      );

      return (
        <Flex
          role={'group'}
          alignItems={'center'}
          justifyContent={'space-between'}
          px={3}
          py={2.5}
          borderRadius={'md'}
          border={'1px solid'}
          borderColor={isChecked ? 'primary.600' : 'myGray.200'}
          bg={isChecked ? 'primary.50' : isDisabled ? 'myGray.50' : 'white'}
          opacity={isDisabled ? 0.55 : 1}
          transition={'border-color 0.15s'}
          _hover={isDisabled ? undefined : { borderColor: 'primary.400' }}
          gap={2}
        >
          {isDisabled && missingFieldsTip ? (
            <MyTooltip label={missingFieldsTip}>{selectableBody}</MyTooltip>
          ) : (
            selectableBody
          )}
          <HStack
            spacing={1}
            opacity={0}
            _groupHover={{ opacity: 1 }}
            _groupFocusWithin={{ opacity: 1 }}
            transition={'opacity 0.15s'}
            flexShrink={0}
            onClick={(e) => e.stopPropagation()}
          >
            {actions}
          </HStack>
        </Flex>
      );
    }

    const selectableCard = (
      <Flex
        as={'button'}
        type={'button'}
        w={'full'}
        textAlign={'left'}
        alignItems={'center'}
        justifyContent={'space-between'}
        px={3}
        py={2.5}
        borderRadius={'md'}
        border={'1px solid'}
        borderColor={isChecked ? 'primary.600' : 'myGray.200'}
        bg={isChecked ? 'primary.50' : isDisabled ? 'myGray.50' : 'white'}
        opacity={isDisabled ? 0.55 : 1}
        cursor={isDisabled ? 'not-allowed' : 'pointer'}
        aria-disabled={isDisabled}
        aria-pressed={isChecked}
        _hover={isDisabled ? undefined : { borderColor: 'primary.400' }}
        onClick={() => {
          if (isDisabled) return;
          onSelect();
        }}
        gap={2}
      >
        {leftContent}
        {ownerContent}
      </Flex>
    );

    if (isDisabled && missingFieldsTip) {
      return <MyTooltip label={missingFieldsTip}>{selectableCard}</MyTooltip>;
    }

    return selectableCard;
  }

  const isReadOnlyUnavailable = !isSelectable && showOwner && !item.available;

  return (
    <Flex
      role={actions ? 'group' : undefined}
      alignItems={'center'}
      justifyContent={'space-between'}
      px={3}
      py={2.5}
      borderRadius={'md'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      bg={isReadOnlyUnavailable ? 'myGray.50' : showOwner ? 'myGray.25' : 'white'}
      opacity={isReadOnlyUnavailable ? 0.55 : 1}
      transition={actions ? 'border-color 0.15s' : undefined}
      _hover={actions ? { borderColor: 'primary.500' } : undefined}
      gap={2}
    >
      {leftContent}
      {ownerContent}
      {actions && (
        <HStack
          spacing={1}
          opacity={0}
          _groupHover={{ opacity: 1 }}
          _groupFocusWithin={{ opacity: 1 }}
          transition={'opacity 0.15s'}
          flexShrink={0}
        >
          {actions}
        </HStack>
      )}
    </Flex>
  );
};

export default ToolSecretCard;

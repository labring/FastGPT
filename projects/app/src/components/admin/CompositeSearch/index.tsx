'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Flex,
  Input,
  InputGroup,
  InputLeftElement,
  InputRightElement,
  Menu,
  MenuButton,
  MenuItem,
  MenuList,
  useDisclosure,
  type FlexProps
} from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { evaluateAdminSearchInput, isSameAdminSearchParams, type AdminSearchOption } from './utils';

const DEFAULT_SEARCH_WAIT_MS = 400;

/**
 * 管理端组合搜索状态 Hook：支持搜索维度切换清空、输入防抖限流，以及精确 ObjectId 输入校验。
 */
export const useAdminCompositeSearch = <TField extends string>({
  options,
  wait = DEFAULT_SEARCH_WAIT_MS
}: {
  options: readonly AdminSearchOption<TField>[];
  wait?: number;
}) => {
  const [searchField, setSearchField] = useState<TField>(options[0].value);
  const [inputValue, setInputValue] = useState('');
  const [searchParams, setSearchParams] = useState<Partial<Record<TField, string>>>({});
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearPendingTimer, [clearPendingTimer]);

  const commitParams = useCallback((nextParams: Partial<Record<TField, string>>) => {
    setSearchParams((prev) => (isSameAdminSearchParams(prev, nextParams) ? prev : nextParams));
  }, []);

  const handleFieldChange = useCallback(
    (nextField: TField) => {
      if (nextField === searchField) return;
      clearPendingTimer();
      setSearchField(nextField);
      setInputValue('');
      // 切换字段时立即清空输入并恢复无条件查询，避免把旧字段输入误当新字段值发请求。
      commitParams({});
    },
    [clearPendingTimer, commitParams, searchField]
  );

  const handleInputChange = useCallback(
    (nextValue: string) => {
      setInputValue(nextValue);
      clearPendingTimer();

      const evaluation = evaluateAdminSearchInput({
        field: searchField,
        value: nextValue,
        options
      });
      if (!evaluation.shouldFetch) return;

      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        commitParams(evaluation.params);
      }, wait);
    },
    [clearPendingTimer, commitParams, options, searchField, wait]
  );

  const { isInvalid } = useMemo(
    () => evaluateAdminSearchInput({ field: searchField, value: inputValue, options }),
    [inputValue, options, searchField]
  );

  return {
    searchField,
    inputValue,
    isInvalid,
    searchParams,
    onFieldChange: handleFieldChange,
    onInputChange: handleInputChange
  };
};

type AdminCompositeSearchProps<TField extends string> = Omit<FlexProps, 'onChange'> & {
  options: readonly AdminSearchOption<TField>[];
  field: TField;
  value: string;
  triggerW?: string;
  isInvalid?: boolean;
  invalidTip?: string;
  onFieldChange: (field: TField) => void;
  onValueChange: (value: string) => void;
};

/**
 * 复用团队维度的多字段搜索配置（用户名、团队 ID、团队名），保留静态翻译 key。
 */
export const useAdminTeamSearchOptions = (): readonly AdminSearchOption<
  'username' | 'teamId' | 'teamName'
>[] => {
  const { t } = useSafeTranslation();

  return useMemo(
    () => [
      {
        value: 'username',
        label: t('admin:composite_search.field_username'),
        placeholder: t('admin:composite_search.placeholder_username')
      },
      {
        value: 'teamId',
        label: t('admin:composite_search.field_team_id'),
        placeholder: t('admin:composite_search.placeholder_team_id'),
        exactObjectId: true
      },
      {
        value: 'teamName',
        label: t('admin:composite_search.field_team_name'),
        placeholder: t('admin:composite_search.placeholder_team_name')
      }
    ],
    [t]
  );
};

/**
 * 管理员后台组合搜索框：左侧固定宽度下拉切换搜索字段，右侧输入实时防抖搜索（不响应回车提交）。
 */
const AdminCompositeSearch = <TField extends string>({
  options,
  field,
  value,
  triggerW = '96px',
  isInvalid = false,
  invalidTip,
  onFieldChange,
  onValueChange,
  w = ['100%', '295px'],
  ...props
}: AdminCompositeSearchProps<TField>) => {
  const { t } = useSafeTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [isFocused, setIsFocused] = useState(false);
  const [isTriggerFocused, setIsTriggerFocused] = useState(false);

  const isFocusVisible = (element: HTMLElement) => {
    try {
      return element.matches(':focus-visible');
    } catch {
      return true;
    }
  };

  const resolvedInvalidTip = invalidTip ?? t('admin:composite_search.invalid_object_id');

  const activeOption = useMemo(
    () => options.find((item) => item.value === field) ?? options[0],
    [field, options]
  );

  return (
    <Flex h={'36px'} w={w} alignItems={'stretch'} flexShrink={0} {...props}>
      <Menu
        isOpen={isOpen}
        onOpen={onOpen}
        onClose={onClose}
        strategy={'fixed'}
        placement={'bottom-start'}
        gutter={4}
      >
        <MenuButton
          as={Button}
          variant={'whitePrimaryOutline'}
          w={triggerW}
          minW={triggerW}
          h={'full'}
          px={2.5}
          flexShrink={0}
          bg={'white'}
          fontSize={'sm'}
          fontWeight={'normal'}
          textAlign={'left'}
          color={'myGray.900'}
          borderLeftRadius={'sm'}
          borderRightRadius={0}
          borderColor={isOpen ? 'primary.600' : 'myGray.200'}
          boxShadow={isOpen ? 'focus' : 'none'}
          zIndex={isOpen ? 2 : 0}
          _hover={{
            borderColor: isOpen ? 'primary.600' : 'primary.300',
            color: 'myGray.900',
            zIndex: isOpen ? 2 : 1
          }}
          _active={{ transform: 'none' }}
          iconSpacing={1.5}
          rightIcon={
            <MyIcon name={'core/chat/chevronDown'} w={4} flexShrink={0} color={'myGray.500'} />
          }
          onFocus={(event) => setIsTriggerFocused(isFocusVisible(event.currentTarget))}
          onBlur={() => setIsTriggerFocused(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setIsTriggerFocused(false);
            }
          }}
        >
          <Flex
            alignItems={'center'}
            w={'100%'}
            minW={0}
            overflow={'hidden'}
            // Chakra MenuButton 内部 span 默认设置 pointer-events: none，恢复以允许截断标签响应悬停提示。
            pointerEvents={'auto'}
          >
            <MyTooltip
              label={activeOption?.label}
              showOnlyWhenOverflow
              shouldWrapChildren={false}
              isDisabled={isOpen}
              isOpen={isTriggerFocused && !isOpen ? true : undefined}
            >
              <Box overflow={'hidden'} textOverflow={'ellipsis'} whiteSpace={'nowrap'}>
                {activeOption?.label}
              </Box>
            </MyTooltip>
          </Flex>
        </MenuButton>
        <MenuList
          minW={triggerW}
          p={'6px'}
          display={'flex'}
          flexDirection={'column'}
          gap={'4px'}
          border={'none'}
          borderRadius={'sm'}
          boxShadow={'3.5'}
          zIndex={99}
        >
          {options.map((option) => {
            const isActive = option.value === field;
            return (
              <MenuItem
                key={option.value}
                m={0}
                h={'28px'}
                borderRadius={'xs'}
                px={1}
                py={'6px'}
                fontSize={'mini'}
                lineHeight={'16px'}
                letterSpacing={'0.5px'}
                fontWeight={'medium'}
                bg={isActive ? 'myGray.05' : 'transparent'}
                color={isActive ? 'primary.700' : 'myGray.600'}
                _hover={{ bg: 'myGray.05' }}
                _focus={{ bg: 'myGray.05' }}
                onClick={() => {
                  onFieldChange(option.value);
                  onClose();
                }}
              >
                <Box whiteSpace={'nowrap'}>{option.label}</Box>
              </MenuItem>
            );
          })}
        </MenuList>
      </Menu>

      <MyTooltip
        label={resolvedInvalidTip}
        isDisabled={!isInvalid}
        isOpen={isInvalid && isFocused ? true : undefined}
        shouldWrapChildren={false}
      >
        <InputGroup
          flex={1}
          h={'full'}
          ml={'-1px'}
          zIndex={isFocused ? 2 : isInvalid ? 1 : 0}
          _hover={{ zIndex: isFocused ? 2 : 1 }}
        >
          <InputLeftElement w={'36px'} h={'full'} pointerEvents={'none'}>
            <MyIcon name="common/searchLight" w={4} color={'myGray.500'} />
          </InputLeftElement>
          <Input
            h={'full'}
            bg={'white'}
            fontSize={'sm'}
            color={'myGray.900'}
            borderLeftRadius={0}
            borderRightRadius={'sm'}
            pl={'36px'}
            pr={value ? 8 : 3}
            value={value}
            placeholder={
              activeOption?.placeholder ??
              t('admin:composite_search.default_placeholder', {
                label: activeOption?.label ?? ''
              })
            }
            _placeholder={{ color: 'myGray.500', fontSize: 'sm' }}
            isInvalid={isInvalid}
            borderColor={isInvalid ? 'red.500' : 'myGray.200'}
            _hover={{
              borderColor: isInvalid ? 'red.400' : 'primary.300'
            }}
            _focus={{
              borderColor: isInvalid ? 'red.500' : 'primary.600',
              boxShadow: isInvalid ? '0px 0px 0px 2.4px rgba(240, 68, 56, 0.15)' : 'focus',
              bg: 'white'
            }}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            onChange={(e) => onValueChange(e.target.value)}
          />
          {value !== '' && (
            <InputRightElement h={'full'}>
              <Box
                as={'button'}
                type={'button'}
                aria-label={t('admin:composite_search.clear')}
                display={'flex'}
                alignItems={'center'}
                justifyContent={'center'}
                color={'myGray.400'}
                _hover={{ color: 'myGray.600' }}
                onClick={() => onValueChange('')}
              >
                <MyIcon name="common/closeLight" w={3.5} />
              </Box>
            </InputRightElement>
          )}
        </InputGroup>
      </MyTooltip>
    </Flex>
  );
};

export default AdminCompositeSearch;

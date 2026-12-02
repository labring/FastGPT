import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDebounce } from 'ahooks';
import {
  Box,
  Flex,
  Input,
  Popover,
  PopoverAnchor,
  PopoverContent,
  Portal,
  Spinner,
  useDisclosure
} from '@chakra-ui/react';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyTag from '@fastgpt/web/components/common/Tag';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { getTeamMembers } from '@/web/support/user/team/api';

export type MemberTransfereeOption = Pick<
  TeamMemberItemType,
  'tmbId' | 'memberName' | 'avatar' | 'role'
>;

export type MemberTransfereeSelectProps = {
  value: MemberTransfereeOption | null;
  onChange: (member: MemberTransfereeOption | null) => void;
  /** 需要排除的成员 ID（例如离职/被移除成员本人） */
  excludeTmbId?: string;
  placeholder?: string;
  isDisabled?: boolean;
  /** 选中态 hover 时在右侧显示清空图标（用于离职交接卡片） */
  clearable?: boolean;
  /** 选中态显示右侧下拉箭头（用于离开团队/移除成员弹窗） */
  showChevron?: boolean;
};

/**
 * 资源接收人下拉选择器：仅列出同团队活跃成员（支持搜索、分页与键盘选择），
 * 通过 Portal 挂载避免在可滚动弹窗内被裁剪，并按展开态按需拉取数据。
 */
export function MemberTransfereeSelect({
  value,
  onChange,
  excludeTmbId,
  placeholder,
  isDisabled = false,
  clearable = false,
  showChevron = false
}: MemberTransfereeSelectProps) {
  const { t } = useSafeTranslation();
  const [searchKey, setSearchKey] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuWidth, setMenuWidth] = useState<number>();
  const anchorRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const { isOpen, onOpen, onClose } = useDisclosure();
  const menuOpen = isOpen && !isDisabled;
  // 显式在组件层防抖，确保用户输入新关键词但列表尚未刷新前立即识别过期状态，避免回车误选旧候选。
  const debouncedSearchKey = useDebounce(searchKey, { wait: 200 });

  const closeMenu = useCallback(() => {
    onClose();
    setSearchKey('');
    setActiveIndex(-1);
  }, [onClose]);

  const openMenu = useCallback(() => {
    if (isDisabled) return;
    const width = anchorRef.current?.getBoundingClientRect().width;
    if (width) setMenuWidth(width);
    onOpen();
  }, [isDisabled, onOpen]);

  // 弹窗下拉走 Portal，统一在 document 监听外部点击与 Esc 关闭，避免滚动条点击误关面板。
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!(event.target instanceof Node)) return;
      if (anchorRef.current?.contains(event.target) || contentRef.current?.contains(event.target)) {
        return;
      }
      closeMenu();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closeMenu, menuOpen]);

  const {
    data: members = [],
    isInitialLoading,
    ScrollData: MemberScrollData
  } = useScrollPagination<
    Parameters<typeof getTeamMembers>[0],
    PaginationResponse<TeamMemberItemType>
  >(getTeamMembers, {
    pageSize: 20,
    disabled: !menuOpen,
    showNoMoreTip: false,
    params: {
      status: TeamMemberStatusEnum.active,
      searchKey: debouncedSearchKey
    },
    refreshDeps: [debouncedSearchKey, menuOpen]
  });

  const isSearchPending = searchKey !== debouncedSearchKey || isInitialLoading;
  const filteredMembers = useMemo(() => {
    if (isSearchPending) return [];
    return excludeTmbId ? members.filter((item) => item.tmbId !== excludeTmbId) : members;
  }, [excludeTmbId, isSearchPending, members]);

  const showClearButton = clearable && Boolean(value) && !isDisabled;
  const showRightChevron = showChevron && Boolean(value) && !showClearButton;
  const highlightedIndex =
    activeIndex >= 0 && activeIndex < filteredMembers.length ? activeIndex : -1;

  const handleSelectMember = (target: TeamMemberItemType) => {
    onChange({
      tmbId: target.tmbId,
      memberName: target.memberName,
      avatar: target.avatar,
      role: target.role
    });
    closeMenu();
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // 保留输入法组合期间的回车与方向键选词行为，不提前拦截选中成员。
    if (isDisabled || event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!menuOpen) {
        openMenu();
        setActiveIndex(0);
        return;
      }
      if (filteredMembers.length > 0) {
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((prev) =>
          prev < 0
            ? delta > 0
              ? 0
              : filteredMembers.length - 1
            : (prev + delta + filteredMembers.length) % filteredMembers.length
        );
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (!menuOpen) {
        openMenu();
        setActiveIndex(0);
        return;
      }
      const target = filteredMembers[highlightedIndex >= 0 ? highlightedIndex : 0];
      if (target) handleSelectMember(target);
    }
  };

  return (
    <Popover
      isOpen={menuOpen}
      onClose={closeMenu}
      placement="bottom-start"
      strategy="fixed"
      matchWidth
      autoFocus={false}
      returnFocusOnClose={false}
      closeOnBlur={false}
      isLazy
    >
      <PopoverAnchor>
        <Flex
          ref={anchorRef}
          role="group"
          alignItems="center"
          position="relative"
          w="100%"
          minW={0}
        >
          <Input
            role="combobox"
            aria-expanded={menuOpen}
            aria-autocomplete="list"
            h="40px"
            borderRadius="md"
            borderColor="myGray.200"
            bg={isDisabled ? 'myGray.50' : 'white'}
            fontSize="14px"
            color="myGray.900"
            _placeholder={{ color: 'myGray.500' }}
            _disabled={{
              opacity: 0.6,
              cursor: 'not-allowed',
              bg: 'myGray.50'
            }}
            placeholder={placeholder ?? t('account_team:select_resource_recipient')}
            value={value ? value.memberName : searchKey}
            isDisabled={isDisabled}
            onClick={openMenu}
            onKeyDown={handleInputKeyDown}
            onChange={(e) => {
              setSearchKey(e.target.value);
              setActiveIndex(0);
              if (value) onChange(null);
              openMenu();
            }}
            onFocus={(e) => {
              if (!isDisabled) e.currentTarget.select();
            }}
            pl={value ? '44px' : '12px'}
            pr={showClearButton || showRightChevron ? '34px' : '12px'}
          />
          {value && (
            <Avatar
              src={value.avatar}
              w="24px"
              h="24px"
              borderRadius="full"
              position="absolute"
              left="12px"
              zIndex={2}
              pointerEvents="none"
              opacity={isDisabled ? 0.5 : 1}
            />
          )}
          {showClearButton && (
            <Flex
              as="button"
              type="button"
              aria-label={t('common:Clear')}
              data-testid="clear-transferee-btn"
              position="absolute"
              right="10px"
              zIndex={2}
              w="20px"
              h="20px"
              borderRadius="full"
              alignItems="center"
              justifyContent="center"
              color="myGray.500"
              opacity={0}
              transition="opacity 0.12s ease, background-color 0.12s ease"
              _groupHover={{ opacity: 1 }}
              _focusVisible={{ opacity: 1, outline: '2px solid', outlineColor: 'primary.500' }}
              _hover={{ bg: 'myGray.150', color: 'myGray.700' }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                onChange(null);
                closeMenu();
              }}
            >
              <MyIcon name="common/closeLight" w="14px" />
            </Flex>
          )}
          {showRightChevron && (
            <MyIcon
              name="core/chat/chevronDown"
              w="16px"
              color="myGray.500"
              position="absolute"
              right="12px"
              zIndex={2}
              pointerEvents="none"
              opacity={isDisabled ? 0.5 : 1}
            />
          )}
        </Flex>
      </PopoverAnchor>

      <Portal>
        <PopoverContent
          ref={contentRef}
          w={menuWidth ? `${menuWidth}px` : '100%'}
          minW={menuWidth ? `${menuWidth}px` : undefined}
          p={1}
          boxShadow="lg"
          bg="white"
          borderRadius="md"
          border="1px solid"
          borderColor="myGray.200"
          zIndex={1600}
          _focus={{ outline: 'none', boxShadow: 'lg' }}
        >
          {filteredMembers.length > 0 ? (
            <MemberScrollData role="listbox" maxH="240px" h="auto" overflowY="auto">
              {filteredMembers.map((item, index) => {
                const isSelected = value?.tmbId === item.tmbId;
                const isHighlighted = highlightedIndex === index;
                return (
                  <Box
                    as="button"
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    key={item.tmbId}
                    display="block"
                    w="calc(100% - 8px)"
                    textAlign="left"
                    p="2"
                    mx="1"
                    borderRadius="md"
                    cursor="pointer"
                    bg={isSelected ? 'primary.50' : isHighlighted ? 'myGray.100' : undefined}
                    _hover={{ bg: isSelected ? 'primary.50' : 'myGray.100' }}
                    _focusVisible={{
                      outline: '2px solid',
                      outlineColor: 'primary.500',
                      bg: isSelected ? 'primary.50' : 'myGray.100'
                    }}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(e: React.MouseEvent<HTMLButtonElement>) => e.preventDefault()}
                    onClick={() => handleSelectMember(item)}
                  >
                    <Flex align="center" gap={2} minW={0}>
                      <Avatar
                        src={item.avatar}
                        w="20px"
                        h="20px"
                        borderRadius="full"
                        flexShrink={0}
                      />
                      <MyTooltip label={item.memberName} showOnlyWhenOverflow>
                        <Box
                          flex="1"
                          minW={0}
                          fontSize="14px"
                          overflow="hidden"
                          textOverflow="ellipsis"
                          whiteSpace="nowrap"
                        >
                          {item.memberName}
                        </Box>
                      </MyTooltip>
                      {item.role === TeamMemberRoleEnum.owner && (
                        <MyTag colorSchema="gray" flexShrink={0}>
                          {t('account_team:owner')}
                        </MyTag>
                      )}
                    </Flex>
                  </Box>
                );
              })}
            </MemberScrollData>
          ) : isSearchPending ? (
            <Flex
              py={3}
              justifyContent="center"
              alignItems="center"
              data-testid="transferee-loading"
            >
              <Spinner size="sm" color="primary.500" />
            </Flex>
          ) : (
            <Box py={3} textAlign="center" fontSize="sm" color="myGray.500">
              {t('account_team:no_transfer_member_found')}
            </Box>
          )}
        </PopoverContent>
      </Portal>
    </Popover>
  );
}

export default MemberTransfereeSelect;

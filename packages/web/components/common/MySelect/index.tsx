import React, {
  useRef,
  forwardRef,
  useMemo,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  type ForwardedRef,
  useState,
  useCallback
} from 'react';
import { Menu, MenuItem, Button, useDisclosure, MenuButton, Box, Flex } from '@chakra-ui/react';
import type { ButtonProps, MenuItemProps, MenuListProps, MenuProps } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyIcon from '../Icon';
import { useRequest } from '../../../hooks/useRequest';
import { useCloseOnFlowNodeDragAreaPointerDown } from '../../../hooks/useCloseOnFlowNodeDragAreaPointerDown';
import MyDivider from '../MyDivider';
import type { useScrollPagination } from '../../../hooks/useScrollPagination';
import Avatar from '../Avatar';
import EmptyTip from '../EmptyTip';
import MyTooltip from '../MyTooltip';
import FilterSearchInput, { filterSelectOptionsBySearch } from '../TagFilter/FilterSearchInput';
import { useMenuListPresence } from './useMenuListPresence';
import {
  CanvasMenuList,
  resolveCanvasMenuMaxWidth,
  useCanvasMenuModifiers
} from './CanvasMenuList';

/** 选择组件 Props 类型
 * value: 选中的值
 * placeholder: 占位符
 * list: 列表数据
 * isLoading: 是否加载中
 * ScrollData: 分页滚动数据控制器 [useScrollPagination] 的返回值
 * customOnOpen: 自定义打开回调
 * customOnClose: 自定义关闭回调
 * */
export type SelectProps<T = any> = Omit<ButtonProps, 'onChange' | 'value'> & {
  value?: T;
  valueLabel?: string | React.ReactNode;
  placeholder?: string;
  isSearch?: boolean;
  searchPlaceholder?: string;
  onSearchChange?: (val: string) => void;
  list: {
    alias?: string | React.ReactNode;
    icon?: string;
    iconSize?: string;
    label: string | React.ReactNode;
    description?: string;
    value: T;
    showBorder?: boolean;
    searchText?: string;
  }[];
  isLoading?: boolean;
  /** 远程分页或搜索初始化加载态；与触发器切换态 isLoading 分离，不会关闭已展开菜单。 */
  isListLoading?: boolean;
  onChange?: (val: T) => any | Promise<any>;
  ScrollData?: ReturnType<typeof useScrollPagination>['ScrollData'];
  customOnOpen?: () => void;
  customOnClose?: () => void;
  menuPlacement?: MenuProps['placement'];
  /** 下拉菜单宽度锁定与触发器一致，并对过长选项文本做单行省略 */
  matchTriggerWidth?: boolean;
  /** 自定义下拉菜单最大高度，默认 45vh */
  menuMaxH?: MenuListProps['maxH'];

  isInvalid?: boolean;
  isDisabled?: boolean;
};

export const menuItemStyles: MenuItemProps = {
  borderRadius: 'sm',
  py: 2,
  display: 'flex',
  alignItems: 'center',
  _hover: {
    backgroundColor: 'myGray.100'
  },
  _notLast: {
    mb: 1
  }
};

type SelectButtonContentProps = {
  isSelecting: boolean;
  isDisabled?: boolean;
  valueLabel?: string | React.ReactNode;
  selectItem?: SelectProps['list'][number];
  placeholder?: string;
};

const SelectButtonContent = React.memo(function SelectButtonContent({
  isSelecting,
  isDisabled,
  valueLabel,
  selectItem,
  placeholder
}: SelectButtonContentProps) {
  const displayText = selectItem?.alias || selectItem?.label || placeholder;
  const textNode = (
    <Box
      flex="1 1 auto"
      minW={0}
      isTruncated
      wordBreak="normal"
      {...(!selectItem
        ? {
            color: 'myGray.500'
          }
        : {})}
    >
      {displayText}
    </Box>
  );

  return (
    <Flex
      alignItems="center"
      w="100%"
      minW={0}
      overflow="hidden"
      // Chakra MenuButton 内部 span 默认设置 pointer-events: none，启用态恢复以允许触发器内溢出 Tooltip 响应悬停。
      pointerEvents={isDisabled ? undefined : 'auto'}
    >
      {isSelecting && <MyIcon mr={2} name="common/loading" w="1rem" />}
      {valueLabel ? (
        typeof valueLabel === 'string' && valueLabel.length > 0 ? (
          <MyTooltip label={valueLabel} showOnlyWhenOverflow shouldWrapChildren={false}>
            <Box flex="1 1 auto" minW={0} isTruncated wordBreak="normal">
              {valueLabel}
            </Box>
          </MyTooltip>
        ) : (
          <>{valueLabel}</>
        )
      ) : (
        <>
          {selectItem?.icon && (
            <Avatar mr={2} src={selectItem.icon} w={selectItem.iconSize ?? '1rem'} flexShrink={0} />
          )}
          {typeof displayText === 'string' && displayText.length > 0 ? (
            <MyTooltip label={displayText} showOnlyWhenOverflow shouldWrapChildren={false}>
              {textNode}
            </MyTooltip>
          ) : (
            textNode
          )}
        </>
      )}
    </Flex>
  );
});

type SelectButtonProps = Omit<ButtonProps, 'onChange' | 'value'> & {
  bg?: ButtonProps['bg'];
  width?: ButtonProps['width'];
  selectOpen: boolean;
  isInvalid?: boolean;
  triggerId?: string;
};

const SelectButton = React.memo(
  forwardRef<HTMLButtonElement, SelectButtonProps>(function SelectButton(
    {
      bg = '#fff',
      width = '100%',
      selectOpen,
      children,
      isInvalid,
      isDisabled,
      triggerId,
      ...props
    },
    ref
  ) {
    return (
      <Button
        ref={ref}
        width={width}
        px={3}
        rightIcon={<MyIcon name="core/chat/chevronDown" w={4} color="myGray.500" />}
        variant="whitePrimaryOutline"
        size="md"
        fontSize="sm"
        textAlign="left"
        whiteSpace="pre-wrap"
        wordBreak="break-word"
        transition="border-color 0.1s ease-in-out, box-shadow 0.1s ease-in-out"
        isDisabled={isDisabled}
        _active={{
          transform: 'none'
        }}
        bg={isDisabled ? 'myWhite.300' : bg ? (selectOpen ? '#fff' : bg) : '#fff'}
        color={isDisabled ? 'myGray.400' : selectOpen ? 'primary.700' : 'myGray.700'}
        fontWeight="normal"
        borderColor={isInvalid ? 'red.500' : selectOpen ? 'primary.300' : 'myGray.200'}
        boxShadow={
          selectOpen
            ? isInvalid
              ? '0px 0px 0px 2.4px rgba(255, 0, 0, 0.15)'
              : '0px 0px 0px 2.4px rgba(51, 112, 255, 0.15)'
            : 'none'
        }
        opacity={isDisabled ? 0.4 : 1}
        _hover={isInvalid ? { borderColor: 'red.400' } : { borderColor: 'primary.300' }}
        {...props}
        id={triggerId ?? props.id}
      >
        {children}
      </Button>
    );
  })
);

type SelectMenuProps = SelectProps & {
  isOpen: boolean;
  selectItem?: SelectButtonContentProps['selectItem'];
  isSelecting: boolean;
  onClickChange: (value: any) => Promise<any>;
  onOpen: () => void;
  onClose: () => void;
};

/** 保留 Chakra 菜单触发器。列表只在展开和退出动画时挂载。 */
const SelectMenu = React.memo(function SelectMenu({
  isOpen,
  bg = '#fff',
  placeholder,
  value,
  valueLabel,
  isSearch = false,
  searchPlaceholder,
  onSearchChange,
  isListLoading = false,
  width = '100%',
  list = [],
  isLoading: _isLoading = false,
  ScrollData,
  menuPlacement,
  matchTriggerWidth = false,
  menuMaxH,
  isInvalid,
  isDisabled,
  selectItem,
  isSelecting,
  onClickChange,
  onOpen,
  onClose,
  ...props
}: SelectMenuProps) {
  const { t } = useTranslation();
  const ButtonRef = useRef<HTMLButtonElement>(null);
  const MenuRef = useRef<HTMLDivElement>(null);
  const MenuListRef = useRef<HTMLDivElement>(null);
  const ScrollContainerRef = useRef<HTMLDivElement>(null);
  const SelectedItemRef = useRef<HTMLDivElement>(null);
  const SearchInputRef = useRef<HTMLInputElement>(null);
  const closingRef = useRef(false);
  const blurCloseFrame = useRef<number>();
  const [menuWidth, setMenuWidth] = useState<number>();
  const [menuMaxWidth, setMenuMaxWidth] = useState('calc(100vw - 24px)');
  const { isMounted, mount, onAnimationComplete, modifiers } = useMenuListPresence(isOpen);
  const canvasModifiers = useCanvasMenuModifiers({
    isOpen,
    triggerRef: ButtonRef,
    modifiers,
    placement: menuPlacement,
    clampHorizontalInCanvas: true
  });
  const menuListAnimationProps = { onAnimationComplete } as {
    onAnimationComplete: () => void;
  };

  useEffect(() => {
    if (isOpen) closingRef.current = false;
    return () => {
      if (blurCloseFrame.current === undefined) return;
      cancelAnimationFrame(blurCloseFrame.current);
      blurCloseFrame.current = undefined;
    };
  }, [isOpen]);

  const [search, setSearch] = useState('');
  const handleSearchChange = useCallback(
    (next: string) => {
      setSearch(next);
      onSearchChange?.(next);
    },
    [onSearchChange]
  );

  const syncMenuLayout = useCallback(() => {
    const width =
      ButtonRef.current?.offsetWidth ||
      ButtonRef.current?.clientWidth ||
      ButtonRef.current?.getBoundingClientRect().width;
    if (width) {
      setMenuWidth((prev) => (prev === width ? prev : width));
    }
    const nextMaxWidth = resolveCanvasMenuMaxWidth(ButtonRef.current);
    setMenuMaxWidth((prev) => (prev === nextMaxWidth ? prev : nextMaxWidth));
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    syncMenuLayout();
  }, [isOpen, syncMenuLayout]);

  const handleOpen = useCallback(() => {
    setSearch('');
    closingRef.current = false;
    syncMenuLayout();
    mount();
    onOpen();
  }, [mount, onOpen, syncMenuLayout]);

  const handleCanvasViewportChange = useCallback((nextMaxWidth: string) => {
    setMenuMaxWidth((prev) => (prev === nextMaxWidth ? prev : nextMaxWidth));
  }, []);

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setSearch('');
    onClose();
  }, [onClose]);

  const handleMenuBlur = useCallback<React.FocusEventHandler<HTMLDivElement>>(
    (e) => {
      if (!isSearch || !isOpen || blurCloseFrame.current !== undefined) return;
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;

      // 等浏览器提交 Tab 或点击后的焦点，Chakra 关闭菜单时才能识别外部焦点。
      blurCloseFrame.current = requestAnimationFrame(() => {
        blurCloseFrame.current = undefined;
        const menu = MenuListRef.current;
        if (menu && !menu.contains(menu.ownerDocument.activeElement)) handleClose();
      });
    },
    [handleClose, isOpen, isSearch]
  );

  useCloseOnFlowNodeDragAreaPointerDown({ ref: MenuRef, handler: handleClose, enabled: isOpen });

  const filterList = useMemo(() => {
    // 传入 onSearchChange 时由远程分页/搜索接口作为唯一过滤源，避免前端二次过滤抢数据。
    if (!isSearch || !search || onSearchChange) {
      return list;
    }
    const searchableList = list.map((item) => ({
      ...item,
      searchText: [
        item.searchText,
        typeof item.label === 'string' ? item.label : '',
        typeof item.alias === 'string' ? item.alias : '',
        typeof item.value === 'string' || typeof item.value === 'number' ? item.value : ''
      ]
        .filter((value) => value !== undefined && value !== null && value !== '')
        .join(' ')
    }));
    return filterSelectOptionsBySearch(searchableList, search);
  }, [list, onSearchChange, search, isSearch]);

  useEffect(() => {
    const scrollContainer = isSearch ? ScrollContainerRef.current : MenuListRef.current;
    if (isOpen && !ScrollData && scrollContainer && SelectedItemRef.current) {
      const selectedItem = SelectedItemRef.current;
      scrollContainer.scrollTop = selectedItem.offsetTop - scrollContainer.offsetTop - 100;
    }

    if (!isOpen && isSearch) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 关闭搜索下拉时重置搜索关键字，保证下次打开展示全量选项
      setSearch('');
    }
  }, [ScrollData, isOpen, isSearch]);

  const ListRender = useMemo(() => {
    if (!isMounted) return null;
    return (
      <>
        {filterList.length > 0 ? (
          filterList.map((item, i) => (
            <Box key={i}>
              <MenuItem
                {...menuItemStyles}
                {...(value === item.value
                  ? {
                      ref: SelectedItemRef,
                      color: 'primary.700',
                      bg: 'myGray.100'
                    }
                  : {
                      color: 'myGray.900'
                    })}
                onClick={(e) => {
                  e.stopPropagation();
                  if (value !== item.value) {
                    onClickChange(item.value);
                  }
                }}
                whiteSpace={matchTriggerWidth ? 'normal' : 'pre-wrap'}
                fontSize="sm"
                display="block"
                mb={0.5}
                {...(matchTriggerWidth ? { w: '100%', overflow: 'hidden' } : {})}
              >
                <Flex alignItems="center" minW={0}>
                  {item.icon && (
                    <Avatar
                      mr={2}
                      src={item.icon as any}
                      w={item.iconSize ?? '1rem'}
                      flexShrink={0}
                    />
                  )}
                  {matchTriggerWidth ? (
                    typeof item.label === 'string' && item.label.length > 0 ? (
                      <MyTooltip label={item.label} showOnlyWhenOverflow shouldWrapChildren={false}>
                        <Box flex="1 1 auto" minW={0} isTruncated>
                          {item.label}
                        </Box>
                      </MyTooltip>
                    ) : (
                      <Box flex="1 1 auto" minW={0} isTruncated>
                        {item.label}
                      </Box>
                    )
                  ) : (
                    item.label
                  )}
                </Flex>
                {item.description &&
                  (matchTriggerWidth ? (
                    <MyTooltip
                      label={item.description}
                      showOnlyWhenOverflow
                      shouldWrapChildren={false}
                    >
                      <Box color="myGray.500" fontSize="xs" isTruncated>
                        {item.description}
                      </Box>
                    </MyTooltip>
                  ) : (
                    <Box color="myGray.500" fontSize="xs">
                      {item.description}
                    </Box>
                  ))}
              </MenuItem>
              {item.showBorder && <MyDivider my={2} />}
            </Box>
          ))
        ) : isListLoading ? (
          <Flex justifyContent={'center'} py={2}>
            <MyIcon name={'common/loading'} w={'1rem'} />
          </Flex>
        ) : (
          <EmptyTip py={0} />
        )}
      </>
    );
  }, [filterList, isListLoading, isMounted, matchTriggerWidth, onClickChange, value]);

  const selectButtonProps = {
    ref: ButtonRef,
    // Chakra 生成触发器 ID 时仍保留调用方用于关联 label 的 ID。
    triggerId: props.id,
    bg,
    width,
    selectOpen: isOpen,
    isInvalid,
    isDisabled,
    ...props,
    onMouseDown: (e: React.MouseEvent<HTMLButtonElement>) => {
      props.onMouseDown?.(e);
      // 搜索态点击自身触发器时阻止 mousedown 提前触发输入框失焦关闭，交由随后的 click 正常收起菜单。
      if (isSearch && isOpen) {
        e.preventDefault();
      }
    }
  };

  const isTriggerDisabled = Boolean(isDisabled || props.disabled);
  const buttonContent = (
    <SelectButtonContent
      isSelecting={isSelecting}
      isDisabled={isTriggerDisabled}
      valueLabel={valueLabel}
      selectItem={selectItem}
      placeholder={placeholder}
    />
  );

  const constrainedMenuWidth = menuWidth ? `min(${menuWidth}px, ${menuMaxWidth})` : undefined;

  return (
    <Box ref={MenuRef}>
      <Menu
        autoSelect={false}
        isOpen={isOpen}
        initialFocusRef={isSearch ? SearchInputRef : undefined}
        onOpen={handleOpen}
        onClose={handleClose}
        strategy="fixed"
        placement={menuPlacement}
        modifiers={canvasModifiers}
      >
        <MenuButton {...selectButtonProps} as={SelectButton}>
          {buttonContent}
        </MenuButton>

        {isMounted && (
          <CanvasMenuList
            ref={MenuListRef}
            className={props.className}
            w={matchTriggerWidth && menuWidth ? `${menuWidth}px` : 'max-content'}
            minW={constrainedMenuWidth}
            maxW={menuMaxWidth}
            onCanvasViewportChange={handleCanvasViewportChange}
            px="6px"
            py="6px"
            border="1px solid #fff"
            boxShadow="0px 2px 4px rgba(161, 167, 179, 0.25), 0px 0px 1px rgba(121, 141, 159, 0.25);"
            zIndex={99}
            maxH={menuMaxH ?? '45vh'}
            overflowX="hidden"
            display={ScrollData || isSearch ? 'flex' : undefined}
            flexDirection={ScrollData || isSearch ? 'column' : undefined}
            overflowY={ScrollData || isSearch ? 'hidden' : 'auto'}
            rootProps={
              {
                'data-preserve-width': true,
                style: {
                  visibility: 'visible',
                  pointerEvents: isOpen ? undefined : 'none'
                }
              } as any
            }
            motionProps={{ initial: 'exit' }}
            {...menuListAnimationProps}
            onClick={(e) => {
              e.stopPropagation();
            }}
            onKeyDownCapture={(e) => {
              // Chakra 在冒泡阶段拦截 Tab；搜索菜单使用浏览器原生焦点顺序。
              if (isSearch && e.key === 'Tab') e.stopPropagation();
            }}
            onBlur={handleMenuBlur}
            onFocus={(e) => {
              const previous = e.relatedTarget;
              if (closingRef.current || blurCloseFrame.current !== undefined || !isOpen) {
                // Tab 可先离开搜索框，Chakra 的开菜单焦点帧随后才执行。
                if (previous instanceof HTMLElement && !e.currentTarget.contains(previous)) {
                  previous.focus({ preventScroll: true });
                }
                return;
              }
              if (e.target !== e.currentTarget) return;

              // 保留已在菜单内聚焦的控件，避免开菜单焦点帧打断键盘导航。
              if (previous instanceof HTMLElement && e.currentTarget.contains(previous)) {
                previous.focus({ preventScroll: true });
              } else if (isSearch) {
                SearchInputRef.current?.focus();
              }
            }}
          >
            {isSearch && (
              <Box mb={1} flexShrink={0}>
                <FilterSearchInput
                  ref={SearchInputRef}
                  autoFocus
                  value={search}
                  placeholder={searchPlaceholder ?? t('common:Search')}
                  onChange={handleSearchChange}
                />
              </Box>
            )}
            {ScrollData ? (
              <ScrollData
                flex={'1 1 auto'}
                minH={0}
                h={'auto'}
                overflowY={'auto'}
                overflowX={'hidden'}
              >
                {ListRender}
              </ScrollData>
            ) : isSearch ? (
              <Box
                ref={ScrollContainerRef}
                flex={'1 1 auto'}
                minH={0}
                overflowY={'auto'}
                overflowX={'hidden'}
              >
                {ListRender}
              </Box>
            ) : (
              ListRender
            )}
          </CanvasMenuList>
        )}
      </Menu>
    </Box>
  );
});

const MySelect = <T = any,>(
  {
    bg = '#fff',
    placeholder,
    value,
    valueLabel,
    isSearch = false,
    searchPlaceholder,
    onSearchChange,
    isListLoading = false,
    width = '100%',
    list = [],
    onChange,
    isLoading = false,
    ScrollData,
    customOnOpen,
    customOnClose,
    menuPlacement,
    matchTriggerWidth,
    menuMaxH,
    isInvalid,
    isDisabled,
    ...props
  }: SelectProps<T>,
  ref: ForwardedRef<{
    focus: () => void;
  }>
) => {
  const { isOpen, onOpen: defaultOnOpen, onClose: defaultOnClose } = useDisclosure();
  const selectItem = useMemo(() => list.find((item) => item.value === value), [list, value]);
  const { runAsync: onClickChange, loading } = useRequest((val: T) => onChange?.(val));
  const isSelecting = loading || isLoading;

  const onOpen = useCallback(() => {
    defaultOnOpen();
    customOnOpen?.();
  }, [customOnOpen, defaultOnOpen]);

  const onClose = useCallback(() => {
    defaultOnClose();
    if (isSearch) onSearchChange?.('');
    customOnClose?.();
  }, [customOnClose, defaultOnClose, isSearch, onSearchChange]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        onOpen();
      }
    }),
    [onOpen]
  );

  return (
    <Box>
      <SelectMenu
        isOpen={isOpen && !isSelecting}
        bg={bg}
        placeholder={placeholder}
        value={value}
        valueLabel={valueLabel}
        isSearch={isSearch}
        searchPlaceholder={searchPlaceholder}
        onSearchChange={onSearchChange}
        isListLoading={isListLoading}
        width={width}
        list={list}
        isLoading={isLoading}
        ScrollData={ScrollData}
        menuPlacement={menuPlacement}
        matchTriggerWidth={matchTriggerWidth}
        menuMaxH={menuMaxH}
        isInvalid={isInvalid}
        isDisabled={isDisabled}
        selectItem={selectItem}
        isSelecting={isSelecting}
        onClickChange={onClickChange}
        onOpen={onOpen}
        onClose={onClose}
        {...props}
      />
    </Box>
  );
};

export default forwardRef(MySelect) as <T>(
  props: SelectProps<T> & { ref?: React.Ref<HTMLSelectElement> }
) => JSX.Element;

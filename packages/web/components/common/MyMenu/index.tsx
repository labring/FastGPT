import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Menu,
  MenuItem,
  Box,
  useOutsideClick,
  MenuButton,
  type MenuItemProps,
  type MenuListProps,
  type PlacementWithLogical,
  type AvatarProps,
  type BoxProps,
  type DividerProps
} from '@chakra-ui/react';
import MyDivider from '../MyDivider';
import type { IconNameType } from '../Icon/type';
import { useSystem } from '../../../hooks/useSystem';
import { useCloseOnFlowNodeDragAreaPointerDown } from '../../../hooks/useCloseOnFlowNodeDragAreaPointerDown';
import Avatar from '../Avatar';
import MyTooltip from '../MyTooltip';
import { CanvasMenuList, useCanvasMenuModifiers } from '../MySelect/CanvasMenuList';

export type MenuItemType = 'primary' | 'danger' | 'gray' | 'grayBg';
export type MenuSizeType = 'sm' | 'md' | 'xs' | 'mini';

export type MenuItemData = {
  label?: string;
  children: Array<{
    isActive?: boolean;
    type?: MenuItemType;
    icon?: IconNameType | string;
    label: string | React.ReactNode;
    description?: string;
    onClick?: () => any;
    closeOnClick?: boolean;
    menuItemStyles?: MenuItemProps;
    iconStyles?: AvatarProps;
    disabled?: boolean;
    disabledTip?: string;
  }>;
};
export type Props = {
  width?: number | string;
  offset?: [number, number];
  Button: React.ReactNode;
  buttonBoxProps?: BoxProps;
  menuListProps?: MenuListProps;
  /** 默认使用 fixed，避免弹窗或滚动容器裁切菜单、撑大滚动范围。 */
  strategy?: 'absolute' | 'fixed';
  trigger?: 'hover' | 'click';
  size?: MenuSizeType;

  placement?: PlacementWithLogical;
  menuList: MenuItemData[];
};

const typeMapStyle: Record<MenuItemType, { styles: MenuItemProps; iconColor?: string }> = {
  primary: {
    styles: {
      _hover: {
        backgroundColor: 'primary.50',
        color: 'primary.600'
      },
      _focus: {
        backgroundColor: 'primary.50',
        color: 'primary.600'
      },
      _active: {
        backgroundColor: 'primary.50',
        color: 'primary.600'
      }
    },
    iconColor: 'myGray.600'
  },
  gray: {
    styles: {
      _hover: {
        backgroundColor: 'myGray.05',
        color: 'primary.600'
      },
      _focus: {
        backgroundColor: 'myGray.05',
        color: 'primary.600'
      },
      _active: {
        backgroundColor: 'myGray.05',
        color: 'primary.600'
      }
    },
    iconColor: 'myGray.400'
  },
  grayBg: {
    styles: {
      _hover: {
        backgroundColor: 'myGray.05',
        color: 'primary.600'
      },
      _focus: {
        backgroundColor: 'myGray.05',
        color: 'primary.600'
      },
      _active: {
        backgroundColor: 'myGray.05',
        color: 'primary.600'
      }
    },
    iconColor: 'myGray.600'
  },
  danger: {
    styles: {
      color: 'red.600',
      _hover: {
        background: 'red.1'
      },
      _focus: {
        background: 'red.1'
      },
      _active: {
        background: 'red.1'
      }
    },
    iconColor: 'red.600'
  }
};
const sizeMapStyle: Record<
  MenuSizeType,
  {
    iconStyle: AvatarProps;
    labelStyle: BoxProps;
    dividerStyle: DividerProps;
    menuItemStyle: MenuItemProps;
  }
> = {
  mini: {
    iconStyle: {
      w: '14px'
    },
    labelStyle: {
      fontSize: 'mini'
    },
    dividerStyle: {
      my: 0.5
    },
    menuItemStyle: {
      py: 1.5,
      px: 2
    }
  },
  xs: {
    iconStyle: {
      w: '14px'
    },
    labelStyle: {
      fontSize: 'sm'
    },
    dividerStyle: {
      my: 0.5
    },
    menuItemStyle: {
      py: 1.5,
      px: 2
    }
  },
  sm: {
    iconStyle: {
      w: '1rem'
    },
    labelStyle: {
      fontSize: 'sm'
    },
    dividerStyle: {
      my: 1
    },
    menuItemStyle: {
      py: 2,
      px: 3,
      _notLast: {
        mb: 0.5
      }
    }
  },
  md: {
    iconStyle: {
      w: '2rem',
      borderRadius: '6px'
    },
    labelStyle: {
      fontSize: 'sm'
    },
    dividerStyle: {
      my: 1
    },
    menuItemStyle: {
      py: 2,
      px: 3,
      _notLast: {
        mb: 0.5
      }
    }
  }
};

const MyMenu = ({
  width = 'auto',
  trigger = 'hover',
  size = 'sm',
  offset,
  Button,
  buttonBoxProps,
  menuListProps,
  strategy = 'fixed',
  menuList,
  placement = 'bottom-start'
}: Props) => {
  const { isPc } = useSystem();
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<any>();
  const [isOpen, setIsOpen] = useState(false);
  const modifiers = useCanvasMenuModifiers({ isOpen, triggerRef: ref });

  const formatTrigger = !isPc ? 'click' : trigger;

  const closeOnOutsideClick = useCallback((event: Event) => {
    const isIgnored = event
      .composedPath()
      .some(
        (target) =>
          target === menuRef.current ||
          (target instanceof HTMLElement && target.dataset.myMenuIgnoreOutsideClick !== undefined)
      );
    if (isIgnored) return;
    setIsOpen(false);
  }, []);

  useCloseOnFlowNodeDragAreaPointerDown({ ref, handler: closeOnOutsideClick, enabled: isOpen });
  useOutsideClick({
    ref: ref,
    handler: closeOnOutsideClick
  });

  const computeOffset = useMemo<[number, number]>(() => {
    if (offset) return offset;
    return [0, 5];
  }, [offset]);

  return (
    <Menu
      strategy={strategy}
      modifiers={modifiers}
      offset={computeOffset}
      isOpen={isOpen}
      autoSelect={false}
      direction={'ltr'}
      isLazy
      lazyBehavior={'unmount'}
      placement={placement}
      computePositionOnMount
    >
      <Box
        ref={ref}
        w={buttonBoxProps?.w ?? 'fit-content'}
        onMouseEnter={() => {
          if (formatTrigger === 'hover') {
            setIsOpen(true);
          }
          clearTimeout(closeTimer.current);
        }}
        onMouseLeave={() => {
          if (formatTrigger === 'hover') {
            closeTimer.current = setTimeout(() => {
              setIsOpen(false);
            }, 250);
          }
        }}
      >
        <Box
          position={'relative'}
          w={buttonBoxProps?.w ?? 'fit-content'}
          onClickCapture={(e) => {
            e.stopPropagation();
            if (formatTrigger === 'click') {
              setIsOpen(!isOpen);
            }
          }}
        >
          <MenuButton
            w={'100%'}
            h={'100%'}
            position={'absolute'}
            top={0}
            right={0}
            bottom={0}
            left={0}
          />
          <Box
            position={'relative'}
            color={isOpen ? 'primary.600' : ''}
            w="fit-content"
            h="fit-content"
            borderRadius="sm"
            {...buttonBoxProps}
          >
            {Button}
          </Box>
        </Box>
        <CanvasMenuList
          ref={menuRef}
          minW={isOpen ? `${width}px !important` : '80px'}
          zIndex={100}
          maxW={'300px'}
          maxH={'45vh'}
          overflowY={'auto'}
          p={'6px'}
          border={'1px solid #fff'}
          boxShadow={'3'}
          {...menuListProps}
        >
          {menuList.map((item, i) => {
            return (
              <Box key={i}>
                {item.label && <Box fontSize={'sm'}>{item.label}</Box>}
                {i !== 0 && <MyDivider h={'1.5px'} {...sizeMapStyle[size].dividerStyle} />}
                {item.children.map((child, index) => {
                  const menuItem = (
                    <MenuItem
                      key={index}
                      w={'100%'}
                      borderRadius={'sm'}
                      isDisabled={child.disabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (child.disabled) {
                          return;
                        }
                        if (child.onClick) {
                          if (child.closeOnClick !== false) {
                            setIsOpen(false);
                          }
                          child.onClick();
                        }
                      }}
                      alignItems={'center'}
                      fontSize={'sm'}
                      color={child.isActive ? 'primary.700' : 'myGray.600'}
                      whiteSpace={'pre-wrap'}
                      {...typeMapStyle[child.type || 'primary'].styles}
                      {...sizeMapStyle[size].menuItemStyle}
                      {...child.menuItemStyles}
                    >
                      {!!child.icon && (
                        <Avatar
                          src={child.icon as any}
                          mr={2}
                          {...sizeMapStyle[size].iconStyle}
                          {...child.iconStyles}
                          color={
                            child.isActive
                              ? 'inherit'
                              : typeMapStyle[child.type || 'primary'].iconColor
                          }
                          sx={{
                            '[role="menuitem"]:hover &': {
                              color: 'inherit'
                            }
                          }}
                        />
                      )}
                      <Box w={'100%'}>
                        <Box
                          w={'100%'}
                          color={child.description ? 'myGray.900' : 'inherit'}
                          pr={child.icon ? 4 : 0}
                          {...sizeMapStyle[size].labelStyle}
                        >
                          {child.label}
                        </Box>
                        {child.description && !child.disabled && (
                          <Box color={'myGray.500'} fontSize={'mini'} w={'100%'}>
                            {child.description}
                          </Box>
                        )}
                      </Box>
                    </MenuItem>
                  );

                  if (child.disabled && child.disabledTip) {
                    return (
                      <MyTooltip shouldWrapChildren={false} key={index} label={child.disabledTip}>
                        <Box>{menuItem}</Box>
                      </MyTooltip>
                    );
                  }
                  return menuItem;
                })}
              </Box>
            );
          })}
        </CanvasMenuList>
      </Box>
    </Menu>
  );
};

export default React.memo(MyMenu);

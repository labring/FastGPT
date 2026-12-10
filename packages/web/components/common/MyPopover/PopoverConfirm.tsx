import React from 'react';
import { useTranslation } from 'next-i18next';
import MyIcon from '../Icon';
import { useRequest } from '../../../hooks/useRequest';
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
  useDisclosure,
  type PlacementWithLogical,
  HStack,
  Box,
  Button,
  PopoverArrow,
  Flex,
  type PopoverProps
} from '@chakra-ui/react';
import { useMemoEnhance } from '../../../hooks/useMemoEnhance';

const PopoverConfirm = ({
  content,
  showCancel = true,
  type,
  Trigger,
  placement = 'auto',
  closeOnBlur = true,
  offset,
  modifiers,
  onConfirm,
  confirmText,
  cancelText
}: {
  content: string;
  showCancel?: boolean;
  type?: 'info' | 'delete';
  Trigger: React.ReactNode;
  placement?: PlacementWithLogical;
  closeOnBlur?: boolean;
  offset?: [number, number];
  modifiers?: PopoverProps['modifiers'];
  onConfirm: () => Promise<any> | any;
  confirmText?: string;
  cancelText?: string;
}) => {
  const { t } = useTranslation();

  const map = useMemoEnhance(() => {
    const map = {
      info: {
        variant: 'primary',
        icon: 'common/confirm/infoTipClean'
      },
      delete: {
        variant: 'dangerFill',
        icon: 'common/confirm/deleteTip'
      }
    };
    if (type && map[type]) return map[type];
    return map.info;
  }, [type]);

  const firstFieldRef = React.useRef(null);
  const { onOpen, onClose, isOpen } = useDisclosure();

  const { runAsync: onclickConfirm, loading } = useRequest(async () => onConfirm(), {
    onSuccess: onClose
  });
  // 加载期间禁用确认按钮会触发失焦；阻止失焦、Esc 与取消操作提前关闭弹窗，等待异步确认完成。
  const handleClose = () => {
    if (!loading) onClose();
  };

  return (
    <Popover
      isOpen={isOpen}
      initialFocusRef={firstFieldRef}
      onOpen={onOpen}
      onClose={handleClose}
      placement={placement}
      offset={offset}
      modifiers={modifiers}
      closeOnBlur={loading ? false : closeOnBlur}
      closeOnEsc={!loading}
      trigger={'click'}
      openDelay={100}
      closeDelay={100}
      isLazy
      lazyBehavior="unmount"
      arrowSize={10}
      strategy={'fixed'}
      computePositionOnMount={true}
    >
      <PopoverTrigger>{Trigger}</PopoverTrigger>
      <PopoverContent p={'20px'} w={'304px'} borderRadius={'10px'}>
        <PopoverArrow />

        <HStack alignItems={'flex-start'} color={'myGray.700'} spacing={'12px'}>
          {!type || type === 'info' ? (
            <Flex
              alignItems={'center'}
              justifyContent={'center'}
              bg={'primary.100'}
              borderRadius={'full'}
              w={'24px'}
              h={'24px'}
              flexShrink={0}
            >
              <MyIcon
                name={'common/confirm/infoTipClean'}
                w={'16px'}
                h={'16px'}
                color={'myGray.400'}
                fill={'myGray.400'}
                verticalAlign={'middle'}
              />
            </Flex>
          ) : (
            <Box flexShrink={0}>
              <MyIcon name={map.icon as any} w={'24px'} h={'24px'} verticalAlign={'middle'} />
            </Box>
          )}
          <Box
            fontSize={'sm'}
            whiteSpace={'pre-wrap'}
            wordBreak={'break-all'}
            flex={'1'}
            lineHeight={'20px'}
          >
            {content}
          </Box>
        </HStack>
        <HStack mt={'16px'} justifyContent={'flex-end'} spacing={'12px'}>
          {showCancel && (
            <Button
              variant={'whiteBase'}
              size="sm"
              isDisabled={loading}
              onClick={(e) => {
                e.stopPropagation();
                handleClose();
              }}
            >
              {cancelText || t('common:Cancel')}
            </Button>
          )}
          <Button
            isLoading={loading}
            variant={map.variant}
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              // useRequest 已展示失败提示；保留确认框重试，不把拒绝继续抛给浏览器事件。
              void onclickConfirm().catch(() => {});
            }}
          >
            {confirmText || t('common:Confirm')}
          </Button>
        </HStack>
      </PopoverContent>
    </Popover>
  );
};

export default PopoverConfirm;

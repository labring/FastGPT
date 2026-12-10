import React, { useState } from 'react';
import type { ButtonProps, PlacementWithLogical } from '@chakra-ui/react';
import {
  Checkbox,
  Menu,
  MenuButton,
  MenuList,
  MenuItem,
  Divider,
  Flex,
  Box,
  Button,
  useDisclosure
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getFeedbackRecordIds } from '@/web/core/chat/feedback/api';
import type { LogFeedbackChange } from '@/components/core/chat/ChatContainer/context/chatFeedbackContext';

type FilterProps = {
  feedbackType: 'all' | 'has_feedback' | 'good' | 'bad';
  setFeedbackType: (feedbackType: 'all' | 'has_feedback' | 'good' | 'bad') => void;
  unreadOnly: boolean;
  setUnreadOnly: (unreadOnly: boolean) => void;
  menuButtonProps?: ButtonProps;
  placement?: PlacementWithLogical;
};
const FeedbackTypeFilter = ({
  feedbackType,
  setFeedbackType,
  unreadOnly,
  setUnreadOnly,
  menuButtonProps,
  placement
}: FilterProps) => {
  const { t } = useTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();

  const feedbackOptions = [
    {
      value: 'all' as const,
      label: t('app:logs_all_records')
    },
    {
      value: 'has_feedback' as const,
      label: t('app:logs_has_any_feedback')
    },
    {
      value: 'good' as const,
      label: t('app:logs_has_good_feedback')
    },
    {
      value: 'bad' as const,
      label: t('app:logs_has_bad_feedback')
    }
  ];

  return (
    <Menu
      isOpen={isOpen}
      onOpen={onOpen}
      onClose={onClose}
      closeOnSelect={false}
      strategy={'fixed'}
      autoSelect={false}
      placement={placement}
    >
      <MenuButton
        as={Button}
        variant={'grayGhost'}
        size="sm"
        rightIcon={<MyIcon name={'core/chat/chevronDown'} w={4} />}
        fontWeight={'normal'}
        {...menuButtonProps}
      >
        {feedbackType === 'all'
          ? t('app:logs_keys_feedback')
          : feedbackOptions.find((option) => option.value === feedbackType)?.label}
      </MenuButton>

      <MenuList
        minW={'120px'}
        w={'120px'}
        px={'6px'}
        py={'6px'}
        border={'1px solid #fff'}
        boxShadow={
          '0px 4px 10px 0px rgba(19, 51, 107, 0.10), 0px 0px 1px 0px rgba(19, 51, 107, 0.10)'
        }
        zIndex={99}
      >
        {/* Radio options */}
        {feedbackOptions.map((option) => (
          <MenuItem
            key={option.value}
            borderRadius="sm"
            py={2}
            px={3}
            fontSize={'sm'}
            fontWeight={'normal'}
            color={feedbackType === option.value ? 'primary.600' : 'myGray.900'}
            bg={feedbackType === option.value ? 'primary.50' : 'transparent'}
            _hover={{ bg: 'myGray.100' }}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();

              // When switching from "all" to other options, keep unreadOnly state
              // When switching to "all", unreadOnly state is preserved but ignored in query
              setFeedbackType(option.value);

              // Don't close the menu - allow user to continue selecting checkbox
            }}
          >
            <Flex alignItems={'center'} gap={2}>
              <Box
                w={'18px'}
                h={'18px'}
                borderWidth={'2.4px'}
                borderColor={feedbackType === option.value ? 'primary.015' : 'transparent'}
                borderRadius={'50%'}
              >
                <Flex
                  w={'100%'}
                  h={'100%'}
                  borderWidth={'1px'}
                  borderColor={feedbackType === option.value ? 'primary.600' : 'borderColor.high'}
                  bg={feedbackType === option.value ? 'primary.1' : 'transparent'}
                  borderRadius={'50%'}
                  alignItems={'center'}
                  justifyContent={'center'}
                >
                  <Box
                    w={'5px'}
                    h={'5px'}
                    borderRadius={'50%'}
                    bg={feedbackType === option.value ? 'primary.600' : 'transparent'}
                  />
                </Flex>
              </Box>
              {option.label}
            </Flex>
          </MenuItem>
        ))}

        {/* Divider + Checkbox (only show when feedbackType is not "all") */}
        {feedbackType !== 'all' && (
          <>
            <Divider my={2} borderColor="gray.200" />
            <MenuItem
              borderRadius="sm"
              py={2}
              _hover={{ bg: 'myGray.100' }}
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                setUnreadOnly(!unreadOnly);
              }}
              autoFocus={false}
            >
              <Checkbox isChecked={unreadOnly} size="sm" colorScheme="primary" pointerEvents="none">
                <Box fontSize={'sm'} fontWeight={'normal'} ml={0.5} whiteSpace={'nowrap'}>
                  {t('app:logs_unread_only')}
                </Box>
              </Checkbox>
            </MenuItem>
          </>
        )}
      </MenuList>
    </Menu>
  );
};

export default FeedbackTypeFilter;

type FeedbackFilterState = Pick<FilterProps, 'feedbackType' | 'unreadOnly'>;

type FeedbackRecords = {
  orderedIds: string[];
  total: number;
  unreadIds?: ReadonlySet<string>;
};

type FeedbackNavigation = FeedbackFilterState & {
  records?: FeedbackRecords;
  recordId?: string;
  readChanges: ReadonlyMap<string, boolean>;
};

const getMatchingIds = (
  records: FeedbackRecords | undefined,
  readChanges: ReadonlyMap<string, boolean>
) => {
  if (!records) return [];
  const { orderedIds, unreadIds } = records;
  if (!unreadIds) return orderedIds;

  return orderedIds.filter((id) => {
    const isRead = readChanges.get(id);
    return isRead === undefined ? unreadIds.has(id) : !isRead;
  });
};

/** 载入反馈导航的顺序，合并本次详情保存成功的已读变更并保持定位有效。 */
export const useLogFeedbackNavigation = ({ appId, chatId }: { appId: string; chatId: string }) => {
  const [navigation, setNavigation] = useState<FeedbackNavigation>(() => ({
    feedbackType: 'all',
    unreadOnly: false,
    readChanges: new Map()
  }));

  const { run: loadFeedbackRecords } = useRequest(
    async ({
      feedbackType,
      unreadOnly
    }: FeedbackFilterState): Promise<FeedbackRecords | undefined> => {
      if (feedbackType === 'all') return;

      const target = { appId, chatId, feedbackType };
      const [ordered, unread] = await Promise.all([
        getFeedbackRecordIds({ ...target, unreadOnly: false }),
        unreadOnly ? getFeedbackRecordIds({ ...target, unreadOnly: true }) : undefined
      ]);
      // 保留完整顺序，以便原本已读的消息恢复未读后回到原位。
      return {
        orderedIds: unread
          ? [...new Set([...ordered.dataIds, ...unread.dataIds])]
          : ordered.dataIds,
        total: ordered.total,
        unreadIds: unread && new Set(unread.dataIds)
      };
    },
    {
      onSuccess: (records) => {
        if (!records) return;
        setNavigation((state) => ({
          ...state,
          records,
          recordId: getMatchingIds(records, state.readChanges).at(-1)
        }));
      }
    }
  );

  const selectFilter = (filter: FeedbackFilterState) => {
    setNavigation((state) => ({ ...state, ...filter, records: undefined }));
    loadFeedbackRecords(filter);
  };

  const onFeedbackSaved = (change: LogFeedbackChange) => {
    if (change.type !== 'read') return;

    setNavigation((state) => {
      // 筛选请求在途时也记录成功的变更，回包后用它覆盖旧的已读状态。
      const readChanges = new Map(state.readChanges).set(change.record.dataId, change.isRead);
      if (!state.records?.unreadIds) return { ...state, readChanges };

      const remaining = getMatchingIds(state.records, readChanges);
      if (remaining.length === 0 || remaining.some((id) => id === state.recordId)) {
        return { ...state, readChanges };
      }

      const previousIndex = getMatchingIds(state.records, state.readChanges).findIndex(
        (id) => id === state.recordId
      );
      return {
        ...state,
        readChanges,
        recordId: remaining[Math.max(previousIndex, 0)] ?? remaining.at(-1)
      };
    });
  };

  const { feedbackType, unreadOnly, records, readChanges, recordId } = navigation;
  const matchingIds = getMatchingIds(records, readChanges);
  const move = (direction: -1 | 1) =>
    setNavigation((state) => {
      const ids = getMatchingIds(state.records, state.readChanges);
      if (ids.length === 0) return state;
      const currentIndex = ids.findIndex((id) => id === state.recordId);
      const index = (currentIndex + direction + ids.length) % ids.length;
      return { ...state, recordId: ids[index] };
    });

  return {
    recordId,
    onFeedbackSaved,
    filterProps: {
      feedbackType,
      setFeedbackType: (type: FilterProps['feedbackType']) =>
        selectFilter({ feedbackType: type, unreadOnly }),
      unreadOnly,
      setUnreadOnly: (onlyUnread: boolean) =>
        selectFilter({ feedbackType, unreadOnly: onlyUnread }),
      currentPosition: matchingIds.findIndex((id) => id === recordId) + 1,
      totalCount: unreadOnly ? matchingIds.length : (records?.total ?? 0),
      onPrev: () => move(-1),
      onNext: () => move(1)
    }
  };
};

export const DetailLogsModalFeedbackTypeFilter = ({
  currentPosition,
  totalCount,
  onPrev,
  onNext,
  ...filterProps
}: FilterProps & {
  currentPosition: number;
  totalCount: number;
  onPrev: () => void;
  onNext: () => void;
}) => {
  const { t } = useTranslation();

  return (
    <Flex alignItems={'center'} gap={3} w={'100%'}>
      <FeedbackTypeFilter {...filterProps} />

      {filterProps.feedbackType !== 'all' && (
        <>
          {/* Current position indicator */}
          <Box fontSize={'sm'} color={'myGray.600'} whiteSpace={'nowrap'}>
            {currentPosition}/{totalCount}
          </Box>

          <Flex flex={1} gap={3} minW={0}>
            <Button size="sm" flex={1} h={'36px'} py={2} variant={'whiteBase'} onClick={onPrev}>
              {t('chat:Previous')}
            </Button>
            <Button size="sm" flex={1} h={'36px'} py={2} variant={'whiteBase'} onClick={onNext}>
              {t('chat:Next')}
            </Button>
          </Flex>
        </>
      )}
    </Flex>
  );
};

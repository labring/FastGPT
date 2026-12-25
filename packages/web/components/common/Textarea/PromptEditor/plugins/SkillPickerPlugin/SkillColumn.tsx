import React, { useRef } from 'react';
import { Box } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyBox from '../../../../MyBox';
import type { SkillItemType, SkillOptionItemType } from './index';
import ScrollList from '../../../../ScrollList';
import { useScrollPagination } from '../../../../../../hooks/useScrollPagination';
import { useMemoizedFn } from 'ahooks';
import { getToolIdentityKey } from '@fastgpt/global/core/app/tool/utils';
const FIRST_COLUMN_WIDTH = '200px';
const CHILD_COLUMN_WIDTH = '280px';
export const PAGE_SIZE = 20;

export const getSkillItemKey = (item: Pick<SkillItemType, 'id' | 'source'>) =>
  getToolIdentityKey(item.id, item.source);

const mergeSkillItems = (current: SkillItemType[], incoming: SkillItemType[]) => {
  const keys = new Set(current.map(getSkillItemKey));
  return current.concat(
    incoming.filter((item) => {
      const key = getSkillItemKey(item);
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    })
  );
};

export type PickerColumn = SkillOptionItemType & { columnKey?: number };
export type ColumnNavigation = {
  hasMore: boolean;
  load: () => Promise<{ option: PickerColumn; hasMore: boolean } | undefined>;
};

/** 每列独立分页。键盘到达末行时等待滚动已发出的同一页，保留本地切片与去重。 */
export default function SkillColumn({
  option,
  index,
  navigation,
  onChange,
  loading,
  children
}: {
  option: PickerColumn;
  index: number;
  navigation: React.MutableRefObject<Map<number, ColumnNavigation>>;
  onChange: (option: PickerColumn) => void;
  loading: boolean;
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { scrollProps, loadMore, hasMore, isLoading, error } = useScrollPagination<
    unknown,
    SkillItemType
  >(
    (position, controller) => {
      if (!option.loadPage) throw new Error('Missing skill page loader');
      return option.loadPage(position, controller);
    },
    {
      manual: true,
      pageSize: PAGE_SIZE,
      initialPage: { list: option.list, total: option.total ?? option.list.length },
      showErrorToast: false,
      showNoMoreTip: false
    }
  );
  const pending = useRef<ReturnType<ColumnNavigation['load']>>();
  const load = useMemoizedFn(() => {
    if (pending.current) return pending.current;
    const request = loadMore()
      .then((page) => {
        if (!page || !('total' in page)) return;
        const updated = {
          ...option,
          total: page.total,
          list: mergeSkillItems(option.list, page.list)
        };
        onChange(updated);
        return { option: updated, hasMore: page.hasMore };
      })
      .finally(() => {
        pending.current = undefined;
      });
    pending.current = request;
    return request;
  });
  React.useLayoutEffect(() => {
    const columns = navigation.current;
    columns.set(index, { load, hasMore });
    return () => {
      columns.delete(index);
    };
  }, [index, navigation, load, hasMore]);
  return (
    <MyBox
      isLoading={loading || (isLoading && !option.list.length)}
      borderRadius="6px"
      w={index === 0 ? FIRST_COLUMN_WIDTH : CHILD_COLUMN_WIDTH}
      h="100%"
      boxShadow="0 4px 10px 0 rgba(19, 51, 107, 0.10), 0 0 1px 0 rgba(19, 51, 107, 0.10)"
      bg="white"
      flexShrink={0}
      overflow="hidden"
    >
      <ScrollList
        {...scrollProps}
        disabled={!option.loadPage}
        loadMore={option.loadPage ? load : undefined}
        retry={load}
        p={1.5}
        display="block"
        overflowX="hidden"
        sx={{
          scrollbarColor: 'var(--chakra-colors-myGray-300) transparent',
          scrollbarWidth: 'thin',
          '&::-webkit-scrollbar': { width: '6px' },
          '&::-webkit-scrollbar-thumb': {
            background: 'var(--chakra-colors-myGray-300)',
            borderRadius: '3px'
          }
        }}
      >
        {option.description && (
          <Box color="myGray.500" fontSize="xs" lineHeight="20px" h="20px">
            {option.description}
          </Box>
        )}
        {children}
        {!option.list.length && !isLoading && !error && (
          <Box color="myGray.400" fontSize="xs" lineHeight="20px" h="20px">
            {t('app:empty_folder')}
          </Box>
        )}
      </ScrollList>
    </MyBox>
  );
}

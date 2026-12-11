import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import {
  MultiSelectFilter,
  mergeRememberedFilterOptions,
  useCommonFilterLabels,
  type MultiSelectFilterValue
} from '@fastgpt/web/components/common/TagFilter';
import { syncSelectedFilterValuesForRequest } from '@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getTeamMembers, type TeamMemberReadItemType } from '@/web/support/user/team/api';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';
import { useUserStore } from '@/web/support/user/useUserStore';

type Props = {
  title: string;
  value: MultiSelectFilterValue<string>;
  onChange: (next: MultiSelectFilterValue<string>) => void;
  /** 只选当前用户时触发器显示的文案，例如「我创建的」。 */
  selectedSelf?: string;
  /** 是否让后端将当前登录成员放在分页结果首位。 */
  currentFirst?: boolean;
  /** 默认只查询活跃成员；审计历史筛选设为 false，保留停用和离职人员。 */
  activeOnly?: boolean;
  maxW?: string | number;
  /** 下拉浮层最大宽度，默认 260px。 */
  menuMaxW?: string | number;
};

/**
 * 团队成员多选筛选，默认只查询活跃成员。点「全部」清空勾选；取消所有勾选回到「全部」。
 * 工作台创建者、使用记录、操作日志共用。
 *
 * 已选成员用 tmbIds 单独回填/校验，不依赖候选列表滚完。候选列表仍分页搜索。
 */
const TeamMemberFilter = ({
  title,
  value,
  onChange,
  selectedSelf,
  currentFirst = false,
  activeOnly = true,
  maxW,
  menuMaxW
}: Props) => {
  const { t } = useTranslation();
  const labels = useCommonFilterLabels();
  const { userInfo } = useUserStore();
  const currentTmbId = userInfo?.team.tmbId;
  const [hasOpened, setHasOpened] = useState(false);
  const [searchKey, setSearchKey] = useState('');
  const selectedIds = useMemo(() => (value.mode === 'selected' ? value.values : []), [value]);
  const selectedIdsKey = selectedIds.join(',');
  const userSelectedIdsKeyRef = useRef<string>();

  const handleChange = useCallback(
    (next: MultiSelectFilterValue<string>) => {
      userSelectedIdsKeyRef.current =
        next.mode === 'selected' && next.values.length > 0 ? next.values.join(',') : undefined;
      onChange(next);
    },
    [onChange]
  );

  const {
    data: members = [],
    ScrollData,
    isInitialLoading,
    isEmpty,
    error,
    refreshList
  } = useScrollPagination<any, PaginationResponse<TeamMemberReadItemType>>(getTeamMembers, {
    pageSize: 20,
    disabled: !hasOpened,
    ready: hasOpened,
    params: {
      searchKey,
      ...(activeOnly ? { status: 'active' } : {}),
      ...(currentFirst ? { currentFirst: true } : {})
    },
    refreshDeps: [searchKey, activeOnly],
    throttleWait: 500,
    debounceWait: 200,
    showNoMoreTip: false,
    EmptyTip: (
      <Box px={1} py={'6px'} fontSize={'xs'} color={'myGray.500'}>
        {t('common:no_more_data')}
      </Box>
    )
  });

  const handleOpen = useCallback(() => {
    if (!hasOpened) {
      setHasOpened(true);
      return;
    }
    // 仅在首屏尚无已加载候选且上次加载失败时重展重试；续页失败保留已加载候选，不重置回第一页。
    if (error && !isInitialLoading && members.length === 0) {
      refreshList();
    }
  }, [error, hasOpened, isInitialLoading, members.length, refreshList]);

  // 首次展开到防抖请求真正发出之间保持加载态，避免下拉面板短暂闪烁空白。
  const isListLoading =
    isInitialLoading || (hasOpened && members.length === 0 && !isEmpty && !error);

  const { data: selectedMembers, loading: isHydratingSelected } = useRequest(
    async () => {
      if (selectedIds.length === 0) {
        return { list: [] as TeamMemberItemType[], total: 0, requestKey: selectedIdsKey };
      }
      const result = await getTeamMembers({
        tmbIds: selectedIds,
        ...(activeOnly ? { status: 'active' } : {}),
        offset: 0,
        pageSize: selectedIds.length
      });
      return { ...result, requestKey: selectedIdsKey };
    },
    {
      manual: false,
      refreshDeps: [selectedIdsKey, activeOnly]
    }
  );

  useEffect(() => {
    if (value.mode !== 'selected' || selectedIds.length === 0) return;
    if (isHydratingSelected || !selectedMembers) return;
    const next = syncSelectedFilterValuesForRequest({
      value,
      validValues: selectedMembers.list.map((item) => String(item.tmbId)),
      selectedIdsKey,
      requestKey: selectedMembers.requestKey,
      userSelectedIdsKey: userSelectedIdsKeyRef.current
    });
    if (next) onChange(next);
  }, [isHydratingSelected, onChange, selectedIds.length, selectedIdsKey, selectedMembers, value]);

  const listOptions = useMemo(
    () =>
      members.map((member) => ({
        value: String(member.tmbId),
        label: member.memberName,
        avatar: member.avatar,
        extra: String(member.tmbId) === currentTmbId ? t('common:filter_me') : undefined
      })),
    [currentTmbId, members, t]
  );
  const selectedOptions = useMemo(
    () =>
      (selectedMembers?.list || []).map((member) => ({
        value: String(member.tmbId),
        label: member.memberName,
        avatar: member.avatar,
        extra: String(member.tmbId) === currentTmbId ? t('common:filter_me') : undefined
      })),
    [currentTmbId, selectedMembers?.list, t]
  );
  const options = useMemo(
    () =>
      mergeRememberedFilterOptions({
        options: listOptions,
        selectedValues: selectedIds,
        remembered: selectedOptions
      }),
    [listOptions, selectedIds, selectedOptions]
  );

  return (
    <MultiSelectFilter
      title={title}
      value={value}
      onChange={handleChange}
      options={options}
      labels={{
        ...labels,
        selectedSelf
      }}
      currentValue={currentTmbId}
      showSearch
      searchValue={searchKey}
      onSearchChange={setSearchKey}
      filterLocal={false}
      onOpen={handleOpen}
      ListContainer={ScrollData}
      isLoading={isListLoading}
      listSize={'lg'}
      maxW={maxW}
      menuMaxW={menuMaxW}
    />
  );
};

export default React.memo(TeamMemberFilter);

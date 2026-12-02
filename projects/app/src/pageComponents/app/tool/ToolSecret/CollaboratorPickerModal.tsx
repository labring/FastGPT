import Path from '@/components/common/folder/Path';
import { getTeamMembers } from '@/web/support/user/team/api';
import { getGroupList } from '@/web/support/user/team/group/api';
import useOrg from '@/web/support/user/team/org/hooks/useOrg';
import { useUserStore } from '@/web/support/user/useUserStore';
import { Box, Button, Checkbox, Flex, Grid, HStack } from '@chakra-ui/react';
import {
  DEFAULT_ORG_AVATAR,
  DEFAULT_TEAM_AVATAR,
  DEFAULT_USER_AVATAR
} from '@fastgpt/global/common/system/constants';
import type { PluginToolSecretCollaboratorItemType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import MyAvatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React, { useMemo, useState } from 'react';

const HoverBoxStyle = {
  bgColor: 'myGray.50',
  cursor: 'pointer'
};

const getTargetKey = (
  item: Pick<PluginToolSecretCollaboratorItemType, 'tmbId' | 'groupId' | 'orgId'>
) =>
  item.tmbId
    ? `tmb:${item.tmbId}`
    : item.groupId
      ? `group:${item.groupId}`
      : item.orgId
        ? `org:${item.orgId}`
        : '';

/**
 * 工具密钥细粒度分享范围选择弹窗（支持成员 / 组织部门 / 群组，仅授予使用权）。
 * 纯受控本地选择：点击确认后回传所选协作者列表，由外层密钥表单统一保存。
 */
const CollaboratorPickerModal = ({
  value,
  onClose,
  onConfirm
}: {
  value: PluginToolSecretCollaboratorItemType[];
  onClose: () => void;
  onConfirm: (next: PluginToolSecretCollaboratorItemType[]) => void;
}) => {
  const { t } = useSafeTranslation();
  const { userInfo } = useUserStore();
  const currentTmbId = userInfo?.team?.tmbId;

  const [filterClass, setFilterClass] = useState<'member' | 'org' | 'group'>();
  const [selectedList, setSelectedList] = useState<PluginToolSecretCollaboratorItemType[]>(value);

  const selectedKeySet = useMemo(
    () => new Set(selectedList.map((item) => getTargetKey(item)).filter(Boolean)),
    [selectedList]
  );

  const {
    paths,
    onClickOrg,
    members: orgMembers,
    MemberScrollData: OrgMemberScrollData,
    onPathClick,
    orgs,
    searchKey,
    setSearchKey,
    debouncedSearchKey
  } = useOrg({ withPermission: false });

  const { data: members, ScrollData: TeamMemberScrollData } = useScrollPagination(getTeamMembers, {
    pageSize: 20,
    params: {
      withPermission: false,
      withOrgs: false,
      status: 'active',
      searchKey: debouncedSearchKey
    },
    refreshDeps: [debouncedSearchKey]
  });

  const { data: groups = [] } = useRequest(
    async () => {
      if (!userInfo?.team?.teamId) return [];
      return getGroupList<false>({
        withMembers: false,
        searchKey: debouncedSearchKey
      });
    },
    {
      manual: false,
      refreshDeps: [userInfo?.team?.teamId, debouncedSearchKey]
    }
  );

  const toggleItem = (item: PluginToolSecretCollaboratorItemType) => {
    const key = getTargetKey(item);
    if (!key) return;
    setSelectedList((prev) =>
      prev.some((existing) => getTargetKey(existing) === key)
        ? prev.filter((existing) => getTargetKey(existing) !== key)
        : [...prev, item]
    );
  };

  const entryList = useMemo(
    () => [
      { label: t('user:team.group.members'), icon: DEFAULT_USER_AVATAR, value: 'member' as const },
      { label: t('user:team.org.org'), icon: DEFAULT_ORG_AVATAR, value: 'org' as const },
      { label: t('user:team.group.group'), icon: DEFAULT_TEAM_AVATAR, value: 'group' as const }
    ],
    [t]
  );

  const filteredMembers = useMemo(
    () => members.filter((member) => member.tmbId !== currentTmbId),
    [members, currentTmbId]
  );

  const filteredOrgMembers = useMemo(
    () => orgMembers.filter((member) => member.tmbId !== currentTmbId),
    [orgMembers, currentTmbId]
  );

  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={t('app:tool_secret_team_share')}
      size={'lg'}
      isCentered
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button
            variant={'primary'}
            onClick={() => {
              onConfirm(selectedList);
              onClose();
            }}
          >
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <Grid
        border={'1px solid'}
        borderColor={'myGray.200'}
        borderRadius={'md'}
        gridTemplateColumns={['1fr', '1fr 1fr']}
        h={'420px'}
        overflow={'hidden'}
      >
        {/* Left: Browse & pick */}
        <Flex
          flexDirection={'column'}
          p={3}
          borderRight={['none', '1px solid']}
          borderColor={'myGray.200'}
          minH={0}
          overflow={'hidden'}
        >
          <SearchInput
            placeholder={t('user:search_group_org_user')}
            value={searchKey}
            onChange={(e) => setSearchKey(e.target.value)}
          />

          {filterClass && !debouncedSearchKey && (
            <Flex alignItems={'center'} mt={2} mb={1} fontSize={'xs'} color={'myGray.600'}>
              <Box
                cursor={'pointer'}
                _hover={{ color: 'primary.600' }}
                onClick={() => {
                  setFilterClass(undefined);
                  onPathClick('');
                }}
              >
                {t('common:All')}
              </Box>
              <MyIcon name={'core/chat/chevronRight'} w={'14px'} mx={1} />
              <Box color={'myGray.900'} fontWeight={'500'}>
                {entryList.find((item) => item.value === filterClass)?.label}
              </Box>
            </Flex>
          )}

          {filterClass === 'org' && paths.length > 0 && !debouncedSearchKey && (
            <Box mt={1}>
              <Path paths={paths} onClick={onPathClick} />
            </Box>
          )}

          <Box flex={1} minH={0} overflowY={'auto'} mt={2}>
            {!filterClass && !debouncedSearchKey ? (
              <Flex flexDirection={'column'} gap={1}>
                {entryList.map((entry) => (
                  <Flex
                    key={entry.value}
                    alignItems={'center'}
                    px={2}
                    py={2}
                    borderRadius={'sm'}
                    _hover={HoverBoxStyle}
                    onClick={() => setFilterClass(entry.value)}
                  >
                    <MyAvatar src={entry.icon} w={'20px'} h={'20px'} borderRadius={'50%'} mr={2} />
                    <Box flex={1} fontSize={'sm'} color={'myGray.900'}>
                      {entry.label}
                    </Box>
                    <MyIcon name={'core/chat/chevronRight'} w={'16px'} color={'myGray.500'} />
                  </Flex>
                ))}
              </Flex>
            ) : filterClass === 'member' || debouncedSearchKey ? (
              <TeamMemberScrollData>
                {filteredMembers.map((member) => {
                  const target: PluginToolSecretCollaboratorItemType = {
                    tmbId: member.tmbId,
                    name: member.memberName,
                    avatar: member.avatar || DEFAULT_USER_AVATAR
                  };
                  const checked = selectedKeySet.has(getTargetKey(target));
                  return (
                    <Flex
                      key={member.tmbId}
                      alignItems={'center'}
                      px={2}
                      py={1.5}
                      borderRadius={'sm'}
                      _hover={HoverBoxStyle}
                      onClick={() => toggleItem(target)}
                    >
                      <Checkbox isChecked={checked} pointerEvents={'none'} mr={2} />
                      <MyAvatar
                        src={member.avatar || DEFAULT_USER_AVATAR}
                        w={'20px'}
                        h={'20px'}
                        borderRadius={'50%'}
                        mr={2}
                      />
                      <Box fontSize={'sm'} color={'myGray.900'} noOfLines={1}>
                        {member.memberName}
                      </Box>
                    </Flex>
                  );
                })}
                {debouncedSearchKey &&
                  groups.map((group) => {
                    const groupName =
                      group.name === DefaultGroupName
                        ? userInfo?.team?.teamName || group.name
                        : group.name;
                    const target: PluginToolSecretCollaboratorItemType = {
                      groupId: group._id,
                      name: groupName,
                      avatar: group.avatar || DEFAULT_TEAM_AVATAR
                    };
                    const checked = selectedKeySet.has(getTargetKey(target));
                    return (
                      <Flex
                        key={group._id}
                        alignItems={'center'}
                        px={2}
                        py={1.5}
                        borderRadius={'sm'}
                        _hover={HoverBoxStyle}
                        onClick={() => toggleItem(target)}
                      >
                        <Checkbox isChecked={checked} pointerEvents={'none'} mr={2} />
                        <MyAvatar
                          src={group.avatar || DEFAULT_TEAM_AVATAR}
                          w={'20px'}
                          h={'20px'}
                          borderRadius={'50%'}
                          mr={2}
                        />
                        <Box fontSize={'sm'} color={'myGray.900'} noOfLines={1}>
                          {groupName}
                        </Box>
                      </Flex>
                    );
                  })}
              </TeamMemberScrollData>
            ) : filterClass === 'group' ? (
              <Flex flexDirection={'column'} gap={1}>
                {groups.map((group) => {
                  const groupName =
                    group.name === DefaultGroupName
                      ? userInfo?.team?.teamName || group.name
                      : group.name;
                  const target: PluginToolSecretCollaboratorItemType = {
                    groupId: group._id,
                    name: groupName,
                    avatar: group.avatar || DEFAULT_TEAM_AVATAR
                  };
                  const checked = selectedKeySet.has(getTargetKey(target));
                  return (
                    <Flex
                      key={group._id}
                      alignItems={'center'}
                      px={2}
                      py={1.5}
                      borderRadius={'sm'}
                      _hover={HoverBoxStyle}
                      onClick={() => toggleItem(target)}
                    >
                      <Checkbox isChecked={checked} pointerEvents={'none'} mr={2} />
                      <MyAvatar
                        src={group.avatar || DEFAULT_TEAM_AVATAR}
                        w={'20px'}
                        h={'20px'}
                        borderRadius={'50%'}
                        mr={2}
                      />
                      <Box fontSize={'sm'} color={'myGray.900'} noOfLines={1}>
                        {groupName}
                      </Box>
                    </Flex>
                  );
                })}
              </Flex>
            ) : (
              <Flex flexDirection={'column'} gap={1}>
                {orgs.map((org) => {
                  const target: PluginToolSecretCollaboratorItemType = {
                    orgId: org._id,
                    name: org.name,
                    avatar: org.avatar || DEFAULT_ORG_AVATAR
                  };
                  const checked = selectedKeySet.has(getTargetKey(target));
                  return (
                    <Flex
                      key={org._id}
                      alignItems={'center'}
                      px={2}
                      py={1.5}
                      borderRadius={'sm'}
                      _hover={HoverBoxStyle}
                    >
                      <Checkbox isChecked={checked} mr={2} onChange={() => toggleItem(target)} />
                      <Flex flex={1} alignItems={'center'} minW={0} onClick={() => onClickOrg(org)}>
                        <MyAvatar
                          src={org.avatar || DEFAULT_ORG_AVATAR}
                          w={'20px'}
                          h={'20px'}
                          borderRadius={'50%'}
                          mr={2}
                        />
                        <Box flex={1} fontSize={'sm'} color={'myGray.900'} noOfLines={1}>
                          {org.name}
                        </Box>
                        <MyIcon name={'core/chat/chevronRight'} w={'16px'} color={'myGray.500'} />
                      </Flex>
                    </Flex>
                  );
                })}
                <OrgMemberScrollData>
                  {filteredOrgMembers.map((member) => {
                    const target: PluginToolSecretCollaboratorItemType = {
                      tmbId: member.tmbId,
                      name: member.memberName,
                      avatar: member.avatar || DEFAULT_USER_AVATAR
                    };
                    const checked = selectedKeySet.has(getTargetKey(target));
                    return (
                      <Flex
                        key={member.tmbId}
                        alignItems={'center'}
                        px={2}
                        py={1.5}
                        borderRadius={'sm'}
                        _hover={HoverBoxStyle}
                        onClick={() => toggleItem(target)}
                      >
                        <Checkbox isChecked={checked} pointerEvents={'none'} mr={2} />
                        <MyAvatar
                          src={member.avatar || DEFAULT_USER_AVATAR}
                          w={'20px'}
                          h={'20px'}
                          borderRadius={'50%'}
                          mr={2}
                        />
                        <Box fontSize={'sm'} color={'myGray.900'} noOfLines={1}>
                          {member.memberName}
                        </Box>
                      </Flex>
                    );
                  })}
                </OrgMemberScrollData>
              </Flex>
            )}
          </Box>
        </Flex>

        {/* Right: Selected list */}
        <Flex flexDirection={'column'} p={3} minH={0} overflow={'hidden'}>
          <Box fontSize={'xs'} color={'myGray.500'} mb={2}>
            {t('common:chosen')}: {selectedList.length}
          </Box>
          <Box flex={1} minH={0} overflowY={'auto'}>
            <Flex flexDirection={'column'} gap={1.5}>
              {selectedList.map((item) => {
                const key = getTargetKey(item);
                return (
                  <Flex
                    key={key}
                    alignItems={'center'}
                    justifyContent={'space-between'}
                    px={2}
                    py={1.5}
                    borderRadius={'sm'}
                    bg={'myGray.50'}
                  >
                    <HStack spacing={2} minW={0}>
                      <MyAvatar
                        src={
                          item.avatar ||
                          (item.orgId
                            ? DEFAULT_ORG_AVATAR
                            : item.groupId
                              ? DEFAULT_TEAM_AVATAR
                              : DEFAULT_USER_AVATAR)
                        }
                        w={'20px'}
                        h={'20px'}
                        borderRadius={'50%'}
                      />
                      <Box fontSize={'sm'} color={'myGray.900'} noOfLines={1}>
                        {item.name}
                      </Box>
                    </HStack>
                    <MyIcon
                      name={'common/closeLight'}
                      w={'14px'}
                      color={'myGray.500'}
                      cursor={'pointer'}
                      _hover={{ color: 'red.600' }}
                      onClick={() => toggleItem(item)}
                    />
                  </Flex>
                );
              })}
            </Flex>
          </Box>
        </Flex>
      </Grid>
    </MyModal>
  );
};

export default CollaboratorPickerModal;

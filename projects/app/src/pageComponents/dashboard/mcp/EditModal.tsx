import ScrollList from '@fastgpt/web/components/common/ScrollList';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import React, { useState } from 'react';
import {
  Box,
  Button,
  Checkbox,
  Flex,
  Grid,
  HStack,
  Input,
  ModalBody,
  ModalFooter,
  Switch,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
  useDisclosure
} from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { type McpAppType } from '@fastgpt/global/support/mcp/type';
import { useTranslation } from 'next-i18next';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import Path from '@/components/common/folder/Path';
import Avatar from '@fastgpt/web/components/common/Avatar';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getAppBasicInfoByIds, getMyAppsV2 } from '@/web/core/app/api';
import { type ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { getAppFolderPath } from '@/web/core/app/api/app';
import { isAppFolderType, isKnownAppType } from '@fastgpt/global/core/app/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { postCreateMcpServer, putUpdateMcpServer } from '../../../web/support/mcp/api';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { VirtualListContent, useStaticVirtualList } from '@fastgpt/web/hooks/useVirtualList';

export type EditMcForm = {
  id?: string;
  name: string;
  authProxy: boolean;
  apps: McpAppType[];
};

export const defaultForm: EditMcForm = {
  name: '',
  authProxy: false,
  apps: []
};

const SelectAppModal = ({
  selectedApps,
  onClose,
  onConfirm
}: {
  selectedApps: McpAppType[];
  onClose: () => void;
  onConfirm: (e: McpAppType[]) => void;
}) => {
  const { t } = useTranslation();

  const [selectedList, setSelectedList] = useState<
    {
      appId: string;
      toolName: string;
      appName: string;
      avatar?: string;
      description: string;
    }[]
  >([]);

  // Load selected app
  useRequest(() => getAppBasicInfoByIds(selectedApps.map((item) => item.appId)), {
    manual: false,
    onSuccess: (data) => {
      setSelectedList(
        data.map((item) => ({
          appId: item.id,
          toolName: item.name,
          appName: item.name,
          avatar: item.avatar,
          description: selectedApps.find((app) => app.appId === item.id)?.description || ''
        }))
      );
    }
  });

  // Load all apps
  const [searchKey, setSearchKey] = useState('');
  const [parentId, setParentId] = useState<ParentIdType>('');

  const {
    data: totalData,
    scrollProps,
    isLoading: loadingApps
  } = useScrollPagination(getMyAppsV2, {
    params: { searchKey, parentId },
    EmptyTip: <EmptyTip text={t('common:folder.empty')} />
  });
  const {
    virtualDataList: scrollDataList,
    containerRef: scrollContainerRef,
    topPlaceholderHeight,
    bottomPlaceholderHeight
  } = useStaticVirtualList({ data: totalData, itemHeight: 40 });
  const { data: paths = [] } = useRequest(
    () => getAppFolderPath({ sourceId: parentId, type: 'current' }),
    {
      manual: false,
      refreshDeps: [parentId]
    }
  );

  const isLoading = loadingApps && totalData.length === 0;

  return (
    <MyModal
      isOpen
      onClose={onClose}
      iconSrc={'modal/AddClb'}
      title={t('dashboard_mcp:select_app')}
      minW="800px"
      maxW={'60vw'}
      h={'100%'}
      maxH={'90vh'}
      overflow={'hidden'}
      isCentered
      isLoading={isLoading}
    >
      <ModalBody flex={'1'} minH={0} minW={0} overflow={'hidden'} display={'flex'}>
        <Grid
          border="1px solid"
          borderColor="myGray.200"
          borderRadius="0.5rem"
          // minmax(0, 1fr) 让列宽可以小于文本内容，避免长应用名把弹窗撑出页面
          gridTemplateColumns="minmax(0, 1fr) minmax(0, 1fr)"
          h={'100%'}
          w={'100%'}
          minW={0}
          overflow={'hidden'}
        >
          <Flex
            h={'100%'}
            minW={0}
            overflow={'hidden'}
            flexDirection="column"
            borderRight="1px solid"
            borderColor="myGray.200"
            p="4"
          >
            <SearchInput
              placeholder={t('dashboard_mcp:search_app')}
              bgColor="myGray.50"
              onChange={(e) => setSearchKey(e.target.value)}
            />

            {paths.length > 0 && !searchKey && (
              <Box mt={3} minW={0} overflowX={'auto'}>
                <Path paths={paths} hoverStyle={{ bg: 'myGray.200' }} onClick={setParentId} />
              </Box>
            )}

            <ScrollList
              {...scrollProps}
              scrollContainerRef={scrollContainerRef}
              mt="3"
              flex={'1 0 0'}
              minH={0}
              minW={0}
              w={'100%'}
            >
              <VirtualListContent
                topPlaceholderHeight={topPlaceholderHeight}
                bottomPlaceholderHeight={bottomPlaceholderHeight}
              >
                {scrollDataList.map(({ data: item }) => {
                  const selected = selectedList.some((app) => app.appId === item._id);
                  const isKnownType = isKnownAppType(item.type);
                  const isFolder = isAppFolderType(item.type);

                  const handleItemClick = () => {
                    if (!isKnownType) return;
                    if (isFolder) {
                      setParentId(item._id);
                    } else if (selected) {
                      setSelectedList((state) => state.filter((app) => app.appId !== item._id));
                    } else {
                      setSelectedList((state) => [
                        ...state,
                        {
                          appId: item._id,
                          toolName: item.name,
                          appName: item.name,
                          avatar: item.avatar,
                          description: item.intro
                        }
                      ]);
                    }
                  };

                  return (
                    <HStack
                      key={item._id}
                      py={2}
                      px={3}
                      borderRadius={'md'}
                      cursor={isKnownType ? 'pointer' : 'not-allowed'}
                      opacity={isKnownType ? 1 : 0.5}
                      minW={0}
                      overflow={'hidden'}
                      _hover={
                        isKnownType
                          ? {
                              bg: 'myGray.100'
                            }
                          : undefined
                      }
                      onClick={handleItemClick}
                    >
                      <Flex
                        alignItems={'center'}
                        flexShrink={0}
                        w={'1.25rem'}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isKnownType && !isFolder && (
                          <Checkbox isChecked={selected} onChange={handleItemClick} />
                        )}
                      </Flex>
                      <Avatar src={item.avatar} w="1.5rem" borderRadius={'sm'} flexShrink={0} />
                      <Box flex={'1 1 0'} minW={0}>
                        <MyTooltip
                          label={item.name}
                          showOnlyWhenOverflow
                          shouldWrapChildren={false}
                        >
                          <Box className="textEllipsis">{item.name}</Box>
                        </MyTooltip>
                      </Box>
                    </HStack>
                  );
                })}
              </VirtualListContent>
            </ScrollList>
          </Flex>

          <Flex h={'100%'} minW={0} overflow={'hidden'} p="4" flexDirection="column">
            <Box>
              {`${t('dashboard_mcp:has_chosen')}: `}
              {selectedList.length}
            </Box>
            <Flex
              flexDirection="column"
              mt="2"
              gap={1}
              overflow={'auto'}
              flex={'1 0 0'}
              minW={0}
              h={0}
            >
              {selectedList.map((item) => {
                return (
                  <HStack
                    key={item.appId}
                    py={2}
                    px={3}
                    borderRadius={'md'}
                    cursor={'pointer'}
                    minW={0}
                    overflow={'hidden'}
                    _hover={{
                      bg: 'myGray.100'
                    }}
                  >
                    <Avatar src={item.avatar} w="1.5rem" borderRadius={'sm'} flexShrink={0} />
                    <Box ml="2" flex={'1 1 0'} minW={0}>
                      <MyTooltip
                        label={item.toolName}
                        showOnlyWhenOverflow
                        shouldWrapChildren={false}
                      >
                        <Box className="textEllipsis">{item.toolName}</Box>
                      </MyTooltip>
                    </Box>
                    <MyIcon
                      name="common/closeLight"
                      w="1rem"
                      flexShrink={0}
                      cursor={'pointer'}
                      _hover={{
                        color: 'red.600'
                      }}
                      onClick={() => {
                        setSelectedList((state) => state.filter((app) => app.appId !== item.appId));
                      }}
                    />
                  </HStack>
                );
              })}
            </Flex>
          </Flex>
        </Grid>
      </ModalBody>
      <ModalFooter>
        <Button ml="4" h={'32px'} onClick={() => onConfirm(selectedList)}>
          {t('common:Confirm')}
        </Button>
      </ModalFooter>
    </MyModal>
  );
};

const EditMcpModal = ({
  editMcp,
  onClose,
  onSuccess
}: {
  editMcp: EditMcForm;
  onClose: () => void;
  onSuccess: () => void;
}) => {
  const { t } = useTranslation();
  const { userInfo } = useUserStore();
  const isEdit = !!editMcp.id;
  const {
    isOpen: isOpenSelectApp,
    onOpen: onOpenSelectApp,
    onClose: onCloseSelectApp
  } = useDisclosure();

  const { register, handleSubmit, control } = useForm({
    defaultValues: editMcp
  });

  const {
    fields: apps,
    replace: replaceSelectedApps,
    remove
  } = useFieldArray({
    control,
    name: 'apps'
  });

  const { runAsync: createMcp, loading: loadingCreate } = useRequest(
    (data: EditMcForm) =>
      postCreateMcpServer({
        name: data.name,
        authProxy: data.authProxy,
        apps: data.apps.map((item) => ({
          appId: item.appId,
          toolName: item.toolName,
          appName: item.appName,
          description: item.description
        }))
      }),
    {
      manual: true,
      successToast: t('common:create_success'),
      onSuccess
    }
  );
  const { runAsync: updateMcp, loading: loadingUpdate } = useRequest(
    (data: EditMcForm) =>
      putUpdateMcpServer({
        id: data.id!,
        name: data.name,
        authProxy: data.authProxy,
        apps: data.apps.map((item) => ({
          appId: item.appId,
          toolName: item.toolName,
          appName: item.appName,
          description: item.description
        }))
      }),
    {
      manual: true,
      successToast: t('common:update_success'),
      onSuccess
    }
  );
  const isConfirming = loadingCreate || loadingUpdate;

  return (
    <>
      <MyModal
        iconSrc="key"
        title={isEdit ? t('dashboard_mcp:edit_mcp') : t('dashboard_mcp:create_mcp')}
        w={'100%'}
        maxW={['90vw', '800px']}
        isOpen
        onClose={onClose}
      >
        <ModalBody>
          <Box>
            <FormLabel required mb={0.5}>
              {t('common:input_name')}
            </FormLabel>
            <Input {...register('name', { required: true })} maxLength={100} bg={'myGray.50'} />
          </Box>
          <Flex mt={4} alignItems={'center'} gap={3}>
            <FormLabel display={'flex'} mb={0} alignItems={'center'}>
              {t('dashboard_mcp:auth_proxy')}
              <QuestionTip ml={1} label={t('dashboard_mcp:auth_proxy_tip')} />
            </FormLabel>
            <Controller
              control={control}
              name="authProxy"
              render={({ field }) => (
                <Switch
                  isChecked={field.value}
                  isDisabled={!userInfo?.permission.isOwner && !field.value}
                  onChange={(event) => field.onChange(event.target.checked)}
                />
              )}
            />
          </Flex>
          <Box mt={6}>
            <Flex justifyContent={'space-between'} alignItems={'center'}>
              <FormLabel>{t('dashboard_mcp:apps')}</FormLabel>
              <Button variant={'whiteBase'} size={'sm'} onClick={onOpenSelectApp}>
                {t('dashboard_mcp:manage_app')}
              </Button>
            </Flex>
            <FixedTableContainer mt={2} position={'relative'}>
              <Table>
                <Thead>
                  <Tr>
                    <Th>
                      {t('dashboard_mcp:tool_name')}
                      <QuestionTip label={t('dashboard_mcp:tool_name_tip')} />
                    </Th>
                    <Th>{t('dashboard_mcp:app_name')}</Th>
                    <Th>{t('dashboard_mcp:app_description')}</Th>
                    <Th></Th>
                  </Tr>
                </Thead>
                <Tbody fontSize={'sm'}>
                  {apps.map((app, index) => {
                    return (
                      <Tr key={app.id} fontWeight={500} fontSize={'mini'} color={'myGray.900'}>
                        <Td>
                          <Input
                            {...register(`apps.${index}.toolName`, { required: true })}
                            maxLength={100}
                            placeholder={t('dashboard_mcp:tool_name_placeholder')}
                            bg={'myGray.50'}
                            w={'100%'}
                          />
                        </Td>
                        <Td maxW={'200px'}>
                          <MyTooltip
                            label={app.appName}
                            showOnlyWhenOverflow
                            shouldWrapChildren={false}
                          >
                            <Box maxW={'200px'} className="textEllipsis">
                              {app.appName}
                            </Box>
                          </MyTooltip>
                        </Td>
                        <Td>
                          <Input
                            {...register(`apps.${index}.description`, { required: true })}
                            maxLength={2000}
                            bg={'myGray.50'}
                            w={'100%'}
                          />
                        </Td>
                        <Td>
                          <Flex justifyContent={'flex-end'}>
                            <MyIconButton
                              icon="delete"
                              hoverColor={'red.600'}
                              onClick={() => remove(index)}
                              color={'myGray.600'}
                            />
                          </Flex>
                        </Td>
                      </Tr>
                    );
                  })}
                </Tbody>
              </Table>
              {apps.length === 0 && <EmptyTip />}
            </FixedTableContainer>
          </Box>
        </ModalBody>
        <ModalFooter>
          <Button variant={'whiteBase'} mr={4} onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button
            isLoading={isConfirming}
            variant={'primary'}
            isDisabled={apps.length === 0}
            onClick={handleSubmit((data) => {
              if (isEdit) {
                return updateMcp(data);
              }
              return createMcp(data);
            })}
          >
            {t('common:Confirm')}
          </Button>
        </ModalFooter>
      </MyModal>

      {isOpenSelectApp && (
        <SelectAppModal
          selectedApps={apps}
          onClose={onCloseSelectApp}
          onConfirm={(e) => {
            replaceSelectedApps(
              e.map((item) => ({
                appId: item.appId,
                toolName: item.toolName,
                appName: item.appName,
                description: item.description
              }))
            );
            onCloseSelectApp();
          }}
        />
      )}
    </>
  );
};

export default EditMcpModal;

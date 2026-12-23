import React, { useState, useMemo } from 'react';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetTypeRead } from '@fastgpt/global/core/dataset/type';
import { Flex, Input, Button, ModalBody, ModalFooter, Box, Switch } from '@chakra-ui/react';
import type { UseFormReturn } from 'react-hook-form';
import { useTranslation } from 'next-i18next';
import { getApiDatasetPaths, getApiDatasetCatalog } from '@/web/core/dataset/api/apiDataset';
import type {
  GetResourceFolderListProps,
  ParentIdType
} from '@fastgpt/global/common/parentFolder/type';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import type {
  GetApiDatasetCatalogBody,
  GetApiDatasetCatalogResponse
} from '@fastgpt/global/openapi/core/dataset/apiDataset/api';
import {
  canConfirmCatalogSelection,
  mapApiCatalogItemsToFolderNodes,
  type ApiCatalogFolderItemType
} from './apiDatasetCatalogUtils';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useBoolean, useMemoizedFn, useMount } from 'ahooks';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import MyModal from '@fastgpt/web/components/common/MyModal';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { FolderIcon } from '@fastgpt/global/common/file/image/constants';

const ApiDatasetForm = ({
  type,
  datasetId,
  form,
  controlWidth
}: {
  type: DatasetTypeRead;
  datasetId?: string;
  controlWidth?: string | string[];
  form: UseFormReturn<any>;
}) => {
  const { t } = useTranslation();
  const { register, setValue, watch, formState } = form;
  // form 由外层以 any 传入，这里只取 baseUrl 的字段错误并声明最小结构
  const baseUrlError = (
    formState.errors?.apiDatasetServer as
      | { apiServer?: { baseUrl?: { message?: string } } }
      | undefined
  )?.apiServer?.baseUrl;
  const inputLayoutProps = controlWidth
    ? {
        w: controlWidth,
        flex: '0 0 auto' as const
      }
    : {};
  const rowLayoutProps = controlWidth
    ? {
        justifyContent: 'space-between' as const
      }
    : {};
  const rowTopMargin = controlWidth ? 4 : 6;

  const apiDatasetServer = watch('apiDatasetServer');
  const yuqueServer = apiDatasetServer?.yuqueServer;
  const feishuServer = apiDatasetServer?.feishuServer;
  const apiServer = apiDatasetServer?.apiServer;

  const [pathNames, setPathNames] = useState(t('dataset:rootdirectory'));
  const [
    isOpenBaseurlSeletModal,
    { setTrue: openBaseurlSeletModal, setFalse: closeBaseurlSelectModal }
  ] = useBoolean();

  const parentId = yuqueServer?.basePath || apiServer?.basePath;

  const canSelectBaseUrl = useMemo(() => {
    switch (type) {
      case DatasetTypeEnum.yuque:
        return yuqueServer?.userId && yuqueServer?.token;
      case DatasetTypeEnum.feishu:
        return feishuServer?.appId && feishuServer?.appSecret;
      case DatasetTypeEnum.apiDataset:
        return !!apiServer?.baseUrl;
      default:
        return false;
    }
  }, [
    type,
    yuqueServer?.userId,
    yuqueServer?.token,
    feishuServer?.appId,
    feishuServer?.appSecret,
    apiServer?.baseUrl
  ]);

  // Unified function to get the current path
  const { loading: isFetching } = useRequest(
    async () => {
      if (
        !datasetId &&
        ((yuqueServer && (!yuqueServer.userId || !yuqueServer?.token)) ||
          (apiServer && !apiServer?.baseUrl))
      ) {
        return setPathNames(t('dataset:input_required_field_to_select_baseurl'));
      }
      if (!parentId) {
        return setPathNames(t('dataset:rootdirectory'));
      }

      const path = await getApiDatasetPaths({
        datasetId,
        parentId,
        apiDatasetServer
      });
      setPathNames(path);
    },
    {
      manual: false,
      refreshDeps: [datasetId, parentId]
    }
  );

  // Unified handling of directory selection
  const onSelectBaseUrl = async (id: ParentIdType) => {
    const value = id === 'root' || id === null || id === undefined ? '' : id;
    switch (type) {
      case DatasetTypeEnum.yuque:
        setValue('apiDatasetServer.yuqueServer.basePath', value);
        break;
      case DatasetTypeEnum.feishu:
        setValue('apiDatasetServer.feishuServer.folderToken', value);
        break;
      case DatasetTypeEnum.apiDataset:
        setValue('apiDatasetServer.apiServer.basePath', value);
        break;
    }

    closeBaseurlSelectModal();
  };

  const renderBaseUrlSelector = () => {
    const selectorContent = (
      <>
        <MyBox py={1} fontSize={'sm'} flex={'1 0 0'} overflow="auto" isLoading={isFetching}>
          {pathNames}
        </MyBox>

        <Button
          ml={2}
          variant={'whiteBase'}
          onClick={openBaseurlSeletModal}
          isDisabled={!canSelectBaseUrl}
        >
          {t('dataset:selectDirectory')}
        </Button>
      </>
    );

    return (
      <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
        <FormLabel flex={['', '0 0 110px']} fontSize={'sm'}>
          Base URL
        </FormLabel>
        {controlWidth ? (
          <Flex alignItems={'center'} w={controlWidth}>
            {selectorContent}
          </Flex>
        ) : (
          selectorContent
        )}
      </Flex>
    );
  };

  // Render the directory selection modal
  const renderDirectoryModal = () =>
    isOpenBaseurlSeletModal ? (
      <BaseUrlSelector
        selectId={yuqueServer?.basePath || apiServer?.basePath || 'root'}
        server={async (e: GetResourceFolderListProps) => {
          const params: GetApiDatasetCatalogBody = {
            parentId: e.parentId,
            apiDatasetServer
          };

          return getApiDatasetCatalog(params);
        }}
        onConfirm={onSelectBaseUrl}
        onClose={closeBaseurlSelectModal}
      />
    ) : null;

  return (
    <>
      {type === DatasetTypeEnum.apiDataset && (
        <>
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              {t('dataset:api_url')}
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              isInvalid={!!baseUrlError}
              placeholder={t('dataset:api_url')}
              maxLength={200}
              {...register('apiDatasetServer.apiServer.baseUrl', {
                required: t('dataset:api_url_invalid'),
                // 保存时不做协议猜测：必须显式填写完整的 http(s) 地址
                validate: (value: string) => isValidHttpUrl(value) || t('dataset:api_url_invalid')
              })}
            />
          </Flex>
          {baseUrlError?.message && (
            <Box
              mt={1}
              color={'red.600'}
              fontSize={'sm'}
              pl={controlWidth ? 0 : '110px'}
              textAlign={controlWidth ? 'right' : 'left'}
            >
              {baseUrlError.message}
            </Box>
          )}
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel flex={['', '0 0 110px']} fontSize={'sm'}>
              Authorization
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={t('dataset:request_headers')}
              maxLength={2000}
              {...register('apiDatasetServer.apiServer.authorization')}
            />
          </Flex>
          {renderBaseUrlSelector()}
          {renderDirectoryModal()}
          {!datasetId && (
            <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
              <Flex alignItems={'center'} flex={['', '0 0 110px']}>
                <FormLabel fontSize={'sm'}>{t('dataset:permission_sync')}</FormLabel>
                <QuestionTip ml={1} label={t('dataset:permission_sync_tip')} />
              </Flex>
              {controlWidth ? (
                <Flex alignItems={'center'} w={controlWidth}>
                  <Switch
                    isChecked={Boolean(apiDatasetServer?.permissionSync)}
                    onChange={(e) => setValue('apiDatasetServer.permissionSync', e.target.checked)}
                  />
                </Flex>
              ) : (
                <Switch
                  isChecked={Boolean(apiDatasetServer?.permissionSync)}
                  onChange={(e) => setValue('apiDatasetServer.permissionSync', e.target.checked)}
                />
              )}
            </Flex>
          )}
        </>
      )}
      {type === DatasetTypeEnum.feishu && (
        <>
          <Flex mt={rowTopMargin} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              App ID
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'App ID'}
              maxLength={200}
              {...register('apiDatasetServer.feishuServer.appId', { required: true })}
            />
          </Flex>
          <Flex mt={rowTopMargin} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              App Secret
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'App Secret'}
              maxLength={200}
              {...register('apiDatasetServer.feishuServer.appSecret', { required: true })}
            />
          </Flex>
          <Flex mt={rowTopMargin} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              Folder Token
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'Folder Token'}
              maxLength={200}
              {...register('apiDatasetServer.feishuServer.folderToken', { required: true })}
            />
          </Flex>
          {/* {renderBaseUrlSelector()}
          {renderDirectoryModal()} */}
        </>
      )}
      {type === DatasetTypeEnum.yuque && (
        <>
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              User ID
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'User ID'}
              maxLength={200}
              {...register('apiDatasetServer.yuqueServer.userId', { required: true })}
            />
          </Flex>
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              Token
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'Token'}
              maxLength={200}
              {...register('apiDatasetServer.yuqueServer.token', { required: true })}
            />
          </Flex>
          {renderBaseUrlSelector()}
          {renderDirectoryModal()}
        </>
      )}
      {type === DatasetTypeEnum.dingtalk && (
        <>
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              App Key
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'App Key'}
              maxLength={200}
              {...register('apiDatasetServer.dingtalkServer.appKey', { required: true })}
            />
          </Flex>
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              App Secret
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'App Secret'}
              maxLength={200}
              {...register('apiDatasetServer.dingtalkServer.appSecret', { required: true })}
            />
          </Flex>
          <Flex mt={rowTopMargin} alignItems={'center'} {...rowLayoutProps}>
            <FormLabel required flex={['', '0 0 110px']} fontSize={'sm'}>
              User ID
            </FormLabel>
            <Input
              {...inputLayoutProps}
              bg={'myWhite.600'}
              placeholder={'User ID'}
              maxLength={200}
              {...register('apiDatasetServer.dingtalkServer.userId', { required: true })}
            />
          </Flex>
        </>
      )}
    </>
  );
};

export default ApiDatasetForm;

const rootId = 'root';
type Props = {
  selectId: string;
  server: (e: GetResourceFolderListProps) => Promise<GetApiDatasetCatalogResponse>;
  onConfirm: (id: ParentIdType) => Promise<any>;
  onClose: () => void;
};
const BaseUrlSelector = ({ selectId, server, onConfirm, onClose }: Props) => {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = React.useState<string>(selectId);
  const [requestingIdList, setRequestingIdList] = useState<ParentIdType[]>([]);
  const [folderList, setFolderList] = useState<ApiCatalogFolderItemType[]>([]);

  const { runAsync: requestServer } = useRequest(async (e: GetResourceFolderListProps) => {
    if (requestingIdList.includes(e.parentId)) return Promise.reject(null);

    setRequestingIdList((state) => [...state, e.parentId]);
    return server(e).finally(() =>
      setRequestingIdList((state) => state.filter((id) => id !== e.parentId))
    );
  }, {});

  // Initialize the folder list
  useMount(async () => {
    const data = await requestServer({ parentId: null });
    setFolderList([
      {
        id: rootId,
        name: t('common:root_folder'),
        open: true,
        isSelectable: true,
        children: mapApiCatalogItemsToFolderNodes(data)
      }
    ]);
  });

  const canConfirmSelected = useMemo(
    () => canConfirmCatalogSelection(folderList, selectedId),
    [folderList, selectedId]
  );

  const RenderList = useMemoizedFn(
    ({ list, index = 0 }: { list: ApiCatalogFolderItemType[]; index?: number }) => {
      return (
        <>
          {list.map((item) => {
            const canExpand = item.isSelectable;
            return (
              <Box key={item.id} _notLast={{ mb: 0.5 }} userSelect={'none'}>
                <Flex
                  alignItems={'center'}
                  cursor={item.isSelectable ? 'pointer' : 'not-allowed'}
                  color={item.isSelectable ? undefined : 'myGray.500'}
                  py={1}
                  pl={index === 0 ? '0.5rem' : `${1.75 * (index - 1) + 0.5}rem`}
                  pr={2}
                  borderRadius={'md'}
                  _hover={
                    item.isSelectable
                      ? {
                          bg: 'myGray.100'
                        }
                      : undefined
                  }
                  {...(item.isSelectable
                    ? item.id === selectedId
                      ? {
                          bg: 'primary.50 !important',
                          onClick: () => setSelectedId('')
                        }
                      : {
                          onClick: () => setSelectedId(item.id)
                        }
                    : {})}
                >
                  {index !== 0 && (
                    <Flex
                      alignItems={'center'}
                      justifyContent={'center'}
                      visibility={
                        canExpand && (!item.children || item.children.length > 0)
                          ? 'visible'
                          : 'hidden'
                      }
                      w={'1.25rem'}
                      h={'1.25rem'}
                      cursor={canExpand ? 'pointer' : 'default'}
                      borderRadius={'xs'}
                      _hover={
                        canExpand
                          ? {
                              bg: 'rgba(31, 35, 41, 0.08)'
                            }
                          : undefined
                      }
                      onClick={async (e) => {
                        e.stopPropagation();
                        if (!canExpand || requestingIdList.includes(item.id)) return;

                        if (!item.children) {
                          const data = await requestServer({ parentId: item.id });
                          item.children = mapApiCatalogItemsToFolderNodes(data);
                        }
                        item.open = !item.open;
                        setFolderList([...folderList]);
                      }}
                    >
                      <MyIcon
                        name={
                          requestingIdList.includes(item.id)
                            ? 'common/loading'
                            : 'common/rightArrowFill'
                        }
                        w={'1.25rem'}
                        color={'myGray.500'}
                        transform={item.open ? 'rotate(90deg)' : 'none'}
                      />
                    </Flex>
                  )}
                  <MyIcon
                    ml={index !== 0 ? '0.5rem' : 0}
                    name={item.isSelectable ? FolderIcon : 'common/info'}
                    w={'1.25rem'}
                  />
                  <Box fontSize={'sm'} ml={2}>
                    {item.name}
                  </Box>
                </Flex>
                {item.children && item.open && (
                  <Box mt={0.5}>
                    <RenderList list={item.children} index={index + 1} />
                  </Box>
                )}
              </Box>
            );
          })}
        </>
      );
    }
  );

  const { runAsync: onConfirmSelect, loading: confirming } = useRequest(
    () => {
      if (canConfirmSelected) {
        return onConfirm(selectedId === rootId ? null : selectedId);
      }
      return Promise.reject('');
    },
    {
      onSuccess: () => {
        onClose();
      }
    }
  );

  return (
    <MyModal
      isLoading={folderList.length === 0}
      iconSrc="/imgs/modal/move.svg"
      isOpen
      w={'30rem'}
      title={t('dataset:selectRootFolder')}
      onClose={onClose}
    >
      <ModalBody flex={'1 0 0'} overflow={'auto'} minH={'400px'}>
        <RenderList list={folderList} />
      </ModalBody>
      <ModalFooter>
        <Button isLoading={confirming} isDisabled={!canConfirmSelected} onClick={onConfirmSelect}>
          {t('common:Confirm')}
        </Button>
      </ModalFooter>
    </MyModal>
  );
};

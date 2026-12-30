import { type EditResourceInfoFormType } from '@/components/common/Modal/EditResourceModal';
import DatasetTypeTag from '@/components/core/dataset/DatasetTypeTag';
import AIModelSelector from '@/components/Select/AIModelSelector';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getModelDetail } from '@/web/core/ai/model/modelData';
import {
  getCollaboratorList,
  postUpdateDatasetCollaborators
} from '@/web/core/dataset/api/collaborator';
import { postRebuildEmbedding } from '@/web/core/dataset/api/training';
import { postDisableCollectionPermission, putDatasetById } from '@/web/core/dataset/api';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import { Box, Button, Flex, Input, Switch, Skeleton, SkeletonText, Text } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import ExternalDatasetForm, {
  buildDefaultExternalSecrets,
  getExternalDatasetIncompleteReason
} from '../../ExternalDatasetForm';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { isApiDatasetType } from '@fastgpt/global/core/dataset/utils';
import type { DatasetItemType, ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import type {
  MyEmbeddingModelItemType,
  MyLLMModelItemType
} from '@fastgpt/global/openapi/core/ai/model/api';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { DatasetRoleList } from '@fastgpt/global/support/permission/dataset/constant';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyDivider from '@fastgpt/web/components/common/MyDivider/index';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useTranslation } from 'next-i18next';
import dynamic from 'next/dynamic';
import React, { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useContextSelector } from 'use-context-selector';
import MemberManager from '../../MemberManager';
import type { EditAPIDatasetInfoFormType } from './components/EditApiServiceModal';

const EditResourceModal = dynamic(() => import('@/components/common/Modal/EditResourceModal'));
const EditAPIDatasetInfoModal = dynamic(() => import('./components/EditApiServiceModal'));

/** 表单同时承接接口返回的初始模型对象与目录选择器新选中的 `MyModelItemType`，提交时仅提取稳定 `modelId`。 */
type DatasetInfoFormType = Omit<
  DatasetItemType,
  'vectorModel' | 'agentModel' | 'vlmModel' | 'audioModel' | 'videoModel'
> & {
  vectorModel?: DatasetItemType['vectorModel'] | MyEmbeddingModelItemType;
  agentModel?: DatasetItemType['agentModel'] | MyLLMModelItemType;
  vlmModel?: DatasetItemType['vlmModel'] | MyLLMModelItemType;
  audioModel?: DatasetItemType['audioModel'] | MyLLMModelItemType;
  videoModel?: DatasetItemType['videoModel'] | MyLLMModelItemType;
};

const Info = ({ datasetId }: { datasetId: string }) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const {
    datasetDetail,
    permissionSwitch,
    runPermissionSwitch,
    loadDatasetDetail,
    updateDataset,
    hasTrainingTask,
    rebuild,
    refreshCollectionList
  } = useContextSelector(DatasetPageContext, (v) => v);
  const { feConfigs } = useSystemStore();
  const isApiDataset = isApiDatasetType(datasetDetail.type);
  const isExternalDataset = datasetDetail.type === DatasetTypeEnum.externalDataset;
  const externalPluginDisplayName = isExternalDataset
    ? (datasetDetail.externalDatasetMeta?.pluginName
        ? parseI18nString(datasetDetail.externalDatasetMeta.pluginName, i18n.language || 'zh-CN')
        : undefined) || datasetDetail.externalDatasetConfig?.pluginId
    : undefined;
  const externalPluginAvatar = isExternalDataset
    ? datasetDetail.externalDatasetMeta?.pluginAvatar
    : undefined;

  const [editedDataset, setEditedDataset] = useState<EditResourceInfoFormType>();
  const [editedAPIDataset, setEditedAPIDataset] = useState<EditAPIDatasetInfoFormType>();
  const [editingExternalConfig, setEditingExternalConfig] = useState<ExternalDatasetConfigType>();
  const { runAsync: onSaveExternalConfig, loading: savingExternalConfig } = useRequest(
    async () => {
      if (!editingExternalConfig) return;
      await updateDataset({
        id: datasetId,
        externalDatasetConfig: editingExternalConfig
      });
      await loadDatasetDetail(datasetId);
      setEditingExternalConfig(undefined);
    },
    {
      successToast: t('common:update_success')
    }
  );
  const refetchDatasetTraining = useContextSelector(
    DatasetPageContext,
    (v) => v.refetchDatasetTraining
  );
  const { setValue, register, handleSubmit, watch, reset } = useForm<DatasetInfoFormType>({
    defaultValues: datasetDetail
  });

  const vectorModel = watch('vectorModel');
  const agentModel = watch('agentModel');

  const vlmModel = watch('vlmModel');
  const audioModel = watch('audioModel');
  const videoModel = watch('videoModel');

  const { openConfirm: onOpenConfirmRebuild, ConfirmModal: ConfirmRebuildModal } = useConfirm({
    title: t('common:action_confirm'),
    content: t('dataset:confirm_to_rebuild_embedding_tip'),
    type: 'delete'
  });
  const { openConfirm: onOpenConfirmSyncSchedule, ConfirmModal: ConfirmSyncScheduleModal } =
    useConfirm({
      title: t('common:action_confirm')
    });
  const { openConfirm: onOpenConfirmPermissionSync, ConfirmModal: ConfirmPermissionSyncModal } =
    useConfirm({
      title: t('common:action_confirm')
    });

  const {
    openConfirm: openConfirmDisableCollectionPer,
    ConfirmModal: ConfirmDisableCollectionPerModal
  } = useConfirm({
    type: 'delete',
    content: t('common:permission.collection_permission_disable_confirm')
  });

  /**
   * 确认后先切回知识库权限，清理阶段中断由后台继续。
   */
  const { runAsync: disableCollectionPer, loading: isDisablingCollectionPer } = useRequest(
    async () => {
      await runPermissionSwitch('disable', () => postDisableCollectionPermission({ datasetId }));
    }
  );

  const { runAsync: onToggleSyncAll, loading: isUpdatingSyncAll } = useRequest(
    async (syncAll: boolean) => {
      await updateDataset({
        id: datasetId,
        syncAll
      });
      return syncAll;
    },
    {
      onSuccess(syncAll) {
        toast({
          status: 'success',
          title: syncAll
            ? t('dataset:sync_root_enabled_next_sync_tip')
            : t('dataset:sync_root_paused_tip')
        });
      }
    }
  );

  const { runAsync: onTogglePermissionSync, loading: isUpdatingPermissionSync } = useRequest(
    async (permissionSync: boolean) => {
      const data = { id: datasetId, apiDatasetServer: { permissionSync } };
      if (permissionSync && !datasetDetail.collectionPermissionEnabled) {
        await runPermissionSwitch('sync', () => putDatasetById(data));
      } else {
        await updateDataset(data);
        refreshCollectionList();
      }
      return permissionSync;
    },
    {
      onSuccess(permissionSync) {
        toast({
          status: 'success',
          title: permissionSync
            ? t('dataset:permission_sync_enabled_tip')
            : t('dataset:permission_sync_disabled_tip')
        });
      }
    }
  );

  const { runAsync: onSave } = useRequest(
    (data: DatasetInfoFormType, clearVlmModel = false) => {
      if (clearVlmModel) return updateDataset({ id: datasetId, vlmModelId: null });
      return updateDataset({
        id: datasetId,
        agentModelId: data.agentModel?.modelId ?? data.agentModelId,
        vlmModelId: data.vlmModel?.modelId ?? data.vlmModelId,
        externalReadUrl: data.externalReadUrl
      });
    },
    {
      successToast: t('common:update_success'),
      errorToast: t('common:update_failed')
    }
  );

  const { runAsync: onSaveMediaModel } = useRequest(
    (payload: { audioModelId?: string | null; videoModelId?: string | null }) =>
      updateDataset({ id: datasetId, ...payload }),
    {
      successToast: t('common:update_success'),
      errorToast: t('common:update_failed')
    }
  );

  const handleChangeMediaModel = async (slot: 'audio' | 'video', modelId: string) => {
    const isAudio = slot === 'audio';
    const modelField = isAudio ? 'audioModel' : 'videoModel';
    const idField = isAudio ? 'audioModelId' : 'videoModelId';

    if (modelId === '') {
      await onSaveMediaModel(isAudio ? { audioModelId: null } : { videoModelId: null });
      setValue(modelField, undefined);
      setValue(idField, undefined);
      return;
    }

    const nextModel = await getModelDetail({
      modelId,
      modelType: ModelTypeEnum.llm,
      ...(isAudio ? { audio: true } : { video: true })
    });
    if (!nextModel) return;
    await onSaveMediaModel(
      isAudio ? { audioModelId: nextModel.modelId } : { videoModelId: nextModel.modelId }
    );
    setValue(modelField, nextModel);
    setValue(idField, nextModel.modelId);
  };

  const { runAsync: onRebuilding } = useRequest(
    (vectorModel: MyEmbeddingModelItemType) => {
      return postRebuildEmbedding({
        datasetId,
        vectorModelId: vectorModel.modelId
      });
    },
    {
      onSuccess() {
        refreshCollectionList();
        refetchDatasetTraining();
        loadDatasetDetail(datasetId);
      },
      onError() {
        refetchDatasetTraining();
      },
      successToast: t('dataset:rebuild_embedding_start_tip'),
      errorToast: t('common:update_failed')
    }
  );

  const { runAsync: onEditBaseInfo } = useRequest(updateDataset, {
    onSuccess() {
      setEditedDataset(undefined);
    },
    successToast: t('common:update_success'),
    errorToast: t('common:update_failed')
  });

  useEffect(() => {
    reset(datasetDetail);
  }, [datasetDetail, datasetDetail._id, reset]);

  const isTraining = hasTrainingTask;

  if (datasetDetail._id !== datasetId) {
    return (
      <Box w="100%" p={6} aria-hidden="true">
        <Flex alignItems="center" gap={1.5} mb={5}>
          <Skeleton boxSize="20px" borderRadius="xs" flexShrink={0} />
          <Skeleton h={5} flex={1} borderRadius="sm" />
        </Flex>
        <SkeletonText noOfLines={3} spacing={2} skeletonHeight={3} />
      </Box>
    );
  }

  return (
    <Box w={'100%'} h={'100%'} p={6}>
      <Box>
        <Flex mb={2} alignItems={'center'} minW={0}>
          <Avatar
            src={datasetDetail.avatar}
            w={'20px'}
            h={'20px'}
            borderRadius={'xs'}
            flexShrink={0}
          />
          <Box ml={1.5} minW={0} flex={'0 1 auto'}>
            <MyTooltip label={datasetDetail.name} showOnlyWhenOverflow>
              <Box fontWeight={'bold'} color={'myGray.900'} className={'textEllipsis'}>
                {datasetDetail.name}
              </Box>
            </MyTooltip>
          </Box>
          <MyIcon
            ml={1.5}
            name={'edit'}
            flexShrink={0}
            _hover={{ color: 'primary.600' }}
            w={'0.875rem'}
            cursor={'pointer'}
            onClick={() =>
              setEditedDataset({
                id: datasetDetail._id,
                name: datasetDetail.name,
                avatar: datasetDetail.avatar,
                intro: datasetDetail.intro
              })
            }
          />
        </Flex>
        {datasetDetail.type && (
          <Flex alignItems={'center'} justifyContent={'space-between'}>
            <DatasetTypeTag
              type={datasetDetail.type}
              label={externalPluginDisplayName}
              iconSrc={externalPluginAvatar}
            />
          </Flex>
        )}
        <MyTooltip
          label={datasetDetail.intro || t('common:core.dataset.Intro Placeholder')}
          showOnlyWhenOverflow
        >
          <Box
            flex={1}
            className={'textEllipsis3'}
            pt={3}
            wordBreak={'break-all'}
            fontSize={'xs'}
            color={'myGray.500'}
          >
            {datasetDetail.intro || t('common:core.dataset.Intro Placeholder')}
          </Box>
        </MyTooltip>
      </Box>

      <MyDivider my={4} h={'2px'} maxW={'500px'} />

      <Box>
        <Flex w={'100%'} flexDir={'column'}>
          <FormLabel fontSize={'mini'} fontWeight={'500'}>
            {t('common:core.dataset.Dataset ID')}
          </FormLabel>
          <Box fontSize={'mini'}>{datasetDetail._id}</Box>
        </Flex>

        {isExternalDataset ? (
          <Box mt={5} w={'100%'}>
            <Flex flexDir={'column'} gap={2}>
              {datasetDetail.externalDatasetConfig?.remoteDatasetId && (
                <Box>
                  <FormLabel fontSize={'mini'} fontWeight={'500'}>
                    {t('dataset:external_dataset_remote_target')}
                  </FormLabel>
                  <Text fontSize={'mini'} color={'myGray.700'} mt={1} wordBreak={'break-all'}>
                    {datasetDetail.externalDatasetConfig.remoteDatasetName ||
                      datasetDetail.externalDatasetConfig.remoteDatasetId}
                  </Text>
                </Box>
              )}
              {datasetDetail.permission.hasManagePer && datasetDetail.externalDatasetConfig && (
                <Button
                  mt={2}
                  size={'xs'}
                  variant={'whitePrimary'}
                  onClick={() => {
                    if (datasetDetail.externalDatasetMeta?.available === false) {
                      toast({
                        status: 'error',
                        title: t('dataset:external_dataset_plugin_unavailable')
                      });
                      return;
                    }
                    setEditingExternalConfig({
                      ...datasetDetail.externalDatasetConfig!,
                      secrets: {
                        ...buildDefaultExternalSecrets(
                          datasetDetail.externalDatasetMeta?.secretSchema
                        ),
                        ...(datasetDetail.externalDatasetConfig!.secrets ?? {})
                      }
                    });
                  }}
                >
                  {t('dataset:edit_config')}
                </Button>
              )}
            </Flex>
          </Box>
        ) : (
          <>
            <Box mt={5} w={'100%'}>
              <Flex alignItems={'center'}>
                <FormLabel fontWeight={'500'} flex={'1 0 0'} fontSize={'mini'}>
                  {t('common:core.ai.model.Vector Model')}
                </FormLabel>
              </Flex>
              {rebuild && (
                <Box role="status" fontSize="xs" color="myGray.600" mt={1}>
                  {Date.now() - new Date(rebuild.updatedAt).getTime() >= 600000
                    ? t('dataset:rebuild_waiting')
                    : t('dataset:rebuild_preparing', { amount: rebuild.affectedDataCount })}
                </Box>
              )}
              <Box pt={2} minW={0} maxW={'100%'} overflow={'hidden'}>
                <AIModelSelector
                  modelType={ModelTypeEnum.embedding}
                  w={'100%'}
                  value={vectorModel?.modelId ?? datasetDetail.vectorModelId}
                  fontSize={'mini'}
                  disableTip={
                    isTraining
                      ? t(
                          'dataset:the_knowledge_base_has_indexes_that_are_being_trained_or_being_rebuilt'
                        )
                      : undefined
                  }
                  onChange={async (e) => {
                    const vectorModel = await getModelDetail({
                      modelId: e,
                      modelType: ModelTypeEnum.embedding
                    });
                    if (!vectorModel) return;
                    return onOpenConfirmRebuild({
                      onConfirm: async () => {
                        await onRebuilding(vectorModel);
                        setValue('vectorModel', vectorModel);
                      }
                    })();
                  }}
                />
              </Box>
            </Box>

            <Box pt={5}>
              <FormLabel fontSize={'mini'} fontWeight={'500'}>
                {t('common:core.ai.model.Dataset Agent Model')}
              </FormLabel>
              <Box pt={2} minW={0} maxW={'100%'} overflow={'hidden'}>
                <AIModelSelector
                  modelType={ModelTypeEnum.llm}
                  w={'100%'}
                  value={agentModel?.modelId ?? datasetDetail.agentModelId}
                  fontSize={'mini'}
                  onChange={async (e) => {
                    const agentModel = await getModelDetail({
                      modelId: e,
                      modelType: ModelTypeEnum.llm
                    });
                    if (!agentModel) return;
                    setValue('agentModel', agentModel);
                    return handleSubmit((data) => onSave({ ...data, agentModel: agentModel }))();
                  }}
                />
              </Box>
            </Box>

            <Box pt={5}>
              <FormLabel fontSize={'mini'} fontWeight={'500'}>
                {t('dataset:vllm_model')}
              </FormLabel>
              <Box pt={2} minW={0} maxW={'100%'} overflow={'hidden'}>
                <AIModelSelector
                  modelType={ModelTypeEnum.llm}
                  w={'100%'}
                  value={vlmModel?.modelId ?? datasetDetail.vlmModelId}
                  canBeUnset
                  unsetLabel={t('common:not_set')}
                  vision
                  fontSize={'mini'}
                  onChange={async (e) => {
                    if (e === '') {
                      return handleSubmit(async (data) => {
                        await onSave(data, true);
                        setValue('vlmModel', undefined);
                        setValue('vlmModelId', undefined);
                      })();
                    }
                    const vlmModel = await getModelDetail({
                      modelId: e,
                      modelType: ModelTypeEnum.llm
                    });
                    if (!vlmModel) return;
                    setValue('vlmModel', vlmModel);
                    return handleSubmit((data) => onSave({ ...data, vlmModel }))();
                  }}
                />
              </Box>
            </Box>

            {feConfigs?.isPlus && datasetDetail.type === DatasetTypeEnum.dataset && (
              <>
                <Box pt={5}>
                  <FormLabel fontSize={'mini'} fontWeight={'500'}>
                    {t('dataset:audio_model')}
                  </FormLabel>
                  <Box pt={2} minW={0} maxW={'100%'} overflow={'hidden'}>
                    <AIModelSelector
                      modelType={ModelTypeEnum.llm}
                      w={'100%'}
                      value={audioModel?.modelId ?? datasetDetail.audioModelId ?? ''}
                      canBeUnset
                      unsetLabel={t('common:not_set')}
                      audio
                      fontSize={'mini'}
                      onChange={(e) => handleChangeMediaModel('audio', e)}
                    />
                  </Box>
                </Box>

                <Box pt={5}>
                  <FormLabel fontSize={'mini'} fontWeight={'500'}>
                    {t('dataset:video_model')}
                  </FormLabel>
                  <Box pt={2} minW={0} maxW={'100%'} overflow={'hidden'}>
                    <AIModelSelector
                      modelType={ModelTypeEnum.llm}
                      w={'100%'}
                      value={videoModel?.modelId ?? datasetDetail.videoModelId ?? ''}
                      canBeUnset
                      unsetLabel={t('common:not_set')}
                      video
                      fontSize={'mini'}
                      onChange={(e) => handleChangeMediaModel('video', e)}
                    />
                  </Box>
                </Box>
              </>
            )}

            {feConfigs?.isPlus && (
              <Flex alignItems={'center'} pt={5}>
                <FormLabel fontSize={'mini'} fontWeight={'500'}>
                  {t('dataset:sync_schedule')}
                </FormLabel>
                <QuestionTip ml={1} label={t('dataset:sync_schedule_tip')} />
                <Box flex={1} />
                <Switch
                  isChecked={!!datasetDetail.autoSync}
                  onChange={async (e) => {
                    e.preventDefault();
                    const autoSync = e.target.checked;
                    const text = autoSync
                      ? t('dataset:open_auto_sync')
                      : t('dataset:close_auto_sync');

                    onOpenConfirmSyncSchedule({
                      onConfirm: async () => {
                        return updateDataset({
                          id: datasetId,
                          autoSync
                        });
                      },
                      customContent: text
                    })();
                  }}
                />
              </Flex>
            )}
          </>
        )}

        {isApiDataset && (
          <Flex alignItems={'center'} pt={5}>
            <FormLabel fontSize={'mini'} fontWeight={'500'}>
              {t('dataset:sync_root_new_items')}
            </FormLabel>
            <QuestionTip ml={1} label={t('dataset:sync_root_new_items_tip')} />
            <Box flex={1} />
            <Switch
              isChecked={!!datasetDetail.syncAll}
              isDisabled={!datasetDetail.permission.hasManagePer || isUpdatingSyncAll}
              onChange={(e) => onToggleSyncAll(e.target.checked)}
            />
          </Flex>
        )}

        {datasetDetail.type === DatasetTypeEnum.apiDataset && (
          <Flex alignItems={'center'} pt={5}>
            <FormLabel fontSize={'mini'} fontWeight={'500'}>
              {t('dataset:permission_sync')}
            </FormLabel>
            <QuestionTip ml={1} label={t('dataset:permission_sync_tip')} />
            <Box flex={1} />
            <Switch
              isChecked={Boolean(datasetDetail.apiDatasetServer?.permissionSync)}
              isDisabled={
                !datasetDetail.permission.hasManagePer ||
                isUpdatingPermissionSync ||
                !!permissionSwitch
              }
              onChange={(e) => {
                e.preventDefault();
                const permissionSync = e.target.checked;
                onOpenConfirmPermissionSync({
                  onConfirm: () => onTogglePermissionSync(permissionSync),
                  customContent: permissionSync
                    ? t('dataset:open_permission_sync_confirm')
                    : t('dataset:close_permission_sync_confirm')
                })();
              }}
            />
          </Flex>
        )}

        {datasetDetail.type === DatasetTypeEnum.externalFile && (
          <>
            <Box w={'100%'} alignItems={'center'} pt={4}>
              <FormLabel display={'flex'} pb={2} fontSize={'mini'} fontWeight={'500'}>
                <Box>{t('dataset:external_read_url')}</Box>
                <QuestionTip label={t('dataset:external_read_url_tip')} />
              </FormLabel>
              <Input
                fontSize={'mini'}
                flex={[1, '0 0 320px']}
                placeholder="https://test.com/read?fileId={{fileId}}"
                {...register('externalReadUrl')}
                onBlur={handleSubmit((data) => onSave(data))}
              />
            </Box>
          </>
        )}

        {datasetDetail.type === DatasetTypeEnum.apiDataset && (
          <>
            <Box w={'100%'} alignItems={'center'} pt={4}>
              <Flex justifyContent={'space-between'} mb={1}>
                <FormLabel fontSize={'mini'} fontWeight={'500'}>
                  {t('dataset:api_url')}
                </FormLabel>
                <MyIcon
                  name={'edit'}
                  w={'14px'}
                  _hover={{ color: 'primary.600' }}
                  cursor={'pointer'}
                  onClick={() =>
                    setEditedAPIDataset({
                      id: datasetDetail._id,
                      apiDatasetServer: datasetDetail.apiDatasetServer
                    })
                  }
                />
              </Flex>
              <Box fontSize={'mini'}>{datasetDetail.apiDatasetServer?.apiServer?.baseUrl}</Box>
            </Box>
          </>
        )}

        {datasetDetail.type === DatasetTypeEnum.yuque && (
          <>
            <Box w={'100%'} alignItems={'center'} pt={4}>
              <Flex justifyContent={'space-between'} mb={1}>
                <FormLabel fontSize={'mini'} fontWeight={'500'}>
                  {t('dataset:yuque_dataset_config')}
                </FormLabel>
                <MyIcon
                  name={'edit'}
                  w={'14px'}
                  _hover={{ color: 'primary.600' }}
                  cursor={'pointer'}
                  onClick={() =>
                    setEditedAPIDataset({
                      id: datasetDetail._id,
                      apiDatasetServer: datasetDetail.apiDatasetServer
                    })
                  }
                />
              </Flex>
              <Box fontSize={'mini'}>{datasetDetail.apiDatasetServer?.yuqueServer?.userId}</Box>
            </Box>
          </>
        )}

        {datasetDetail.type === DatasetTypeEnum.feishu && (
          <>
            <Box w={'100%'} alignItems={'center'} pt={4}>
              <Flex justifyContent={'space-between'} mb={1}>
                <FormLabel fontSize={'mini'} fontWeight={'500'}>
                  {t('dataset:feishu_dataset_config')}
                </FormLabel>
                <MyIcon
                  name={'edit'}
                  w={'14px'}
                  _hover={{ color: 'primary.600' }}
                  cursor={'pointer'}
                  onClick={() =>
                    setEditedAPIDataset({
                      id: datasetDetail._id,
                      apiDatasetServer: datasetDetail.apiDatasetServer
                    })
                  }
                />
              </Flex>
              <Box fontSize={'mini'}>
                {datasetDetail.apiDatasetServer?.feishuServer?.folderToken}
              </Box>
            </Box>
          </>
        )}

        {datasetDetail.type === DatasetTypeEnum.dingtalk && (
          <>
            <Box w={'100%'} alignItems={'center'} pt={4}>
              <Flex justifyContent={'space-between'} mb={1}>
                <FormLabel fontSize={'mini'} fontWeight={'500'}>
                  {t('dataset:dingtalk_dataset_config')}
                </FormLabel>
                <MyIcon
                  name={'edit'}
                  w={'14px'}
                  _hover={{ color: 'primary.600' }}
                  cursor={'pointer'}
                  onClick={() =>
                    setEditedAPIDataset({
                      id: datasetDetail._id,
                      apiDatasetServer: datasetDetail.apiDatasetServer
                    })
                  }
                />
              </Flex>
              <Box fontSize={'mini'}>
                {datasetDetail.apiDatasetServer?.dingtalkServer?.workspaceName ||
                  datasetDetail.apiDatasetServer?.dingtalkServer?.workspaceId}
              </Box>
              <Box fontSize={'mini'} color={'myGray.500'} mt={1}>
                {datasetDetail.apiDatasetServer?.dingtalkServer?.userId}
              </Box>
            </Box>
          </>
        )}
      </Box>

      {datasetDetail.permission.hasManagePer &&
        !permissionSwitch &&
        datasetDetail.collectionPermissionEnabled === true && (
          <>
            <MyDivider my={4} h={'2px'} maxW={'500px'} />
            {datasetDetail.apiDatasetServer?.permissionSync === true ? (
              <Box fontSize={'mini'} color={'myGray.500'}>
                {t('dataset:permission_sync_managed_tip')}
              </Box>
            ) : (
              <Box fontSize={'mini'} color={'myGray.500'}>
                {t('common:permission.collection_permission_enabled_tip')}
                <Box
                  as={'span'}
                  ml={1}
                  textDecoration={'underline'}
                  cursor={'pointer'}
                  _hover={{ color: 'primary.600' }}
                  onClick={() =>
                    !isDisablingCollectionPer &&
                    openConfirmDisableCollectionPer({
                      onConfirm: () => {
                        // 确认框先关闭，清理流程独立执行，避免弹窗退出期间的状态刷新打断关闭动画。
                        disableCollectionPer().catch(() => undefined);
                      }
                    })()
                  }
                >
                  {t('common:permission.collection_permission_disable_action')}
                </Box>
              </Box>
            )}
          </>
        )}

      {datasetDetail.permission.hasManagePer && (
        <>
          <MyDivider my={4} h={'2px'} maxW={'500px'} />
          <Box>
            <MemberManager
              disabled={!!permissionSwitch}
              managePer={{
                defaultRole: ReadRoleVal,
                permission: datasetDetail.permission,
                onGetCollaboratorList: () => getCollaboratorList(datasetId),
                roleList: DatasetRoleList,
                onUpdateCollaborators: (body) =>
                  postUpdateDatasetCollaborators({
                    ...body,
                    datasetId
                  })
              }}
            />
          </Box>
        </>
      )}

      <ConfirmRebuildModal countDown={10} />
      <ConfirmSyncScheduleModal />
      <ConfirmPermissionSyncModal />
      <ConfirmDisableCollectionPerModal />
      {editedDataset && (
        <EditResourceModal
          {...editedDataset}
          title={t('common:dataset.Edit Info')}
          onClose={() => setEditedDataset(undefined)}
          onEdit={(data) =>
            onEditBaseInfo({
              id: editedDataset.id,
              name: data.name,
              intro: data.intro,
              avatar: data.avatar
            })
          }
        />
      )}
      {editedAPIDataset && (
        <EditAPIDatasetInfoModal
          {...editedAPIDataset}
          title={t('dataset:edit_dataset_config')}
          onClose={() => setEditedAPIDataset(undefined)}
          onEdit={(data) =>
            updateDataset({
              id: datasetId,
              apiDatasetServer: data.apiDatasetServer
            })
          }
        />
      )}
      {editingExternalConfig &&
        (() => {
          const incompleteReason = getExternalDatasetIncompleteReason({
            config: editingExternalConfig,
            secretSchema: datasetDetail.externalDatasetMeta?.secretSchema,
            supportedEvents: datasetDetail.externalDatasetMeta?.supportedEvents
          });
          const saveDisabledTip =
            incompleteReason === 'required_fields'
              ? t('dataset:external_dataset_required_incomplete_tip')
              : incompleteReason === 'remote_dataset'
                ? t('dataset:external_dataset_remote_select_required_tip')
                : undefined;

          return (
            <MyModal
              isOpen
              isCentered
              size={'md'}
              title={t('dataset:edit_dataset_config')}
              onClose={() => setEditingExternalConfig(undefined)}
              footer={
                <>
                  <Button
                    variant={'whiteBase'}
                    fontSize={'12px'}
                    onClick={() => setEditingExternalConfig(undefined)}
                  >
                    {t('common:Close')}
                  </Button>
                  <MyTooltip label={saveDisabledTip} isDisabled={!saveDisabledTip}>
                    <Button
                      fontSize={'12px'}
                      isLoading={savingExternalConfig}
                      isDisabled={Boolean(saveDisabledTip)}
                      _disabled={{
                        bg: 'myGray.200 !important',
                        color: 'myGray.500',
                        opacity: 1,
                        cursor: 'not-allowed',
                        _hover: {
                          bg: 'myGray.200 !important',
                          filter: 'none'
                        }
                      }}
                      onClick={() => onSaveExternalConfig()}
                    >
                      {t('common:Save')}
                    </Button>
                  </MyTooltip>
                </>
              }
            >
              <ExternalDatasetForm
                datasetId={datasetId}
                lockedPluginId={editingExternalConfig.pluginId}
                pluginDetailOverride={{
                  secretSchema: datasetDetail.externalDatasetMeta?.secretSchema,
                  inputSchema: datasetDetail.externalDatasetMeta?.inputSchema,
                  supportedEvents: datasetDetail.externalDatasetMeta?.supportedEvents
                }}
                value={editingExternalConfig}
                onChange={setEditingExternalConfig}
              />
            </MyModal>
          );
        })()}
    </Box>
  );
};

export default React.memo(Info);

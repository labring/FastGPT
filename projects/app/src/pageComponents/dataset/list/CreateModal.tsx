import React, { useEffect, useMemo, useRef, useState } from 'react';
import ComplianceTip from '@/components/common/ComplianceTip/index';
import AIModelSelector from '@/components/Select/AIModelSelector';
import { getUploadAvatarPresignedUrl } from '@/web/common/file/api';
import { getDocPath } from '@/web/common/system/doc';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getModelDefault } from '@/web/core/ai/model/modelData';
import { postCreateDataset } from '@/web/core/dataset/api';
import { Box, Button, Flex, HStack, Input } from '@chakra-ui/react';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetTypeEnum, DatasetTypeMap } from '@fastgpt/global/core/dataset/constants';
import { getExternalDatasetCourseUrl } from '@/web/core/dataset/constants';
import type { CreateDatasetBody } from '@fastgpt/global/openapi/core/dataset/api';
import type { ExternalDatasetPluginReadType } from '@fastgpt/global/openapi/core/dataset/external/api';
import { useUploadAvatar } from '@fastgpt/web/common/file/hooks/useUploadAvatar';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useTranslation } from 'next-i18next';
import { useRouter } from 'next/router';
import { useForm } from 'react-hook-form';
import ApiDatasetForm from '../ApiDatasetForm';
import ExternalDatasetForm, {
  buildDefaultExternalSecrets,
  getExternalDatasetIncompleteReason,
  type ExternalDatasetPluginMeta
} from '../ExternalDatasetForm';

export type CreateDatasetType =
  | DatasetTypeEnum.dataset
  | DatasetTypeEnum.apiDataset
  | DatasetTypeEnum.websiteDataset
  | DatasetTypeEnum.feishu
  | DatasetTypeEnum.yuque
  | DatasetTypeEnum.dingtalk
  | DatasetTypeEnum.externalDataset;

const CreateModal = ({
  onClose,
  parentId,
  type,
  externalPlugin
}: {
  onClose: () => void;
  parentId?: string;
  type: CreateDatasetType;
  externalPlugin?: ExternalDatasetPluginReadType;
}) => {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const { feConfigs } = useSystemStore();
  const isExternalDataset = type === DatasetTypeEnum.externalDataset;

  const initialExternalConfig = useMemo(() => {
    if (!isExternalDataset || !externalPlugin) return undefined;
    return {
      pluginId: externalPlugin.pluginId,
      source: 'system',
      secrets: buildDefaultExternalSecrets(externalPlugin.secretSchema)
    };
  }, [externalPlugin, isExternalDataset]);

  const modalTitle = useMemo(() => {
    if (isExternalDataset && externalPlugin) {
      const pluginName =
        parseI18nString(externalPlugin.name, i18n?.language || 'zh-CN') || externalPlugin.pluginId;
      return t('dataset:create_dataset_title', { name: pluginName });
    }
    return t('dataset:create_dataset_title', { name: t(DatasetTypeMap[type].label) });
  }, [externalPlugin, i18n?.language, isExternalDataset, t, type]);

  const form = useForm<CreateDatasetBody>({
    defaultValues: {
      parentId,
      type: type || DatasetTypeEnum.dataset,
      avatar:
        isExternalDataset && externalPlugin?.icon
          ? externalPlugin.icon
          : DatasetTypeMap[type].avatar,
      name: '',
      intro: '',
      vectorModelId: '',
      agentModelId: '',
      vlmModelId: '',
      audioModelId: '',
      videoModelId: '',
      ...(initialExternalConfig ? { externalDatasetConfig: initialExternalConfig } : {})
    }
  });
  const { register, setValue, handleSubmit, watch } = form;
  useEffect(() => {
    if (isExternalDataset) return;
    let active = true;
    Promise.all([
      getModelDefault({ modelType: ModelTypeEnum.embedding, excludeHidden: true }),
      getModelDefault({ modelType: ModelTypeEnum.llm, defaultKey: 'datasetTextLLM' }),
      getModelDefault({ modelType: ModelTypeEnum.llm, defaultKey: 'datasetImageLLM', vision: true })
    ])
      .then((models) => {
        if (!active) return;
        (['vectorModelId', 'agentModelId', 'vlmModelId'] as const).forEach((key, index) => {
          if (!form.getFieldState(key).isDirty && !form.getValues(key) && models[index])
            setValue(key, models[index].modelId);
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [form, isExternalDataset, setValue]);
  const avatar = watch('avatar');
  const name = watch('name');
  const vectorModelId = watch('vectorModelId');
  const agentModelId = watch('agentModelId');
  const vlmModelId = watch('vlmModelId');
  const externalDatasetConfig = watch('externalDatasetConfig');
  const audioModelId = watch('audioModelId');
  const videoModelId = watch('videoModelId');
  const [selectedExternalPlugin, setSelectedExternalPlugin] = useState<
    ExternalDatasetPluginMeta | undefined
  >(externalPlugin);
  const activeExternalPlugin = externalPlugin ?? selectedExternalPlugin;
  const rawCourseUrl = isExternalDataset
    ? getExternalDatasetCourseUrl(activeExternalPlugin?.pluginId || externalDatasetConfig?.pluginId)
    : DatasetTypeMap[type]?.courseUrl;
  const resolvedCourseUrl = rawCourseUrl ? getDocPath(rawCourseUrl) : '';
  const externalCreateDisabledTip = useMemo(() => {
    if (!isExternalDataset) return undefined;
    const reason = getExternalDatasetIncompleteReason({
      config: externalDatasetConfig,
      secretSchema: activeExternalPlugin?.secretSchema,
      supportedEvents: activeExternalPlugin?.supportedEvents,
      requireName: true,
      name
    });
    if (reason === 'required_fields') {
      return t('dataset:external_dataset_required_incomplete_tip');
    }
    if (reason === 'remote_dataset') {
      return t('dataset:external_dataset_remote_select_required_tip');
    }
    return undefined;
  }, [
    activeExternalPlugin?.secretSchema,
    activeExternalPlugin?.supportedEvents,
    externalDatasetConfig,
    isExternalDataset,
    name,
    t
  ]);
  const showMediaModels = feConfigs?.isPlus && type === DatasetTypeEnum.dataset;
  const showApiDatasetForm =
    type === DatasetTypeEnum.apiDataset ||
    type === DatasetTypeEnum.feishu ||
    type === DatasetTypeEnum.yuque ||
    type === DatasetTypeEnum.dingtalk;

  const hasCustomAvatarRef = useRef(false);
  const { Component: AvatarUploader, handleFileSelectorOpen: handleAvatarSelectorOpen } =
    useUploadAvatar(getUploadAvatarPresignedUrl, {
      onSuccess: (avatar: string) => {
        hasCustomAvatarRef.current = true;
        setValue('avatar', avatar);
      }
    });

  /* create a new kb and router to it */
  const { runAsync: onclickCreate, loading: creating } = useRequest(
    async (data: CreateDatasetBody) => {
      if (isExternalDataset) {
        const { vectorModelId: _v, agentModelId: _a, vlmModelId: _vlm, ...externalPayload } = data;
        return await postCreateDataset(externalPayload);
      }
      return await postCreateDataset(data);
    },
    {
      successToast: t('common:create_success'),
      errorToast: t('common:create_failed'),
      onSuccess(id) {
        router.push(
          isExternalDataset
            ? `/dataset/detail?datasetId=${id}&currentTab=test`
            : `/dataset/detail?datasetId=${id}`
        );
      }
    }
  );

  return (
    <MyModal
      isOpen
      onClose={onClose}
      size={'md'}
      isCentered
      title={modalTitle}
      borderRadius={'10px'}
      footer={
        <>
          <Button variant={'whiteBase'} fontSize={'12px'} onClick={onClose}>
            {t('common:Close')}
          </Button>
          <MyTooltip label={externalCreateDisabledTip} isDisabled={!externalCreateDisabledTip}>
            <Button
              fontSize={'12px'}
              isLoading={creating}
              isDisabled={Boolean(externalCreateDisabledTip)}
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
              onClick={handleSubmit((data) => onclickCreate(data))}
            >
              {t('common:Create')}
            </Button>
          </MyTooltip>
        </>
      }
    >
      <Flex flexDirection={'column'} alignItems={'flex-start'}>
        <Flex w={'100%'} flexDirection={'column'} gap={4}>
          <Box w={'100%'}>
            <Flex justify={'space-between'}>
              <Box color={'myGray.900'} fontWeight={500} fontSize={'sm'}>
                {t('common:avatar_and_name')}
              </Box>
              {resolvedCourseUrl && (
                <Flex
                  as={'span'}
                  alignItems={'center'}
                  color={'primary.600'}
                  fontSize={'sm'}
                  cursor={'pointer'}
                  onClick={() => window.open(resolvedCourseUrl, '_blank', 'noopener,noreferrer')}
                >
                  <MyIcon name={'book'} w={4} mr={0.5} />
                  {t('common:Instructions')}
                </Flex>
              )}
            </Flex>
            <Flex mt={'12px'} alignItems={'center'}>
              <MyTooltip label={t('common:set_avatar')}>
                <Avatar
                  flexShrink={0}
                  src={avatar}
                  w={['28px', '32px']}
                  h={['28px', '32px']}
                  cursor={'pointer'}
                  borderRadius={'md'}
                  {...(isExternalDataset ? { bg: 'white', boxShadow: '3' } : {})}
                  onClick={handleAvatarSelectorOpen}
                />
              </MyTooltip>
              <Input
                ml={4}
                flex={1}
                autoFocus
                bg={'myWhite.600'}
                fontSize={'14px'}
                placeholder={t('dataset:dataset_name_placeholder')}
                maxLength={30}
                {...register('name', {
                  required: true
                })}
              />
            </Flex>
          </Box>

          {!isExternalDataset && (
            <>
              <Flex
                w={'100%'}
                alignItems={['flex-start', 'center']}
                justify={'space-between'}
                flexDir={['column', 'row']}
              >
                <HStack
                  spacing={1}
                  alignItems={'center'}
                  flex={['', '0 0 110px']}
                  fontSize={'sm'}
                  color={'myGray.900'}
                  fontWeight={500}
                  pb={['12px', '0']}
                >
                  <FormLabel required>{t('common:core.ai.model.Vector Model')}</FormLabel>
                  <QuestionTip label={t('common:core.dataset.embedding model tip')} />
                </HStack>
                <Box w={['100%', '300px']}>
                  <AIModelSelector
                    modelType={ModelTypeEnum.embedding}
                    excludeHidden
                    w={['100%', '300px']}
                    value={vectorModelId}
                    onChange={(e) => {
                      setValue('vectorModelId' as const, e, { shouldDirty: true });
                    }}
                  />
                </Box>
              </Flex>

              <Flex
                w={'100%'}
                alignItems={['flex-start', 'center']}
                justify={'space-between'}
                flexDir={['column', 'row']}
              >
                <HStack
                  spacing={1}
                  flex={['', '0 0 110px']}
                  fontSize={'sm'}
                  color={'myGray.900'}
                  fontWeight={500}
                  pb={['12px', '0']}
                >
                  <FormLabel required>{t('common:core.ai.model.Dataset Agent Model')}</FormLabel>
                  <QuestionTip label={t('dataset:file_model_function_tip')} />
                </HStack>
                <Box w={['100%', '300px']}>
                  <AIModelSelector
                    modelType={ModelTypeEnum.llm}
                    w={['100%', '300px']}
                    value={agentModelId}
                    onChange={(e) => {
                      setValue('agentModelId', e, { shouldDirty: true });
                    }}
                  />
                </Box>
              </Flex>

              <Flex
                w={'100%'}
                alignItems={['flex-start', 'center']}
                justify={'space-between'}
                flexDir={['column', 'row']}
              >
                <HStack
                  spacing={1}
                  alignItems={'center'}
                  flex={['', '0 0 110px']}
                  fontSize={'sm'}
                  color={'myGray.900'}
                  fontWeight={500}
                  pb={['12px', '0']}
                >
                  <Box>{t('dataset:vllm_model')}</Box>
                  <QuestionTip label={t('dataset:vllm_model_tip')} />
                </HStack>
                <Box w={['100%', '300px']}>
                  <AIModelSelector
                    modelType={ModelTypeEnum.llm}
                    w={['100%', '300px']}
                    value={vlmModelId ?? ''}
                    canBeUnset
                    unsetLabel={t('common:not_set')}
                    vision
                    onChange={(e) => {
                      setValue('vlmModelId', e, { shouldDirty: true });
                    }}
                  />
                </Box>
              </Flex>

              {showMediaModels && (
                <>
                  <Flex
                    w={'100%'}
                    alignItems={['flex-start', 'center']}
                    justify={'space-between'}
                    flexDir={['column', 'row']}
                  >
                    <HStack
                      spacing={1}
                      alignItems={'center'}
                      flex={['', '0 0 110px']}
                      fontSize={'sm'}
                      color={'myGray.900'}
                      fontWeight={500}
                      pb={['12px', '0']}
                    >
                      <Box>{t('dataset:audio_model')}</Box>
                      <QuestionTip label={t('dataset:audio_model_tip')} />
                    </HStack>
                    <Box w={['100%', '300px']}>
                      <AIModelSelector
                        modelType={ModelTypeEnum.llm}
                        w={['100%', '300px']}
                        value={audioModelId ?? ''}
                        canBeUnset
                        unsetLabel={t('common:not_set')}
                        audio
                        onChange={(e) => {
                          setValue('audioModelId', e, { shouldDirty: true });
                        }}
                      />
                    </Box>
                  </Flex>

                  <Flex
                    w={'100%'}
                    alignItems={['flex-start', 'center']}
                    justify={'space-between'}
                    flexDir={['column', 'row']}
                  >
                    <HStack
                      spacing={1}
                      alignItems={'center'}
                      flex={['', '0 0 110px']}
                      fontSize={'sm'}
                      color={'myGray.900'}
                      fontWeight={500}
                      pb={['12px', '0']}
                    >
                      <Box>{t('dataset:video_model')}</Box>
                      <QuestionTip label={t('dataset:video_model_tip')} />
                    </HStack>
                    <Box w={['100%', '300px']}>
                      <AIModelSelector
                        modelType={ModelTypeEnum.llm}
                        w={['100%', '300px']}
                        value={videoModelId ?? ''}
                        canBeUnset
                        unsetLabel={t('common:not_set')}
                        video
                        onChange={(e) => {
                          setValue('videoModelId', e, { shouldDirty: true });
                        }}
                      />
                    </Box>
                  </Flex>
                </>
              )}
            </>
          )}
        </Flex>

        {isExternalDataset && (
          <Box mt={4} w={'100%'}>
            <ExternalDatasetForm
              parentId={watch('parentId') || undefined}
              value={externalDatasetConfig}
              lockedPluginId={externalPlugin?.pluginId}
              pluginDetailOverride={externalPlugin}
              onSelectedPluginChange={setSelectedExternalPlugin}
              onChange={(next) => setValue('externalDatasetConfig', next, { shouldDirty: true })}
              onSuggestName={(suggested) => {
                if (!form.getValues('name')) {
                  setValue('name', suggested.slice(0, 30), { shouldDirty: true });
                }
              }}
              onSuggestAvatar={(icon) => {
                if (!hasCustomAvatarRef.current) {
                  setValue('avatar', icon);
                }
              }}
            />
          </Box>
        )}

        {showApiDatasetForm && (
          <Box
            mt={4}
            w={'100%'}
            sx={{
              '& > *:first-of-type': {
                mt: '0 !important'
              }
            }}
          >
            <ApiDatasetForm type={type} form={form} controlWidth={['100%', '300px']} />
          </Box>
        )}

        <ComplianceTip
          mt={2}
          pt={0}
          pb={0}
          px={0}
          textAlign={'left'}
          fontSize={'12px'}
          lineHeight={'16px'}
          color={'myGray.400'}
          type={'dataset'}
        />

        <AvatarUploader />
      </Flex>
    </MyModal>
  );
};

export default CreateModal;

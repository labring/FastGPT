import { buildWebsiteConfigUpdate } from './websiteConfigForm';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { useTranslation } from 'next-i18next';
import { strIsLink } from '@fastgpt/global/common/string/tools';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useForm } from 'react-hook-form';
import { getDocPath } from '@/web/common/system/doc';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useMyStep } from '@fastgpt/web/hooks/useStep';
import MyDivider from '@fastgpt/web/components/common/MyDivider';
import React, { useState } from 'react';
import { isValidWebsiteSaveUrl } from '@fastgpt/global/core/dataset/website';
import type { UpdateDatasetBody } from '@fastgpt/global/openapi/core/dataset/api';
import {
  Box,
  Link,
  Input,
  Button,
  ModalBody,
  ModalFooter,
  Stack,
  Switch,
  FormControl,
  FormLabel,
  FormErrorMessage,
  Flex
} from '@chakra-ui/react';
import { Prompt_AgentQA } from '@fastgpt/global/core/ai/prompt/agent';
import { useContextSelector } from 'use-context-selector';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import CollectionChunkForm, { type CollectionChunkFormType } from '../Form/CollectionChunkForm';
import { type ChunkSettingsType } from '@fastgpt/global/core/dataset/type';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import { defaultFormData } from '../Import/Context';
import { computedCollectionChunkSettings } from '@fastgpt/global/core/dataset/training/utils';

export type WebsiteConfigFormType = {
  websiteConfig: NonNullable<UpdateDatasetBody['websiteConfig']>;
  chunkSettings: ChunkSettingsType;
};

const WebsiteConfigModal = ({
  onClose,
  onSuccess
}: {
  onClose: () => void;
  onSuccess: (data: WebsiteConfigFormType) => void;
}) => {
  const { t } = useTranslation();
  const { feConfigs } = useSystemStore();
  const { toast } = useToast();
  const steps = [
    {
      title: t('dataset:website_info')
    },
    {
      title: t('dataset:params_config')
    }
  ];

  const datasetDetail = useContextSelector(DatasetPageContext, (v) => v.datasetDetail);
  const websiteConfig = datasetDetail.websiteConfig;
  const chunkSettings = datasetDetail.chunkSettings;
  const [limitPath, setLimitPath] = useState(!!websiteConfig?.saveUrlPrefix);

  const {
    register: websiteInfoForm,
    handleSubmit: websiteInfoHandleSubmit,
    formState: { errors, defaultValues },
    getValues: websiteInfoGetValues
  } = useForm({
    defaultValues: {
      url: websiteConfig?.url || '',
      selector: websiteConfig?.selector || '',
      saveUrlPrefix: websiteConfig?.saveUrlPrefix ?? ''
    }
  });

  const isEdit = !!websiteConfig?.url;

  const { activeStep, goToPrevious, goToNext, MyStep } = useMyStep({
    defaultStep: 0,
    steps
  });

  const form = useForm<CollectionChunkFormType>({
    defaultValues: {
      trainingType: chunkSettings?.trainingType || defaultFormData.trainingType,

      chunkTriggerType: chunkSettings?.chunkTriggerType || defaultFormData.chunkTriggerType,
      chunkTriggerMinSize:
        chunkSettings?.chunkTriggerMinSize || defaultFormData.chunkTriggerMinSize,

      dataEnhanceCollectionName:
        chunkSettings?.dataEnhanceCollectionName || defaultFormData.dataEnhanceCollectionName,

      imageIndex: chunkSettings?.imageIndex || defaultFormData.imageIndex,
      autoIndexes: chunkSettings?.autoIndexes || defaultFormData.autoIndexes,

      chunkSettingMode: chunkSettings?.chunkSettingMode || defaultFormData.chunkSettingMode,
      chunkSplitMode: chunkSettings?.chunkSplitMode || defaultFormData.chunkSplitMode,

      paragraphChunkAIMode:
        chunkSettings?.paragraphChunkAIMode || defaultFormData.paragraphChunkAIMode,
      paragraphChunkDeep: chunkSettings?.paragraphChunkDeep || defaultFormData.paragraphChunkDeep,
      paragraphChunkMinSize:
        chunkSettings?.paragraphChunkMinSize || defaultFormData.paragraphChunkMinSize,

      chunkSize: chunkSettings?.chunkSize || defaultFormData.chunkSize,

      chunkSplitter: chunkSettings?.chunkSplitter || defaultFormData.chunkSplitter,

      indexSize: chunkSettings?.indexSize || defaultFormData.indexSize,

      qaPrompt: chunkSettings?.qaPrompt || Prompt_AgentQA.description
    }
  });

  return (
    <MyModal
      isOpen
      iconSrc="core/dataset/websiteDataset"
      title={t('common:core.dataset.website.Config')}
      onClose={onClose}
      w={'550px'}
    >
      <ModalBody w={'full'}>
        <Stack w={'75%'} marginX={'auto'}>
          <MyStep />
        </Stack>
        <MyDivider />
        {activeStep === 0 && (
          <>
            <Box
              fontSize={'xs'}
              color={'myGray.900'}
              bgColor={'blue.50'}
              padding={'4'}
              borderRadius={'8px'}
            >
              {t('common:core.dataset.website.Config Description')}
              {feConfigs?.docUrl && (
                <Link
                  href={getDocPath('/guide/dataset/websync')}
                  target="_blank"
                  textDecoration={'underline'}
                  color={'blue.700'}
                >
                  {t('common:read_course')}
                </Link>
              )}
            </Box>
            <Box mt={2}>
              <Box>{t('common:core.dataset.website.Base Url')}</Box>
              <Input
                mt={1}
                placeholder={t('common:core.dataset.collection.Website Link')}
                {...websiteInfoForm('url', {
                  required: true
                })}
              />
            </Box>
            <Box mt={3}>
              <Box>
                {t('common:core.dataset.website.Selector')}({t('common:choosable')})
              </Box>
              <Input
                mt={1}
                {...websiteInfoForm('selector')}
                placeholder="body .content #document"
              />
            </Box>
            <FormControl mt={3} isInvalid={limitPath && !!errors.saveUrlPrefix}>
              <Flex align="center" gap={2} flexWrap="wrap">
                <Flex align="center" gap={2}>
                  <FormLabel htmlFor="limitWebsitePath" m={0} fontWeight="normal">
                    {t('common:core.dataset.website.Limit Path')}
                  </FormLabel>
                  <Switch
                    id="limitWebsitePath"
                    isChecked={limitPath}
                    onChange={(event) => setLimitPath(event.target.checked)}
                  />
                </Flex>
                <MyTooltip
                  shouldWrapChildren={false}
                  closeOnClick={false}
                  placement="top-end"
                  maxW="min(360px, 90vw)"
                  label={
                    <Box overflowWrap="anywhere">
                      <Box>{t('common:core.dataset.website.Limit Path Tip')}</Box>
                      <Box mt={2}>{t('common:core.dataset.website.Limit Path Example')}</Box>
                      <Box color="green.600">
                        {t('common:core.dataset.website.Limit Path Include')}
                      </Box>
                      <Box>{t('common:core.dataset.website.Limit Path Exclude')}</Box>
                    </Box>
                  }
                >
                  <Button
                    type="button"
                    ml="auto"
                    variant="link"
                    h="auto"
                    minH="auto"
                    color="primary.600"
                    fontSize="inherit"
                    fontWeight="normal"
                  >
                    {t('common:core.dataset.website.View Example')}
                  </Button>
                </MyTooltip>
              </Flex>
              {limitPath && (
                <>
                  <Input
                    mt={1}
                    aria-label={t('common:core.dataset.website.Limit Path')}
                    placeholder="https://docs.example.com/hap"
                    {...websiteInfoForm('saveUrlPrefix', {
                      validate: (value, fields) => isValidWebsiteSaveUrl(fields.url, value)
                    })}
                  />
                  <FormErrorMessage>
                    {t('common:core.dataset.website.Limit Path Invalid')}
                  </FormErrorMessage>
                </>
              )}
            </FormControl>
          </>
        )}
        {activeStep === 1 && <CollectionChunkForm form={form} />}
      </ModalBody>
      <ModalFooter>
        {activeStep === 0 && (
          <>
            <Button variant={'whiteBase'} onClick={onClose}>
              {t('common:Close')}
            </Button>
            <Button
              ml={2}
              onClick={websiteInfoHandleSubmit((data) => {
                if (!data.url) return;
                // check is link
                if (!strIsLink(data.url)) {
                  return toast({
                    status: 'warning',
                    title: t('common:link.UnValid')
                  });
                }
                goToNext();
              })}
            >
              {t('common:next_step')}
            </Button>
          </>
        )}
        {activeStep === 1 && (
          <>
            <Button variant={'whiteBase'} onClick={goToPrevious}>
              {t('common:last_step')}
            </Button>
            <PopoverConfirm
              Trigger={<Button ml={2}>{t('common:core.dataset.website.Start Sync')}</Button>}
              content={
                isEdit
                  ? t('common:core.dataset.website.Confirm Update Tips')
                  : t('common:core.dataset.website.Confirm Create Tips')
              }
              onConfirm={() =>
                form.handleSubmit((data) =>
                  onSuccess({
                    websiteConfig: buildWebsiteConfigUpdate(websiteInfoGetValues(), {
                      limitPath,
                      initialPrefix: defaultValues?.saveUrlPrefix
                    }),
                    chunkSettings: computedCollectionChunkSettings({
                      ...data,
                      llmModel: datasetDetail.agentModel,
                      vectorModel: datasetDetail.vectorModel
                    })
                  })
                )()
              }
            />
          </>
        )}
      </ModalFooter>
    </MyModal>
  );
};

export default WebsiteConfigModal;

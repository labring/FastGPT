import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { Box, Button, Flex, HStack, Input, Switch, Textarea } from '@chakra-ui/react';
import { AppTemplateTypeEnum, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { useSelectFile } from '@fastgpt/web/common/file/hooks/useSelectFile';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import MySelect from '@fastgpt/web/components/common/MySelect';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import type { DragEvent } from 'react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { delTemplate, postCreateTemplate, putUpdateTemplate } from '@/web/admin/app/templates/api';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import FillRowTabs from '@fastgpt/web/components/common/Tabs/FillRowTabs';
import {
  isKnownAppTemplateUserGuideType,
  isKnownAppType,
  type AppTemplateSchemaType,
  type AppTypeRead,
  type TemplateTypeSchemaType
} from '@fastgpt/global/core/app/type';
import dynamic from 'next/dynamic';
import { getAppType } from '@fastgpt/global/core/app/utils';
import { getUploadAvatarPresignedUrl } from '@/web/common/file/api';
import { useUploadAvatar } from '@fastgpt/web/common/file/hooks/useUploadAvatar';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import LeftRadio from '@fastgpt/web/components/common/Radio/LeftRadio';
import MultipleSelect from '@fastgpt/web/components/common/MySelect/MultipleSelect';
import { UserTagsEnum } from '@fastgpt/global/support/user/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  CreateTemplateBodySchema,
  type CreateTemplateBodyType,
  type UpdateTemplateBodyType
} from '@fastgpt/global/openapi/admin/app/templates/api';

/**
 * 计算模板保存时的 experienceUrl 补丁与合法性：
 * 编辑态仅在实际改动时校验并提交，避免覆盖社区模板继承地址或因存量旧值阻塞保存其他字段；主动清空显式传空串。
 */
export const resolveTemplateExperienceUrlPatch = ({
  isEdit,
  initialExperienceUrl,
  inputExperienceUrl
}: {
  isEdit: boolean;
  initialExperienceUrl?: string;
  inputExperienceUrl?: string;
}):
  | { valid: false }
  | { valid: true; include: false }
  | { valid: true; include: true; value: string } => {
  const initial = (initialExperienceUrl ?? '').trim();
  const current = (inputExperienceUrl ?? '').trim();

  if (isEdit && current === initial) return { valid: true, include: false };
  if (current === '') {
    return isEdit ? { valid: true, include: true, value: '' } : { valid: true, include: false };
  }
  if (!isValidHttpUrl(current)) return { valid: false };
  return { valid: true, include: true, value: current };
};

const serializeTemplateWorkflow = (workflow: unknown): string => {
  try {
    return JSON.stringify(workflow, null, 2) ?? '';
  } catch {
    return '';
  }
};

const isSameStringArray = (a?: readonly string[], b?: readonly string[]) => {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, index) => item === right[index]);
};

const isSameTemplateUserGuide = (
  current: AppTemplateSchemaType['userGuide'],
  initial: AppTemplateSchemaType['userGuide']
) => {
  const currentContent = current?.content ?? '';
  const initialContent = initial?.content ?? '';
  const currentLink = current?.link ?? '';
  const initialLink = initial?.link ?? '';
  const currentType = current?.type;
  const initialType = initial?.type;

  // 原模板未配置指引且表单既未主动选择指引类型也未输入内容时，视为未改动。
  if (!initial && !currentType && !currentContent && !currentLink) {
    return true;
  }

  return (
    currentType === initialType && currentContent === initialContent && currentLink === initialLink
  );
};

type ParsedTemplateWorkflowResult =
  | { ok: false; errorKey: string }
  | {
      ok: true;
      type: AppTypeEnum.simple | AppTypeEnum.workflow | AppTypeEnum.workflowTool;
      workflow: CreateTemplateBodyType['workflow'];
    };

/**
 * 解析并校验模板编排 JSON：
 * 统一用于预览类型识别与创建/更新提交，拒绝空文本、非法 JSON、非纯对象（如 `123`/`null`/数组）、
 * 不符合模板工作流契约的对象及无法识别为受支持类型的配置，彻底消除 `as` 强转与 `getAppType` 非对象崩溃。
 */
export const parseTemplateWorkflowConfig = (workflowStr: string): ParsedTemplateWorkflowResult => {
  if (!workflowStr.trim()) {
    return { ok: false, errorKey: i18nT('admin:please_upload_the_configuration_file_first') };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(workflowStr);
  } catch {
    return { ok: false, errorKey: i18nT('admin:invalid_configuration_file_json') };
  }

  if (!isPlainRecord(raw)) {
    return { ok: false, errorKey: i18nT('admin:invalid_configuration_file_json') };
  }

  const parsedWorkflow = CreateTemplateBodySchema.shape.workflow.safeParse(raw);
  if (!parsedWorkflow.success) {
    return { ok: false, errorKey: i18nT('admin:invalid_configuration_file_json') };
  }

  const detectedType = getAppType(parsedWorkflow.data);
  if (!detectedType) {
    return { ok: false, errorKey: i18nT('admin:app_type_not_recognized') };
  }

  return {
    ok: true,
    type: detectedType,
    workflow: parsedWorkflow.data
  };
};

/**
 * 计算模板配置弹窗当前应展示的应用类型：
 * - 系统插件模板或编辑态原始类型为未知的模板始终回显原始 `type`；
 * - 编辑态编排文本未修改（含修改后撤销恢复原值）时直接回显模板原始 `type`；
 * - 新建或编辑态修改编排文本时复用 `parseTemplateWorkflowConfig` 识别，失败返回空串。
 */
export const resolveTemplatePreviewType = ({
  isEdit,
  isPluginSystemTemplate,
  originalType,
  initialWorkflowStr,
  workflowStr
}: {
  isEdit: boolean;
  isPluginSystemTemplate: boolean;
  originalType: AppTypeRead;
  initialWorkflowStr: string;
  workflowStr: string;
}): AppTypeRead | '' => {
  if (isPluginSystemTemplate || (isEdit && !isKnownAppType(originalType))) {
    return originalType;
  }
  if (isEdit && workflowStr === initialWorkflowStr) {
    return originalType;
  }

  const parsed = parseTemplateWorkflowConfig(workflowStr);
  return parsed.ok ? parsed.type : '';
};

type TemplateSubmitPayloadResult =
  | { ok: false; errorKey: string }
  | { ok: true; mode: 'create'; body: CreateTemplateBodyType }
  | { ok: true; mode: 'update'; body: UpdateTemplateBodyType };

/**
 * 构造模板创建或增量更新请求体：
 * - 编辑态严格遵循增量语义，仅提交相对 `defaultForm` 实际修改的字段，避免把未知模板 `type`、
 *   未知 `userGuide`（如 `video`）、已被读边界过滤的标签或未改动的 `workflow` 覆写为默认值；
 * - 原始 `type` 为未知类型的模板禁止替换 `workflow` / 重算 `type`。
 */
export const buildTemplateSubmitPayload = ({
  isEdit,
  isPluginSystemTemplate,
  defaultForm,
  data,
  initialWorkflowStr,
  workflowStr
}: {
  isEdit: boolean;
  isPluginSystemTemplate: boolean;
  defaultForm: AppTemplateSchemaType;
  data: TemplateFormType;
  initialWorkflowStr: string;
  workflowStr: string;
}): TemplateSubmitPayloadResult => {
  const experienceUrlPatch = resolveTemplateExperienceUrlPatch({
    isEdit,
    initialExperienceUrl: defaultForm.experienceUrl,
    inputExperienceUrl: data.experienceUrl
  });
  if (!experienceUrlPatch.valid) {
    return { ok: false, errorKey: i18nT('admin:experience_url_invalid') };
  }

  if (!isEdit) {
    const parsedWorkflow = parseTemplateWorkflowConfig(workflowStr);
    if (!parsedWorkflow.ok) {
      return parsedWorkflow;
    }

    const createGuideType = data.userGuide?.type ?? 'markdown';
    if (!isKnownAppTemplateUserGuideType(createGuideType)) {
      return { ok: false, errorKey: i18nT('app:unknown_app_type_tip') };
    }

    return {
      ok: true,
      mode: 'create',
      body: {
        isActive: data.isActive,
        isPromoted: data.isPromoted,
        promoteTags: data.promoteTags,
        hideTags: data.hideTags,
        recommendText: data.recommendText,
        ...(experienceUrlPatch.include ? { experienceUrl: experienceUrlPatch.value } : {}),
        name: data.name,
        intro: data.intro,
        avatar: data.avatar,
        tags: data.tags,
        author: data.author,
        type: parsedWorkflow.type,
        userGuide: {
          type: createGuideType,
          content: data.userGuide?.content ?? '',
          link: data.userGuide?.link ?? ''
        },
        workflow: parsedWorkflow.workflow
      }
    };
  }

  const updateBody: UpdateTemplateBodyType = {
    templateId: data.templateId
  };

  if (data.isActive !== defaultForm.isActive) {
    updateBody.isActive = data.isActive;
  }
  if (data.isPromoted !== defaultForm.isPromoted) {
    updateBody.isPromoted = data.isPromoted;
  }
  if (!isSameStringArray(data.promoteTags, defaultForm.promoteTags)) {
    updateBody.promoteTags = data.promoteTags;
  }
  if (!isSameStringArray(data.hideTags, defaultForm.hideTags)) {
    updateBody.hideTags = data.hideTags;
  }
  if ((data.recommendText ?? '') !== (defaultForm.recommendText ?? '')) {
    updateBody.recommendText = data.recommendText;
  }
  if (experienceUrlPatch.include) {
    updateBody.experienceUrl = experienceUrlPatch.value;
  }

  if (!isPluginSystemTemplate) {
    if (data.name !== defaultForm.name) {
      updateBody.name = data.name;
    }
    if ((data.intro ?? '') !== (defaultForm.intro ?? '')) {
      updateBody.intro = data.intro;
    }
    if ((data.avatar ?? '') !== (defaultForm.avatar ?? '')) {
      updateBody.avatar = data.avatar;
    }
    if ((data.author ?? '') !== (defaultForm.author ?? '')) {
      updateBody.author = data.author;
    }
    if (!isSameStringArray(data.tags, defaultForm.tags)) {
      updateBody.tags = data.tags;
    }

    if (!isSameTemplateUserGuide(data.userGuide, defaultForm.userGuide)) {
      const nextGuideType =
        data.userGuide?.type ?? (!defaultForm.userGuide ? 'markdown' : undefined);
      if (!isKnownAppTemplateUserGuideType(nextGuideType)) {
        return { ok: false, errorKey: i18nT('app:unknown_app_type_tip') };
      }
      updateBody.userGuide = {
        type: nextGuideType,
        content: data.userGuide?.content ?? '',
        link: data.userGuide?.link ?? ''
      };
    }

    const isWorkflowModified = workflowStr !== initialWorkflowStr;
    if (isWorkflowModified) {
      // 原始类型为未知类型的模板禁止在旧版后台替换配置或改写类型。
      if (!isKnownAppType(defaultForm.type)) {
        return { ok: false, errorKey: i18nT('admin:app_type_not_recognized') };
      }
      const parsedWorkflow = parseTemplateWorkflowConfig(workflowStr);
      if (!parsedWorkflow.ok) {
        return parsedWorkflow;
      }
      updateBody.type = parsedWorkflow.type;
      updateBody.workflow = parsedWorkflow.workflow;
    }
  }

  return {
    ok: true,
    mode: 'update',
    body: updateBody
  };
};

export const defaultTemplate: AppTemplateSchemaType = {
  templateId: '',
  name: '',
  intro: '',
  avatar: '',
  author: '',
  tags: [AppTemplateTypeEnum.writing],
  type: AppTypeEnum.workflow,
  isActive: true,
  isPromoted: false,
  promoteTags: [],
  hideTags: [],
  recommendText: '',
  experienceUrl: '',
  userGuide: {
    type: 'markdown',
    content: '',
    link: ''
  },
  workflow: {
    nodes: [],
    edges: []
  }
};

export const appTypeMap = {
  [AppTypeEnum.chatAgent]: '对话 Agent V2',
  [AppTypeEnum.simple]: '对话 Agent',
  [AppTypeEnum.workflow]: '工作流 Agent',
  [AppTypeEnum.workflowTool]: '工作流工具',
  [AppTypeEnum.toolFolder]: '文件夹',
  [AppTypeEnum.folder]: '文件夹',
  [AppTypeEnum.mcpToolSet]: 'MCP 工具集',
  [AppTypeEnum.tool]: 'MCP工具',
  [AppTypeEnum.httpToolSet]: 'HTTP 工具集',
  [AppTypeEnum.hidden]: '隐藏',

  [AppTypeEnum.httpPlugin]: 'HTTP 插件'
};

type TemplateFormType = Omit<AppTemplateSchemaType, 'workflow' | 'type'> & {
  type: AppTypeRead | '';
};

const TemplateConfigModal = ({
  defaultForm = defaultTemplate,
  templateTypes = [],
  onSuccess,
  onClose
}: {
  defaultForm: AppTemplateSchemaType;
  templateTypes: TemplateTypeSchemaType[];
  onClose: () => void;
  onSuccess: () => void;
}) => {
  const { toast } = useToast();
  const { t } = useSafeTranslation();
  const { isPc } = useSystem();
  const [isDragging, setIsDragging] = useState(false);
  const initialWorkflowStr = useMemo(
    () => serializeTemplateWorkflow(defaultForm.workflow),
    [defaultForm.workflow]
  );
  const [workflowStr, setWorkflowStr] = useState(initialWorkflowStr);

  const { register, setValue, watch, handleSubmit } = useForm<TemplateFormType>({
    defaultValues: defaultForm
  });

  const avatar = watch('avatar');
  const templateId = watch('templateId');
  const rawUserGuideType = watch('userGuide.type');
  const isUnknownUserGuideType =
    rawUserGuideType !== undefined && !isKnownAppTemplateUserGuideType(rawUserGuideType);
  const userGuideType = isUnknownUserGuideType ? '' : (rawUserGuideType ?? 'markdown');
  const tags = watch('tags');
  const isPromoted = watch('isPromoted');
  const intro = watch('intro');
  const recommendText = watch('recommendText');
  const experienceUrl = watch('experienceUrl');
  const promoteTags = watch('promoteTags') || [];
  const hideTags = watch('hideTags') || [];

  // Prepare user tags list for MultipleSelect
  const userTagsList = Object.values(UserTagsEnum).map((tag) => ({
    label: tag,
    value: tag
  }));

  const source = templateId.split('-')[0];
  const isCommunity = source === AppToolSourceEnum.community;
  const isEdit = !!defaultForm.templateId;
  const isPluginSystemTemplate = isEdit && isCommunity;
  const isUnknownOriginalType = isEdit && !isKnownAppType(defaultForm.type);
  const templateType = tags.find((tag) => tag !== AppTemplateTypeEnum.recommendation);
  const templateTypeName = templateTypes.find(
    (templateTypeItem) => templateTypeItem.typeId === templateType
  )?.typeName;

  const afterUploadAvatar = useCallback(
    (avatar: string) => {
      setValue('avatar', avatar);
    },
    [setValue]
  );
  const { Component: AvatarUploader, handleFileSelectorOpen } = useUploadAvatar(
    getUploadAvatarPresignedUrl,
    {
      onSuccess: afterUploadAvatar
    }
  );

  const { File: ConfigFile, onOpen: onOpenSelectConfigFile } = useSelectFile({
    fileType: 'json',
    multiple: false
  });

  const readJSONFile = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        if (!file.name.endsWith('.json')) {
          toast({
            title: t('admin:select_json_file'),
            status: 'error'
          });
          return;
        }
        if (e.target) {
          setWorkflowStr(e.target.result as string);
        }
      };
      reader.readAsText(file);
    },
    // t 在切换语言时引用会变，缺失会捕获旧语言的 toast 文案
    [toast, t]
  );

  const handleDragEnter = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (isUnknownOriginalType) return;
      setIsDragging(true);
    },
    [isUnknownOriginalType]
  );

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragging(false);
      if (isUnknownOriginalType) return;
      const file = e.dataTransfer.files[0];
      if (file) readJSONFile(file);
    },
    [isUnknownOriginalType, readJSONFile]
  );

  const onSelectConfigFile = useCallback(
    async (e: File[]) => {
      if (isUnknownOriginalType) return;
      const file = e[0];
      if (file) readJSONFile(file);
    },
    [isUnknownOriginalType, readJSONFile]
  );

  const { ConfirmModal: DeleteConfirmModal, openConfirm: openDeleteConfirm } = useConfirm({
    type: 'delete',
    content: t('admin:confirm_delete_template')
  });

  const { runAsync: onDelete } = useRequest(delTemplate, {
    onSuccess() {
      toast({
        title: t('admin:deleted'),
        status: 'success'
      });
      onSuccess();
      onClose();
    }
  });

  const { runAsync: onSubmit, loading } = useRequest(
    async (data: TemplateFormType) => {
      const result = buildTemplateSubmitPayload({
        isEdit,
        isPluginSystemTemplate,
        defaultForm,
        data,
        initialWorkflowStr,
        workflowStr
      });
      if (!result.ok) {
        return Promise.reject(t(result.errorKey));
      }

      if (result.mode === 'update') {
        await putUpdateTemplate(result.body);
      } else {
        await postCreateTemplate(result.body);
      }
    },
    {
      successToast: isEdit ? '模板更新成功' : '模板创建成功',
      onSuccess: () => {
        onSuccess();
        onClose();
      }
    }
  );

  const previewType = useMemo(
    () =>
      resolveTemplatePreviewType({
        isEdit,
        isPluginSystemTemplate,
        originalType: defaultForm.type,
        initialWorkflowStr,
        workflowStr
      }),
    [defaultForm.type, initialWorkflowStr, isEdit, isPluginSystemTemplate, workflowStr]
  );

  useEffect(() => {
    setWorkflowStr(initialWorkflowStr);
  }, [initialWorkflowStr]);

  useEffect(() => {
    setValue('type', previewType);
  }, [previewType, setValue]);

  return (
    <MyModal
      isOpen
      isCentered
      title={t('admin:template_config')}
      maxW={isPluginSystemTemplate ? ['90vw', '520px'] : ['90vw', '900px']}
      w={'100%'}
      position={'relative'}
      footerStyles={{ justifyContent: 'space-between' }}
      footer={
        <>
          {isEdit && !isCommunity ? (
            <Button
              variant={'transparentDanger'}
              color={'red.600'}
              onClick={() => {
                return openDeleteConfirm({
                  onConfirm: () => onDelete({ id: defaultForm.templateId })
                })();
              }}
            >
              {t('admin:delete')}
            </Button>
          ) : (
            <Box />
          )}
          <Flex>
            <Button onClick={onClose} variant={'whiteBase'} mr={3}>
              {t('admin:cancel')}
            </Button>
            <Button isLoading={loading} onClick={handleSubmit(onSubmit)}>
              {t('admin:confirm')}
            </Button>
          </Flex>
        </>
      }
    >
      <Flex w={'full'} gap={8} minH={isPluginSystemTemplate ? 'auto' : 560} flexShrink={0}>
        <Flex flexDirection={'column'} gap={6} w={'full'}>
          {isPluginSystemTemplate ? (
            <Box>
              <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'}>
                {t('admin:template_info')}
              </Box>
              <Box mt={2} p={3} border={'1px solid'} borderColor={'myGray.200'} borderRadius={'md'}>
                <Flex alignItems={'center'}>
                  <Avatar
                    flexShrink={0}
                    src={avatar}
                    w={['36px', '40px']}
                    h={['36px', '40px']}
                    borderRadius={'md'}
                  />
                  <Box flex={1} minW={0} ml={3}>
                    <Flex alignItems={'center'} gap={2}>
                      <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} noOfLines={1}>
                        {watch('name')}
                      </Box>
                      <Box
                        flexShrink={0}
                        px={2}
                        py={'1px'}
                        borderRadius={'sm'}
                        bg={'myGray.100'}
                        color={'myGray.600'}
                        fontSize={'xs'}
                      >
                        {t('admin:system')}
                      </Box>
                    </Flex>
                    <Box color={'myGray.500'} fontSize={'xs'} mt={1} noOfLines={2}>
                      {intro || '暂无介绍'}
                    </Box>
                  </Box>
                </Flex>
                <Flex mt={3} gap={2} flexWrap={'wrap'}>
                  <Box
                    px={2}
                    py={1}
                    borderRadius={'sm'}
                    bg={'myGray.100'}
                    color={'myGray.600'}
                    fontSize={'xs'}
                  >
                    {templateTypeName ? t(templateTypeName) : '未分类'}
                  </Box>
                  <Box
                    px={2}
                    py={1}
                    borderRadius={'sm'}
                    bg={'myGray.100'}
                    color={'myGray.600'}
                    fontSize={'xs'}
                  >
                    {isKnownAppType(previewType) ? appTypeMap[previewType] : '未识别到应用属性'}
                  </Box>
                </Flex>
              </Box>
            </Box>
          ) : (
            <Box>
              <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'}>
                {t('common:avatar_and_name')}
              </Box>
              <Flex mt={2} alignItems={'center'}>
                <MyTooltip label={t('common:set_avatar')}>
                  {avatar ? (
                    <Avatar
                      flexShrink={0}
                      src={avatar}
                      w={['28px', '36px']}
                      h={['28px', '36px']}
                      borderRadius={'md'}
                      cursor={'pointer'}
                      onClick={handleFileSelectorOpen}
                    />
                  ) : (
                    <Box
                      w={['28px', '36px']}
                      h={['28px', '36px']}
                      cursor={'pointer'}
                      borderRadius={'md'}
                      border={'1px dashed'}
                      borderColor={'myGray.300'}
                      color={'myGray.500'}
                      display={'flex'}
                      alignItems={'center'}
                      justifyContent={'center'}
                      _hover={{ color: 'primary.600', borderColor: 'primary.300' }}
                      onClick={handleFileSelectorOpen}
                    >
                      <MyIcon name="export" w={'16px'} h={'16px'} />
                    </Box>
                  )}
                </MyTooltip>
                <Input
                  flex={1}
                  ml={3}
                  autoFocus
                  placeholder={t('admin:enter_the_template_name')}
                  {...register('name', {
                    required: '应用名不能为空'
                  })}
                />
              </Flex>
            </Box>
          )}
          <Box>
            <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} mb={2}>
              {t('admin:display_card')}
            </Box>
            <LeftRadio
              list={[
                {
                  title: t('admin:featured_apps'),
                  value: true,
                  children: <Box as="img" src="/imgs/app/templatePromoted.svg" w="100%" />
                },
                {
                  title: t('admin:simple_app'),
                  value: false,
                  children: <Box as="img" src="/imgs/app/templatePreview.svg" w="100%" />
                }
              ]}
              value={isPromoted ?? false}
              onChange={(e) => setValue('isPromoted', e)}
              gridTemplateColumns={'repeat(2, 1fr)'}
            />
          </Box>
          <Box>
            <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} mb={2}>
              {t('admin:experience_url')}
            </Box>
            <Input
              value={experienceUrl ?? ''}
              onChange={(e) => setValue('experienceUrl', e.target.value)}
              placeholder={t('admin:experience_url_placeholder')}
            />
          </Box>
          {/* 介绍/推荐语 */}
          {isPromoted ? (
            <Box>
              <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} mb={2}>
                {t('admin:recommendation_copy')}
              </Box>
              <Input
                value={recommendText || ''}
                onChange={(e) => setValue('recommendText', e.target.value)}
                maxLength={16}
                placeholder={'为这个模板添加一个推荐语（16字以内）'}
              />
            </Box>
          ) : isPluginSystemTemplate ? null : (
            <Box>
              <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} mb={2}>
                {t('admin:intro')}
              </Box>
              <Textarea
                value={intro || ''}
                onChange={(e) => setValue('intro', e.target.value)}
                maxLength={100}
                placeholder={'为这个模板添加一个介绍（100字以内）'}
              />
            </Box>
          )}
          {!isPluginSystemTemplate && (
            <HStack>
              <Box color={'myGray.900'} flex={'0 0 140px'} fontSize={'sm'} fontWeight={'medium'}>
                {t('admin:attribute')}
              </Box>
              <Box flex={1}>
                <MySelect
                  value={templateType}
                  list={templateTypes.map((templateType) => ({
                    label: t(templateType.typeName),
                    value: templateType.typeId
                  }))}
                  onChange={(e) => {
                    setValue('tags', [e as any]);
                  }}
                />
              </Box>
            </HStack>
          )}
          <HStack>
            <Box color={'myGray.900'} flex={1} fontSize={'sm'} fontWeight={'medium'}>
              {t('admin:enabled')}
            </Box>
            <Switch {...register('isActive')} />
          </HStack>
          <Box>
            <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} mb={2}>
              {t('admin:recommendation_tags')}
            </Box>
            <Box color={'myGray.500'} fontSize={'xs'} mb={2}>
              {'拥有以下标签的用户会看到"推荐"标识'}
            </Box>
            <MultipleSelect
              list={userTagsList}
              value={promoteTags}
              onSelect={(val) => setValue('promoteTags', val)}
              placeholder={t('admin:select_user_tags')}
              w={'100%'}
            />
          </Box>
          <Box>
            <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} mb={2}>
              {t('admin:hide_tags')}
            </Box>
            <Box color={'myGray.500'} fontSize={'xs'} mb={2}>
              {t('admin:users_with_the_following_tags_will_not_see_this_template_at')}
            </Box>
            <MultipleSelect
              list={userTagsList}
              value={hideTags}
              onSelect={(val) => setValue('hideTags', val)}
              placeholder={t('admin:select_user_tags')}
              w={'100%'}
            />
          </Box>
        </Flex>
        {!isPluginSystemTemplate && (
          <Flex w={'full'} flexDirection={'column'} gap={6}>
            <HStack>
              {isDragging ? (
                <Flex
                  align={'center'}
                  justify={'center'}
                  w={'full'}
                  h={'136px'}
                  borderRadius={'md'}
                  border={'1px dashed'}
                  borderColor={'myGray.400'}
                  onDragEnter={handleDragEnter}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleDrop}
                  onDragLeave={handleDragLeave}
                >
                  <Flex align={'center'} justify={'center'} flexDir={'column'} gap={'0.62rem'}>
                    <MyIcon name={'configmap'} w={'1.5rem'} color={'myGray.500'} />
                    <Box color={'myGray.600'} fontSize={'mini'}>
                      {t('admin:the_file_will_overwrite_the_current_content')}
                    </Box>
                  </Flex>
                </Flex>
              ) : (
                <Box w={'full'}>
                  <Flex justify={'space-between'} align={'center'} mb={2}>
                    <Box fontSize={'sm'} fontWeight={'500'}>
                      {t('admin:config_file')}
                    </Box>
                    <Button
                      onClick={onOpenSelectConfigFile}
                      variant={'whiteBase'}
                      p={0}
                      isDisabled={isUnknownOriginalType}
                    >
                      <Flex
                        px={'14px'}
                        color={'myGray.600'}
                        fontSize={'mini'}
                        h={'30px'}
                        alignItems={'center'}
                        gap={1.5}
                      >
                        <MyIcon name={'file/uploadFile'} w={'1rem'} />
                        {t('admin:upload_file')}
                      </Flex>
                    </Button>
                  </Flex>
                  <Box
                    onDragEnter={handleDragEnter}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={handleDrop}
                    onDragLeave={handleDragLeave}
                  >
                    <Textarea
                      border={'1px solid'}
                      borderRadius={'md'}
                      borderColor={'myGray.200'}
                      value={workflowStr}
                      placeholder={isPc ? '粘贴配置或拖入 JSON 文件' : '粘贴配置'}
                      rows={4}
                      minH={'100px'}
                      isReadOnly={isUnknownOriginalType}
                      isDisabled={isUnknownOriginalType}
                      onChange={(e) => {
                        if (isUnknownOriginalType) return;
                        setWorkflowStr(e.target.value);
                      }}
                    />
                  </Box>
                </Box>
              )}
            </HStack>
            <HStack>
              <Flex color={'myGray.900'} flex={1} fontSize={'sm'} fontWeight={'medium'}>
                <Box>{t('admin:app_type')}</Box>
                <Box color={'myGray.500'}>{'(自动识别)'}</Box>
              </Flex>
              <Flex fontSize={'sm'} fontWeight={'medium'}>
                {isKnownAppType(previewType) ? appTypeMap[previewType] : '未识别到应用属性'}
              </Flex>
            </HStack>
            <Box>
              <Flex mb={'9px'} alignItems={'center'}>
                <Box color={'myGray.900'} fontSize={'sm'} fontWeight={'medium'} flex={1}>
                  {t('admin:documentation')}
                </Box>
                <FillRowTabs
                  list={[
                    { label: t('admin:text_short'), value: 'markdown' },
                    { label: t('admin:link'), value: 'link' }
                  ]}
                  value={userGuideType}
                  onChange={(e) => setValue('userGuide.type', e as 'markdown' | 'link')}
                  py={'3px'}
                  px={2}
                />
              </Flex>
              {isUnknownUserGuideType ? (
                <Box
                  p={3}
                  border={'1px solid'}
                  borderColor={'myGray.200'}
                  borderRadius={'md'}
                  bg={'myGray.50'}
                  color={'myGray.600'}
                  fontSize={'xs'}
                >
                  {t('app:unknown_app_type_tip')}
                </Box>
              ) : userGuideType === 'markdown' ? (
                <Textarea
                  {...register('userGuide.content')}
                  placeholder={'使用 markdown 语法'}
                  minH={'294px'}
                />
              ) : (
                <Input {...register('userGuide.link')} placeholder={'请输入链接'} />
              )}
            </Box>
          </Flex>
        )}
      </Flex>

      <ConfigFile onSelect={onSelectConfigFile} />
      <AvatarUploader />
      <DeleteConfirmModal />
    </MyModal>
  );
};

export default dynamic(() => Promise.resolve(TemplateConfigModal), {
  ssr: false
});

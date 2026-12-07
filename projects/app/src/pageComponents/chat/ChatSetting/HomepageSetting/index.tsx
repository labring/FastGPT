import {
  Switch,
  Box,
  Button,
  Flex,
  Grid,
  IconButton,
  Input,
  useDisclosure
} from '@chakra-ui/react';
import { useTranslation } from 'react-i18next';
import MyInput from '@/components/MyInput';
import { useCallback, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { updateChatSetting } from '@/web/core/chat/api';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import ImageUpload from '@/pageComponents/chat/ChatSetting/ImageUpload';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import ToolSelectModal from '@/pageComponents/chat/ChatSetting/ToolSelectModal';
import type { FlowNodeTemplateType } from '@fastgpt/global/core/workflow/type/node';
import Avatar from '@fastgpt/web/components/common/Avatar';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { useMount } from 'ahooks';
import { useContextSelector } from 'use-context-selector';
import { ChatPageContext } from '@/web/core/chat/context/chatPageContext';
import {
  DEFAULT_LOGO_BANNER_COLLAPSED_URL,
  DEFAULT_LOGO_BANNER_URL
} from '@/pageComponents/chat/constants';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import dynamic from 'next/dynamic';
import type { ChatSettingType } from '@fastgpt/global/core/chat/setting/type';
import { getToolIdentityKey } from '@fastgpt/global/core/app/tool/utils';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { MAX_QUICK_APP_COUNT } from './constants';

const AddQuickAppModal = dynamic(
  () => import('@/pageComponents/chat/ChatSetting/HomepageSetting/AddQuickAppModal')
);

type Props = {
  Header: React.FC<{ children?: React.ReactNode }>;
  onDiagramShow: (show: boolean) => void;
};

const HomepageSetting = ({ Header, onDiagramShow }: Props) => {
  const { isPc } = useSystem();
  const { t } = useTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();

  const chatSettings = useContextSelector(ChatPageContext, (v) => v.chatSettings);
  const refreshChatSetting = useContextSelector(ChatPageContext, (v) => v.refreshChatSetting);

  const chatSettings2Form = useCallback(
    (data?: ChatSettingType) => {
      return {
        enableHome: data?.enableHome,
        slogan: data?.slogan || t('chat:setting.home.slogan.default'),
        dialogTips: data?.dialogTips || t('chat:setting.home.dialogue_tips.default'),
        homeTabTitle: data?.homeTabTitle || 'FastGPT',
        selectedTools: data?.selectedTools || [],
        wideLogoUrl: data?.wideLogoUrl,
        squareLogoUrl: data?.squareLogoUrl,
        quickAppList: data?.quickAppList || []
      };
    },
    [t]
  );

  const { register, handleSubmit, reset, setValue, watch } = useForm<ChatSettingType>({
    defaultValues: chatSettings2Form(chatSettings)
  });

  const wideLogoUrl = watch('wideLogoUrl');
  const squareLogoUrl = watch('squareLogoUrl');
  const formQuickApps = watch('quickAppList');

  const upsertedToolsRef = useRef<
    Map<string, { pluginId: string; source?: string; inputs: Record<string, any> }>
  >(new Map());
  const removedToolsRef = useRef<Map<string, { pluginId: string; source?: string }>>(new Map());
  const isSavingRef = useRef(false);

  const resetToolPatches = useCallback(() => {
    upsertedToolsRef.current.clear();
    removedToolsRef.current.clear();
  }, []);

  useMount(async () => {
    resetToolPatches();
    reset(chatSettings2Form(await refreshChatSetting()));
  });

  const [toolSelectModalOpen, setToolSelectModalOpen] = useState(false);
  const selectedTools = watch('selectedTools');

  const handleAddTool = useCallback(
    async (tool: FlowNodeTemplateType) => {
      if (isSavingRef.current) return;
      const toolKey = getToolIdentityKey(tool.pluginId, tool.source);
      if (!selectedTools.some((t) => getToolIdentityKey(t.pluginId, t.source) === toolKey)) {
        const inputs =
          tool.inputs?.reduce(
            (acc, input) => {
              acc[input.key] = input.value;
              return acc;
            },
            {} as Record<`${NodeInputKeyEnum}` | string, any>
          ) ?? {};
        const next = [
          ...selectedTools,
          {
            name: tool.name,
            pluginId: tool.pluginId || '',
            source: tool.source,
            avatar: tool.avatar,
            inputs
          }
        ];
        upsertedToolsRef.current.set(toolKey, {
          pluginId: tool.pluginId || '',
          source: tool.source,
          inputs
        });
        removedToolsRef.current.delete(toolKey);
        setValue('selectedTools', next);
      }
    },
    [selectedTools, setValue]
  );
  const handleRemoveToolById = useCallback(
    (toolId?: string, source?: string) => {
      if (isSavingRef.current || !toolId) return;
      const toolKey = getToolIdentityKey(toolId, source);
      const next = selectedTools.filter(
        (t) => getToolIdentityKey(t.pluginId, t.source) !== toolKey
      );
      upsertedToolsRef.current.delete(toolKey);
      removedToolsRef.current.set(toolKey, { pluginId: toolId, source });
      setValue('selectedTools', next);
    },
    [selectedTools, setValue]
  );

  const { runAsync: saveChatSetting, loading: isSaving } = useRequest(
    async (values: ChatSettingType) => {
      if (isSavingRef.current) return;
      isSavingRef.current = true;
      setToolSelectModalOpen(false);
      try {
        const { quickAppList, selectedTools: _selectedTools, ...params } = values;
        const upsert = Array.from(upsertedToolsRef.current.values());
        const remove = Array.from(removedToolsRef.current.values());
        await updateChatSetting({
          ...params,
          quickAppIds: quickAppList.map((q) => q._id),
          ...(upsert.length > 0 || remove.length > 0
            ? { selectedToolsPatch: { upsert, remove } }
            : {})
        });
        resetToolPatches();
        const latest = await refreshChatSetting();
        // 仅同步保存期间已锁定的工具列表，避免整表 reset 撤销用户在刷新返回前对其他字段的新编辑
        setValue('selectedTools', latest?.selectedTools || []);
      } finally {
        isSavingRef.current = false;
      }
    },
    {
      successToast: t('chat:setting.save_success')
    }
  );

  const onSubmit = useCallback(
    (values: ChatSettingType) => {
      if (values.quickAppList.length > MAX_QUICK_APP_COUNT) {
        toast({
          status: 'warning',
          title: t('chat:setting.home.quick_apps.over_limit', { max: MAX_QUICK_APP_COUNT })
        });
        return;
      }
      return saveChatSetting(values);
    },
    [saveChatSetting, t, toast]
  );

  const {
    isOpen: isOpenAddQuickApp,
    onOpen: onOpenAddQuickApp,
    onClose: onCloseAddQuickApp
  } = useDisclosure();

  return (
    <Flex gap={['26px', '52px']} flexDir="column" h="100%">
      <Header>
        <Button
          variant={'outline'}
          borderColor={'primary.300'}
          _hover={{ bg: 'primary.50' }}
          color={'primary.700'}
          isLoading={isSaving}
          leftIcon={<MyIcon name={'save'} w="14px" h="14px" color="primary.700" />}
          onClick={handleSubmit(onSubmit)}
        >
          {t('chat:setting.save')}
        </Button>
      </Header>

      <Flex
        pl={[2, 0]}
        pr={[4, 0]}
        w="100%"
        flexGrow="1"
        overflowY="auto"
        flexDir="column"
        alignSelf="center"
        alignItems="center"
        justifyContent="flex-start"
      >
        <Flex w={['100%', '630px']}>
          <Flex flexDir="column" gap={6} w="100%">
            {/* ENABLE HOME */}
            <Box fontWeight={'500'}>
              <Flex fontWeight={'500'} fontSize="14px" alignItems={'center'} gap={2}>
                <Box>{t('chat:setting.home.enable')}</Box>
                <Switch size="sm" {...register('enableHome')} />
              </Flex>
            </Box>

            {/* QUICK APPS */}
            <Box fontWeight={'500'}>
              <Flex fontWeight={'500'} fontSize="14px" pb={2} alignItems={'center'} gap={2}>
                <Box>{t('chat:setting.home.quick_apps')}</Box>
              </Flex>

              <Flex alignItems="center" gap={2}>
                <Flex
                  flex="1"
                  minH="40px"
                  border="sm"
                  borderColor="myGray.200"
                  borderRadius="6px"
                  bg="myGray.50"
                  p={2}
                  alignItems="center"
                  gap={2}
                >
                  {(formQuickApps || []).length > 0 ? (
                    <Flex flexWrap="wrap" gap={3}>
                      {formQuickApps.map((q) => (
                        <Flex
                          key={q._id}
                          alignItems="center"
                          gap={1}
                          _notLast={{
                            pr: '3',
                            borderRight: 'sm',
                            borderColor: 'myGray.300'
                          }}
                        >
                          <Avatar src={q.avatar} w={5} borderRadius="xs" />
                          <Box fontSize="xs">{q.name}</Box>
                        </Flex>
                      ))}
                    </Flex>
                  ) : (
                    <Box fontSize="xs" fontWeight="400" userSelect="none">
                      {t('chat:setting.home.quick_apps.placeholder')}
                    </Box>
                  )}
                </Flex>

                <IconButton
                  flexShrink="0"
                  icon={<MyIcon name="common/setting" w="20px" color="myGray.500" />}
                  aria-label="add quick apps"
                  variant="ghost"
                  size="sm"
                  color="primary.700"
                  onClick={onOpenAddQuickApp}
                />
              </Flex>
            </Box>

            {/* AVAILABLE TOOLS */}
            <Box fontWeight={'500'}>
              <Flex
                fontWeight={'500'}
                fontSize="14px"
                pb={2}
                justifyContent={'space-between'}
                alignItems={'center'}
                gap={2}
              >
                <Box>{t('chat:setting.home.available_tools')}</Box>

                {selectedTools.length > 0 && (
                  <Button
                    color="myGray.600"
                    leftIcon={<MyIcon w="12px" h="12px" fill="currentColor" name={'common/add2'} />}
                    _hover={{ bg: 'primary.50' }}
                    variant={'outline'}
                    size={'sm'}
                    fontWeight={'400'}
                    isDisabled={isSaving}
                    onClick={() => !isSaving && setToolSelectModalOpen(true)}
                  >
                    {t('chat:setting.home.available_tools.add')}
                  </Button>
                )}
              </Flex>

              {selectedTools.length === 0 && (
                <Flex
                  alignItems={'center'}
                  gap={2}
                  justifyContent={'center'}
                  py={8}
                  border="1px dashed"
                  borderColor="myGray.200"
                  borderRadius="8px"
                  cursor={isSaving ? 'not-allowed' : 'pointer'}
                  opacity={isSaving ? 0.6 : 1}
                  pointerEvents={isSaving ? 'none' : undefined}
                  color="myGray.400"
                  _hover={{ borderColor: 'primary.200', bg: 'primary.50', color: 'primary.500' }}
                  onClick={() => !isSaving && setToolSelectModalOpen(true)}
                >
                  <MyIcon w="13px" h="13px" name={'common/add2'} />
                  <Box fontSize="14px">{t('chat:setting.home.available_tools.add')}</Box>
                </Flex>
              )}

              {selectedTools.length > 0 && (
                <Grid templateColumns={['repeat(1, 1fr)', 'repeat(3, 1fr)']} gap={2}>
                  {selectedTools.map((tool) => (
                    <Flex
                      key={getToolIdentityKey(tool.pluginId, tool.source)}
                      alignItems="center"
                      justifyContent="space-between"
                      p={2}
                      border="1px solid"
                      borderColor="myGray.200"
                      borderRadius="6px"
                      bg="white"
                      boxShadow="sm"
                      _hover={isSaving ? undefined : { '.chakra-icon': { display: 'block' } }}
                    >
                      <Flex alignItems="center" gap={2} flex={1}>
                        <Avatar src={tool.avatar} w={4} borderRadius="xs" />
                        <Box fontSize="xs">{tool.name}</Box>
                      </Flex>
                      <MyIcon
                        name="common/trash"
                        w="14px"
                        h="14px"
                        cursor={isSaving ? 'not-allowed' : 'pointer'}
                        color="myGray.500"
                        display="none"
                        pointerEvents={isSaving ? 'none' : undefined}
                        _hover={{ color: 'red.500' }}
                        onClick={() =>
                          !isSaving && handleRemoveToolById(tool.pluginId, tool.source)
                        }
                      />
                    </Flex>
                  ))}
                </Grid>
              )}

              {toolSelectModalOpen && (
                <ToolSelectModal
                  selectedTools={selectedTools}
                  onAddTool={handleAddTool}
                  onRemoveTool={(tool) => handleRemoveToolById(tool.id, tool.source)}
                  onClose={() => setToolSelectModalOpen(false)}
                />
              )}
            </Box>

            {/* SLOGAN */}
            <Box fontWeight={'500'}>
              <Flex fontWeight={'500'} fontSize="14px" pb={2} alignItems={'center'} gap={2}>
                <Box>{t('chat:setting.home.slogan')}</Box>

                <Button
                  variant={'link'}
                  size={'sm'}
                  color={'primary.600'}
                  _hover={{ textDecoration: 'none', color: 'primary.400' }}
                  _active={{ color: 'primary.600' }}
                  onClick={() => onDiagramShow(true)}
                >
                  {t('chat:setting.home.diagram')}
                </Button>
              </Flex>

              <Box>
                <Input
                  placeholder={t('chat:setting.home.slogan_placeholder')}
                  {...register('slogan', { required: true })}
                />
              </Box>
            </Box>

            {/* DIALOGUE TIPS */}
            <Box fontWeight={'500'}>
              <Flex fontWeight={'500'} fontSize="14px" pb={2} alignItems={'center'} gap={2}>
                <Box>{t('chat:setting.home.dialogue_tips')}</Box>

                <Button
                  variant={'link'}
                  size={'sm'}
                  color={'primary.600'}
                  _hover={{ textDecoration: 'none', color: 'primary.400' }}
                  _active={{ color: 'primary.600' }}
                  onClick={() => onDiagramShow(true)}
                >
                  {t('chat:setting.home.diagram')}
                </Button>
              </Flex>

              <Box>
                <Input
                  placeholder={t('chat:setting.home.dialogue_tips_placeholder')}
                  {...register('dialogTips', { required: true })}
                />
              </Box>
            </Box>

            {/* COPYRIGHT */}
            {!feConfigs.hideChatCopyrightSetting && (
              <>
                <Flex fontWeight={'500'} alignItems="center" gap={2}>
                  <Flex
                    fontWeight={'500'}
                    alignItems={'center'}
                    gap={3}
                    _before={{
                      content: '""',
                      display: 'block',
                      h: '14px',
                      w: '4px',
                      bg: 'primary.600',
                      borderRadius: '8px'
                    }}
                  >
                    {t('chat:setting.copyright.copyright_configuration')}
                  </Flex>
                </Flex>

                <Box fontWeight={'500'}>
                  <Flex fontWeight={'500'} fontSize="14px" pb={2} alignItems={'center'} gap={2}>
                    <Box>{t('chat:setting.home.home_tab_title')}</Box>

                    <Button
                      variant={'link'}
                      size={'sm'}
                      color={'primary.600'}
                      _hover={{ textDecoration: 'none', color: 'primary.400' }}
                      _active={{ color: 'primary.600' }}
                      onClick={() => onDiagramShow(true)}
                    >
                      {t('chat:setting.home.diagram')}
                    </Button>
                  </Flex>

                  <Box>
                    <MyInput
                      isDisabled={isSaving}
                      placeholder={t('chat:setting.home.home_tab_title_placeholder')}
                      {...register('homeTabTitle')}
                    />
                  </Box>
                </Box>

                {/* LOGO */}
                <Box fontWeight={'500'}>
                  <Flex fontWeight={'500'} fontSize="14px" alignItems={'center'} gap={2} pb={2}>
                    <Box>{t('chat:setting.copyright.logo')}</Box>

                    <Button
                      variant={'link'}
                      size={'sm'}
                      color={'primary.600'}
                      _hover={{ textDecoration: 'none', color: 'primary.400' }}
                      _active={{ color: 'primary.600' }}
                      onClick={() => onDiagramShow(true)}
                    >
                      {t('chat:setting.copyright.diagram')}
                    </Button>
                  </Flex>

                  <Grid
                    alignItems="center"
                    templateColumns={['1fr', 'fit-content(100px) 64px fit-content(100px)']}
                    gap={[6, 2]}
                  >
                    <ImageUpload
                      height="100px"
                      aspectRatio={2.84 / 1}
                      tips={t('chat:setting.copyright.tips')}
                      imageSrc={wideLogoUrl || DEFAULT_LOGO_BANNER_URL}
                      onFileSelect={(url) => setValue('wideLogoUrl', url)}
                    />

                    {isPc && (
                      <Box ml={8} w="1px" h="100px" alignSelf="flex-start" bg="myGray.200" />
                    )}

                    <ImageUpload
                      height="100px"
                      aspectRatio={1 / 1}
                      tips={t('chat:setting.copyright.tips.square')}
                      imageSrc={squareLogoUrl || DEFAULT_LOGO_BANNER_COLLAPSED_URL}
                      onFileSelect={(url) => setValue('squareLogoUrl', url)}
                    />
                  </Grid>
                </Box>
              </>
            )}
          </Flex>
        </Flex>
      </Flex>

      {isOpenAddQuickApp && (
        <AddQuickAppModal
          selectedIds={(formQuickApps || []).map((q) => q._id)}
          onClose={onCloseAddQuickApp}
          onConfirm={(list) => setValue('quickAppList', list)}
        />
      )}
    </Flex>
  );
};

export default HomepageSetting;

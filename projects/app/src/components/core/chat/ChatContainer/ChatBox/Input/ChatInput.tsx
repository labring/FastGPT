import type { FlexProps, BoxProps } from '@chakra-ui/react';
import { Box, Flex, Textarea, useBoolean } from '@chakra-ui/react';
import React, { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'next-i18next';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { type ChatBoxInputFormType, type ChatBoxInputType, type SendPromptFnType } from '../type';
import {
  ChatInputDefaultHeight,
  ChatTypeEnum,
  getChatInputContainerHeight,
  textareaMinH,
  WorkflowBuilderChatInputDefaultHeight
} from '../constants';
import { useFieldArray, useWatch, type UseFormReturn } from 'react-hook-form';
import { ChatBoxContext } from '../Provider';
import dynamic from 'next/dynamic';
import { useContextSelector } from 'use-context-selector';
import { WorkflowRuntimeContext } from '../../context/workflowRuntimeContext';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import FilePreview from '../../components/FilePreview';
import { useFileUpload } from '../hooks/useFileUpload';
import { getFileUploadId } from '../utils/uploadTask';
import { isChatFileAllowedBySelectConfig } from '../utils/file';
import { useToast } from '@fastgpt/web/hooks/useToast';
import VoiceInput, { type VoiceInputComponentRef } from './VoiceInput';
import MyBox from '@fastgpt/web/components/common/MyBox';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  applyInputGuide,
  getCompletionKeyAction,
  getNextCompletionIndex,
  getCompletionContext,
  getEditedCompletionContext,
  insertNewline,
  isCompletionContextCurrent,
  isSameCompletionContext,
  type CompletionContext
} from '../utils/inputGuide';

const InputGuideBox = dynamic(() => import('./InputGuideBox'));
const INPUT_GUIDE_ID = 'chat-input-guide';
const PLACEHOLDER_APP_NAME_TOKEN = '__APP_NAME__';
const completionNavigationKeys = new Set([
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown'
]);

type ChatInputProps = BoxProps & {
  lastInteractive?: ClientInteractiveCard;
  onSendMessage: SendPromptFnType;
  onStopChat: () => Promise<void>;
  enableInputGuide: boolean;
  enableVoiceInput: boolean;
  disableSend?: boolean;
  TextareaDom: React.MutableRefObject<HTMLTextAreaElement | null>;
  textareaRef: React.RefCallback<HTMLTextAreaElement>;
  resetInputVal: (val: ChatBoxInputType) => void;
  chatForm: UseFormReturn<ChatBoxInputFormType>;
  workflowBuilderStyle?: boolean;
};

const ChatInput = ({
  lastInteractive,
  onSendMessage,
  onStopChat,
  enableInputGuide,
  enableVoiceInput,
  disableSend,
  TextareaDom,
  textareaRef,
  resetInputVal,
  chatForm,
  workflowBuilderStyle = false,
  ...props
}: ChatInputProps) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { isPc } = useSystem();
  const VoiceInputRef = useRef<VoiceInputComponentRef>(null);

  const { setValue, control } = chatForm;
  const inputValue = useWatch({
    control,
    name: 'input'
  });

  const [focusing, { on: onFocus, off: offFocus }] = useBoolean();
  const [completionContext, setCompletionContext] = useState<CompletionContext>();
  const [completionOptions, setCompletionOptions] = useState<string[]>([]);
  const [activeCompletionIndex, setActiveCompletionIndex] = useState(0);
  const completionInputValueRef = useRef(inputValue);
  const [matchText, setMatchText] = useState('');

  // Check voice input state
  const [mobilePreSpeak, setMobilePreSpeak] = useState(false);

  const InputLeftComponent = useContextSelector(ChatBoxContext, (v) => v.InputLeftComponent);

  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const formFileUploading = useContextSelector(WorkflowRuntimeContext, (v) => v.fileUploading);
  const isChatting = useContextSelector(ChatBoxContext, (v) => v.isChatting);
  const inputBodyProps = useContextSelector(ChatBoxContext, (v) => v.inputBodyProps);
  const whisperConfig = useContextSelector(ChatBoxContext, (v) => v.whisperConfig);
  const chatInputGuide = useContextSelector(ChatBoxContext, (v) => v.chatInputGuide);
  const fileSelectConfig = useContextSelector(ChatBoxContext, (v) => v.fileSelectConfig);
  const dialogTips = useContextSelector(ChatBoxContext, (v) => v.dialogTips);
  const autoTTSResponse = useContextSelector(ChatBoxContext, (v) => v.autoTTSResponse);
  const chatType = useContextSelector(ChatBoxContext, (v) => v.chatType);
  const appName = useContextSelector(ChatItemContext, (v) => v.chatBoxData.app.name);
  const placeholderAppName = chatType === ChatTypeEnum.home ? 'FastGPT' : appName || 'FastGPT';
  const appNamePlaceholderParts = useMemo(() => {
    const placeholderText = String(
      t('common:core.chat.Type a message to app', {
        appName: PLACEHOLDER_APP_NAME_TOKEN
      })
    );
    const tokenIndex = placeholderText.indexOf(PLACEHOLDER_APP_NAME_TOKEN);

    if (tokenIndex < 0) {
      return {
        prefix: placeholderText,
        suffix: ''
      };
    }

    return {
      prefix: placeholderText.slice(0, tokenIndex),
      suffix: placeholderText.slice(tokenIndex + PLACEHOLDER_APP_NAME_TOKEN.length)
    };
  }, [t]);

  const fileCtrl = useFieldArray({
    control,
    name: 'files'
  });
  const {
    File,
    onOpenSelectFile,
    fileList,
    onSelectFile,
    uploadFiles,
    selectFileIcon,
    selectFileLabel,
    showSelectFile,
    showSelectImg,
    showSelectVideo,
    showSelectAudio,
    showSelectCustomFileExtension,
    cancelUploadFile,
    hasFileUploading
  } = useFileUpload({
    fileSelectConfig,
    fileCtrl,
    getValues: chatForm.getValues,
    outLinkAuthData,
    sourceTarget,
    chatId
  });
  const havInput = !!inputValue || fileList.length > 0;
  const canSendMessage = havInput && !hasFileUploading && !formFileUploading && !disableSend;
  const canUploadFile =
    showSelectFile ||
    showSelectImg ||
    showSelectVideo ||
    showSelectAudio ||
    showSelectCustomFileExtension;
  const isFileTypeAllowed = useCallback(
    (file: File) =>
      isChatFileAllowedBySelectConfig({
        file,
        fileSelectConfig,
        sourceType: sourceTarget.sourceType
      }),
    [fileSelectConfig, sourceTarget.sourceType]
  );
  const canUseInputGuide =
    enableInputGuide &&
    sourceTarget.sourceType === ChatSourceTypeEnum.app &&
    !!sourceTarget.sourceId &&
    !!chatInputGuide.open;
  const canUseVoiceInput =
    enableVoiceInput && !!sourceTarget.sourceId && !!whisperConfig?.open && !formFileUploading;
  const isDefaultInputHeight =
    !mobilePreSpeak && !inputValue && fileList.length === 0 && !canUseInputGuide;

  const resetCompletionOptions = useCallback(() => {
    setCompletionOptions([]);
    setMatchText('');
    setActiveCompletionIndex(0);
  }, []);

  const resetCompletionContext = useCallback(() => {
    setCompletionContext(undefined);
    resetCompletionOptions();
  }, [resetCompletionOptions]);

  useEffect(() => {
    return chatForm.watch((values, { name }) => {
      if (name !== 'input') return;
      const value = values.input ?? '';
      if (value === completionInputValueRef.current) return;

      // 非 textarea 来源的表单写入属于外部扰动，旧补全上下文必须失效。
      completionInputValueRef.current = value;
      resetCompletionContext();
    }).unsubscribe;
  }, [chatForm, resetCompletionContext]);

  const handleCompletionOptionsChange = useCallback((options: string[], matchText: string) => {
    setMatchText(matchText);
    setCompletionOptions((current) =>
      current.length === options.length && current.every((item, index) => item === options[index])
        ? current
        : options
    );
    setActiveCompletionIndex((current) => Math.min(current, Math.max(options.length - 1, 0)));
  }, []);

  const acceptCompletion = useCallback(
    (guide: string, matchText: string) => {
      if (!completionContext) return;
      if (completionInputValueRef.current !== inputValue) {
        resetCompletionContext();
        return;
      }
      const textarea = TextareaDom.current;
      const cursor = textarea?.selectionStart ?? inputValue.length;
      if (
        !isCompletionContextCurrent({
          context: completionContext,
          value: inputValue,
          cursor,
          matchText
        })
      ) {
        resetCompletionContext();
        return;
      }

      const result = applyInputGuide({
        context: completionContext,
        value: inputValue,
        cursor,
        guide,
        matchText
      });

      resetCompletionContext();
      setValue('input', result.value, {
        shouldDirty: true,
        shouldTouch: true
      });
      completionInputValueRef.current = result.value;

      requestAnimationFrame(() => {
        textarea?.focus();
        textarea?.setSelectionRange(result.cursor, result.cursor);
      });
    },
    [completionContext, inputValue, resetCompletionContext, setValue, TextareaDom]
  );

  // Upload files
  useRequest(uploadFiles, {
    manual: false,
    errorToast: t('common:upload_file_error'),
    refreshDeps: [fileList, outLinkAuthData, chatId]
  });

  /* on send */
  const handleSend = useCallback(
    async (val: string = inputValue) => {
      if (!canSendMessage) return;

      resetCompletionContext();
      onSendMessage({
        text: val.trim(),
        files: fileList,
        interactive: lastInteractive,
        interruptId: lastInteractive?.interruptId,
        clearInput: true
      });
    },
    [inputValue, lastInteractive, canSendMessage, fileList, onSendMessage, resetCompletionContext]
  );
  const stoppingRef = useRef(false);
  const [isStopping, setIsStopping] = useState(false);
  const handleStop = useCallback(async () => {
    if (stoppingRef.current || !isChatting) return;
    stoppingRef.current = true;
    setIsStopping(true);
    try {
      await onStopChat();
    } catch {
      return;
    } finally {
      stoppingRef.current = false;
      setIsStopping(false);
    }
  }, [isChatting, onStopChat]);

  const RenderTextarea = useMemo(
    () => (
      <Flex direction={'column'} mt={fileList.length > 0 ? 1 : 0} minH={'42px'}>
        {/* Textarea */}
        <Flex w={'100%'} position={'relative'}>
          {/* Prompt Container */}
          <Textarea
            ref={textareaRef}
            py={0}
            mx={0}
            px={0}
            border={'none'}
            borderRadius={0}
            appearance={'none'}
            _focusVisible={{
              border: 'none'
            }}
            placeholder={dialogTips || ''}
            resize={'none'}
            rows={1}
            bg={'transparent'}
            height={textareaMinH}
            lineHeight={textareaMinH}
            maxHeight={[24, 32]}
            minH={textareaMinH}
            mb={0}
            maxLength={-1}
            overflowY={'hidden'}
            overflowX={'hidden'}
            whiteSpace={'pre-wrap'}
            wordBreak={'break-word'}
            boxShadow={'none !important'}
            color={'myGray.900'}
            fontWeight={400}
            fontSize={'16px'}
            letterSpacing={'0.5px'}
            w={'100%'}
            _placeholder={{
              color: 'myGray.400',
              fontSize: 'inherit',
              lineHeight: 'inherit',
              letterSpacing: 'inherit'
            }}
            value={inputValue}
            role={'combobox'}
            aria-autocomplete={'list'}
            aria-controls={completionContext ? INPUT_GUIDE_ID : undefined}
            aria-activedescendant={
              completionContext && completionOptions.length
                ? `${INPUT_GUIDE_ID}-${Math.min(
                    activeCompletionIndex,
                    completionOptions.length - 1
                  )}`
                : undefined
            }
            onChange={(e) => {
              const textarea = e.target;
              const value = textarea.value;
              textarea.style.height = textareaMinH;
              const maxHeight = 128;
              const newHeight = Math.min(textarea.scrollHeight, maxHeight);
              textarea.style.height = `${newHeight}px`;

              // Only show scrollbar when content exceeds max height
              if (textarea.scrollHeight > maxHeight) {
                textarea.style.overflowY = 'auto';
              } else {
                textarea.style.overflowY = 'hidden';
              }

              setValue('input', value, {
                shouldDirty: true,
                shouldTouch: true
              });
              completionInputValueRef.current = value;

              // 根据输入事件建立或刷新引导补全上下文。
              const inputType =
                e.nativeEvent instanceof InputEvent ? e.nativeEvent.inputType : undefined;
              const isInsertion = inputType
                ? inputType.startsWith('insert')
                : value.length > inputValue.length;
              setCompletionContext(
                getEditedCompletionContext({
                  context: completionContext,
                  before: inputValue,
                  after: value,
                  cursor: textarea.selectionStart,
                  isInsertion
                })
              );
              resetCompletionOptions();
            }}
            onKeyUp={(e) => {
              if (!completionContext || !completionNavigationKeys.has(e.key)) return;
              const textarea = e.currentTarget;
              const nextContext = getCompletionContext({
                anchor: completionContext.anchor,
                value: textarea.value,
                cursor: textarea.selectionStart
              });
              setCompletionContext(nextContext);
              if (!isSameCompletionContext(completionContext, nextContext)) {
                resetCompletionOptions();
              }
            }}
            onPointerDown={resetCompletionContext}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;

              // enter send.(pc or iframe && enter and unPress shift)
              const isEnter = e.key === 'Enter';
              const textarea = e.currentTarget;
              // 上下键只切换候选；左右键仍交给 textarea 原生处理光标。
              const completionAction = getCompletionKeyAction({
                key: e.key,
                hasContext: !!completionContext,
                hasOptions: completionOptions.length > 0,
                shiftKey: e.shiftKey,
                ctrlKey: e.ctrlKey,
                altKey: e.altKey
              });
              if (completionAction) {
                if (completionAction === 'previous' || completionAction === 'next') {
                  setActiveCompletionIndex(
                    getNextCompletionIndex({
                      index: activeCompletionIndex,
                      length: completionOptions.length,
                      direction: completionAction === 'next' ? 1 : -1
                    })
                  );
                  e.preventDefault();
                  return;
                }
                if (completionAction === 'close') {
                  resetCompletionContext();
                  e.preventDefault();
                  return;
                }
                if (completionAction === 'accept') {
                  acceptCompletion(
                    completionOptions[
                      Math.min(activeCompletionIndex, completionOptions.length - 1)
                    ],
                    matchText
                  );
                  e.preventDefault();
                  return;
                }
              }

              if (isEnter && (e.ctrlKey || e.altKey)) {
                // Add a new line
                const { value, cursor } = insertNewline({
                  value: textarea.value,
                  cursor: textarea.selectionStart
                });
                setValue('input', value, {
                  shouldDirty: true,
                  shouldTouch: true
                });
                completionInputValueRef.current = value;

                textarea.style.height = textareaMinH;
                textarea.style.height = `${textarea.scrollHeight}px`;

                setCompletionContext(
                  completionContext &&
                    getCompletionContext({
                      anchor: completionContext.anchor,
                      value,
                      cursor
                    })
                );
                resetCompletionOptions();

                requestAnimationFrame(() => {
                  textarea.setSelectionRange(cursor, cursor);
                });
                e.preventDefault();
                return;
              }

              // Select all content
              if (e.key === 'a' && e.ctrlKey) {
                textarea.select();
              }

              if ((isPc || window !== parent) && e.keyCode === 13 && !e.shiftKey) {
                handleSend(textarea.value);
                e.preventDefault();
              }
            }}
            onPaste={(e) => {
              const clipboardData = e.clipboardData;
              if (clipboardData && canUploadFile) {
                const items = clipboardData.items;
                const files = Array.from(items)
                  .map((item) => (item.kind === 'file' ? item.getAsFile() : undefined))
                  .filter((file) => {
                    return file && isFileTypeAllowed(file);
                  }) as File[];
                onSelectFile({ files });

                if (files.length > 0) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }
            }}
            onFocus={onFocus}
            onBlur={offFocus}
          />
          {!dialogTips && !inputValue && (
            <Flex
              pointerEvents={'none'}
              position={'absolute'}
              left={0}
              right={0}
              top={0}
              h={textareaMinH}
              alignItems={'center'}
              color={'myGray.400'}
              fontSize={'16px'}
              lineHeight={textareaMinH}
              letterSpacing={'0.5px'}
              minW={0}
              overflow={'hidden'}
              whiteSpace={'nowrap'}
            >
              <Box flexShrink={0}>{appNamePlaceholderParts.prefix}</Box>
              <Box
                flex={'0 1 auto'}
                minW={0}
                maxW={'100%'}
                overflow={'hidden'}
                textOverflow={'ellipsis'}
                whiteSpace={'nowrap'}
              >
                {placeholderAppName}
              </Box>
              <Box flexShrink={0}>{appNamePlaceholderParts.suffix}</Box>
            </Flex>
          )}
        </Flex>
      </Flex>
    ),
    [
      fileList.length,
      textareaRef,
      dialogTips,
      appNamePlaceholderParts.prefix,
      appNamePlaceholderParts.suffix,
      placeholderAppName,
      isPc,
      inputValue,
      onFocus,
      offFocus,
      setValue,
      completionContext,
      resetCompletionContext,
      resetCompletionOptions,
      completionOptions,
      activeCompletionIndex,
      matchText,
      acceptCompletion,
      handleSend,
      canUploadFile,
      isFileTypeAllowed,
      onSelectFile
    ]
  );

  const RenderButtonGroup = useMemo(() => {
    const iconSize = {
      w: '20px',
      h: '20px'
    };

    return (
      <Flex
        alignItems={'flex-start'}
        justifyContent={'space-between'}
        w={'100%'}
        mt={0}
        h={9}
        gap={[0, 1]}
      >
        {/* 左侧自定义按钮组 */}
        <Flex alignItems={'center'} gap={2} flex={'1 1 0'} minW={0} w={0}>
          {InputLeftComponent}
        </Flex>

        {/* 右侧原有按钮组 */}
        <Flex alignItems={'center'} gap={[0, 1]}>
          {/* Attachment and Voice Group */}
          <Flex alignItems={'center'} h={9}>
            {/* file selector button */}
            {canUploadFile && (
              <Flex
                alignItems={'center'}
                justifyContent={'center'}
                w={9}
                h={9}
                p={[1, 2]}
                borderRadius={'sm'}
                cursor={'pointer'}
                _hover={{ bg: 'rgba(0, 0, 0, 0.04)' }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSelectFile();
                }}
              >
                <MyTooltip label={selectFileLabel}>
                  <MyIcon name={selectFileIcon as any} {...iconSize} color={'myGray.500'} />
                </MyTooltip>
                <File onSelect={(files) => onSelectFile({ files })} />
              </Flex>
            )}

            {/* Voice input button */}
            {canUseVoiceInput && !inputValue && (
              <Flex
                alignItems={'center'}
                justifyContent={'center'}
                w={9}
                h={9}
                p={[1, 2]}
                borderRadius={'sm'}
                cursor={'pointer'}
                _hover={{ bg: 'rgba(0, 0, 0, 0.04)' }}
                onClick={(e) => {
                  e.stopPropagation();
                  VoiceInputRef.current?.onSpeak?.();
                }}
              >
                <MyTooltip label={t('common:core.chat.Record')}>
                  <MyIcon name={'core/chat/recordFill'} {...iconSize} color={'myGray.500'} />
                </MyTooltip>
              </Flex>
            )}
          </Flex>

          {/* Divider Container */}
          {((canUseVoiceInput && !inputValue) || canUploadFile) && (
            <Flex alignItems={'center'} justifyContent={'center'} w={2} h={4} mr={2}>
              <Box w={'2px'} h={5} bg={'myGray.200'} />
            </Flex>
          )}

          {/* Send Button Container */}
          <Flex alignItems={'center'} w={9} h={9} borderRadius={'lg'}>
            <MyBox
              isLoading={isStopping}
              display={'flex'}
              alignItems={'center'}
              justifyContent={'center'}
              w={9}
              h={9}
              p={[1, 2]}
              bg={
                isChatting ? 'primary.50' : canSendMessage ? 'primary.500' : 'rgba(17, 24, 36, 0.1)'
              }
              borderRadius={['md', 'lg']}
              cursor={!isStopping && (isChatting || canSendMessage) ? 'pointer' : 'not-allowed'}
              onClick={(e) => {
                e.stopPropagation();
                if (isChatting) {
                  void handleStop();
                  return;
                }
                return void handleSend(inputValue);
              }}
            >
              {isChatting ? (
                <MyIcon {...iconSize} name={'stop'} color={'primary.600'} />
              ) : (
                <MyTooltip label={t('common:core.chat.Send Message')}>
                  <MyIcon name={'core/chat/sendFill'} {...iconSize} color={'white'} />
                </MyTooltip>
              )}
            </MyBox>
          </Flex>
        </Flex>
      </Flex>
    );
  }, [
    InputLeftComponent,
    canUploadFile,
    selectFileLabel,
    selectFileIcon,
    File,
    canUseVoiceInput,
    inputValue,
    t,
    isStopping,
    isChatting,
    canSendMessage,
    onOpenSelectFile,
    onSelectFile,
    handleSend,
    handleStop
  ]);

  const activeStyles: FlexProps = workflowBuilderStyle
    ? {
        boxShadow: '0px 5px 20px -4px rgba(19, 51, 107, 0.13)',
        border: '1px solid transparent',
        borderRadius: '16px',
        background:
          'linear-gradient(#FFFFFF, #FFFFFF) padding-box, linear-gradient(112deg, #FF4BCB 0%, #FF9F43 27%, #E8EBF0 52%, #3370FF 78%, #42D7FF 100%) border-box'
      }
    : {
        boxShadow: '0px 5px 20px -4px rgba(19, 51, 107, 0.13)',
        border: '1px solid',
        borderColor: 'myGray.250'
      };
  const chatInputMinHeight = (() => {
    if (mobilePreSpeak) return '48px';
    if (workflowBuilderStyle) return WorkflowBuilderChatInputDefaultHeight;
    return ChatInputDefaultHeight;
  })();

  return (
    <Box
      w={'100%'}
      maxW={inputBodyProps?.maxW ?? ['100%', '780px']}
      mx={inputBodyProps?.mx ?? inputBodyProps?.margin ?? 'auto'}
      pb={inputBodyProps?.pb ?? ['calc(16px + env(safe-area-inset-bottom))', 4]}
      {...props}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();

        if (!canUploadFile) return;
        const files = Array.from(e.dataTransfer.files);

        const droppedFiles: File[] = [];
        const invalidFiles: File[] = [];
        files.forEach((file) => {
          if (isFileTypeAllowed(file)) {
            droppedFiles.push(file);
          } else {
            invalidFiles.push(file);
          }
        });
        if (droppedFiles.length > 0) {
          onSelectFile({ files: droppedFiles });
        }

        const invalidFileName = invalidFiles.map((file) => file.name).join(', ');
        if (invalidFileName) {
          toast({
            status: 'warning',
            title: t('chat:unsupported_file_type'),
            description: invalidFileName
          });
        }
      }}
    >
      {/* Real Chat Input */}
      <Flex
        direction={'column'}
        h={getChatInputContainerHeight({ isDefaultInputHeight, workflowBuilderStyle })}
        minH={chatInputMinHeight}
        p={mobilePreSpeak ? [0, 4] : 4}
        mb={0}
        position={'relative'}
        borderRadius={workflowBuilderStyle ? '16px' : ['xl', 'xxl']}
        bg={'white'}
        overflow={mobilePreSpeak ? 'hidden' : 'visible'}
        {...(focusing
          ? activeStyles
          : {
              _hover: workflowBuilderStyle ? undefined : activeStyles,
              border: '1px solid',
              borderColor: workflowBuilderStyle ? '#E8EBF0' : 'myGray.200',
              boxShadow: `0px 5px 16px -4px rgba(19, 51, 107, 0.08)`
            })}
        onClick={() => TextareaDom?.current?.focus()}
      >
        <Box flex={1}>
          {/* Chat input guide box */}
          {canUseInputGuide && completionContext && (
            <InputGuideBox
              id={INPUT_GUIDE_ID}
              sourceTarget={sourceTarget}
              text={completionContext.userQuery}
              activeIndex={activeCompletionIndex}
              onOptionsChange={handleCompletionOptionsChange}
              onSelect={acceptCompletion}
              onSend={(e) => {
                handleSend(e);
              }}
            />
          )}
          {/* file preview */}
          {(!mobilePreSpeak || isPc || inputValue) && (
            <Box>
              <FilePreview
                fileList={fileList}
                onRemoveFile={(file) => cancelUploadFile(getFileUploadId(file))}
                pt={0}
              />
            </Box>
          )}

          {/* voice input and loading container */}
          {canUseVoiceInput && !inputValue && (
            <VoiceInput
              ref={VoiceInputRef}
              handleSend={(text) => {
                onSendMessage({
                  text: text.trim(),
                  files: fileList,
                  autoTTSResponse,
                  clearInput: true
                });
              }}
              resetInputVal={(val) => {
                setMobilePreSpeak(false);
                resetInputVal({
                  text: val,
                  files: fileList
                });
              }}
              mobilePreSpeak={mobilePreSpeak}
              setMobilePreSpeak={setMobilePreSpeak}
            />
          )}

          {RenderTextarea}
        </Box>

        {!mobilePreSpeak && <Box>{RenderButtonGroup}</Box>}
      </Flex>
    </Box>
  );
};

export default React.memo(ChatInput);

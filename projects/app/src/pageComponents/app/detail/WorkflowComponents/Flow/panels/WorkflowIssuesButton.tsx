import {
  Box,
  Button,
  Flex,
  IconButton,
  SlideFade,
  Text,
  usePrefersReducedMotion
} from '@chakra-ui/react';
import { Panel } from '@xyflow/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import React, { useCallback, useEffect, useId, useRef, useSyncExternalStore } from 'react';
import {
  useWorkflowIssueFocusAction,
  useWorkflowRuntime
} from '@/web/core/workflow/editor/session/workflowSession';
import { summarizeWorkflowIssues } from '@/web/core/workflow/issueView';
import { useWorkflowUIValue } from '../canvas/canvasState';
import { useWorkflowCanvasValue } from '../canvas/workflowCanvasContext';
import { useWorkflowModalValue } from './workflowPanelState';

const WorkflowIssuesButton = () => {
  const { t } = useTranslation();
  const runtime = useWorkflowRuntime();
  const activePanel = useWorkflowModalValue((value) => value.activePanel);
  const openPanel = useWorkflowModalValue((value) => value.openPanel);
  const closePanel = useWorkflowModalValue((value) => value.closePanel);
  const isOpen = activePanel === 'issues';
  const prefersReducedMotion = usePrefersReducedMotion();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const title = t('workflow:issues.title');
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!runtime || runtime.isDisposed()) return () => undefined;
      const unsubscribe = runtime.subscribe((change) => {
        if (change.kind !== 'geometry') onChange();
      });
      const unsubscribeIssues = runtime.subscribeIssues(onChange);
      return () => {
        unsubscribe();
        unsubscribeIssues();
      };
    },
    [runtime]
  );
  const getHasIssues = useCallback(() => {
    if (!runtime || runtime.isDisposed()) return false;
    const { issues, chatConfigIssues } = runtime.getWorkflowIssues();
    return issues.length > 0 || chatConfigIssues.length > 0;
  }, [runtime]);
  const hasIssues = useSyncExternalStore(subscribe, getHasIssues, getHasIssues);

  const close = () => {
    closePanel();
    requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
  };

  return (
    <Panel
      position={'top-right'}
      className={'nopan nodrag nowheel nowheel-moving'}
      style={{
        bottom: 0,
        margin: '16px 24px 20px',
        pointerEvents: 'none'
      }}
      onKeyDown={(event) => {
        if (isOpen && event.key === 'Escape') {
          event.stopPropagation();
          close();
        }
      }}
    >
      {hasIssues && (
        <Button
          ref={buttonRef}
          size={'md'}
          variant={'whiteBase'}
          iconSpacing={'6px'}
          mt={1}
          visibility={isOpen ? 'hidden' : 'visible'}
          pointerEvents={'auto'}
          leftIcon={<MyIcon name={'common/warn'} w={'16px'} h={'16px'} />}
          aria-expanded={isOpen}
          aria-controls={isOpen ? panelId : undefined}
          onClick={() => openPanel('issues')}
        >
          {title}
        </Button>
      )}
      <SlideFade
        in={isOpen}
        offsetY={prefersReducedMotion ? 0 : -6}
        transition={
          prefersReducedMotion ? { enter: { duration: 0 }, exit: { duration: 0 } } : undefined
        }
        unmountOnExit
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          width: 320,
          maxWidth: 'calc(100vw - 48px)',
          maxHeight: 'min(440px, 100%)',
          display: 'flex',
          flexDirection: 'column'
        }}
      >
        <WorkflowIssuesPanel id={panelId} title={title} onClose={close} subscribe={subscribe} />
      </SlideFade>
    </Panel>
  );
};

const WorkflowIssuesPanel = ({
  id,
  title,
  onClose,
  subscribe
}: {
  id: string;
  title: string;
  onClose: () => void;
  subscribe: (onChange: () => void) => () => void;
}) => {
  const { t } = useTranslation();
  const runtime = useWorkflowRuntime();
  const focusIssueNode = useWorkflowIssueFocusAction();
  const focusNodes = useWorkflowCanvasValue((value) => value.focusNodes);
  const setPresentationMode = useWorkflowUIValue((value) => value.setPresentationMode);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
  }, []);
  const getSnapshot = useCallback(
    () => (runtime && !runtime.isDisposed() ? runtime.getWorkflow() : undefined),
    [runtime]
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const nodes = snapshot?.nodes.filter(({ issues }) => issues.length > 0) ?? [];
  const configIssues = snapshot && runtime?.getWorkflowIssues().chatConfigIssues;

  const locate = (nodeId: string) => {
    if (!runtime || runtime.isDisposed()) return;
    // 先展开祖先，否则画布会定位到折叠容器而非清单所指的节点。
    const seen = new Set<string>();
    let parentId = runtime.getNode(nodeId)?.parentNodeId;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = runtime.getNodeHandle(parentId);
      if (parent?.view.isFolded) parent.setFolded(false);
      parentId = parent?.data.parentNodeId;
    }
    setPresentationMode(false);
    focusIssueNode(nodeId);
    focusNodes([nodeId], { padding: 0.6, minZoom: 0.6 });
  };

  return (
    <Flex
      as={'section'}
      id={id}
      aria-label={title}
      direction={'column'}
      minH={0}
      bg={'white'}
      borderRadius={'md'}
      boxShadow={'3px 0 20px rgba(0, 0, 0, 0.2)'}
      overflow={'hidden'}
      pointerEvents={'auto'}
    >
      <Flex minH={'56px'} px={6} align={'center'} justify={'space-between'} flexShrink={0}>
        <Text as={'h2'} fontSize={'md'} fontWeight={'medium'} color={'myGray.900'}>
          {title}
        </Text>
        <IconButton
          ref={closeButtonRef}
          aria-label={t('common:Close')}
          variant={'ghost'}
          boxSize={'30px'}
          minW={'30px'}
          onClick={onClose}
          icon={<MyIcon name={'common/closeLight'} w={'20px'} h={'20px'} />}
        />
      </Flex>
      <Box overflowY={'auto'} minH={0} p={5} pt={0}>
        {snapshot && nodes.length === 0 && !configIssues?.length && (
          <Text color={'myGray.500'} fontSize={'sm'}>
            {t('workflow:issues.empty')}
          </Text>
        )}
        {nodes.map(({ nodeId, name, avatar, issues }) => {
          const description = summarizeWorkflowIssues(issues, t);
          return (
            <Box
              key={nodeId}
              borderBottom={'1px solid'}
              borderColor={'myGray.200'}
              _last={{ borderBottomWidth: 0 }}
              py={'1px'}
            >
              <Button
                variant={'unstyled'}
                display={'flex'}
                justifyContent={'space-between'}
                gap={2}
                w={'full'}
                minH={'57px'}
                h={'auto'}
                p={1}
                borderRadius={'sm'}
                textAlign={'left'}
                _hover={{ bg: 'rgba(17, 24, 36, 0.05)' }}
                sx={{
                  '&:hover [data-locate-arrow], &:focus-visible [data-locate-arrow]': { opacity: 1 }
                }}
                onClick={() => locate(nodeId)}
              >
                <Box minW={0} flex={1}>
                  <Flex align={'center'} gap={2}>
                    <Avatar
                      src={avatar}
                      alt=""
                      boxSize={'24px'}
                      flexShrink={0}
                      borderRadius={'xs'}
                    />
                    <MyTooltip label={name} showOnlyWhenOverflow>
                      <Text
                        isTruncated
                        minW={0}
                        fontSize={'md'}
                        lineHeight={'24px'}
                        fontWeight={'medium'}
                        color={'myGray.900'}
                      >
                        {name}
                      </Text>
                    </MyTooltip>
                  </Flex>
                  <MyTooltip label={description} showOnlyWhenOverflow>
                    <Text
                      isTruncated
                      ml={8}
                      mt={'4px'}
                      fontSize={'sm'}
                      lineHeight={'20px'}
                      fontWeight={'medium'}
                      color={'myGray.500'}
                    >
                      {description}
                    </Text>
                  </MyTooltip>
                </Box>
                <Flex
                  data-locate-arrow
                  opacity={[1, 0]}
                  align={'center'}
                  justify={'center'}
                  boxSize={8}
                  flexShrink={0}
                  bg={'white'}
                  border={'1px solid'}
                  borderColor={'myGray.250'}
                  borderRadius={'sm'}
                  boxShadow={'1'}
                >
                  <MyIcon name={'common/arrowRight'} w={'16px'} h={'16px'} color={'myGray.600'} />
                </Flex>
              </Button>
            </Box>
          );
        })}
        {!!configIssues?.length && (
          <Box py={2} px={1}>
            <Text fontWeight={'medium'} color={'myGray.900'}>
              {t('workflow:template.system_config')}
            </Text>
            <Text fontSize={'sm'} color={'myGray.500'}>
              {summarizeWorkflowIssues(configIssues, t)}
            </Text>
          </Box>
        )}
      </Box>
    </Flex>
  );
};

export default WorkflowIssuesButton;

import React, {
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { useMemoizedFn } from 'ahooks';
import { isEqual } from 'lodash-es';
import { createContext, useContextSelector } from 'use-context-selector';
import { defaultApp } from '@/web/core/app/constants';
import { delAppById, getAppDetailById, putAppById } from '@/web/core/app/api';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import {
  isAgentAppType,
  isKnownAppType,
  type AppChatConfigType,
  type AppDetailType
} from '@fastgpt/global/core/app/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';
import { type PostPublishAppProps } from '@/global/core/app/api';
import { type UpdateAppBodyType } from '@fastgpt/global/openapi/core/app/common/api';
import { postPublishApp, getAppLatestVersion } from '@/web/core/app/api/version';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import dynamic from 'next/dynamic';
import { useDisclosure } from '@chakra-ui/react';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { hasDebugToolInNodes } from '@fastgpt/global/core/app/utils';
import { ToastHandledError } from '@fastgpt/global/common/error/utils';
import type { WorkflowSaveRequest } from '@/web/core/workflow/editor/session/workflowPersistence';

const InfoModal = dynamic(() => import('./InfoModal'));
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export enum TabEnum {
  'appEdit' = 'appEdit',
  'publish' = 'publish',
  'logs' = 'logs'
}

type AppContextType = {
  appId: string;
  currentTab: TabEnum;
  route2Tab: (currentTab: TabEnum) => void;
  appDetail: AppDetailType;
  openPublishedVersion: boolean;
  setAppDetail: Dispatch<SetStateAction<AppDetailType>>;
  /** 最近一次从服务端加载或保存成功的定时任务列表（已保存基线）；null 表示尚未载入。 */
  savedScheduledTasks: ScheduledTaskClientItemType[] | null;
  setSavedScheduledTasks: Dispatch<SetStateAction<ScheduledTaskClientItemType[] | null>>;
  /** 仅定时任务改动时的未保存状态：工作副本与已保存基线不一致。 */
  scheduledTasksDirty: boolean;
  /** 同步读取当前定时任务工作副本；避免编辑器订阅任务列表导致整页重渲染。 */
  getScheduledTasks: () => ScheduledTaskClientItemType[];
  /** 写入定时任务工作副本（编辑器弹窗内的新建/编辑/删除/启停）。 */
  setScheduledTasks: (tasks: ScheduledTaskClientItemType[]) => void;
  /** 切换云端版本：工作副本与已保存基线一起切到该版本的任务。 */
  switchVersionScheduledTasks: (tasks: ScheduledTaskClientItemType[]) => void;
  /** 切换编辑快照（云端版本、本地草稿或历史回放）时同步推进文档世代与来源版本 ID，阻断飞行中旧保存回执污染。 */
  setDocumentSourceVersion?: (versionId: string | undefined) => void;
  loadingApp: boolean;
  updateAppDetail: (data: UpdateAppBodyType) => Promise<void>;
  onOpenInfoEdit: () => void;
  onDelApp: () => void;
  onSaveApp: AppSaveHandler;
  appLatestVersion:
    | {
        nodes: StoreNodeItemType[];
        edges: StoreEdgeItemType[];
        chatConfig: AppChatConfigType;
        referenceSnapshots?: AppVersionSchemaType['referenceSnapshots'];
      }
    | undefined;
  reloadAppLatestVersion: () => void;
  reloadApp: () => void;
};

type SaveAppScope = {
  appId: string;
  latestToken: number;
  /** 文档编辑快照世代：切换应用、重载详情或切换历史/草稿时递增，防止旧保存回执覆写新文档来源。 */
  documentEpoch: number;
  /** 当前编辑快照线绑定的来源版本 ID（同步 ref，供排队中的连续保存即时读取最新推进值）。 */
  sourceVersionId?: string;
  /** 各编辑世代已由保存回执推进到的最新 versionId，供同世代排队中的后续保存即时继承。 */
  advancedVersionByEpoch: Map<number, string>;
};

type SaveAppParams = {
  scope: SaveAppScope;
  data: PostPublishAppProps;
  request?: WorkflowSaveRequest;
  saveToken: number;
  documentEpoch: number;
  /** 入队时捕获的来源版本 ID：显式传入（含 undefined）优先，否则读取当前 scope 同步来源。 */
  capturedSourceVersionId?: string;
  /** 入队时刻该世代已推进到的 versionId；若出队时发生变化，说明前序排队保存已产出新版本。 */
  enqueuedAdvancedVersion?: string;
  /** 捕获入队时的配置引用；Runtime effect 可能晚于保存响应同步编辑。 */
  chatConfigSnapshot: AppDetailType['chatConfig'];
};

type QueuedSaveApp = SaveAppParams & {
  resolve: (saved: boolean) => void;
  reject: (error: unknown) => void;
};

const isBackgroundSave = (data: PostPublishAppProps) =>
  data.autoSave === true && data.isPublish !== true;

/**
 * 决定保存回执能否回填定时任务：
 * - 载荷未带任务 → 不动任务（表单/对话应用把任务存在应用表单里，旧客户端也不带该字段）；
 * - 工作流编辑器保存：请求发出后用户又改了任务 → 保留新编辑，迟到回执不覆盖；
 * - 其余保存（无请求快照）→ 按回执回填并推进已保存基线。
 */
export const resolveAppliedScheduledTasks = ({
  payload,
  request,
  currentTasks
}: {
  payload?: ScheduledTaskClientItemType[];
  request?: WorkflowSaveRequest;
  currentTasks: ScheduledTaskClientItemType[];
}): ScheduledTaskClientItemType[] | undefined => {
  if (payload === undefined) return undefined;
  if (!request || request.scheduledTasks === undefined) return payload;
  // 请求快照与当前工作副本不一致，说明用户在请求发出后又编辑了任务。
  if (!isEqual(request.scheduledTasks, currentTasks)) return undefined;
  return payload;
};

export type AppSaveHandler = (
  data: PostPublishAppProps,
  request?: WorkflowSaveRequest
) => Promise<boolean>;

export const AppContext = createContext<AppContextType>({
  appId: '',
  currentTab: TabEnum.appEdit,
  route2Tab: function (_currentTab: TabEnum): void {
    throw new Error('Function not implemented.');
  },
  appDetail: defaultApp,
  openPublishedVersion: false,
  loadingApp: false,
  updateAppDetail: function (_data: UpdateAppBodyType): Promise<void> {
    throw new Error('Function not implemented.');
  },
  setAppDetail: function (_value: SetStateAction<AppDetailType>): void {
    throw new Error('Function not implemented.');
  },
  savedScheduledTasks: null,
  setSavedScheduledTasks: function (
    _value: SetStateAction<ScheduledTaskClientItemType[] | null>
  ): void {
    throw new Error('Function not implemented.');
  },
  scheduledTasksDirty: false,
  getScheduledTasks: function (): ScheduledTaskClientItemType[] {
    return [];
  },
  setScheduledTasks: function (_tasks: ScheduledTaskClientItemType[]): void {
    throw new Error('Function not implemented.');
  },
  switchVersionScheduledTasks: function (_tasks: ScheduledTaskClientItemType[]): void {
    throw new Error('Function not implemented.');
  },
  onOpenInfoEdit: function (): void {
    throw new Error('Function not implemented.');
  },
  onDelApp: function (): void {
    throw new Error('Function not implemented.');
  },
  onSaveApp: (_data: PostPublishAppProps, _request?: WorkflowSaveRequest) => {
    throw new Error('Function not implemented.');
  },
  appLatestVersion: undefined,
  reloadAppLatestVersion: function (): void {
    throw new Error('Function not implemented.');
  },
  reloadApp: function (): void {
    throw new Error('Function not implemented.');
  }
});

/** 编辑器挂载后再提示，避免首屏加载时提示提前消失。 */
export const usePublishedVersionToast = () => {
  const { toast } = useToast();
  const shouldNotify = useContextSelector(
    AppContext,
    (value) => value.openPublishedVersion && value.appDetail.permission.hasWritePer
  );
  const notified = useRef(false);
  useEffect(() => {
    if (!shouldNotify || notified.current) return;
    notified.current = true;
    toast({ status: 'success', title: i18nT('app:switched_to_published_version') });
  }, [shouldNotify, toast]);
};

const AppContextProvider = ({
  children,
  openPublishedVersion = false
}: PropsWithChildren<{ openPublishedVersion?: boolean }>) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const router = useRouter();
  const { appId, currentTab = TabEnum.appEdit } = router.query as {
    appId: string;
    currentTab: TabEnum;
  };
  const saveScopeRef = useRef<SaveAppScope>({
    appId,
    latestToken: 0,
    documentEpoch: 0,
    sourceVersionId: undefined,
    advancedVersionByEpoch: new Map()
  });
  const saveQueuesRef = useRef(new Map<string, QueuedSaveApp[]>());

  // layout effect 切换应用时立即废弃旧的保存作用域，即使之后回到同一 app。
  useBrowserLayoutEffect(() => {
    const scope: SaveAppScope = {
      appId,
      latestToken: 0,
      documentEpoch: 0,
      sourceVersionId: undefined,
      advancedVersionByEpoch: new Map()
    };
    saveScopeRef.current = scope;
    return () => {
      saveScopeRef.current = {
        appId,
        latestToken: 0,
        documentEpoch: 0,
        sourceVersionId: undefined,
        advancedVersionByEpoch: new Map()
      };
      const pending = saveQueuesRef.current.get(appId);
      if (!pending) return;
      // 已确认的显式保存和发布继续按原 appId 提交，离页只淘汰尚未提交的旧自动草稿。
      for (let index = pending.length - 1; index >= 0; index--) {
        const save = pending[index];
        if (save.scope === scope && isBackgroundSave(save.data)) {
          pending.splice(index, 1);
          save.resolve(false);
        }
      }
    };
  }, [appId]);

  const {
    isOpen: isOpenInfoEdit,
    onOpen: onOpenInfoEdit,
    onClose: onCloseInfoEdit
  } = useDisclosure();
  const route2Tab = useCallback(
    (currentTab: `${TabEnum}`) => {
      router.push({
        query: {
          ...router.query,
          currentTab
        }
      });
    },
    [router]
  );

  const [appDetail, setAppDetail] = useState<AppDetailType>(defaultApp);
  const [savedScheduledTasks, setSavedScheduledTasks] = useState<
    ScheduledTaskClientItemType[] | null
  >(null);
  /** 定时任务工作副本的读取入口：ref 在提交后同步，订阅方不必因任务编辑而整页重渲染。 */
  const appDetailRef = useRef(appDetail);
  useBrowserLayoutEffect(() => {
    appDetailRef.current = appDetail;
  }, [appDetail]);
  const getScheduledTasks = useCallback(() => appDetailRef.current.scheduledTasks ?? [], []);
  const setScheduledTasks = useCallback((tasks: ScheduledTaskClientItemType[]) => {
    setAppDetail((state) => ({ ...state, scheduledTasks: tasks }));
  }, []);
  const switchVersionScheduledTasks = useCallback((tasks: ScheduledTaskClientItemType[]) => {
    setAppDetail((state) => ({ ...state, scheduledTasks: tasks }));
    setSavedScheduledTasks(tasks);
  }, []);
  /** 仅任务改动也算未保存：工作副本与已保存基线不一致即为脏。 */
  const scheduledTasksDirty = useMemo(
    () =>
      savedScheduledTasks !== null && !isEqual(savedScheduledTasks, appDetail.scheduledTasks ?? []),
    [appDetail.scheduledTasks, savedScheduledTasks]
  );

  const setDocumentSourceVersion = useCallback((nextVersionId: string | undefined) => {
    const scope = saveScopeRef.current;
    scope.documentEpoch += 1;
    scope.sourceVersionId = nextVersionId;
    setAppDetail((state) => {
      if (state._id !== scope.appId || state.versionId === nextVersionId) return state;
      return { ...state, versionId: nextVersionId };
    });
  }, []);

  const { loading: loadingApp, runAsync: reloadApp } = useRequest(
    () => {
      if (appId) {
        return getAppDetailById(appId, { version: openPublishedVersion ? 'published' : undefined });
      }
      return Promise.resolve(defaultApp);
    },
    {
      manual: false,
      refreshDeps: [appId, openPublishedVersion],
      errorToast: t('common:core.app.error.Get app failed'),
      onError(_err: any) {
        router.replace('/dashboard/agent');
      },
      onSuccess(res) {
        if (saveScopeRef.current.appId === res._id) {
          saveScopeRef.current.documentEpoch += 1;
          saveScopeRef.current.sourceVersionId = res.versionId;
        }
        setAppDetail(res);
        setSavedScheduledTasks(res.scheduledTasks ?? []);
        const { version, ...query } = router.query;
        if (openPublishedVersion && version === 'published' && query.appId === res._id) {
          void router.replace(
            { pathname: router.pathname, query, hash: window.location.hash },
            undefined,
            { shallow: true, scroll: false }
          );
        }
      }
    }
  );

  const isKnownType = isKnownAppType(appDetail.type);
  const { data: appLatestVersion, run: reloadAppLatestVersion } = useRequest(
    () => getAppLatestVersion({ appId }),
    {
      manual: !appDetail?.permission?.hasWritePer || !isKnownType,
      refreshDeps: [appDetail?.permission?.hasWritePer, isKnownType]
    }
  );

  const { runAsync: updateAppDetail } = useRequest(async (data: UpdateAppBodyType) => {
    if (!isKnownAppType(appDetail.type)) {
      return Promise.reject(t('app:unknown_app_type_tip'));
    }
    await putAppById(appId, data);
    const { avatar, intro, ...rest } = data;
    setAppDetail((state) => ({
      ...state,
      ...rest,
      ...(avatar !== undefined && { avatar: avatar ?? '' }),
      ...(intro !== undefined && { intro: intro ?? '' })
    }));
  });

  /** 处理一笔已出队的保存。调用方负责 loading 和提示，队列直接等待 API 结果。 */
  const saveApp = useMemoizedFn(
    async ({
      scope,
      data,
      request,
      saveToken,
      documentEpoch,
      capturedSourceVersionId,
      enqueuedAdvancedVersion,
      chatConfigSnapshot
    }: SaveAppParams) => {
      const isCurrentScope = () => scope === saveScopeRef.current;
      const isCurrentDocument = () => isCurrentScope() && documentEpoch === scope.documentEpoch;
      const isLatestSave = () => isCurrentScope() && saveToken === scope.latestToken;
      if (!isCurrentScope() && isBackgroundSave(data)) return false;

      if (data.isPublish && hasDebugToolInNodes(data.nodes)) {
        toast({
          title: t('app:publish_remove_debug_tool_tip'),
          status: 'warning'
        });
        throw new ToastHandledError('Debug tool cannot be published');
      }

      const currentAdvancedVersion = scope.advancedVersionByEpoch.get(documentEpoch);
      // 同编辑世代的前序排队保存已产出新 versionId（如 V1 -> V2）：后续排队保存自动继承最新 versionId。
      const resolvedSourceVersionId =
        currentAdvancedVersion !== undefined && currentAdvancedVersion !== enqueuedAdvancedVersion
          ? currentAdvancedVersion
          : capturedSourceVersionId;

      const { sourceVersionId: _ignoredSourceVersionId, ...restData } = data;
      const requestPayload: PostPublishAppProps =
        resolvedSourceVersionId !== undefined
          ? { ...restData, sourceVersionId: resolvedSourceVersionId }
          : restData;

      let savedResult: Awaited<ReturnType<typeof postPublishApp>>;
      try {
        savedResult = await postPublishApp(scope.appId, requestPayload);
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'statusText' in error &&
          error.statusText === AppErrEnum.unExist
        ) {
          saveQueuesRef.current
            .get(scope.appId)
            ?.splice(0)
            .forEach((save) => save.resolve(false));
          if (isCurrentScope()) router.replace('/dashboard/agent');
          return false;
        }
        if (!isCurrentScope()) return false;
        throw error;
      }

      const savedVersionId = savedResult?.versionId ?? savedResult?.workflow?.versionId;
      if (savedVersionId) {
        if (scope.advancedVersionByEpoch.size >= 32) {
          const oldestEpoch = scope.advancedVersionByEpoch.keys().next().value;
          if (oldestEpoch !== undefined) {
            scope.advancedVersionByEpoch.delete(oldestEpoch);
          }
        }
        scope.advancedVersionByEpoch.set(documentEpoch, savedVersionId);
      }

      if (!isCurrentScope()) {
        // 已卸载的 Workflow 编辑器仍需真实保存回执，以清理本次落库的本地备份。
        return !isBackgroundSave(data) || request !== undefined;
      }

      // 仅当保存期间未发生文档/版本切换时推进当前编辑快照线的 sourceVersionId，防止迟到回执污染新文档。
      if (savedVersionId && isCurrentDocument()) {
        scope.sourceVersionId = savedVersionId;
        request?.onSourceVersionAdvanced?.(savedVersionId, resolvedSourceVersionId);
      }

      if (isLatestSave() && isCurrentDocument()) {
        // 定时任务是应用级工作副本：请求发出后用户又改了任务时，迟到回执不得覆盖新编辑。
        const appliedTasks = resolveAppliedScheduledTasks({
          payload: data.scheduledTasks,
          request,
          currentTasks: appDetail.scheduledTasks ?? []
        });
        // 配置会回灌 Runtime，等到更新执行时再次核对应用和请求快照。
        setAppDetail((state) => {
          if (state._id !== scope.appId || !isLatestSave() || !isCurrentDocument()) return state;
          const nextVersionPatch = savedVersionId ? { versionId: savedVersionId } : {};
          if (
            request &&
            (request.runtime.isDisposed() ||
              request.runtime.getSavepoint().contentRevision !== request.contentRevision)
          ) {
            return savedVersionId ? { ...state, ...nextVersionPatch } : state;
          }
          return {
            ...state,
            ...nextVersionPatch,
            nodes: data.nodes,
            edges: data.edges,
            ...(state.chatConfig === chatConfigSnapshot ? { chatConfig: data.chatConfig } : {}),
            ...(appliedTasks !== undefined && {
              scheduledTasks: appliedTasks
            }),
            ...(data.referenceSnapshots !== undefined && {
              referenceSnapshots: data.referenceSnapshots
            })
          };
        });
        // 只有仍是当前文档的最新保存时，才推进已保存基线（避免旧回执把新编辑标成已保存）。
        if (appliedTasks !== undefined && isLatestSave() && isCurrentDocument()) {
          setSavedScheduledTasks(appliedTasks);
        }
      } else if (savedVersionId && isCurrentDocument()) {
        setAppDetail((state) =>
          state._id === scope.appId ? { ...state, versionId: savedVersionId } : state
        );
      }
      if (data.isPublish || isLatestSave()) reloadAppLatestVersion();
      return true;
    }
  );

  /** 每个应用按入队顺序保存，只有队尾连续自动草稿可以被最新草稿替换。 */
  const onSaveApp = useCallback(
    (data: PostPublishAppProps, request?: WorkflowSaveRequest) => {
      const scope = saveScopeRef.current;
      // 发布版另开编辑会话，后台保存不能覆盖原工作副本。
      if (
        (openPublishedVersion && isBackgroundSave(data)) ||
        scope.appId !== appId ||
        appDetail._id !== appId ||
        !isKnownAppType(appDetail.type) ||
        !appDetail.permission.hasWritePer ||
        (request && request.appId !== appId)
      ) {
        return Promise.resolve(false);
      }

      return new Promise<boolean>((resolve, reject) => {
        const queues = saveQueuesRef.current;
        const runningQueue = queues.get(appId);
        const pending = runningQueue ?? [];
        const previous = pending.at(-1);
        if (previous && isBackgroundSave(previous.data) && isBackgroundSave(data)) {
          pending.pop();
          previous.resolve(false);
        }
        // 统一以 request 自有 sourceVersionId 为准（保留显式 undefined，避免旧草稿误落回云端 versionId）。
        const capturedSourceVersionId = (() => {
          if (request && Object.hasOwn(request, 'sourceVersionId')) {
            return request.sourceVersionId;
          }
          if (Object.hasOwn(data, 'sourceVersionId')) {
            return data.sourceVersionId;
          }
          return scope.sourceVersionId;
        })();
        pending.push({
          scope,
          data,
          request,
          saveToken: ++scope.latestToken,
          documentEpoch: scope.documentEpoch,
          capturedSourceVersionId,
          enqueuedAdvancedVersion: scope.advancedVersionByEpoch.get(scope.documentEpoch),
          chatConfigSnapshot: appDetail.chatConfig,
          resolve,
          reject
        });
        if (runningQueue) return;

        // 每项独立结算，失败后也继续提交后续显式操作。
        queues.set(appId, pending);
        void (async () => {
          try {
            for (let save = pending.shift(); save; save = pending.shift()) {
              try {
                save.resolve(await saveApp(save));
              } catch (error) {
                save.reject(error);
              }
            }
          } finally {
            queues.delete(appId);
          }
        })();
      });
    },
    [
      appDetail._id,
      appDetail.chatConfig,
      appDetail.permission.hasWritePer,
      appDetail.type,
      appId,
      openPublishedVersion,
      saveApp
    ]
  );

  const isAgent = isAgentAppType(appDetail.type);
  const { openConfirm, ConfirmModal } = useConfirm();
  const { runAsync: deleteApp } = useRequest(
    async () => {
      if (!appDetail || !isKnownAppType(appDetail.type)) {
        return Promise.reject(t('app:unknown_app_type_tip'));
      }
      return delAppById(appDetail._id);
    },
    {
      onSuccess(data) {
        data.forEach((appId) => {
          localStorage.removeItem(`app_log_keys_${appId}`);
        });

        router.replace(isAgent ? `/dashboard/agent` : `/dashboard/tool`);
      },
      successToast: t('common:delete_success'),
      errorToast: t('common:delete_failed')
    }
  );
  const onDelApp = useCallback(() => {
    if (!isKnownAppType(appDetail.type)) return;
    openConfirm({
      title: t('common:delete_warning'),
      customContent: isAgent ? t('app:confirm_del_app_tip') : t('app:confirm_del_tool_tip'),
      onConfirm: deleteApp,
      confirmButtonVariant: 'dangerFill',
      inputConfirmText: appDetail.name
    })();
  }, [openConfirm, isAgent, deleteApp, appDetail.name, appDetail.type, t]);

  const contextValue: AppContextType = useMemo(
    () => ({
      appId,
      currentTab,
      route2Tab,
      appDetail,
      openPublishedVersion,
      setAppDetail,
      savedScheduledTasks,
      setSavedScheduledTasks,
      scheduledTasksDirty,
      getScheduledTasks,
      setScheduledTasks,
      switchVersionScheduledTasks,
      setDocumentSourceVersion,
      loadingApp,
      updateAppDetail,
      onOpenInfoEdit,
      onDelApp,
      onSaveApp,
      appLatestVersion,
      reloadAppLatestVersion,
      reloadApp
    }),
    [
      appDetail,
      savedScheduledTasks,
      scheduledTasksDirty,
      getScheduledTasks,
      setScheduledTasks,
      switchVersionScheduledTasks,
      appId,
      appLatestVersion,
      currentTab,
      loadingApp,
      onDelApp,
      onOpenInfoEdit,
      onSaveApp,
      openPublishedVersion,
      reloadApp,
      reloadAppLatestVersion,
      route2Tab,
      setDocumentSourceVersion,
      updateAppDetail
    ]
  );

  return (
    <AppContext.Provider value={contextValue}>
      {children}
      {isOpenInfoEdit && <InfoModal onClose={onCloseInfoEdit} />}

      <ConfirmModal />
    </AppContext.Provider>
  );
};

export default AppContextProvider;

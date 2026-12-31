import { hydrateWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReactFlowProvider } from '@xyflow/react';
import { AppContext, type AppSaveHandler, type TabEnum } from '@/pageComponents/app/detail/context';
import { defaultApp } from '@/web/core/app/constants';
import type { AppChatConfigType, AppDetailType } from '@fastgpt/global/core/app/type';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { materializeWorkflow } from '@/web/core/workflow/editor/codec';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import {
  useWorkflowHistory,
  useWorkflowPersistence,
  useWorkflowRuntime,
  useWorkflowSessionActions,
  WorkflowSessionProvider,
  type WorkflowHistoryState,
  type WorkflowPersistenceState,
  type WorkflowSessionActions
} from '@/web/core/workflow/editor/session/workflowSession';
import { createWorkflowSourceLineageTracker } from '@/web/core/workflow/editor/session/workflowHistory';
import {
  readWorkflowLocalDraft,
  saveWorkflowLocalDraft
} from '@/web/core/workflow/localDraft/storage';
import { useWorkflowDraftLifecycle } from '@/web/core/workflow/localDraft/useWorkflowDraftLifecycle';
import type { WorkflowSaveRequest } from '@/web/core/workflow/editor/session/workflowPersistence';
import type { WorkflowRuntimePort } from '@fastgpt/global/core/workflow/editor/types';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    AppContext: createContext({
      appDetail: { chatConfig: {} },
      setAppDetail: () => undefined
    })
  };
});
vi.mock('@/web/core/workflow/localDraft/useWorkflowAuthExpiredDraft', () => ({
  useWorkflowAuthExpiredDraft: () => ({
    authExpiredModal: undefined,
    handleBeforeUnloadAuthExpired: () => ({ isAuthExpiredRedirecting: false }),
    setBeforeUnloadAutoSaving: () => undefined,
    shouldSkipUnmountAutoSave: () => true
  })
}));
vi.mock('@/web/support/user/useUserStore', () => {
  const state = { userInfo: { team: { tmbId: 'member-a' } } };
  return { useUserStore: Object.assign(() => state, { getState: () => state }) };
});
vi.mock('@/web/core/workflow/modelData', () => ({
  getWorkflowModelCheckData: vi.fn(async () => ({ references: [], defaultModelIds: {} })),
  peekWorkflowEnvironmentModels: vi.fn(() => undefined)
}));
vi.mock('@/web/core/ai/model/modelData', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureModelCatalog: vi.fn(async () => ({}))
}));
vi.mock('@/web/core/workflow/editor/react/workflowEditorProvider', () => ({
  WorkflowEditorProvider: ({ children }: { children: React.ReactNode }) => children
}));

const t = ((key: string) => key) as TFunction;

const emptyDocument = () =>
  materializeWorkflow({ input: { nodes: [], edges: [] }, chatConfig: {}, t });

const answerDocument = () =>
  materializeWorkflow({
    input: {
      nodes: [
        {
          nodeId: 'answer',
          flowNodeType: FlowNodeTypeEnum.answerNode,
          name: 'Answer',
          position: { x: 0, y: 0 },
          inputs: [],
          outputs: []
        }
      ],
      edges: []
    },
    chatConfig: {},
    t
  });

const createCloudVersion = (
  overrides: Pick<AppVersionSchemaType, 'nodes' | 'edges' | 'chatConfig' | 'versionName' | '_id'>
): AppVersionSchemaType => ({
  tmbId: '507f1f77bcf86cd799439012',
  appId: '507f1f77bcf86cd799439013',
  time: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides
});

type TestHost = {
  runtime: WorkflowRuntimePort | null;
} & WorkflowSessionActions &
  WorkflowPersistenceState &
  WorkflowHistoryState;

const renderWithChild = <P extends { children: React.ReactNode }>(
  component: React.ComponentType<P>,
  props: Omit<P, 'children'>,
  child: React.ReactNode
) => {
  const fullProps = { ...props, children: child } as P;
  return React.createElement(component, fullProps);
};

const renderHost = async ({
  chatConfig = {},
  versionId,
  onSaveApp
}: {
  chatConfig?: AppChatConfigType;
  versionId?: string;
  onSaveApp?: AppSaveHandler;
} = {}) => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const appDetail: { current: AppDetailType } = {
    current: {
      ...defaultApp,
      _id: 'app-a',
      permission: new AppPermission({ isOwner: true }),
      chatConfig,
      ...(versionId !== undefined ? { versionId } : {})
    }
  };
  const setAppDetail = vi.fn<React.Dispatch<React.SetStateAction<AppDetailType>>>((updater) => {
    appDetail.current = typeof updater === 'function' ? updater(appDetail.current) : updater;
  });
  const setSourceVersion = vi.fn((nextVersionId: string | undefined) => {
    appDetail.current = { ...appDetail.current, versionId: nextVersionId };
  });
  let host: TestHost | undefined;

  const Observer = () => {
    host = {
      runtime: useWorkflowRuntime(),
      ...useWorkflowSessionActions(),
      ...useWorkflowPersistence(),
      ...useWorkflowHistory()
    };
    return null;
  };

  const contextValue: React.ComponentProps<typeof AppContext.Provider>['value'] = {
    appId: 'app-a',
    currentTab: 'appEdit' as TabEnum,
    route2Tab: () => undefined,
    appDetail: appDetail.current,
    openPublishedVersion: false,
    setAppDetail,
    savedScheduledTasks: null,
    setSavedScheduledTasks: () => undefined,
    scheduledTasksDirty: false,
    getScheduledTasks: () => [],
    setScheduledTasks: () => undefined,
    switchVersionScheduledTasks: () => undefined,
    setDocumentSourceVersion: setSourceVersion,
    loadingApp: false,
    updateAppDetail: async () => undefined,
    onOpenInfoEdit: () => undefined,
    onDelApp: () => undefined,
    onSaveApp: onSaveApp ?? (async () => false),
    appLatestVersion: undefined,
    reloadAppLatestVersion: () => undefined,
    reloadApp: () => undefined
  };

  await act(async () => {
    root.render(
      renderWithChild(
        AppContext.Provider,
        { value: contextValue },
        React.createElement(
          ReactFlowProvider,
          null,
          renderWithChild(
            WorkflowSessionProvider,
            {
              appId: 'app-a',
              appDetailChatConfig: chatConfig,
              onChatConfigChange: (nextChatConfig: AppChatConfigType) => {
                appDetail.current.chatConfig = nextChatConfig;
              }
            },
            React.createElement(Observer)
          )
        )
      )
    );
  });

  return { root, setSourceVersion, readHost: () => host! };
};

describe('WorkflowSessionProvider snapshot sourceVersionId provenance', () => {
  let dom: JSDOM;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://example.test/app/detail?appId=app-a'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
  });

  afterEach(() => {
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('binds sourceVersionId to local draft recovery, undo/redo, and legacy drafts without sourceVersionId', async () => {
    const versionA = '68ad85a7463006c963799c01';
    const versionB = '68ad85a7463006c963799c02';
    const cloudDocB = emptyDocument();
    const draftDocA = answerDocument();

    saveWorkflowLocalDraft({
      appId: 'app-a',
      tmbId: 'member-a',
      restoreAfterLogin: false,
      sourceVersionId: versionA,
      data: {
        nodes: draftDocA.nodes,
        edges: draftDocA.edges,
        chatConfig: { welcomeText: 'draft-from-A' }
      }
    });

    const { root, readHost, setSourceVersion } = await renderHost({
      chatConfig: { welcomeText: 'cloud-B' },
      versionId: versionB
    });

    try {
      await act(async () => {
        readHost().loadInitialWorkflow({
          input: { nodes: cloudDocB.nodes, edges: cloudDocB.edges },
          chatConfig: { welcomeText: 'cloud-B' },
          sourceVersionId: versionB
        });
      });

      expect(readHost().isSaved).toBe(false);
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('draft-from-A');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionA
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionA);

      await act(async () => {
        readHost().undo();
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('cloud-B');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionB
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionB);

      await act(async () => {
        readHost().redo();
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('draft-from-A');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionA
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionA);

      // 恢复缺少 sourceVersionId 的旧本地草稿时，不能误沿用云端版本 B。
      saveWorkflowLocalDraft({
        appId: 'app-a',
        tmbId: 'member-a',
        restoreAfterLogin: false,
        data: {
          nodes: draftDocA.nodes,
          edges: draftDocA.edges,
          chatConfig: { welcomeText: 'legacy-draft-no-source' }
        }
      });
      await act(async () => {
        readHost().loadInitialWorkflow({
          input: { nodes: cloudDocB.nodes, edges: cloudDocB.edges },
          chatConfig: { welcomeText: 'cloud-B' },
          sourceVersionId: versionB
        });
      });
      const legacyReq = readHost().createSaveRequest('app-a', { explicit: true });
      expect(legacyReq?.sourceVersionId).toBeUndefined();
      expect(setSourceVersion).toHaveBeenLastCalledWith(undefined);
    } finally {
      act(() => root.unmount());
    }
  });

  it('tracks sourceVersionId through cloud version switch, undo, redo (B -> A -> B -> A) and save advancement', async () => {
    const versionA = '68ad85a7463006c963799d01';
    const versionB = '68ad85a7463006c963799d02';
    const versionV2 = '68ad85a7463006c963799d03';
    const versionV3 = '68ad85a7463006c963799d04';
    const cloudDocB = emptyDocument();
    const cloudDocA = answerDocument();

    const { root, readHost, setSourceVersion } = await renderHost({
      chatConfig: { welcomeText: 'cloud-B' },
      versionId: versionB
    });

    try {
      await act(async () => {
        readHost().loadInitialWorkflow({
          input: { nodes: cloudDocB.nodes, edges: cloudDocB.edges },
          chatConfig: { welcomeText: 'cloud-B' },
          sourceVersionId: versionB
        });
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionB
      );

      // B -> 切云端 A -> undo -> redo：内容与 sourceVersionId 严格同步 B -> A -> B -> A。
      await act(async () => {
        expect(
          readHost().switchCloudVersion(
            createCloudVersion({
              _id: versionA,
              versionName: 'vA',
              nodes: cloudDocA.nodes,
              edges: cloudDocA.edges,
              chatConfig: { welcomeText: 'cloud-A' }
            })
          )
        ).toBe(true);
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('cloud-A');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionA
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionA);

      await act(async () => {
        readHost().undo();
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('cloud-B');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionB
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionB);

      await act(async () => {
        readHost().redo();
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('cloud-A');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionA
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionA);

      // 同一快照线连续编辑与排队保存推进来源：rev2 -> V2, rev3 -> V3，回退历史仍保持各自来源。
      await act(async () => {
        readHost().runtime?.dispatch({
          type: 'updateChatConfig',
          chatConfig: { welcomeText: 'cloud-A-web', ttsConfig: { type: 'web' } }
        });
      });
      const req1 = readHost().createSaveRequest('app-a', { explicit: true });
      expect(req1?.sourceVersionId).toBe(versionA);

      await act(async () => {
        readHost().runtime?.dispatch({
          type: 'updateChatConfig',
          chatConfig: { welcomeText: 'cloud-A-none', ttsConfig: { type: 'none' } }
        });
      });
      const req2 = readHost().createSaveRequest('app-a', { explicit: true });
      expect(req2?.sourceVersionId).toBe(versionA);

      await act(async () => {
        req1?.onSourceVersionAdvanced?.(versionV2, versionA);
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionV2
      );

      await act(async () => {
        req2?.onSourceVersionAdvanced?.(versionV3, versionV2);
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionV3
      );

      await act(async () => {
        readHost().undo();
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionV2
      );
      await act(async () => {
        readHost().undo();
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionA
      );
      await act(async () => {
        readHost().undo();
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionB
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it('persists snapshot sourceVersionId into local draft and forwards it on beforeunload autosave', async () => {
    const scope = { appId: 'app-a', tmbId: 'member-a' };
    const versionA = '68ad85a7463006c963799f01';
    const data: WorkflowSaveRequest['data'] = {
      nodes: [
        {
          nodeId: 'start',
          name: 'Start',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: { welcomeText: 'From A' },
      referenceSnapshots: []
    };
    const runtime = hydrateWorkflowEditor(data);
    const onSaveApp = vi.fn<AppSaveHandler>(async () => false);
    const leaveSaveSign = { current: true };
    const writtenDraftRef = { current: undefined };

    const Probe = () => {
      useWorkflowDraftLifecycle({
        appId: scope.appId,
        runtime,
        isSaved: false,
        serializeWorkflow: () => data,
        allowLoginRestore: true,
        leaveSaveSign,
        writtenDraftRef,
        getSourceVersionId: () => versionA,
        createSaveRequest: (appId) => ({
          appId,
          runtime,
          sessionId: 'test-session',
          requestToken: 1,
          contentRevision: 1,
          data,
          sourceVersionId: versionA
        })
      });
      return null;
    };

    const appContext: React.ComponentProps<typeof AppContext.Provider>['value'] = {
      appId: scope.appId,
      currentTab: 'appEdit' as TabEnum,
      route2Tab: () => undefined,
      appDetail: {
        ...defaultApp,
        _id: scope.appId,
        versionId: '68ad85a7463006c963799f02',
        permission: new AppPermission({ isOwner: true })
      },
      openPublishedVersion: false,
      setAppDetail: () => undefined,
      savedScheduledTasks: null,
      setSavedScheduledTasks: () => undefined,
      scheduledTasksDirty: false,
      getScheduledTasks: () => [],
      setScheduledTasks: () => undefined,
      switchVersionScheduledTasks: () => undefined,
      loadingApp: false,
      updateAppDetail: async () => undefined,
      onOpenInfoEdit: () => undefined,
      onDelApp: () => undefined,
      onSaveApp,
      appLatestVersion: undefined,
      reloadAppLatestVersion: () => undefined,
      reloadApp: () => undefined
    };

    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => {
        root.render(
          renderWithChild(AppContext.Provider, { value: appContext }, React.createElement(Probe))
        );
      });

      await act(async () => {
        window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
      });

      expect(readWorkflowLocalDraft(scope)?.sourceVersionId).toBe(versionA);
      expect(onSaveApp).toHaveBeenCalledWith(
        expect.objectContaining({
          autoSave: true,
          isPublish: false
        }),
        expect.objectContaining({ sourceVersionId: versionA })
      );
    } finally {
      act(() => root.unmount());
      runtime.dispose();
    }
  });

  it('does not overwrite an independently reloaded cloud snapshot in the redo stack when saving an earlier revision', async () => {
    const versionA = '68ad85a7463006c963799g01';
    const versionV2 = '68ad85a7463006c963799g02';
    const cloudDocA = emptyDocument();

    const { root, readHost, setSourceVersion } = await renderHost({
      chatConfig: { welcomeText: 'cloud-A', ttsConfig: { type: 'none' } },
      versionId: versionA
    });

    try {
      // 1. 打开云端 A (rev 0)
      await act(async () => {
        readHost().loadInitialWorkflow({
          input: { nodes: cloudDocA.nodes, edges: cloudDocA.edges },
          chatConfig: { welcomeText: 'cloud-A', ttsConfig: { type: 'none' } },
          sourceVersionId: versionA
        });
      });

      // 2. 编辑改 web (rev 1)
      await act(async () => {
        readHost().runtime?.dispatch({
          type: 'updateChatConfig',
          chatConfig: { welcomeText: 'edit-web', ttsConfig: { type: 'web' } }
        });
      });

      // 3. 从云端历史重新载入 A (rev 2，独立谱系)
      await act(async () => {
        expect(
          readHost().switchCloudVersion(
            createCloudVersion({
              _id: versionA,
              versionName: 'vA-reloaded',
              nodes: cloudDocA.nodes,
              edges: cloudDocA.edges,
              chatConfig: { welcomeText: 'cloud-A', ttsConfig: { type: 'none' } }
            })
          )
        ).toBe(true);
      });

      // 4. 撤销回 rev 1（此时 rev 2 在重做栈中）
      await act(async () => {
        readHost().undo();
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('edit-web');

      // 5. 保存 rev 1 得到回执 V2：仅推进 rev 1 所在谱系，不能改写重做栈中的 rev 2
      const saveRev1Req = readHost().createSaveRequest('app-a', { explicit: true });
      expect(saveRev1Req?.sourceVersionId).toBe(versionA);
      await act(async () => {
        saveRev1Req?.onSourceVersionAdvanced?.(versionV2, versionA);
      });
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionV2
      );

      // 6. 重做到 rev 2：内容为重新载入的云端 A，保存请求来源仍必须为 A 而非 V2
      await act(async () => {
        readHost().redo();
      });
      expect(readHost().runtime?.getWorkflow().chatConfig.welcomeText).toBe('cloud-A');
      expect(readHost().createSaveRequest('app-a', { explicit: true })?.sourceVersionId).toBe(
        versionA
      );
      expect(setSourceVersion).toHaveBeenLastCalledWith(versionA);
    } finally {
      act(() => root.unmount());
    }
  });

  it('prunes truncated redo branches and evicted revisions beyond history capacity', () => {
    const tracker = createWorkflowSourceLineageTracker();
    tracker.reset(0, 'vA');

    // rev 1（编辑） -> rev 2（独立重开 A） -> 撤销回 rev 1 -> 新编辑 rev 3 截断重做栈中的 rev 2
    tracker.recordCommand({ revision: 1, undoCount: 1 });
    tracker.recordCommand({
      revision: 2,
      undoCount: 2,
      explicitSource: { specified: true, value: 'vA' }
    });
    tracker.syncReplay(1);
    tracker.recordCommand({ revision: 3, undoCount: 2 });
    expect(tracker.getTrackedRevisions()).toEqual([0, 1, 3]);
    expect(tracker.getSize()).toBe(3);

    // 连续提交超出 MAX_HISTORY=200 后，映射表上限始终保持 201 且最旧 revision 被淘汰
    let rev = 3;
    for (let undoCount = 3; undoCount <= 205; undoCount++) {
      rev += 1;
      tracker.recordCommand({ revision: rev, undoCount: Math.min(undoCount, 200) });
    }
    expect(tracker.getSize()).toBe(201);
    expect(tracker.getTrackedRevisions()).not.toContain(0);
    expect(tracker.getTrackedRevisions()).not.toContain(1);
    expect(tracker.getTrackedRevisions()).toContain(rev);

    // rollbackable 替换被回滚时可恢复因上限淘汰的旧 revision 映射，并移除失败的替换 revision
    const oldestBeforeReplace = tracker.getTrackedRevisions()[0];
    const failedRev = rev + 1;
    tracker.recordCommand({
      revision: failedRev,
      undoCount: 200,
      rollbackable: true
    });
    expect(tracker.getTrackedRevisions()).not.toContain(oldestBeforeReplace);
    expect(tracker.getTrackedRevisions()).toContain(failedRev);

    tracker.rollback(failedRev, rev);
    expect(tracker.getTrackedRevisions()).toContain(oldestBeforeReplace);
    expect(tracker.getTrackedRevisions()).not.toContain(failedRev);
    expect(tracker.getSize()).toBe(201);
  });
});

import { hydrateWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext, type TabEnum } from '@/pageComponents/app/detail/context';
import { defaultApp } from '@/web/core/app/constants';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import {
  readWorkflowLocalDraft,
  saveWorkflowLocalDraft
} from '@/web/core/workflow/localDraft/storage';
import type { WorkflowSaveRequest } from '@/web/core/workflow/editor/session/workflowPersistence';
import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { useWorkflowDraftLifecycle } from '@/web/core/workflow/localDraft/useWorkflowDraftLifecycle';

const taskState = vi.hoisted(() => ({
  tasks: [] as ScheduledTaskClientItemType[]
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    AppContext: createContext({
      appDetail: { _id: 'app-1', permission: { hasWritePer: true } },
      onSaveApp: vi.fn(),
      getScheduledTasks: () => taskState.tasks
    })
  };
});
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { tmbId: 'tmb-1' } } })
}));
vi.mock('@/web/core/workflow/localDraft/useWorkflowAuthExpiredDraft', () => ({
  useWorkflowAuthExpiredDraft: () => ({
    authExpiredModal: undefined,
    handleBeforeUnloadAuthExpired: () => ({ isAuthExpiredRedirecting: false }),
    setBeforeUnloadAutoSaving: vi.fn(),
    shouldSkipUnmountAutoSave: () => true
  })
}));

const reactGlobals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe('workflow draft lifecycle', () => {
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://example.test'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.createElement('div'));
    vi.clearAllMocks();
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it.each([
    { newerBackup: false, discard: false },
    { newerBackup: true, discard: false },
    { newerBackup: false, discard: true },
    { newerBackup: true, discard: true }
  ])(
    'clears only the confirmed draft after leaving (newer backup: $newerBackup, discard: $discard)',
    async ({ newerBackup, discard }) => {
      const scope = { appId: 'app-1', tmbId: 'tmb-1' };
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
        chatConfig: { welcomeText: 'Recovered' },
        referenceSnapshots: []
      };
      let disposed = false;
      const runtime = hydrateWorkflowEditor(data);
      vi.spyOn(runtime, 'isDisposed').mockImplementation(() => disposed);
      vi.spyOn(runtime, 'getSavepoint').mockReturnValue({ contentRevision: 5, isDirty: false });
      const createSaveRequest = (appId: string): WorkflowSaveRequest => ({
        appId,
        runtime,
        sessionId: 'test-session',
        requestToken: 1,
        contentRevision: 5,
        data
      });
      const initialDraft = saveWorkflowLocalDraft({ ...scope, data });
      const leaveSaveSign = { current: true };
      const writtenDraftRef = { current: undefined };
      let discardWrittenDraft: (() => void) | undefined;
      const Probe = ({ isSaved }: { isSaved: boolean }) => {
        const lifecycle = useWorkflowDraftLifecycle({
          appId: scope.appId,
          runtime,
          isSaved,
          serializeWorkflow: () => data,
          allowLoginRestore: true,
          leaveSaveSign,
          writtenDraftRef,
          createSaveRequest: discard ? () => undefined : createSaveRequest
        });
        discardWrittenDraft = lifecycle.discardWrittenDraft;
        return null;
      };

      let completeSave!: (saved: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        completeSave = resolve;
      });
      const onSaveApp = vi.fn(() => promise);
      const appContext: React.ComponentProps<typeof AppContext.Provider>['value'] = {
        appId: scope.appId,
        currentTab: 'appEdit' as TabEnum,
        route2Tab: () => undefined,
        appDetail: {
          ...defaultApp,
          _id: scope.appId,
          permission: new AppPermission({ isOwner: true })
        },
        setAppDetail: () => undefined,
        savedScheduledTasks: null,
        setSavedScheduledTasks: () => undefined,
        scheduledTasksDirty: false,
        getScheduledTasks: () => taskState.tasks,
        setScheduledTasks: () => undefined,
        switchVersionScheduledTasks: () => undefined,
        openPublishedVersion: false,
        loadingApp: false,
        updateAppDetail: async () => undefined,
        onOpenInfoEdit: () => undefined,
        onDelApp: () => undefined,
        onSaveApp,
        appLatestVersion: undefined,
        reloadAppLatestVersion: () => undefined,
        reloadApp: () => undefined
      };
      const render = async (isSaved: boolean) => {
        const context: React.ComponentProps<typeof AppContext.Provider> = {
          value: appContext,
          children: React.createElement(Probe, { isSaved })
        };
        await act(async () => root.render(React.createElement(AppContext.Provider, context)));
      };
      await render(true);
      expect(readWorkflowLocalDraft(scope)).toEqual(initialDraft);
      expect(onSaveApp).not.toHaveBeenCalled();

      await render(false);
      await act(async () => {
        window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
      });
      expect(onSaveApp).toHaveBeenCalledTimes(discard ? 0 : 1);
      // 草稿带定时任务工作副本：仅任务的编辑刷新后也不丢
      expect(readWorkflowLocalDraft(scope)?.data).toEqual({ ...data, scheduledTasks: [] });

      const laterDraft = newerBackup
        ? saveWorkflowLocalDraft({
            ...scope,
            data: { ...data, chatConfig: { welcomeText: 'Other tab' } }
          })
        : null;
      await act(async () => {
        if (discard) {
          discardWrittenDraft!();
        } else {
          root.render(null);
          disposed = true;
          completeSave(true);
        }
      });
      expect(readWorkflowLocalDraft(scope)).toEqual(laterDraft);
      runtime.dispose();
    }
  );

  it('writes a local draft and auto-saves the task list when only tasks changed', async () => {
    const scope = { appId: 'app-1', tmbId: 'tmb-1' };
    const tasks: ScheduledTaskClientItemType[] = [
      {
        id: 'task-1',
        name: '每日巡检',
        enabled: true,
        rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
        globalVariables: [],
        presetText: '',
        files: []
      }
    ];
    taskState.tasks = tasks;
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
      chatConfig: { welcomeText: 'Recovered' },
      referenceSnapshots: []
    };
    let disposed = false;
    const runtime = hydrateWorkflowEditor(data);
    vi.spyOn(runtime, 'isDisposed').mockImplementation(() => disposed);
    vi.spyOn(runtime, 'getSavepoint').mockReturnValue({ contentRevision: 5, isDirty: false });
    const createSaveRequest = (appId: string): WorkflowSaveRequest => ({
      appId,
      runtime,
      sessionId: 'test-session',
      requestToken: 1,
      contentRevision: 5,
      data,
      scheduledTasks: tasks
    });
    const leaveSaveSign = { current: true };
    const writtenDraftRef = { current: undefined };
    const Probe = () => {
      useWorkflowDraftLifecycle({
        appId: scope.appId,
        runtime,
        // 仅任务改动同样是未保存状态
        isSaved: false,
        serializeWorkflow: () => data,
        allowLoginRestore: true,
        leaveSaveSign,
        writtenDraftRef,
        createSaveRequest
      });
      return null;
    };
    let completeSave!: (saved: boolean) => void;
    const savePromise = new Promise<boolean>((resolve) => {
      completeSave = resolve;
    });
    const onSaveApp = vi.fn((_data: unknown) => savePromise);
    const appContext: React.ComponentProps<typeof AppContext.Provider>['value'] = {
      appId: scope.appId,
      currentTab: 'appEdit' as TabEnum,
      route2Tab: () => undefined,
      appDetail: {
        ...defaultApp,
        _id: scope.appId,
        permission: new AppPermission({ isOwner: true })
      },
      setAppDetail: () => undefined,
      savedScheduledTasks: null,
      setSavedScheduledTasks: () => undefined,
      scheduledTasksDirty: false,
      getScheduledTasks: () => taskState.tasks,
      setScheduledTasks: () => undefined,
      switchVersionScheduledTasks: () => undefined,
      openPublishedVersion: false,
      loadingApp: false,
      updateAppDetail: async () => undefined,
      onOpenInfoEdit: () => undefined,
      onDelApp: () => undefined,
      onSaveApp,
      appLatestVersion: undefined,
      reloadAppLatestVersion: () => undefined,
      reloadApp: () => undefined
    };
    const context: React.ComponentProps<typeof AppContext.Provider> = {
      value: appContext,
      children: React.createElement(Probe)
    };
    await act(async () => root.render(React.createElement(AppContext.Provider, context)));

    await act(async () => {
      window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
    });

    // 刷新前：草稿要带上任务，离开时的自动保存载荷也要带任务
    expect(onSaveApp).toHaveBeenCalledTimes(1);
    expect(onSaveApp.mock.calls[0]?.[0]).toMatchObject({ scheduledTasks: tasks });
    expect(readWorkflowLocalDraft(scope)?.data).toMatchObject({ scheduledTasks: tasks });

    await act(async () => {
      completeSave(true);
    });
    disposed = true;
  });
});

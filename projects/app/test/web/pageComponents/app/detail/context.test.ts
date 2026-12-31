import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { JSDOM } from 'jsdom';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useContextSelector } from 'use-context-selector';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppDetailType } from '@fastgpt/global/core/app/type';
import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';
import type { PostPublishAppProps } from '@/global/core/app/api';
import type { WorkflowSaveRequest } from '@/web/core/workflow/editor/session/workflowPersistence';
import { serializeWorkflowData } from '@/web/core/workflow/editor/session/workflowPersistence';
import { hydrateRuntime } from '@/web/core/workflow/editor/codec';
import {
  readWorkflowLocalDraft,
  saveWorkflowLocalDraft
} from '@/web/core/workflow/localDraft/storage';
import { useWorkflowDraftLifecycle } from '@/web/core/workflow/localDraft/useWorkflowDraftLifecycle';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import AppContextProvider, {
  AppContext,
  type AppSaveHandler
} from '@/pageComponents/app/detail/context';

const mocks = vi.hoisted(() => {
  const query: { appId: string; currentTab: string; version?: string } = {
    appId: 'app-1',
    currentTab: 'appEdit'
  };
  return {
    getAppDetailById: vi.fn(),
    putAppById: vi.fn(),
    delAppById: vi.fn(),
    getAppLatestVersion: vi.fn(),
    postPublishApp: vi.fn(),
    toast: vi.fn(),
    router: {
      pathname: '/app/detail',
      query,
      push: vi.fn(),
      replace: vi.fn()
    }
  };
});

vi.mock('@/web/core/app/api', () => ({
  delAppById: mocks.delAppById,
  getAppDetailById: mocks.getAppDetailById,
  putAppById: mocks.putAppById
}));
vi.mock('@/web/core/app/api/version', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion,
  postPublishApp: mocks.postPublishApp
}));
vi.mock('next/router', () => ({
  useRouter: () => mocks.router
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    openConfirm: vi.fn(),
    ConfirmModal: () => null
  })
}));
vi.mock('next/dynamic', () => ({
  default: () => () => null
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { tmbId: 'team-member' } } })
}));

const makeNode = (nodeId: string) => ({
  nodeId,
  name: nodeId,
  flowNodeType: FlowNodeTypeEnum.answerNode,
  inputs: [],
  outputs: []
});

const saveData: PostPublishAppProps = {
  nodes: [makeNode('node-1')],
  edges: [
    {
      source: 'node-1',
      target: 'node-1',
      sourceHandle: 'node-1-source-right',
      targetHandle: 'node-1-target-left'
    }
  ],
  chatConfig: { welcomeText: 'hello' },
  referenceSnapshots: [
    { reference: ['node-1', 'output'], sourceLabel: 'Node 1', outputLabel: 'Output' }
  ]
};

const makeTask = (
  overrides: Partial<ScheduledTaskClientItemType> = {}
): ScheduledTaskClientItemType => ({
  id: 'task-1',
  name: '每日巡检',
  enabled: true,
  rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
  globalVariables: [],
  presetText: '',
  files: [],
  ...overrides
});

const createDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const renderProvider = async ({
  hasWritePer,
  openPublishedVersion = false,
  versionId
}: {
  hasWritePer: boolean;
  openPublishedVersion?: boolean;
  versionId?: string;
}) => {
  const container = document.createElement('div');
  const root = createRoot(container);
  let onSaveApp: AppSaveHandler;
  let appDetail: AppDetailType;
  let setAppDetail: React.Dispatch<React.SetStateAction<AppDetailType>>;
  let setDocumentSourceVersion: ((versionId: string | undefined) => void) | undefined;
  let setScheduledTasks: ((tasks: ScheduledTaskClientItemType[]) => void) | undefined;
  let switchVersionScheduledTasks: ((tasks: ScheduledTaskClientItemType[]) => void) | undefined;
  let scheduledTasksDirty: boolean | undefined;

  const Capture = () => {
    onSaveApp = useContextSelector(AppContext, (value) => value.onSaveApp);
    appDetail = useContextSelector(AppContext, (value) => value.appDetail);
    setAppDetail = useContextSelector(AppContext, (value) => value.setAppDetail);
    setDocumentSourceVersion = useContextSelector(
      AppContext,
      (value) => value.setDocumentSourceVersion
    );
    setScheduledTasks = useContextSelector(AppContext, (value) => value.setScheduledTasks);
    switchVersionScheduledTasks = useContextSelector(
      AppContext,
      (value) => value.switchVersionScheduledTasks
    );
    scheduledTasksDirty = useContextSelector(AppContext, (value) => value.scheduledTasksDirty);
    return null;
  };

  mocks.getAppDetailById.mockResolvedValue({
    _id: 'app-1',
    type: AppTypeEnum.workflow,
    permission: { hasWritePer },
    ...(versionId !== undefined ? { versionId } : {})
  });
  mocks.getAppLatestVersion.mockImplementation(() => new Promise(() => {}));

  const render = () =>
    root.render(
      React.createElement(
        AppContextProvider,
        { openPublishedVersion },
        React.createElement(Capture)
      )
    );

  await act(async () => {
    render();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => undefined);

  return {
    root,
    render,
    getSaveApp: () => onSaveApp!,
    getAppDetail: () => appDetail!,
    getSetAppDetail: () => setAppDetail!,
    getSetDocumentSourceVersion: () => setDocumentSourceVersion!,
    getSetScheduledTasks: () => setScheduledTasks!,
    getSwitchVersionScheduledTasks: () => switchVersionScheduledTasks!,
    getScheduledTasksDirty: () => scheduledTasksDirty!
  };
};

const switchApp = (render: () => void, appId = 'app-2') => {
  mocks.router.query = { appId, currentTab: 'appEdit' };
  act(() => flushSync(render));
};

describe('AppContextProvider', () => {
  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://example.test/app/detail?appId=app-1'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mocks.router.query = { appId: 'app-1', currentTab: 'appEdit' };
    mocks.getAppDetailById.mockResolvedValue({
      _id: 'app-1',
      type: AppTypeEnum.workflow,
      permission: { hasWritePer: true }
    });
    mocks.getAppLatestVersion.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('cleans the published entry URL only after loading it, without reloading the draft', async () => {
    const response = createDeferred<{ _id: string; permission: { hasWritePer: boolean } }>();
    mocks.getAppDetailById.mockReturnValueOnce(response.promise);
    mocks.router.query = { appId: 'app-1', currentTab: 'publish', version: 'published' };
    window.location.hash = '#section';

    const root = createRoot(document.createElement('div'));
    const render = () =>
      root.render(React.createElement(AppContextProvider, { openPublishedVersion: true }));
    try {
      await act(async () => render());
      expect(mocks.getAppDetailById).toHaveBeenCalledExactlyOnceWith('app-1', {
        version: 'published'
      });
      expect(mocks.router.replace).not.toHaveBeenCalled();

      await act(async () => response.resolve({ _id: 'app-1', permission: { hasWritePer: true } }));
      const cleanedQuery = { appId: 'app-1', currentTab: 'publish' };
      expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith(
        { pathname: '/app/detail', query: cleanedQuery, hash: '#section' },
        undefined,
        { shallow: true, scroll: false }
      );

      mocks.router.query = cleanedQuery;
      await act(async () => render());
      expect(mocks.getAppDetailById).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps published sessions from replacing the cloud draft on auto-save', async () => {
    const { root, getSaveApp } = await renderProvider({
      hasWritePer: true,
      openPublishedVersion: true
    });
    try {
      await act(async () => {
        expect(await getSaveApp()({ ...saveData, isPublish: false, autoSave: true })).toBe(false);
      });
      expect(mocks.postPublishApp).not.toHaveBeenCalled();

      const publishData = { ...saveData, isPublish: true };
      await act(async () => {
        expect(await getSaveApp()(saveData)).toBe(true);
        expect(await getSaveApp()(publishData)).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(1, 'app-1', saveData);
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-1', publishData);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('saves a different app independently and serializes saves when reopening the original app', async () => {
    const { root, render, getSaveApp, getAppDetail } = await renderProvider({ hasWritePer: true });
    const previousResponse = createDeferred<void>();
    mocks.postPublishApp
      .mockImplementationOnce(() => previousResponse.promise)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    const previousSave = getSaveApp()(saveData);
    try {
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(1, 'app-1', saveData);
      mocks.getAppDetailById.mockImplementation(async (appId: string) => ({
        _id: appId,
        type: AppTypeEnum.workflow,
        permission: { hasWritePer: true }
      }));
      await act(async () => switchApp(render));
      expect(getAppDetail()._id).toBe('app-2');

      let nextSave: Promise<boolean> | undefined;
      await act(async () => {
        nextSave = getSaveApp()(saveData);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-2', saveData);
      await expect(nextSave).resolves.toBe(true);

      await act(async () => switchApp(render, 'app-1'));
      expect(getAppDetail()._id).toBe('app-1');
      const reopenedData = { ...saveData, versionName: 'After returning' };
      const reopenedSave = getSaveApp()(reopenedData);
      expect(mocks.postPublishApp).toHaveBeenCalledTimes(2);
      await act(async () => {
        previousResponse.resolve();
        await expect(previousSave).resolves.toBe(true);
        await expect(reopenedSave).resolves.toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(3, 'app-1', reopenedData);
    } finally {
      await act(async () => {
        previousResponse.resolve();
        await previousSave;
      });
      await act(async () => root.unmount());
    }
  });

  it.each([false, true])(
    'keeps a local workflow draft after the editor leaves (saved=%s)',
    async (isSaved) => {
      const root = createRoot(document.createElement('div'));
      const data = {
        nodes: [
          {
            nodeId: 'node-1',
            name: 'Local edit',
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            inputs: [],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {},
        referenceSnapshots: []
      };
      const leaveSaveSign = { current: true };
      const writtenDraftRef = { current: undefined };
      const DraftEditor = () => {
        const appId = useContextSelector(AppContext, (value) => value.appDetail._id);
        const runtime = hydrateRuntime({ input: data, t: ((key: string) => key) as TFunction });
        useWorkflowDraftLifecycle({
          appId,
          runtime,
          isSaved,
          serializeWorkflow: () => data,
          allowLoginRestore: true,
          leaveSaveSign,
          writtenDraftRef,
          createSaveRequest: () => ({
            appId,
            runtime,
            sessionId: 'app-1-session',
            contentRevision: 0,
            requestToken: 1,
            data
          })
        });
        return null;
      };
      const Capture = () => {
        const appId = useContextSelector(AppContext, (value) => value.appId);
        const loadedAppId = useContextSelector(AppContext, (value) => value.appDetail._id);
        return appId === 'app-1' && loadedAppId === appId ? React.createElement(DraftEditor) : null;
      };
      const render = () =>
        root.render(React.createElement(AppContextProvider, null, React.createElement(Capture)));

      if (isSaved) saveWorkflowLocalDraft({ appId: 'app-1', tmbId: 'team-member', data });
      await act(async () => render());
      await act(async () => {
        mocks.router.query = { ...mocks.router.query, appId: 'app-2' };
        render();
      });
      await act(async () => root.unmount());

      expect(mocks.postPublishApp).not.toHaveBeenCalled();
      // 未保存时由编辑器写入草稿（含任务工作副本）；已保存时保留测试自己写的草稿。
      expect(readWorkflowLocalDraft({ appId: 'app-1', tmbId: 'team-member' })?.data).toEqual(
        isSaved ? data : { ...data, scheduledTasks: [] }
      );
    }
  );

  it('returns failure when the current user cannot write', async () => {
    const { root, getSaveApp } = await renderProvider({ hasWritePer: false });
    let result: boolean | undefined;

    await act(async () => {
      result = await getSaveApp()(saveData);
    });
    expect(result).toBe(false);
    expect(mocks.postPublishApp).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('blocks publishing a debug tool after serializing the editor runtime', async () => {
    const { root, getSaveApp } = await renderProvider({ hasWritePer: true });
    const runtime = hydrateRuntime({
      input: {
        nodes: [
          {
            nodeId: 'debug',
            name: 'Debug tool',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            source: 'debug:tmbId:member',
            inputs: [],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {}
      },
      t: ((key: string) => key) as TFunction
    });
    const saved = serializeWorkflowData({
      runtimeRef: { current: runtime },
      pendingSaveRevisionRef: { current: undefined }
    });
    if (!saved) throw new Error('workflow not saved');

    await act(async () => {
      await expect(getSaveApp()({ ...saved, isPublish: true })).rejects.toThrow(
        'Debug tool cannot be published'
      );
    });
    expect(mocks.postPublishApp).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'app:publish_remove_debug_tool_tip' })
    );
    runtime.dispose();
    act(() => root.unmount());
  });

  it('routes the current 404 save response to the app list and returns failure', async () => {
    mocks.postPublishApp.mockRejectedValueOnce({ statusText: AppErrEnum.unExist });
    const { root, getSaveApp } = await renderProvider({ hasWritePer: true });
    let result: boolean | undefined;

    await act(async () => {
      result = await getSaveApp()(saveData);
    });
    expect(result).toBe(false);
    expect(mocks.router.replace).toHaveBeenCalledWith('/dashboard/agent');

    act(() => root.unmount());
  });

  it('propagates network failure as a rejected save', async () => {
    mocks.postPublishApp.mockRejectedValueOnce(new Error('network error'));
    const { root, getSaveApp } = await renderProvider({ hasWritePer: true });

    await act(async () => {
      await expect(getSaveApp()(saveData)).rejects.toThrow('network error');
    });

    act(() => root.unmount());
  });

  it('preserves explicit save order and only replaces adjacent pending drafts', async () => {
    const firstRequest = createDeferred<void>();
    mocks.postPublishApp
      .mockImplementationOnce(() => firstRequest.promise)
      .mockResolvedValue(undefined);
    const { root, getSaveApp, getAppDetail } = await renderProvider({ hasWritePer: true });

    await act(async () => {
      const save = getSaveApp();
      const first = save({ ...saveData, versionName: 'in-flight' });
      const cloud = save({ ...saveData, versionName: 'explicit-cloud' });
      const obsoleteDraft = save({ ...saveData, versionName: 'obsolete-draft', autoSave: true });
      const previousDraft = save({ ...saveData, versionName: 'previous-draft', autoSave: true });
      const publish = save({ ...saveData, versionName: 'explicit-publish', isPublish: true });
      const latestDraft = save({
        ...saveData,
        nodes: [makeNode('latest')],
        versionName: 'latest-draft',
        autoSave: true
      });

      expect(mocks.postPublishApp).toHaveBeenCalledTimes(1);
      await expect(obsoleteDraft).resolves.toBe(false);
      firstRequest.resolve();
      await expect(
        Promise.all([first, cloud, previousDraft, publish, latestDraft])
      ).resolves.toEqual([true, true, true, true, true]);
    });

    expect(mocks.postPublishApp.mock.calls.map(([, data]) => data.versionName)).toEqual([
      'in-flight',
      'explicit-cloud',
      'previous-draft',
      'explicit-publish',
      'latest-draft'
    ]);
    expect(mocks.postPublishApp.mock.calls[3]?.[1]).toMatchObject({ isPublish: true });
    expect(getAppDetail()).toMatchObject({
      nodes: [makeNode('latest')],
      edges: saveData.edges,
      chatConfig: saveData.chatConfig,
      referenceSnapshots: saveData.referenceSnapshots
    });
    expect(getAppDetail()).not.toHaveProperty('isPublish');
    expect(getAppDetail()).not.toHaveProperty('versionName');
    expect(getAppDetail()).not.toHaveProperty('autoSave');

    act(() => root.unmount());
  });

  it('reports an earlier save failure and continues with the next request', async () => {
    const firstRequest = createDeferred<void>();
    mocks.postPublishApp
      .mockImplementationOnce(() => firstRequest.promise)
      .mockResolvedValue(undefined);
    const { root, getSaveApp } = await renderProvider({ hasWritePer: true });

    await act(async () => {
      const save = getSaveApp();
      const first = save({ ...saveData, isPublish: true });
      const draft = save({ ...saveData, autoSave: true });
      const failure = expect(first).rejects.toThrow('publish failed');
      firstRequest.reject(new Error('publish failed'));

      await failure;
      await expect(draft).resolves.toBe(true);
    });

    act(() => root.unmount());
  });

  it('does not apply the latest payload when that save fails', async () => {
    const firstRequest = createDeferred<void>();
    mocks.postPublishApp.mockImplementationOnce(() => firstRequest.promise);
    mocks.postPublishApp.mockRejectedValueOnce(new Error('latest save failed'));
    const { root, getSaveApp, getAppDetail } = await renderProvider({ hasWritePer: true });

    const requestA = { appId: 'app-1' } as WorkflowSaveRequest;
    const requestB = { appId: 'app-1' } as WorkflowSaveRequest;
    const firstSave = getSaveApp()(
      {
        ...saveData,
        nodes: [makeNode('first')]
      },
      requestA
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const latestSave = getSaveApp()(
      {
        ...saveData,
        nodes: [makeNode('latest')]
      },
      requestB
    );

    await act(async () => {
      firstRequest.resolve();
      await expect(firstSave).resolves.toBe(true);
      await expect(latestSave).rejects.toThrow('latest save failed');
    });

    expect(getAppDetail().nodes).toBeUndefined();
    act(() => root.unmount());
  });

  it.each([
    { title: 'before Runtime synchronization', updateRuntimeRevision: false },
    { title: 'after Runtime synchronization', updateRuntimeRevision: true }
  ])(
    'preserves edits made after the save request snapshot $title',
    async ({ updateRuntimeRevision }) => {
      const saveResponse = createDeferred<void>();
      mocks.postPublishApp.mockImplementationOnce(() => saveResponse.promise);
      const { root, getSaveApp, getAppDetail, getSetAppDetail } = await renderProvider({
        hasWritePer: true
      });
      let contentRevision = 1;
      const runtimeData = {
        nodes: [
          {
            nodeId: 'node-1',
            name: 'Node 1',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            inputs: [],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: { welcomeText: 'hello' },
        referenceSnapshots: []
      };
      const runtime = hydrateRuntime({
        input: runtimeData,
        t: ((key: string) => key) as TFunction
      });
      vi.spyOn(runtime, 'getSavepoint').mockImplementation(() => ({
        contentRevision,
        isDirty: false
      }));
      const request: WorkflowSaveRequest = {
        runtime,
        sessionId: 'session-1',
        appId: 'app-1',
        contentRevision: 1,
        requestToken: 1,
        data: runtimeData
      };

      const save = getSaveApp()(saveData, request);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        getSetAppDetail()((state) => ({
          ...state,
          chatConfig: { ...state.chatConfig, welcomeText: 'newer edit' }
        }));
        if (updateRuntimeRevision) contentRevision = 2;
      });

      await act(async () => {
        saveResponse.resolve();
        await expect(save).resolves.toBe(true);
      });

      expect(getAppDetail().chatConfig.welcomeText).toBe('newer edit');
      runtime.dispose();
      act(() => root.unmount());
    }
  );

  it('ignores a previous app 404 after the route changes', async () => {
    const firstRequest = createDeferred<never>();
    mocks.postPublishApp.mockImplementationOnce(() => firstRequest.promise);
    const { root, render, getSaveApp } = await renderProvider({ hasWritePer: true });

    const previousAppSave = getSaveApp()(saveData);
    const pendingPublish = getSaveApp()({ ...saveData, isPublish: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mocks.getAppDetailById.mockImplementationOnce(() => new Promise(() => {}));
    switchApp(render);
    await act(async () => {
      firstRequest.reject({ statusText: AppErrEnum.unExist });
      await previousAppSave;
    });

    await expect(previousAppSave).resolves.toBe(false);
    await expect(pendingPublish).resolves.toBe(false);
    expect(mocks.router.replace).not.toHaveBeenCalled();
    expect(mocks.postPublishApp).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('ignores a previous app success after the route changes', async () => {
    const firstRequest = createDeferred<void>();
    mocks.postPublishApp.mockImplementationOnce(() => firstRequest.promise);
    const { root, render, getSaveApp, getAppDetail } = await renderProvider({ hasWritePer: true });

    const previousAppSave = getSaveApp()({
      ...saveData,
      nodes: [makeNode('previous-app')]
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mocks.getAppDetailById.mockResolvedValue({
      _id: 'app-2',
      type: AppTypeEnum.workflow,
      permission: { hasWritePer: true }
    });
    switchApp(render);

    await act(async () => {
      firstRequest.resolve();
      await previousAppSave;
    });

    expect(getAppDetail().nodes).not.toEqual([makeNode('previous-app')]);

    act(() => root.unmount());
  });

  it('publishes to the original app after navigation and drops only its pending autosave', async () => {
    const firstRequest = createDeferred<void>();
    mocks.postPublishApp.mockImplementationOnce(() => firstRequest.promise);
    const { root, render, getSaveApp, getAppDetail } = await renderProvider({ hasWritePer: true });
    const autoSave = { ...saveData, autoSave: true };
    const publish = {
      ...saveData,
      isPublish: true,
      nodes: [
        {
          nodeId: 'original-draft',
          name: 'Original draft',
          flowNodeType: FlowNodeTypeEnum.answerNode,
          inputs: [],
          outputs: []
        }
      ]
    };
    const save = getSaveApp();
    const inFlight = save(autoSave);
    const obsoleteDraft = save(autoSave);
    const pendingPublish = save(publish);
    expect(mocks.postPublishApp).toHaveBeenCalledTimes(1);

    mocks.getAppDetailById.mockResolvedValue({
      _id: 'app-2',
      type: AppTypeEnum.workflow,
      permission: { hasWritePer: true }
    });
    await act(async () => switchApp(render));
    await expect(obsoleteDraft).resolves.toBe(false);
    await act(async () => {
      firstRequest.resolve();
      await expect(inFlight).resolves.toBe(false);
      await expect(pendingPublish).resolves.toBe(true);
    });

    expect(mocks.postPublishApp).toHaveBeenCalledTimes(2);
    expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-1', publish);
    expect(getAppDetail()._id).toBe('app-2');
    expect(getAppDetail().nodes).not.toEqual(publish.nodes);
    act(() => root.unmount());
  });

  it.each([false, true])(
    'settles in-flight workflow saves after unmount (autoSave: %s)',
    async (autoSave) => {
      const firstRequest = createDeferred<void>();
      mocks.postPublishApp.mockImplementationOnce(() => firstRequest.promise);
      const { root, getSaveApp } = await renderProvider({ hasWritePer: true });
      const save = getSaveApp();
      const inFlight = save({ ...saveData, autoSave }, { appId: 'app-1' } as WorkflowSaveRequest);
      const pending = save({ ...saveData, isPublish: true });

      act(() => root.unmount());
      firstRequest.resolve();

      await expect(Promise.all([inFlight, pending])).resolves.toEqual([true, true]);
      expect(mocks.postPublishApp).toHaveBeenCalledTimes(2);
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-1', {
        ...saveData,
        isPublish: true
      });
    }
  );

  it('forwards loaded versionId as sourceVersionId when publishing from a loaded version', async () => {
    const publishedVersionId = '68ad85a7463006c963799a05';
    const { root, getSaveApp } = await renderProvider({
      hasWritePer: true,
      openPublishedVersion: true,
      versionId: publishedVersionId
    });
    try {
      await act(async () => {
        expect(await getSaveApp()({ ...saveData, isPublish: true })).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenCalledExactlyOnceWith('app-1', {
        ...saveData,
        isPublish: true,
        sourceVersionId: publishedVersionId
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('advances sourceVersionId across consecutive and queued publishes without returnWorkflow', async () => {
    const v1 = '68ad85a7463006c963799a01';
    const v2 = '68ad85a7463006c963799a02';
    const v3 = '68ad85a7463006c963799a03';
    const firstPublish = createDeferred<{ versionId: string }>();
    const secondPublish = createDeferred<{ versionId: string }>();
    mocks.postPublishApp
      .mockImplementationOnce(() => firstPublish.promise)
      .mockImplementationOnce(() => secondPublish.promise)
      .mockResolvedValueOnce({ versionId: '68ad85a7463006c963799a04' });

    const { root, getSaveApp, getAppDetail } = await renderProvider({
      hasWritePer: true,
      versionId: v1
    });
    try {
      const save = getSaveApp();
      const firstPromise = save({
        ...saveData,
        chatConfig: { welcomeText: 'step-web', ttsConfig: { type: 'web' } },
        isPublish: true
      });
      // 第二笔保存在第一笔返回前入队，即便调用方入队时只看到 V1，出队时也必须继承 V2。
      const secondPromise = save({
        ...saveData,
        sourceVersionId: v1,
        chatConfig: { welcomeText: 'step-none', ttsConfig: { type: 'none' } },
        isPublish: true
      });
      expect(mocks.postPublishApp).toHaveBeenCalledTimes(1);
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(1, 'app-1', {
        ...saveData,
        chatConfig: { welcomeText: 'step-web', ttsConfig: { type: 'web' } },
        isPublish: true,
        sourceVersionId: v1
      });

      await act(async () => {
        firstPublish.resolve({ versionId: v2 });
        await expect(firstPromise).resolves.toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenCalledTimes(2);
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-1', {
        ...saveData,
        chatConfig: { welcomeText: 'step-none', ttsConfig: { type: 'none' } },
        isPublish: true,
        sourceVersionId: v2
      });

      await act(async () => {
        secondPublish.resolve({ versionId: v3 });
        await expect(secondPromise).resolves.toBe(true);
      });
      expect(getAppDetail().versionId).toBe(v3);

      await act(async () => {
        expect(await getSaveApp()({ ...saveData, isPublish: true })).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(3, 'app-1', {
        ...saveData,
        isPublish: true,
        sourceVersionId: v3
      });
    } finally {
      firstPublish.resolve({ versionId: v2 });
      secondPublish.resolve({ versionId: v3 });
      await act(async () => root.unmount());
    }
  });

  it('prevents a late save receipt from overwriting a switched document sourceVersionId and omits undefined sources', async () => {
    const v1 = '68ad85a7463006c963799b01';
    const v2Late = '68ad85a7463006c963799b02';
    const vOther = '68ad85a7463006c963799b09';
    const inFlight = createDeferred<{ versionId: string }>();
    mocks.postPublishApp
      .mockImplementationOnce(() => inFlight.promise)
      .mockResolvedValue({ versionId: '68ad85a7463006c963799b10' });

    const { root, getSaveApp, getAppDetail, getSetDocumentSourceVersion } = await renderProvider({
      hasWritePer: true,
      versionId: v1
    });
    try {
      const firstSave = getSaveApp()({ ...saveData, isPublish: true });
      expect(mocks.postPublishApp).toHaveBeenCalledTimes(1);

      // 保存飞行中切换到另一版本：迟到的 V2 回执不能覆写 V_other。
      await act(async () => {
        getSetDocumentSourceVersion()(vOther);
      });
      await act(async () => {
        inFlight.resolve({ versionId: v2Late });
        await expect(firstSave).resolves.toBe(true);
      });
      expect(getAppDetail().versionId).toBe(vOther);

      await act(async () => {
        expect(await getSaveApp()({ ...saveData, isPublish: true })).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-1', {
        ...saveData,
        isPublish: true,
        sourceVersionId: vOther
      });

      // 切换到无明确来源版本的旧历史记录时，下一次保存必须省略 sourceVersionId。
      await act(async () => {
        getSetDocumentSourceVersion()(undefined);
      });
      await act(async () => {
        expect(await getSaveApp()({ ...saveData, isPublish: true })).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(3, 'app-1', {
        ...saveData,
        isPublish: true
      });
    } finally {
      inFlight.resolve({ versionId: v2Late });
      await act(async () => root.unmount());
    }
  });

  it('prefers request own sourceVersionId (including explicit undefined) over loaded cloud versionId without caller forwarding', async () => {
    const cloudVersionId = '68ad85a7463006c963799c01';
    const requestVersionId = '68ad85a7463006c963799c02';
    mocks.postPublishApp.mockResolvedValue({ versionId: '68ad85a7463006c963799c03' });

    const { root, getSaveApp } = await renderProvider({
      hasWritePer: true,
      versionId: cloudVersionId
    });
    const runtime = hydrateRuntime({
      input: { nodes: saveData.nodes, edges: saveData.edges },
      chatConfig: saveData.chatConfig,
      t: ((key: string) => key) as TFunction
    });
    try {
      const baseRequest: Omit<WorkflowSaveRequest, 'sourceVersionId'> = {
        runtime,
        sessionId: 'session-1',
        appId: 'app-1',
        contentRevision: 1,
        requestToken: 1,
        data: {
          nodes: saveData.nodes ?? [],
          edges: saveData.edges ?? [],
          chatConfig: saveData.chatConfig ?? {},
          referenceSnapshots: []
        }
      };

      // request 显式携带 sourceVersionId: undefined（旧草稿）且 data 不带 sourceVersionId：不能回落到云端 versionId。
      await act(async () => {
        expect(
          await getSaveApp()(
            { ...saveData, isPublish: true },
            { ...baseRequest, sourceVersionId: undefined }
          )
        ).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(1, 'app-1', {
        ...saveData,
        isPublish: true
      });
      expect(mocks.postPublishApp.mock.calls[0]?.[1]).not.toHaveProperty('sourceVersionId');

      // request 显式携带具体来源版本 ID 时，data 不需要重复转写即可按 request.sourceVersionId 提交。
      await act(async () => {
        expect(
          await getSaveApp()(
            { ...saveData, isPublish: true },
            { ...baseRequest, requestToken: 2, sourceVersionId: requestVersionId }
          )
        ).toBe(true);
      });
      expect(mocks.postPublishApp).toHaveBeenNthCalledWith(2, 'app-1', {
        ...saveData,
        isPublish: true,
        sourceVersionId: requestVersionId
      });
    } finally {
      runtime.dispose();
      await act(async () => root.unmount());
    }
  });

  it('refuses to send save requests when appDetail.type is unknown', async () => {
    const { root, getSaveApp } = await renderProvider({ hasWritePer: true });
    mocks.getAppDetailById.mockResolvedValueOnce({
      _id: 'app-unknown',
      type: UNKNOWN_ENUM_VALUE,
      permission: { hasWritePer: true }
    });
    mocks.router.query = { appId: 'app-unknown', currentTab: 'appEdit' };
    await act(async () => {
      root.render(
        React.createElement(
          AppContextProvider,
          { openPublishedVersion: false },
          React.createElement(() => null)
        )
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 通过未知类型应用直接挂载并触发 onSaveApp，验证不会发出保存请求。
    let unknownSave: AppSaveHandler | undefined;
    const CaptureUnknown = () => {
      unknownSave = useContextSelector(AppContext, (value) => value.onSaveApp);
      return null;
    };
    mocks.getAppDetailById.mockResolvedValueOnce({
      _id: 'app-unknown-2',
      type: UNKNOWN_ENUM_VALUE,
      permission: { hasWritePer: true }
    });
    mocks.router.query = { appId: 'app-unknown-2', currentTab: 'appEdit' };
    await act(async () => {
      root.render(
        React.createElement(
          AppContextProvider,
          { openPublishedVersion: false },
          React.createElement(CaptureUnknown)
        )
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(getSaveApp).toBeDefined();
    await expect(unknownSave!(saveData)).resolves.toBe(false);
    expect(mocks.postPublishApp).not.toHaveBeenCalled();
    expect(mocks.putAppById).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it('preserves scheduled task edits made after the save request snapshot', async () => {
    const saveResponse = createDeferred<void>();
    mocks.postPublishApp.mockImplementationOnce(() => saveResponse.promise);
    const { root, getSaveApp, getAppDetail, getSetScheduledTasks, getScheduledTasksDirty } =
      await renderProvider({ hasWritePer: true });

    const runtime = hydrateRuntime({
      input: { nodes: saveData.nodes, edges: saveData.edges },
      chatConfig: saveData.chatConfig,
      t: ((key: string) => key) as TFunction
    });
    const request: WorkflowSaveRequest = {
      runtime,
      sessionId: 'session-1',
      appId: 'app-1',
      contentRevision: 1,
      requestToken: 1,
      data: {
        nodes: saveData.nodes ?? [],
        edges: saveData.edges ?? [],
        chatConfig: saveData.chatConfig ?? {},
        referenceSnapshots: []
      },
      // 请求发出时的工作副本快照：此时任务列表为空
      scheduledTasks: []
    };

    const save = getSaveApp()({ ...saveData, scheduledTasks: [] }, request);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 请求飞行中用户又编辑了任务
    const edited = [makeTask({ name: '新编辑的任务' })];
    await act(async () => {
      getSetScheduledTasks()(edited);
    });
    expect(getScheduledTasksDirty()).toBe(true);

    await act(async () => {
      saveResponse.resolve();
      await expect(save).resolves.toBe(true);
    });

    // 迟到回执不得覆盖请求发出后的新编辑，已保存基线也不推进
    expect(getAppDetail().scheduledTasks).toEqual(edited);
    expect(getScheduledTasksDirty()).toBe(true);

    runtime.dispose();
    act(() => root.unmount());
  });

  it('applies the saved scheduled task list when no task edit happened after the request', async () => {
    const saveResponse = createDeferred<void>();
    mocks.postPublishApp.mockImplementationOnce(() => saveResponse.promise);
    const { root, getSaveApp, getAppDetail, getSetScheduledTasks, getScheduledTasksDirty } =
      await renderProvider({ hasWritePer: true });

    const tasks = [makeTask()];
    await act(async () => {
      getSetScheduledTasks()(tasks);
    });
    // 相对服务端已保存基线（空列表）是脏的
    expect(getScheduledTasksDirty()).toBe(true);

    const runtime = hydrateRuntime({
      input: { nodes: saveData.nodes, edges: saveData.edges },
      chatConfig: saveData.chatConfig,
      t: ((key: string) => key) as TFunction
    });
    const request: WorkflowSaveRequest = {
      runtime,
      sessionId: 'session-1',
      appId: 'app-1',
      contentRevision: 1,
      requestToken: 1,
      data: {
        nodes: saveData.nodes ?? [],
        edges: saveData.edges ?? [],
        chatConfig: saveData.chatConfig ?? {},
        referenceSnapshots: []
      },
      scheduledTasks: tasks
    };

    const save = getSaveApp()({ ...saveData, scheduledTasks: tasks }, request);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      saveResponse.resolve();
      await expect(save).resolves.toBe(true);
    });

    expect(getAppDetail().scheduledTasks).toEqual(tasks);
    // 回执推进已保存基线：仅任务改动不再是未保存状态
    expect(getScheduledTasksDirty()).toBe(false);

    runtime.dispose();
    act(() => root.unmount());
  });

  it('switches the task working copy and saved baseline together when switching cloud versions', async () => {
    const {
      root,
      getAppDetail,
      getSetScheduledTasks,
      getSwitchVersionScheduledTasks,
      getScheduledTasksDirty
    } = await renderProvider({ hasWritePer: true });

    await act(async () => {
      getSetScheduledTasks()([makeTask({ id: 'task-a' })]);
    });
    expect(getScheduledTasksDirty()).toBe(true);

    const versionTasks = [makeTask({ id: 'task-b', name: '版本任务' })];
    await act(async () => {
      getSwitchVersionScheduledTasks()(versionTasks);
    });
    // 切到任意版本都显示该版本的任务配置，且切换后不算未保存
    expect(getAppDetail().scheduledTasks).toEqual(versionTasks);
    expect(getScheduledTasksDirty()).toBe(false);

    act(() => root.unmount());
  });
});

import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import { describe, expect, it, vi } from 'vitest';
import Header from '@/pageComponents/app/detail/Edit/FormComponent/Header';
import {
  useSimpleAppSnapshots,
  type SimpleAppSnapshotType
} from '@/pageComponents/app/detail/Edit/FormComponent/useSnapshots';
import type { PostPublishAppProps } from '@/global/core/app/api';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';

const mocks = vi.hoisted(() => ({
  save: vi.fn<(data: PostPublishAppProps) => Promise<boolean>>(),
  setDocumentSourceVersion: vi.fn<(versionId: string | undefined) => void>(),
  switchTmpVersion: undefined as
    | ((data: SimpleAppSnapshotType, customTitle: string) => boolean | Promise<boolean>)
    | undefined,
  switchCloudVersion: undefined as
    | ((appVersion: AppVersionSchemaType) => boolean | Promise<boolean>)
    | undefined
}));

vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    usePublishedVersionToast: () => undefined,
    AppContext: createContext({
      appId: 'app',
      appDetail: { name: 'Form History Test' },
      currentTab: 'appEdit',
      onSaveApp: mocks.save,
      setDocumentSourceVersion: mocks.setDocumentSourceVersion
    }),
    TabEnum: { appEdit: 'appEdit' }
  };
});
vi.mock('@/pageComponents/app/detail/Workflow/components/SaveButton', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/hooks/useBeforeunload', () => ({
  useBeforeunload: () => undefined
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('next/router', () => ({ useRouter: () => ({}) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/web/core/app/api/app', () => ({ getAppFolderPath: async () => [] }));
vi.mock('@chakra-ui/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@chakra-ui/react')>()),
  IconButton: () => null
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Tag/index', () => ({ default: () => null }));
vi.mock('@/components/common/folder/Path', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/RouteTab', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/PublishHistoriesSlider', () => ({
  default: ({
    onSwitchTmpVersion,
    onSwitchCloudVersion
  }: {
    onSwitchTmpVersion?: typeof mocks.switchTmpVersion;
    onSwitchCloudVersion?: typeof mocks.switchCloudVersion;
  }) => {
    mocks.switchTmpVersion = onSwitchTmpVersion;
    mocks.switchCloudVersion = onSwitchCloudVersion;
    return null;
  }
}));

describe('FormComponent local history sourceVersionId provenance', () => {
  it('restores snapshot sourceVersionId on local history switch and clears it for legacy snapshots without sourceVersionId', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      pretendToBeVisual: true
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.setDocumentSourceVersion.mockClear();
    const initial = getDefaultAppForm();
    const formA = { ...initial, chatConfig: { ...initial.chatConfig, welcomeText: 'From A' } };
    const legacyForm = {
      ...initial,
      chatConfig: { ...initial.chatConfig, welcomeText: 'Legacy without source' }
    };
    const versionA = '68ad85a7463006c963799e01';
    const versionB = '68ad85a7463006c963799e02';
    const container = document.createElement('div');
    const root = createRoot(container);

    let latestPast: SimpleAppSnapshotType[] = [];
    let currentVersionId: string | undefined = versionB;
    const Harness = ({ sourceVersionId }: { sourceVersionId?: string }) => {
      const [appForm, setAppForm] = useState(initial);
      const { forbiddenSaveSnapshot, past, saveSnapshot } = useSimpleAppSnapshots(
        'app',
        sourceVersionId
      );
      latestPast = past;
      return React.createElement(Header, {
        appForm,
        past,
        setAppForm,
        forbiddenSaveSnapshot,
        saveSnapshot,
        form2WorkflowFn: (form) => ({ nodes: [], edges: [], chatConfig: form.chatConfig }),
        form2AppWorkflowFn: ({ chatConfig }) => ({ ...initial, chatConfig })
      });
    };
    const render = () =>
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(Harness, { sourceVersionId: currentVersionId })
        )
      );

    try {
      await act(async () => render());

      // 1. 切换云端版本 B -> 写入带 sourceVersionId: B 的快照并同步文档来源为 B。
      await act(async () => {
        await mocks.switchCloudVersion?.({
          _id: versionB,
          appId: 'app',
          tmbId: 'tmb',
          time: new Date('2026-01-01T00:00:00.000Z'),
          versionName: 'vB',
          nodes: [],
          edges: [],
          chatConfig: { welcomeText: 'Cloud B' }
        });
      });
      expect(mocks.setDocumentSourceVersion).toHaveBeenLastCalledWith(versionB);
      expect(latestPast[0]?.sourceVersionId).toBe(versionB);

      // 2. 切换带 sourceVersionId: A 的本地历史快照 -> 恢复来源 A 且新记录保留 sourceVersionId: A。
      await act(async () => {
        currentVersionId = versionA;
        await mocks.switchTmpVersion?.(
          { title: 'Edit A', appForm: formA, sourceVersionId: versionA },
          'copy-Edit A'
        );
        render();
      });
      expect(mocks.setDocumentSourceVersion).toHaveBeenLastCalledWith(versionA);
      expect(latestPast[0]?.sourceVersionId).toBe(versionA);

      // 3. 切换到缺少 sourceVersionId 的旧本地历史快照 -> 来源必须置为 undefined（不沿用 A/B）。
      await act(async () => {
        currentVersionId = undefined;
        await mocks.switchTmpVersion?.({ title: 'Legacy', appForm: legacyForm }, 'copy-Legacy');
        render();
      });
      expect(mocks.setDocumentSourceVersion).toHaveBeenLastCalledWith(undefined);
      expect(latestPast[0]?.sourceVersionId).toBeUndefined();
      expect(Object.hasOwn(latestPast[0] ?? {}, 'sourceVersionId')).toBe(false);

      // 4. 表单内容相同但来源版本不同（A vs B）时，快照去重不能吞掉来源切换。
      await act(async () => {
        await mocks.switchCloudVersion?.({
          _id: versionA,
          appId: 'app',
          tmbId: 'tmb',
          time: new Date('2026-01-01T00:00:00.000Z'),
          versionName: 'vA-same-form',
          nodes: [],
          edges: [],
          chatConfig: { welcomeText: 'Same Form' }
        });
      });
      const countAfterA = latestPast.length;
      await act(async () => {
        await mocks.switchCloudVersion?.({
          _id: versionB,
          appId: 'app',
          tmbId: 'tmb',
          time: new Date('2026-01-01T00:00:00.000Z'),
          versionName: 'vB-same-form',
          nodes: [],
          edges: [],
          chatConfig: { welcomeText: 'Same Form' }
        });
      });
      expect(latestPast.length).toBe(countAfterA + 1);
      expect(latestPast[0]?.sourceVersionId).toBe(versionB);
      expect(mocks.setDocumentSourceVersion).toHaveBeenLastCalledWith(versionB);
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      vi.unstubAllGlobals();
    }
  });
});

import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppFormEditFormV1TypeSchema,
  type AppFormEditFormType
} from '@fastgpt/global/core/app/formEdit/type';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { useSimpleAppSnapshots } from '@/pageComponents/app/detail/Edit/FormComponent/useSnapshots';

const createForm = (welcomeText: string): AppFormEditFormType =>
  AppFormEditFormV1TypeSchema.parse({
    aiSettings: {
      model: 'gpt-4o-mini',
      systemPrompt: '',
      temperature: 0,
      maxToken: 2000,
      maxHistories: 6,
      isResponseAnswerText: true
    },
    dataset: {
      datasets: [],
      similarity: 0.4,
      limit: 1500,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false,
      rerankWeight: 0.5,
      datasetSearchUsingExtensionQuery: false
    },
    selectedTools: [],
    chatConfig: {
      welcomeText
    }
  });

describe('useSimpleAppSnapshots sourceVersionId lifecycle', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://example.test/app/detail?appId=app-1'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('ends post-save inheritance while retaining sourceVersionId on historical snapshots for switching back', async () => {
    let latest!: ReturnType<typeof useSimpleAppSnapshots>;

    const Harness = () => {
      latest = useSimpleAppSnapshots('app-1');
      return null;
    };

    act(() => {
      root.render(React.createElement(Harness));
    });

    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('initial'),
        title: 'Initial',
        isSaved: true
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBeUndefined();

    // Switching to a cloud version V1 records its sourceVersionId
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('cloud-v1-with-tool'),
        title: 'copy-v1',
        sourceVersionId: '68ad85a7463006c963799a06'
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // Subsequent debounced edits (e.g., removing the tool) inherit the active sourceVersionId
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('cloud-v1-removed-tool')
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // Explicitly passing null (switching back to a snapshot without sourceVersionId) clears inheritance
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('initial'),
        title: 'Initial',
        sourceVersionId: null
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBeUndefined();

    // Switching back to the pre-save edited V1 snapshot restores its sourceVersionId
    const removedToolSnapshot = latest.past.find(
      (entry) => entry.appForm.chatConfig.welcomeText === 'cloud-v1-removed-tool'
    )!;
    expect(removedToolSnapshot.sourceVersionId).toBe('68ad85a7463006c963799a06');
    await act(async () => {
      await latest.saveSnapshot({
        appForm: removedToolSnapshot.appForm,
        title: removedToolSnapshot.title,
        sourceVersionId: removedToolSnapshot.sourceVersionId ?? null
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // After save succeeds, clearSourceVersionId ends inheritance for subsequent edits...
    act(() => {
      latest.clearSourceVersionId('68ad85a7463006c963799a06');
    });
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('post-save-edit')
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBeUndefined();

    // ...while preserving sourceVersionId on older historical snapshots (e.g., before removing the tool)
    const preRemovalSnapshot = latest.past.find(
      (entry) => entry.appForm.chatConfig.welcomeText === 'cloud-v1-with-tool'
    )!;
    expect(preRemovalSnapshot.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // Switching back to that historical snapshot restores V1 sourceVersionId and re-enables inheritance
    await act(async () => {
      await latest.saveSnapshot({
        appForm: preRemovalSnapshot.appForm,
        title: preRemovalSnapshot.title,
        sourceVersionId: preRemovalSnapshot.sourceVersionId ?? null
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('cloud-v1-with-tool-edited-again')
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // Switching to a post-save snapshot without sourceVersionId clears inheritance again
    const postSaveSnapshot = latest.past.find(
      (entry) => entry.appForm.chatConfig.welcomeText === 'post-save-edit'
    )!;
    expect(postSaveSnapshot.sourceVersionId).toBeUndefined();
    await act(async () => {
      await latest.saveSnapshot({
        appForm: postSaveSnapshot.appForm,
        title: postSaveSnapshot.title,
        sourceVersionId: postSaveSnapshot.sourceVersionId ?? null
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBeUndefined();
  });
});

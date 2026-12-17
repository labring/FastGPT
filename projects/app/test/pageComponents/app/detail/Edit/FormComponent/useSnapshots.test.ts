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

  it('inherits sourceVersionId across subsequent form edits and clears on explicit null or save', async () => {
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

    // Switching to a cloud version records its sourceVersionId
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('cloud-v1'),
        title: 'copy-v1',
        sourceVersionId: '68ad85a7463006c963799a06'
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // Subsequent debounced edits without sourceVersionId inherit the active sourceVersionId
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('cloud-v1-edited')
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // Explicitly passing null (e.g., switching back to a snapshot without sourceVersionId) clears it
    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('initial'),
        title: 'Initial',
        sourceVersionId: null
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBeUndefined();

    // Switching back to the edited cloud snapshot restores its sourceVersionId
    const editedCloudSnapshot = latest.past.find(
      (entry) => entry.appForm.chatConfig.welcomeText === 'cloud-v1-edited'
    )!;
    expect(editedCloudSnapshot.sourceVersionId).toBe('68ad85a7463006c963799a06');
    await act(async () => {
      await latest.saveSnapshot({
        appForm: editedCloudSnapshot.appForm,
        title: editedCloudSnapshot.title,
        sourceVersionId: editedCloudSnapshot.sourceVersionId ?? null
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBe('68ad85a7463006c963799a06');

    // After save succeeds, clearSourceVersionId strips it so future edits do not inherit stale V1
    act(() => {
      latest.clearSourceVersionId('68ad85a7463006c963799a06');
    });
    expect(latest.past.some((entry) => entry.sourceVersionId === '68ad85a7463006c963799a06')).toBe(
      false
    );

    await act(async () => {
      await latest.saveSnapshot({
        appForm: createForm('post-save-edit')
      });
    });
    expect(latest.past[0]?.sourceVersionId).toBeUndefined();
  });
});

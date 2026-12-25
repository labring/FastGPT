// @vitest-environment jsdom
import React, { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import { useInputGuideLexicon } from '@/components/core/app/InputGuideConfig/useInputGuideLexicon';

const guide = vi.hoisted(() => ({ getChatInputGuideList: vi.fn(), delChatInputGuide: vi.fn() }));
vi.mock('@/web/core/chat/inputGuide/api', () => guide);
vi.mock('@/web/common/file/hooks/useSelectFile', () => ({ useSelectFile: () => ({}) }));
vi.mock('@fastgpt/web/common/file/utils', () => ({ readCsvRawText: vi.fn() }));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('reloads after deletion and keeps the item shifted across the first page boundary', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rows = Array.from({ length: 22 }, (_, i) => ({ _id: String(i), text: 'line' + i }));
  guide.getChatInputGuideList.mockImplementation(async ({ offset, pageSize }) => ({
    list: rows.slice(offset, offset + pageSize),
    total: rows.length
  }));
  guide.delChatInputGuide.mockImplementation(async () => {
    rows.shift();
  });
  const root = createRoot(document.createElement('div'));
  let state!: ReturnType<typeof useInputGuideLexicon>;
  function Guide() {
    const current = useInputGuideLexicon({ appId: 'app' });
    useEffect(() => {
      state = current;
    });
    return React.createElement('div', { ref: current.scrollContainerRef });
  }
  try {
    await act(async () => root.render(React.createElement(Guide)));
    await act(async () => state.onDeleteData(['0']));
    await act(async () => {
      await state.scrollProps.loadMore();
    });
    expect(guide.getChatInputGuideList.mock.calls.map(([p]) => p.offset)).toEqual([0, 0, 20]);
    expect(state.dataList.map((item) => item._id)).toEqual(rows.map((row) => row._id));
    expect(state.scrollProps.hasMore).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

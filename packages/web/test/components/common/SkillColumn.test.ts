// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import SkillColumn, {
  type ColumnNavigation,
  type PickerColumn
} from '../../../components/common/Textarea/PromptEditor/plugins/SkillPickerPlugin/SkillColumn';
vi.mock('../../../components/common/MyBox', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('../../../hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('shares the keyboard and scroll request per skill column and cancels a closed child only', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const navigation = { current: new Map<number, ColumnNavigation>() };
  const item = (id: string) => ({ id, label: id, canClick: true });
  const page = Promise.withResolvers<{ list: PickerColumn['list']; total: number }>();
  const loadParent = vi
    .fn()
    .mockReturnValueOnce(page.promise)
    .mockResolvedValue({ list: [item('last')], total: 4 });
  const loadChild = vi.fn().mockImplementation(() => new Promise(() => {}));
  const changed = vi.fn();
  const render = (child: boolean) =>
    act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          [loadParent, ...(child ? [loadChild] : [])].map((loadPage, index) =>
            React.createElement(SkillColumn, {
              key: index,
              index,
              navigation,
              loading: false,
              onChange: changed,
              option: { loadPage, list: [item('first')], total: 4 }
            })
          )
        )
      )
    );
  try {
    await render(true);
    await act(async () => {
      host.querySelectorAll('button').forEach((button) => button.click());
      void navigation.current.get(0)!.load();
    });
    expect(loadParent).toHaveBeenCalledTimes(1);
    expect(loadChild).toHaveBeenCalledTimes(1);
    await render(false);
    expect(loadChild.mock.calls[0][1].signal.aborted).toBe(true);
    expect(loadParent.mock.calls[0][1].signal.aborted).toBe(false);
    await act(async () => page.resolve({ list: [item('first'), item('next')], total: 4 }));
    expect(changed.mock.calls[0][0].list).toEqual([item('first'), item('next')]);
    await act(async () => {
      await navigation.current.get(0)!.load();
    });
    expect(loadParent.mock.lastCall?.[0].offset).toBe(3);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

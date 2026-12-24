import { JSDOM } from 'jsdom';
import React, { act, forwardRef, useState } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  toast: vi.fn(),
  enableTeamModel: false
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: (
    selector?: (state: { feConfigs: { enable_team_model: boolean } }) => unknown
  ) => {
    const state = { feConfigs: { enable_team_model: mocks.enableTeamModel } };
    return selector ? selector(state) : state;
  }
}));
vi.mock('@/web/admin/wallet/plan/api', () => ({ updatePlan: mocks.update }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: unknown) => ({ runAsync: fn, loading: false })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ isOpen, children, footer }: any) =>
    isOpen ? React.createElement('div', {}, children, footer) : null
}));
vi.mock('@fastgpt/web/components/common/MyDivider', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({ default: () => null }));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: any) => React.createElement('div', {}, children),
  FormControl: ({ children }: any) => React.createElement('div', {}, children),
  FormLabel: ({ children, htmlFor }: any) => React.createElement('label', { htmlFor }, children),
  Button: ({ children, onClick }: any) => React.createElement('button', { onClick }, children),
  Input: forwardRef<HTMLInputElement, any>(function MockInput(
    { id, type, placeholder, onChange, onBlur, name },
    ref
  ) {
    return React.createElement('input', { id, type, placeholder, onChange, onBlur, name, ref });
  }),
  Select: ({ id, value, onChange, children }: any) =>
    React.createElement('select', { id, value, onChange }, children),
  useDisclosure: () => {
    const [isOpen, setOpen] = useState(false);
    return { isOpen, onOpen: () => setOpen(true), onClose: () => setOpen(false) };
  }
}));

const data = {
  id: 'plan',
  teamId: 'team',
  teamName: 'Team',
  userName: 'User',
  type: SubTypeEnum.standard,
  level: StandardSubLevelEnum.basic,
  createTime: '2026-01-01T00:00:00Z',
  startTime: '2026-01-01T00:00:00Z',
  expiredTime: '2027-01-01T00:00:00Z',
  totalPoints: 100,
  surplusPoints: 50,
  extraDatasetSize: 0
};
let dom: JSDOM;
let container: HTMLDivElement;
let root: import('react-dom/client').Root;
let createRoot: typeof import('react-dom/client').createRoot;
let PlanEditModal: typeof import('@/pageComponents/admin/plans/components/PlanEditModal').default;

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  for (const key of [
    'window',
    'document',
    'Element',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'FileList',
    'Blob',
    'Event',
    'FocusEvent',
    'MouseEvent'
  ] as const) {
    vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  ({ createRoot } = await import('react-dom/client'));
  ({ default: PlanEditModal } =
    await import('@/pageComponents/admin/plans/components/PlanEditModal'));
});

beforeEach(() => {
  mocks.update.mockReset().mockResolvedValue(undefined);
  mocks.enableTeamModel = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('PlanEditModal boolean overrides', () => {
  it.each([
    [undefined, 'inherit'],
    [true, 'enabled'],
    [false, 'disabled']
  ])('shows the stored override %s as %s', async (override, expected) => {
    await act(async () =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, canHideShareBrandOverride: override, enableSandbox: override },
          subType: SubTypeEnum.standard,
          getData: vi.fn()
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    expect((container.querySelector('#canHideShareBrandOverride') as HTMLSelectElement).value).toBe(
      expected
    );
    expect((container.querySelector('#enableSandbox') as HTMLSelectElement).value).toBe(expected);
  });

  it.each([
    [true, 'inherit', undefined],
    [false, 'inherit', undefined],
    [undefined, 'enabled', true],
    [false, 'enabled', true],
    [undefined, 'disabled', false],
    [true, 'disabled', false]
  ])('changes %s to %s and submits %s', async (initial, selection, expected) => {
    await act(async () =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, canHideShareBrandOverride: initial, enableSandbox: initial },
          subType: SubTypeEnum.standard,
          getData: vi.fn()
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    for (const id of ['canHideShareBrandOverride', 'enableSandbox']) {
      const select = container.querySelector(`#${id}`) as HTMLSelectElement;
      await act(async () => {
        select.value = selection;
        select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
      expect(select.value).toBe(selection);
    }
    const buttons = container.querySelectorAll('button');
    const submit = buttons[buttons.length - 1];
    await act(async () => submit.click());
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ canHideShareBrandOverride: expected, enableSandbox: expected })
    );
  });

  it.each([
    ['canHideShareBrandOverride', 'enableSandbox'],
    ['enableSandbox', 'canHideShareBrandOverride']
  ])('changes %s without changing %s', async (changed, unchanged) => {
    await act(async () =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, canHideShareBrandOverride: true, enableSandbox: true },
          subType: SubTypeEnum.standard,
          getData: vi.fn()
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    const select = container.querySelector(`#${changed}`) as HTMLSelectElement;
    await act(async () => {
      select.value = 'inherit';
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    expect(select.value).toBe('inherit');
    expect((container.querySelector(`#${unchanged}`) as HTMLSelectElement).value).toBe('enabled');

    const buttons = container.querySelectorAll('button');
    await act(async () => buttons[buttons.length - 1].click());
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ [changed]: undefined, [unchanged]: true })
    );
  });

  it('shows the refreshed values when reopened after saving', async () => {
    const getData = vi.fn();
    const render = (override: boolean | undefined) =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, canHideShareBrandOverride: override, enableSandbox: override },
          subType: SubTypeEnum.standard,
          getData
        })
      );
    await act(async () => render(false));
    await act(async () => container.querySelector('button')!.click());
    for (const id of ['canHideShareBrandOverride', 'enableSandbox']) {
      const select = container.querySelector(`#${id}`) as HTMLSelectElement;
      await act(async () => {
        select.value = 'inherit';
        select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
    }
    const buttons = container.querySelectorAll('button');
    await act(async () => buttons[buttons.length - 1].click());
    expect(getData).toHaveBeenCalledWith(1);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ canHideShareBrandOverride: undefined, enableSandbox: undefined })
    );

    await act(async () => render(undefined));
    await act(async () => container.querySelector('button')!.click());
    for (const id of ['canHideShareBrandOverride', 'enableSandbox']) {
      expect((container.querySelector(`#${id}`) as HTMLSelectElement).value).toBe('inherit');
    }
  });

  it('omits teamModelRequestsPerMinute unless changed when enabled, uses follow_plan placeholder, and submits 0 or explicit null on edits', async () => {
    const setInputValue = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(
        el,
        value
      );
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    };

    // 1. 开关关闭时隐藏且省略字段
    mocks.enableTeamModel = false;
    await act(async () =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, teamModelRequestsPerMinute: 120 },
          subType: SubTypeEnum.standard,
          getData: vi.fn()
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    expect(container.querySelector('#teamModelRequestsPerMinute')).toBeNull();
    const hiddenButtons = container.querySelectorAll('button');
    await act(async () => hiddenButtons[hiddenButtons.length - 1].click());
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(Object.hasOwn(mocks.update.mock.calls[0]![0], 'teamModelRequestsPerMinute')).toBe(false);

    // 2. 开关开启、旧列表缺少该字段且仅修改成员数时，必须省略 teamModelRequestsPerMinute（不得提交 null）
    mocks.update.mockClear();
    mocks.enableTeamModel = true;
    await act(async () =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, maxTeamMember: 10 },
          subType: SubTypeEnum.standard,
          getData: vi.fn()
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    const oldListMemberInput = container.querySelector('#maxTeamMember') as HTMLInputElement;
    await act(async () => setInputValue(oldListMemberInput, '25'));
    const oldListButtons = container.querySelectorAll('button');
    await act(async () => oldListButtons[oldListButtons.length - 1].click());
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ maxTeamMember: 25 }));
    expect(Object.hasOwn(mocks.update.mock.calls[0]![0], 'teamModelRequestsPerMinute')).toBe(false);

    // 3. 开关开启、已有覆盖值 120 但仅修改成员数时，同样省略 teamModelRequestsPerMinute（不覆写并发变更）
    mocks.update.mockClear();
    await act(async () =>
      root.render(
        React.createElement(PlanEditModal, {
          data: { ...data, maxTeamMember: 10, teamModelRequestsPerMinute: 120 },
          subType: SubTypeEnum.standard,
          getData: vi.fn()
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    const input = container.querySelector('#teamModelRequestsPerMinute') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input?.value).toBe('120');
    expect(input?.placeholder).toBe('admin:follow_plan');
    const unchangedMemberInput = container.querySelector('#maxTeamMember') as HTMLInputElement;
    await act(async () => setInputValue(unchangedMemberInput, '30'));
    const unchangedButtons = container.querySelectorAll('button');
    await act(async () => unchangedButtons[unchangedButtons.length - 1].click());
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ maxTeamMember: 30 }));
    expect(Object.hasOwn(mocks.update.mock.calls[0]![0], 'teamModelRequestsPerMinute')).toBe(false);

    // 4. 明确修改为 0 时提交 0
    mocks.update.mockClear();
    await act(async () => container.querySelector('button')!.click());
    const editZeroInput = container.querySelector(
      '#teamModelRequestsPerMinute'
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(editZeroInput, '0');
    });
    const visibleButtons = container.querySelectorAll('button');
    await act(async () => visibleButtons[visibleButtons.length - 1].click());
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ teamModelRequestsPerMinute: 0 })
    );

    // 5. 已有 120 时主动清空，提交显式 null
    mocks.update.mockClear();
    await act(async () => container.querySelector('button')!.click());
    const clearedInput = container.querySelector('#teamModelRequestsPerMinute') as HTMLInputElement;
    await act(async () => {
      setInputValue(clearedInput, '');
    });
    const clearButtons = container.querySelectorAll('button');
    await act(async () => clearButtons[clearButtons.length - 1].click());
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ teamModelRequestsPerMinute: null })
    );
  });
});

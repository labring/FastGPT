import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditPlanModal, getColumnFeatures } from '@/components/admin/Settings/PlanComponents';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import type { StandSubPlanLevelMapType } from '@fastgpt/global/support/wallet/sub/type';

const mocks = vi.hoisted(() => ({
  enableTeamModel: false
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.amount !== undefined ? `${key}:${opts.amount}` : key
  })
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    feConfigs: {
      show_outlink_brand: false,
      enable_team_model: mocks.enableTeamModel
    }
  })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: any) =>
    React.createElement('div', { role: 'dialog' }, children, footer)
}));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: any) => React.createElement('label', {}, children)
}));
vi.mock('@fastgpt/web/components/common/Input/NumberInput', () => ({
  default: ({ value, onChange, placeholder }: any) =>
    React.createElement('input', {
      type: 'number',
      value: value ?? '',
      placeholder,
      onChange: (e: any) => onChange?.(e.target.value === '' ? undefined : Number(e.target.value))
    })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: any) => React.createElement('div', {}, children),
  Flex: ({ children }: any) => React.createElement('div', {}, children),
  Grid: ({ children }: any) => React.createElement('div', {}, children),
  Button: ({ children, onClick }: any) => React.createElement('button', { onClick }, children),
  Input: ({ value, onChange }: any) =>
    React.createElement('input', { value: value ?? '', onChange }),
  Switch: ({ isChecked, onChange }: any) =>
    React.createElement('input', { type: 'checkbox', checked: Boolean(isChecked), onChange })
}));

const basePlan = {
  name: 'Basic',
  price: 99,
  totalPoints: 4000,
  maxTeamMember: 5,
  maxAppAmount: 50,
  maxDatasetAmount: 30,
  maxDatasetSize: 6000,
  requestsPerMinute: 300,
  teamModelRequestsPerMinute: 120,
  chatHistoryStoreDuration: 180
};

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('React', React);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.enableTeamModel = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('PlanComponents team model QPM gating', () => {
  it('includes team model QPM feature row only when showTeamModel is enabled and quota is positive', () => {
    const t = (key: string, opts?: Record<string, unknown>) =>
      opts?.amount !== undefined ? `${key}:${opts.amount}` : key;

    expect(getColumnFeatures({ plan: basePlan, t, showTeamModel: false })).not.toContain(
      'common:n_team_model_qpm:120'
    );
    expect(getColumnFeatures({ plan: basePlan, t, showTeamModel: true })).toContain(
      'common:n_team_model_qpm:120'
    );
    expect(
      getColumnFeatures({
        plan: { ...basePlan, teamModelRequestsPerMinute: 0 },
        t,
        showTeamModel: true
      })
    ).not.toContain('common:n_team_model_qpm:0');
  });

  it('hides teamModelRequestsPerMinute input when enable_team_model is off while preserving stored config, and shows it when enabled', async () => {
    const onChange = vi.fn();
    const onClose = vi.fn();
    const value = { [StandardSubLevelEnum.basic]: basePlan } as StandSubPlanLevelMapType;

    mocks.enableTeamModel = false;
    await act(async () =>
      root.render(
        React.createElement(EditPlanModal, {
          level: StandardSubLevelEnum.basic,
          value,
          onChange,
          onClose
        })
      )
    );
    expect(container.textContent).not.toContain('admin:team_model_requests_per_minute');

    const confirmHidden = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'admin:confirm'
    )!;
    await act(async () => confirmHidden.click());
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        [StandardSubLevelEnum.basic]: expect.objectContaining({ teamModelRequestsPerMinute: 120 })
      })
    );

    mocks.enableTeamModel = true;
    await act(async () =>
      root.render(
        React.createElement(EditPlanModal, {
          level: StandardSubLevelEnum.basic,
          value,
          onChange,
          onClose
        })
      )
    );
    expect(container.textContent).toContain('admin:team_model_requests_per_minute');
  });
});

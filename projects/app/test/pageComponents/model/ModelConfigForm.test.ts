import { ModelPricingSchema } from '@fastgpt/global/core/ai/model/schema';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDocumentDataType } from '@fastgpt/global/core/ai/model/schema';

const feConfigs = vi.hoisted(() => ({ isProService: true, isPlus: true }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (callback: unknown) => ({ runAsync: callback, loading: false })
}));
// 只隔离无关的选择器、提示和编辑器；价格输入、Chakra、表单与保存规范化均执行真实代码。
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: React.forwardRef(function SelectFixture({ value, list, onChange }: any, _ref) {
    return React.createElement(
      'select',
      { value, onChange: (event: any) => onChange?.(event.target.value) },
      list.map((item: any) =>
        React.createElement(
          'option',
          { key: item.value, value: item.value },
          typeof item.label === 'string' ? item.label : item.value
        )
      )
    );
  })
}));
vi.mock('@fastgpt/web/components/common/MySelect/MultipleSelect', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Textarea/JsonEditor', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));

let dom: JSDOM;
let root: import('react-dom/client').Root;
let container: HTMLDivElement;
let createRoot: typeof import('react-dom/client').createRoot;
let ChakraProvider: typeof import('@chakra-ui/react').ChakraProvider;
let ModelConfigForm: typeof import('@/pageComponents/model/ModelConfigForm').default;
const save = vi.fn(async (_data: AIModelDocumentDataType) => undefined);

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  for (const key of [
    'window',
    'document',
    'Element',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'FileList',
    'Blob',
    'Event',
    'FocusEvent',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame'
  ] as const) {
    const value = key === 'window' ? dom.window : dom.window[key];
    vi.stubGlobal(key, value);
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {}
  }));
  // 必须在 DOM 建立后加载 ReactDOM，保留浏览器真实 input/change 事件路径。
  ({ createRoot } = await import('react-dom/client'));
  ({ ChakraProvider } = await import('@chakra-ui/react'));
  ({ default: ModelConfigForm } = await import('@/pageComponents/model/ModelConfigForm'));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  save.mockClear();
  feConfigs.isProService = true;
});
afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

/** 通过完整配置表单验证真实综合价控件，不单独复制控件参数或舍入逻辑。 */
const render = async ({
  type,
  unitPrice = 0,
  channelType,
  isUpcomingDeprecation,
  plannedDeprecationAt,
  isEditing = false,
  isActive = true
}: {
  type: ModelTypeEnum;
  unitPrice?: number;
  channelType?: 'system' | 'team';
  isUpcomingDeprecation?: boolean;
  plannedDeprecationAt?: Date | null;
  isEditing?: boolean;
  isActive?: boolean;
}) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const config =
    type === ModelTypeEnum.llm
      ? { maxContext: 64000, maxResponse: 16000 }
      : type === ModelTypeEnum.embedding
        ? { batchSize: 64, defaultToken: 512, maxToken: 8192 }
        : type === ModelTypeEnum.rerank
          ? { maxToken: 8192 }
          : type === ModelTypeEnum.tts
            ? { voices: [{ label: 'Default', value: 'default' }] }
            : {};
  const pricing =
    type === ModelTypeEnum.llm
      ? { tiers: [] }
      : type === ModelTypeEnum.stt
        ? { type: 'duration', unitPrice }
        : type === ModelTypeEnum.tts
          ? { type: 'characters', unitPrice }
          : { unitPrice };
  await act(async () =>
    root.render(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(ModelConfigForm, {
          modelData: {
            type,
            provider: 'openai',
            model: 'price-model',
            name: 'Price model',
            scope: channelType === 'team' ? ModelScopeEnum.team : ModelScopeEnum.system,
            config,
            pricing,
            plannedDeprecationAt,
            isActive,
            ...(isUpcomingDeprecation !== undefined && { isUpcomingDeprecation })
          } as AIModelDocumentDataType,
          providers: [],
          formId: 'price-form',
          channelType,
          isEditing,
          onSubmit: save
        })
      )
    )
  );
  return container.querySelector<HTMLInputElement>('input[name="pricing.unitPrice"]')!;
};

const fillAndBlur = async (field: HTMLInputElement, value: string) => {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => field.blur());
};

describe('ModelConfigForm comprehensive price', () => {
  it.each([
    [ModelTypeEnum.embedding, '1.005', 1.01, '/ M Tokens'],
    [ModelTypeEnum.rerank, '1.005', 1.01, '/ M Tokens'],
    [ModelTypeEnum.tts, '2.675', 2.68, '/ 1M common:unit.character'],
    [ModelTypeEnum.stt, '1.005', 1.01, '/ 60 common:unit.seconds']
  ] as const)(
    'keeps %s price display and submission consistent at a decimal midpoint',
    async (type, source, expected, unit) => {
      const field = await render({ type });
      await fillAndBlur(field, source);
      expect(field.value).toBe(String(expected));
      expect(field.checkValidity()).toBe(true);
      expect(container.textContent).toContain(unit);
      await act(async () => container.querySelector('form')!.requestSubmit());
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(ModelPricingSchema.parse(save.mock.calls[0][0].pricing).unitPrice).toBe(expected);
    }
  );

  it('saves separate input and output STT prices with fixed million-token units', async () => {
    await render({ type: ModelTypeEnum.stt, unitPrice: 10 });
    const select = Array.from(container.querySelectorAll('select')).find((element) =>
      Array.from(element.options).some((option) => option.value === 'tokens')
    )!;
    await act(async () => {
      select.value = 'tokens';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('/ 1M Tokens');
    expect(container.querySelector('input[name="pricing.unitPrice"]')).toBeNull();
    await fillAndBlur(
      container.querySelector<HTMLInputElement>('input[name="pricing.inputPrice"]')!,
      '0.8'
    );
    await fillAndBlur(
      container.querySelector<HTMLInputElement>('input[name="pricing.outputPrice"]')!,
      '2.7'
    );
    expect(container.querySelector('input[name="pricing.secondsPerUnit"]')).toBeNull();
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].pricing).toEqual({
      type: 'tokens',
      inputPrice: 0.8,
      outputPrice: 2.7
    });
  });

  it('saves separate input and output TTS prices and switches between characters and tokens', async () => {
    await render({ type: ModelTypeEnum.tts, unitPrice: 3500 });
    expect(container.textContent).toContain('/ 1M common:unit.character');
    const select = Array.from(container.querySelectorAll('select')).find((element) =>
      Array.from(element.options).some((option) => option.value === 'tokens')
    )!;
    await act(async () => {
      select.value = 'tokens';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('/ 1M Tokens');
    expect(container.querySelector('input[name="pricing.unitPrice"]')).toBeNull();
    await fillAndBlur(
      container.querySelector<HTMLInputElement>('input[name="pricing.inputPrice"]')!,
      '1.5'
    );
    await fillAndBlur(
      container.querySelector<HTMLInputElement>('input[name="pricing.outputPrice"]')!,
      '12'
    );
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].pricing).toEqual({
      type: 'tokens',
      inputPrice: 1.5,
      outputPrice: 12
    });
  });

  it('fixes duration pricing to 60 seconds before and after switching price types', async () => {
    await render({ type: ModelTypeEnum.stt, unitPrice: 0.2 });
    expect(container.querySelector('input[name="pricing.secondsPerUnit"]')).toBeNull();
    expect(container.textContent).toContain('/ 60 common:unit.seconds');
    const select = Array.from(container.querySelectorAll('select')).find((element) =>
      Array.from(element.options).some((option) => option.value === 'tokens')
    )!;
    for (const type of ['tokens', 'duration']) {
      await act(async () => {
        select.value = type;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector('input[name="pricing.secondsPerUnit"]')).toBeNull();
      expect(container.textContent).toContain(
        type === 'tokens' ? '/ 1M Tokens' : '/ 60 common:unit.seconds'
      );
    }
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].pricing).toEqual({
      type: 'duration',
      unitPrice: 0.2
    });
  });

  it('preserves explicit free prices and omitted prices after clearing the input', async () => {
    const field = await render({ type: ModelTypeEnum.stt, unitPrice: 0.125 });
    expect(field.value).toBe('0.13');
    expect(field.checkValidity()).toBe(true);
    await fillAndBlur(field, '0');
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(ModelPricingSchema.parse(save.mock.calls[0][0].pricing).unitPrice).toBe(0);
    save.mockClear();
    await fillAndBlur(field, '');
    expect(field.value).toBe('');
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).not.toHaveProperty('pricing.unitPrice');
  });

  it('explains the reminder cutoff and still lets admins schedule tomorrow after the daily scan', async ({
    onTestFinished
  }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date('2027-03-30T10:01:00+08:00'));
    await render({ type: ModelTypeEnum.embedding, channelType: 'system' });
    const date = container.querySelector<HTMLInputElement>('input[type=date]')!;
    await fillAndBlur(date, '2027-03-31');
    expect(date.checkValidity()).toBe(true);
    expect(document.getElementById(date.getAttribute('aria-describedby')!)?.textContent).toBe(
      'config_model:model_deprecation.reminder_cutoff'
    );
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].plannedDeprecationAt?.toISOString()).toBe(
      '2027-03-30T16:00:00.000Z'
    );
    await fillAndBlur(date, '2027-04-01');
    expect(container.textContent).not.toContain('config_model:model_deprecation.reminder_cutoff');
  });

  it('saves a date more than 90 days ahead at midnight UTC+8 without sending the warning flag', async () => {
    await render({ type: ModelTypeEnum.embedding, channelType: 'system' });
    const date = container.querySelector<HTMLInputElement>('input[name="plannedDeprecationAt"]')!;
    expect(date.type).toBe('date');
    expect(date.max).toBe('');
    expect(container.querySelector('input[name="isUpcomingDeprecation"]')).toBeNull();
    expect(container.textContent).toContain('config_model:model_deprecation.no_plan');
    await fillAndBlur(date, '2099-03-31');
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].plannedDeprecationAt?.toISOString()).toBe(
      '2099-03-30T16:00:00.000Z'
    );
    expect(save.mock.calls[0][0].isActive).toBe(true);
    expect(save.mock.calls[0][0]).not.toHaveProperty('isUpcomingDeprecation');
  });

  it.each([
    { isProService: true, plannedDeprecationAt: null, expected: '' },
    {
      isProService: true,
      plannedDeprecationAt: new Date('2099-03-30T16:00:00Z'),
      expected: '2099-03-31'
    },
    { isProService: false, plannedDeprecationAt: null, expected: undefined },
    {
      isProService: false,
      plannedDeprecationAt: new Date('2099-03-30T16:00:00Z'),
      expected: undefined
    }
  ])(
    'omits an untouched schedule and sends null only on clear (Pro $isProService, date $plannedDeprecationAt)',
    async ({ isProService, plannedDeprecationAt, expected }) => {
      feConfigs.isProService = isProService;
      await render({
        type: ModelTypeEnum.embedding,
        isEditing: true,
        isUpcomingDeprecation: true,
        plannedDeprecationAt
      });
      expect(container.querySelector<HTMLInputElement>('input[type=date]')?.value).toBe(expected);
      if (!plannedDeprecationAt)
        expect(container.textContent).toContain('common:model.upcoming_deprecation');
      if (!isProService && plannedDeprecationAt)
        expect(container.textContent).toContain('2099-03-31');
      await fillAndBlur(container.querySelector<HTMLInputElement>('input[name=name]')!, 'New name');
      await act(async () => container.querySelector('form')!.requestSubmit());
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      const [renamed] = save.mock.calls[0];
      expect(renamed.name).toBe('New name');
      expect(renamed).not.toHaveProperty('plannedDeprecationAt');
      expect(renamed).not.toHaveProperty('isUpcomingDeprecation');
      expect(renamed).not.toHaveProperty('isActive');
      const clear = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'common:Clear'
      );
      await act(async () => clear!.click());
      expect(container.textContent).not.toContain('common:model.upcoming_deprecation');
      if (isProService)
        expect(container.textContent).toContain('config_model:model_deprecation.no_plan');
      await act(async () => container.querySelector('form')!.requestSubmit());
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
      expect(save.mock.calls[1][0].plannedDeprecationAt).toBeNull();
    }
  );

  it('allows re-enabling a retired model without resubmitting its historical date', async () => {
    await render({
      type: ModelTypeEnum.embedding,
      isEditing: true,
      isActive: false,
      plannedDeprecationAt: new Date('2020-03-30T16:00:00Z')
    });
    expect(container.querySelector<HTMLInputElement>('input[type=date]')?.value).toBe('2020-03-31');
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[name=isActive]')!.click()
    );
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].isActive).toBe(true);
    expect(save.mock.calls[0][0]).not.toHaveProperty('plannedDeprecationAt');
  });

  it.each(['team', 'system'] as const)(
    'strips inherited dates when creating a %s model without scheduling',
    async (channelType) => {
      feConfigs.isProService = channelType === 'team';
      await render({
        type: ModelTypeEnum.embedding,
        channelType,
        plannedDeprecationAt: new Date('2099-03-30T16:00:00Z'),
        isUpcomingDeprecation: true
      });
      expect(container.querySelector('input[name="plannedDeprecationAt"]')).toBeNull();
      expect(container.querySelector('input[name="isUpcomingDeprecation"]')).toBeNull();
      await act(async () => container.querySelector('form')!.requestSubmit());
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0][0]).not.toHaveProperty('isUpcomingDeprecation');
      expect(save.mock.calls[0][0]).not.toHaveProperty('plannedDeprecationAt');
    }
  );

  it.each([
    [ModelTypeEnum.llm, 'auto'],
    [ModelTypeEnum.embedding, '160px'],
    [ModelTypeEnum.rerank, '160px'],
    [ModelTypeEnum.tts, '160px'],
    [ModelTypeEnum.stt, '160px']
  ] as const)(
    'uses %s price section title width %s for LLM vertical and non-LLM horizontal layout',
    async (type, expectedWidth) => {
      await render({ type });
      const priceTitle = Array.from(container.querySelectorAll('div')).find(
        (el) => el.textContent === 'config_model:model.price_config_section'
      );
      expect(priceTitle).toBeDefined();
      expect(window.getComputedStyle(priceTitle!).width).toBe(expectedWidth);
    }
  );
});

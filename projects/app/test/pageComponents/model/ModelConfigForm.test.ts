import { ModelPricingSchema } from '@fastgpt/global/core/ai/model/schema';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDocumentDataType } from '@fastgpt/global/core/ai/model/schema';

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: true } })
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
const draftRef: { current: (() => AIModelDocumentDataType | undefined) | null } = { current: null };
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
  isUpcomingDeprecation
}: {
  type: ModelTypeEnum;
  unitPrice?: number;
  channelType?: 'system' | 'team';
  isUpcomingDeprecation?: boolean;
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
            ...(isUpcomingDeprecation !== undefined && { isUpcomingDeprecation })
          } as AIModelDocumentDataType,
          providers: [],
          formId: 'price-form',
          channelType,
          getValuesRef: draftRef,
          onSubmit: save
        })
      )
    )
  );
  return container.querySelector<HTMLInputElement>('input[name="pricing.unitPrice"]')!;
};

const fill = async (field: HTMLInputElement, value: string) => {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const fillAndBlur = async (field: HTMLInputElement, value: string) => {
  await fill(field, value);
  await act(async () => field.blur());
};

it.each([
  ['maxToken', '500', '1000'],
  ['batchSize', '0', '1'],
  ['batchSize', '-1', '64'],
  ['batchSize', '64.0', '64'],
  ['maxBatchToken', '1.5', '2']
])('重排 %s 未失焦提交也拦截非法值，修正后允许保存', async (name, invalid, valid) => {
  await render({ type: ModelTypeEnum.rerank });
  const input = container.querySelector<HTMLInputElement>(`input[name="config.${name}"]`)!;
  const submit = () => act(async () => container.querySelector('form')!.requestSubmit());
  // 粘贴尾零和逐键输入符号、小数都不能被改写为另一个有效限制。
  if (invalid === '64.0') {
    await fill(input, '64');
    await fill(input, invalid);
  } else {
    await fill(input, '');
    for (const char of invalid) await fill(input, input.value + char);
  }
  expect(input.value).toBe(invalid);
  expect(document.activeElement).toBe(input);
  await act(async () => {
    expect(draftRef.current?.()).toBeUndefined();
  });
  await submit();
  expect(save).not.toHaveBeenCalled();
  expect(input.getAttribute('aria-invalid')).toBe('true');

  await fill(input, valid);
  expect(draftRef.current?.()?.config).toMatchObject({ [name]: Number(valid) });
  await submit();
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0][0].config).toMatchObject({ [name]: Number(valid) });
});

it('重排表单先显示两项单次限制，保留旧单条值且三项都能清空', async () => {
  await render({ type: ModelTypeEnum.rerank });
  const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[name^="config."]'));
  const [size, total, single] = inputs;
  expect(inputs.slice(0, 3).map((field) => field.name)).toEqual([
    'config.batchSize',
    'config.maxBatchToken',
    'config.maxToken'
  ]);
  expect(single.value).toBe('8192');
  await fillAndBlur(size, '64');
  await fillAndBlur(total, '32768');
  const submit = async () => {
    save.mockClear();
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    return save.mock.calls[0][0].config;
  };
  expect(await submit()).toMatchObject({ batchSize: 64, maxBatchToken: 32768, maxToken: 8192 });
  for (const field of [single, total, size]) await fillAndBlur(field, '');
  expect(draftRef.current?.()?.config).toEqual({});
  const config = await submit();
  expect(config).toEqual({});
});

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

  it('submits the upcoming deprecation switch for system models', async () => {
    await render({ type: ModelTypeEnum.embedding, channelType: 'system' });
    const testModeField = container.querySelector<HTMLInputElement>('input[name="testMode"]')!;
    const switchField = container.querySelector<HTMLInputElement>(
      'input[name="isUpcomingDeprecation"]'
    );
    expect(switchField).not.toBeNull();
    expect(testModeField.parentElement?.parentElement?.nextElementSibling).toBe(
      switchField!.parentElement?.parentElement
    );
    await act(async () => switchField!.click());
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].isUpcomingDeprecation).toBe(true);
  });

  it('hides and strips the upcoming deprecation flag for team models', async () => {
    await render({
      type: ModelTypeEnum.embedding,
      channelType: 'team',
      isUpcomingDeprecation: true
    });
    expect(
      container.querySelector<HTMLInputElement>('input[name="isUpcomingDeprecation"]')
    ).toBeNull();
    await act(async () => container.querySelector('form')!.requestSubmit());
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).not.toHaveProperty('isUpcomingDeprecation');
  });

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

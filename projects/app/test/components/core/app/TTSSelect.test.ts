import TTSSelect from '@/components/core/app/TTSSelect';
import { TTSTypeEnum } from '@/web/core/app/constants';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  effects: [] as (() => void)[],
  status: 'active' as 'active' | 'disabled' | 'deleted',
  isUpcomingDeprecation: false,
  listIsUpcomingDeprecation: false,
  prime: vi.fn()
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (fn: () => void) => {
    mocks.effects.push(fn);
  }
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { model?: string; date?: string }) =>
      params?.date ? `${key}:${params.date}` : params?.model ? `${key}:${params.model}` : key,
    i18n: { language: 'en' }
  })
}));
vi.mock('@/web/core/ai/model/useUserModelStore', () => ({
  useUserModelStore: () => ({
    defaultModelIds: { tts: 'tts' },
    getModelProvider: () => ({ avatar: '' })
  })
}));
vi.mock('@/web/core/ai/model/useModelList', () => ({
  useModelList: () => ({
    modelList:
      mocks.status === 'active'
        ? [
            {
              modelId: 'tts',
              model: 'tts-name',
              name: 'Default TTS',
              type: 'tts',
              provider: 'OpenAI',
              isActive: true,
              isUpcomingDeprecation: mocks.listIsUpcomingDeprecation,
              plannedDeprecationAt: '2099-03-30T16:00:00Z',
              config: { voices: [{ label: 'First voice', value: 'first' }] }
            }
          ]
        : []
  })
}));
vi.mock('@/web/core/ai/model/useModelDetail', () => ({
  useModelDetail: () => ({
    model: { config: { voices: [{ label: 'First voice', value: 'first' }] } }
  })
}));
vi.mock('@/web/core/ai/model/useModelSummary', () => ({
  useModelSummary: ({ modelId }: { modelId?: string }) => ({
    detail: modelId
      ? {
          modelId,
          name: 'Default TTS',
          status: mocks.status,
          isUpcomingDeprecation: mocks.isUpcomingDeprecation,
          plannedDeprecationAt: '2099-03-30T16:00:00Z'
        }
      : undefined,
    loading: false,
    error: false,
    setFromCatalog: mocks.prime
  })
}));
vi.mock('@chakra-ui/react', () => {
  const Element = ({ children, color }: { children: React.ReactNode; color?: string }) =>
    React.createElement('div', { 'data-color': color }, children);
  return {
    Box: Element,
    Flex: Element,
    HStack: Element,
    Button: Element,
    useDisclosure: () => ({ isOpen: true, onOpen: vi.fn(), onClose: vi.fn() })
  };
});
vi.mock('use-context-selector', () => ({
  useContextSelector: (_: unknown, select: (value: { appId: string }) => unknown) =>
    select({ appId: 'app' })
}));
vi.mock('@/pageComponents/app/detail/context', () => ({ AppContext: {} }));
vi.mock('@/web/common/utils/voice', () => ({
  useAudioPlay: () => ({
    playAudioByText: vi.fn(),
    cancelAudio: vi.fn(),
    audioLoading: false,
    audioPlaying: false
  })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/MySelect/MultipleRowSelect', () => ({
  default: ({ label }: { label: React.ReactNode }) => label
}));
vi.mock('@/components/core/app/AppConfigItem', () => ({
  default: ({ action }: { action: React.ReactNode }) => action,
  AppConfigItemAction: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@/components/core/app/Tip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
// 此处验证模型选择与状态，避免手动执行 effect 时引入 Tooltip 的 DOM 测量。
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children, label }: React.PropsWithChildren<{ label?: string }>) =>
    React.createElement('span', { title: label }, children)
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Image/MyImage', () => ({ default: () => null }));
vi.mock('@/components/Slider', () => ({ default: () => null }));

describe('TTSSelect actual selection and display', () => {
  beforeEach(() => {
    mocks.effects = [];
    mocks.status = 'active';
    mocks.isUpcomingDeprecation = false;
    mocks.listIsUpcomingDeprecation = false;
    mocks.prime.mockClear();
  });
  it('does not assign a model or switch modes merely by mounting', () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(
      React.createElement(TTSSelect, { value: { type: TTSTypeEnum.model, modelId: '' }, onChange })
    );
    expect(html).toContain('common:not_model_config');
    mocks.effects.forEach((effect) => effect());
    expect(onChange).not.toHaveBeenCalled();
    renderToStaticMarkup(React.createElement(TTSSelect, { onChange }));
    mocks.effects.forEach((effect) => effect());
    expect(onChange).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'deleted'] as const)(
    'displays %s in red without replacing the selection',
    (status) => {
      mocks.status = status;
      const onChange = vi.fn();
      const html = renderToStaticMarkup(
        React.createElement(TTSSelect, {
          value: { type: TTSTypeEnum.model, modelId: 'missing' },
          onChange
        })
      );
      expect(html).toContain('data-color="red.500"');
      expect(html).toContain(
        status === 'disabled' ? 'common:model_disabled' : 'common:model_delisted'
      );
      mocks.effects.forEach((effect) => effect());
      expect(onChange).not.toHaveBeenCalled();
    }
  );
  it.each([TTSTypeEnum.none, TTSTypeEnum.web])('keeps an explicitly selected %s mode', (type) => {
    const onChange = vi.fn();
    renderToStaticMarkup(React.createElement(TTSSelect, { value: { type }, onChange }));
    mocks.effects.forEach((effect) => effect());
    expect(onChange).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'deleted'] as const)(
    'hides upcoming deprecation for an unavailable selected TTS (%s)',
    (status) => {
      mocks.status = status;
      mocks.isUpcomingDeprecation = true;
      mocks.listIsUpcomingDeprecation = true;
      const onChange = vi.fn();
      const html = renderToStaticMarkup(
        React.createElement(TTSSelect, {
          value: { type: TTSTypeEnum.model, modelId: 'tts' },
          onChange
        })
      );
      expect(html).toContain(
        status === 'disabled' ? 'common:model_disabled' : 'common:model_delisted'
      );
      expect(html).not.toContain('common:model.upcoming_deprecation');
      expect(onChange).not.toHaveBeenCalled();
    }
  );
  it('shows the deprecation tag for an upcoming TTS model', () => {
    mocks.isUpcomingDeprecation = true;
    mocks.listIsUpcomingDeprecation = true;
    const html = renderToStaticMarkup(
      React.createElement(TTSSelect, {
        value: { type: TTSTypeEnum.model, modelId: 'tts' },
        onChange: vi.fn()
      })
    );

    expect(html.match(/common:model\.upcoming_deprecation/g)).toHaveLength(2);
    expect(html.match(/common:model\.deprecation_tip:2099-03-31/g)).toHaveLength(2);
  });
});

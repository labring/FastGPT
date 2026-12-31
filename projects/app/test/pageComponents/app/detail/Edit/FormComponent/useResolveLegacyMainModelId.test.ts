import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';

const mocks = vi.hoisted(() => ({
  resolvedModelId: undefined as string | undefined,
  effect: undefined as (() => void) | undefined
}));

vi.mock('@/web/core/ai/model/useModelDetail', () => ({
  useModelDetail: ({ model }: { model?: string }) => ({
    model: model && mocks.resolvedModelId ? { modelId: mocks.resolvedModelId } : undefined
  })
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (effect: () => void) => {
    mocks.effect = effect;
  }
}));

import { useResolveLegacyMainModelId } from '@/pageComponents/app/detail/Edit/FormComponent/useResolveLegacyMainModelId';

describe('useResolveLegacyMainModelId', () => {
  let form: AppFormEditFormType;
  const setAppForm = vi.fn((update: React.SetStateAction<AppFormEditFormType>) => {
    form = typeof update === 'function' ? update(form) : update;
  });
  const render = (resolvedModelId?: string) => {
    mocks.resolvedModelId = resolvedModelId;
    useResolveLegacyMainModelId({ appForm: form, setAppForm });
    mocks.effect?.();
  };

  beforeEach(() => {
    mocks.effect = undefined;
    mocks.resolvedModelId = undefined;
    setAppForm.mockClear();
    form = getDefaultAppForm();
  });

  it('backfills the model id resolved from the legacy model name', () => {
    form.aiSettings.model = 'legacy-model';

    render('resolved-model-id');

    expect(form.aiSettings.modelId).toBe('resolved-model-id');
    expect(form.aiSettings.model).toBe('legacy-model');
  });

  it('keeps the form untouched when the legacy name cannot be resolved', () => {
    form.aiSettings.model = 'legacy-model';

    render(undefined);

    expect(form.aiSettings.modelId).toBeUndefined();
    expect(setAppForm).not.toHaveBeenCalled();
  });

  it('does not overwrite an existing canonical model id', () => {
    form.aiSettings.modelId = 'user-model-id';
    form.aiSettings.model = 'legacy-model';

    render('resolved-model-id');

    expect(form.aiSettings.modelId).toBe('user-model-id');
    expect(setAppForm).not.toHaveBeenCalled();
  });
});

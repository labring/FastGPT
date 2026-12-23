import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { expect, it, vi } from 'vitest';
import CreateButton from '@/pageComponents/app/detail/Publish/components/CreateButton';

const settings = vi.hoisted(() => ({ outLinkMaxCount: undefined as number | undefined }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { limit: settings } })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (_key: string, params: { max: number }) => String(params.max) })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));

it.each([
  [undefined, 99, false],
  [undefined, 100, true],
  [2, 1, false],
  [2, 2, true],
  [2, 3, true]
] as const)('applies the per-channel quota %s to %i links', (max, count, disabled) => {
  settings.outLinkMaxCount = max;
  const html = renderToStaticMarkup(
    React.createElement(
      ChakraProvider,
      null,
      React.createElement(CreateButton, { count }, 'Create')
    )
  );
  const button = html.match(/<button[^>]*>/)?.[0];
  expect(button).toBeDefined();
  expect(button?.includes(' disabled=')).toBe(disabled);
  if (disabled) expect(button).toContain(`title="${max ?? 100}"`);
});

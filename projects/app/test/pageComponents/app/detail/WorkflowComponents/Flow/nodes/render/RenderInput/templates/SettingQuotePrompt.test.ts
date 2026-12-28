// @vitest-environment jsdom
import { act, createElement, type PropsWithChildren, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  AiChatModule,
  AiChatQuotePrompt,
  AiChatQuoteRole,
  AiChatQuoteTemplate,
  AiChatQuoteSettings
} from '@fastgpt/global/core/workflow/template/system/aiChat';
import { Input_Template_Dataset_Quote } from '@fastgpt/global/core/workflow/template/input';
import { hydrateRuntime, serializeRuntime } from '@/web/core/workflow/editor/codec';
import { createWorkflowEditorAdapter } from '@/web/core/workflow/editor/react/workflowEditorAdapter';
import * as editorProvider from '@/web/core/workflow/editor/react/workflowEditorProvider';
import SettingQuotePrompt from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderInput/templates/SettingQuotePrompt';

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderInput/templates/Reference',
  () => ({ default: () => null })
);
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/ValueTypeLabel', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Textarea/PromptEditor', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: PropsWithChildren) => children
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: PropsWithChildren<{ footer: ReactNode }>) =>
    createElement('div', null, children, footer)
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: ({ onChange }: { onChange: (value: string) => void }) =>
    createElement('button', { onClick: () => onChange('英文') }, 'English')
}));

const openQuoteModal = async (runtime: ReturnType<typeof hydrateRuntime>) => {
  const host = document.createElement('div');
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const button = (text: string) =>
    Array.from(host.querySelectorAll('button')).find((el) => el.textContent === text)!;
  const adapter = vi
    .spyOn(editorProvider, 'useWorkflowEditorAdapter')
    .mockReturnValue(createWorkflowEditorAdapter(runtime));
  onTestFinished(async () => {
    await act(async () => root.unmount());
    adapter.mockRestore();
    vi.unstubAllGlobals();
    runtime.dispose();
  });
  await act(async () =>
    root.render(
      createElement(SettingQuotePrompt, { nodeId: 'ai', item: Input_Template_Dataset_Quote })
    )
  );
  await act(async () => host.querySelector('button')!.click());
  return { host, button };
};

it('旧引用提示只出现一次，切换后立即使用新版默认值，取消后可一次撤销', async () => {
  const t = await createInstance().init({ lng: 'zh-CN', resources: {} });
  const inputs = [
    { ...AiChatQuoteRole, value: 'system' },
    { ...AiChatQuoteTemplate, value: '{{q}}' },
    { ...AiChatQuotePrompt, value: '{{quote}}' }
  ];
  const node = { ...AiChatModule, nodeId: 'ai', inputs };
  const runtime = hydrateRuntime({ input: { nodes: [node], edges: [] }, t });
  const before = serializeRuntime(runtime);
  const { host, button } = await openQuoteModal(runtime);
  const tips = Array.from(document.querySelectorAll('button')).filter((button) =>
    button.textContent?.includes('workflow:quote_deprecated')
  );
  expect(tips).toHaveLength(1);
  const action = tips[0].querySelector('span')!;
  expect(action.textContent).toBe('workflow:quote_switch_to_new');
  expect(getComputedStyle(action).textDecoration).toBe('underline');
  expect(runtime.getHistory().canUndo).toBe(false);
  await act(async () => action.click());
  expect(host.textContent).toContain('workflow:quote_reply_language');
  await act(async () => button('common:Cancel').click());
  const restored = hydrateRuntime({ input: serializeRuntime(runtime), t });
  const saved = serializeRuntime(restored).nodes[0].inputs;
  restored.dispose();
  expect(saved.filter(({ key }) => key === AiChatQuoteSettings.key)).toMatchObject([
    { value: AiChatQuoteSettings.defaultValue }
  ]);
  for (const { key } of inputs) expect(saved.some((input) => input.key === key)).toBe(false);
  await act(async () => {
    runtime.undo();
  });
  expect(serializeRuntime(runtime)).toEqual(before);
  expect(runtime.getHistory().canUndo).toBe(false);
});

it.each([
  { value: 'invalid', valid: false },
  { value: { replyLanguage: '中文' }, valid: true },
  {
    value: { replyLanguage: '中文', showCite: false, additionalRules: ' 原文 ', future: 1 },
    valid: true
  },
  {
    value: { replyLanguage: '中文', showCite: 'false', additionalRules: ['保留原文'] },
    valid: false
  }
])('只改语言时保留未编辑字段，非法草稿须先修正 ($value)', async ({ value, valid }) => {
  const i18n = createInstance();
  const t = await i18n.init({ lng: 'zh-CN', resources: {} });
  const item = { ...AiChatQuoteSettings, value };
  const node = { ...AiChatModule, nodeId: 'ai', inputs: [item] };
  const runtime = hydrateRuntime({ input: { nodes: [node], edges: [] }, t });
  const read = (editor: typeof runtime) =>
    serializeRuntime(editor).nodes[0].inputs.find(({ key }) => key === item.key)?.value;
  const { host, button } = await openQuoteModal(runtime);
  if (typeof value === 'string') {
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => button('common:Reset').click());
    expect(read(runtime)).toEqual(value);
  }
  await act(async () => button('English').click());
  if (!valid && typeof value !== 'string') {
    expect(button('common:Confirm').disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(runtime.getHistory().canUndo).toBe(false);
    expect(read(runtime)).toEqual(value);
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(button('common:Confirm').disabled).toBe(true);
    const textarea = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        '已修正'
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  expect(button('common:Confirm').disabled).toBe(false);
  await act(async () => button('common:Confirm').click());
  const restored = hydrateRuntime({ input: serializeRuntime(runtime), t });
  const preserved =
    typeof value === 'string' ? {} : valid ? value : { showCite: false, additionalRules: '已修正' };
  expect(read(restored)).toEqual({ ...preserved, replyLanguage: '英文' });
  restored.dispose();
  await act(async () => {
    runtime.undo();
  });
  expect(read(runtime)).toEqual(value);
  expect(runtime.getHistory().canUndo).toBe(false);
});

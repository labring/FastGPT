// @vitest-environment jsdom

import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  getNearestEditorFromDOMNode
} from 'lexical';
import { AgentPromptRefRegistry } from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import type { SkillLabelItemType } from '../../../../../components/common/Textarea/PromptEditor/plugins/SkillLabelPlugin';
import { editorStateToText } from '../../../../../components/common/Textarea/PromptEditor/utils';

vi.mock('../../../../../components/common/Textarea/PromptEditor/index.module.scss', () => ({
  default: {
    contentEditable: 'contentEditable',
    contentEditable_disabled: 'contentEditable_disabled',
    contentEditable_invalid: 'contentEditable_invalid',
    richText: 'richText'
  }
}));

import Editor from '../../../../../components/common/Textarea/PromptEditor/Editor';

describe('PromptEditor Editor external value sync', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it.each(['', 'published'])('切换到 "%s" 后，旧技能标签更新不会写回草稿', async (value) => {
    const draft = 'draft {{@tool@}}';
    const onChange = vi.fn();
    vi.stubGlobal('React', React);
    let switchVersion: (value: string) => void;
    const Form = () => {
      const [text, setText] = React.useState(draft);
      switchVersion = setText;
      return React.createElement(Editor, {
        value: text,
        isRichText: true,
        skillOption: { list: [] },
        onClickSkill: vi.fn(),
        promptRefRegistry: AgentPromptRefRegistry.create<SkillLabelItemType>([]),
        onChangeText: setText,
        onChange: (editor) => {
          const next = editorStateToText(editor);
          onChange(next);
          setText(next);
        }
      });
    };
    await act(async () => root.render(React.createElement(Form)));
    onChange.mockClear();
    await act(async () => {
      // 先提交新表单，让 Lexical 的标签更新在 React 处理普通 effect 排队的重建前完成。
      flushSync(() => switchVersion(value));
    });
    expect(onChange).not.toHaveBeenCalledWith(draft);

    const box = container.querySelector('[contenteditable]');
    if (!box) throw new Error('缺少编辑框');
    expect(box.textContent).toBe(value);
    const editor = getNearestEditorFromDOMNode(box);
    if (!editor) throw new Error('缺少编辑器');
    for (const text of ['edited', '']) {
      await act(async () => {
        editor.update(() => {
          $getRoot()
            .clear()
            .append($createParagraphNode().append($createTextNode(text)));
        });
      });
      expect(onChange).toHaveBeenLastCalledWith(text);
    }
  });

  it('remounts and clears content when external value transitions empty -> text -> empty', async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(React.createElement(Editor, { value: '', onChange, onChangeText: vi.fn() }));
    });
    expect(container.querySelector('[contenteditable]')?.textContent).toBe('');

    await act(async () => {
      root.render(React.createElement(Editor, { value: 'SS', onChange, onChangeText: vi.fn() }));
    });
    expect(container.querySelector('[contenteditable]')?.textContent).toBe('SS');

    await act(async () => {
      root.render(React.createElement(Editor, { value: '', onChange, onChangeText: vi.fn() }));
    });
    expect(container.querySelector('[contenteditable]')?.textContent).toBe('');
  });
});

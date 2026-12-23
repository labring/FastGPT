import { JSDOM } from 'jsdom';
import React, { act, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionTagTypeEnum,
  DatasetTagFilterLogicEnum,
  type TagFilterOperator
} from '@fastgpt/global/core/dataset/constants';
import type { DatasetTagFilterRawValue } from '@fastgpt/global/core/dataset/search/tagFilter';

const mocks = vi.hoisted(() => ({
  getAllTags: vi.fn(),
  opSelectLists: [] as TagFilterOperator[][]
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@chakra-ui/react', () => {
  const Container = ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('div', { onClick }, children);

  return {
    Box: Container,
    Flex: Container,
    HStack: Container,
    Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
      React.createElement('button', { type: 'button', onClick }, children),
    Input: ({
      value,
      onChange
    }: {
      value?: string;
      onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void;
    }) => React.createElement('input', { value: value ?? '', onChange })
  };
});

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name?: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({ onClick }: { onClick?: () => void }) =>
    React.createElement('button', { type: 'button', 'data-testid': 'remove-row', onClick })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    openConfirm: () => () => {},
    ConfirmModal: () => null
  })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: <T>(service: () => Promise<T>, options?: { refreshDeps?: unknown[] }) => {
    const [state, setState] = useState<{ data?: T; loading: boolean; error?: unknown }>({
      data: undefined,
      loading: true,
      error: undefined
    });
    const serviceRef = useRef(service);
    serviceRef.current = service;
    const depsKey = JSON.stringify(options?.refreshDeps ?? []);

    useEffect(() => {
      let active = true;
      setState((prev) => ({ ...prev, loading: true, error: undefined }));
      Promise.resolve()
        .then(() => serviceRef.current())
        .then((data) => {
          if (active) setState({ data, loading: false, error: undefined });
        })
        .catch((error) => {
          if (active) setState({ data: undefined, loading: false, error });
        });
      return () => {
        active = false;
      };
    }, [depsKey]);

    return { ...state, runAsync: service };
  }
}));
vi.mock('@fastgpt/web/components/common/Textarea/PromptEditor', () => ({
  default: () => null
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: true } })
}));
vi.mock('@/web/core/dataset/api/collection', () => ({
  getAllTags: (...args: unknown[]) => mocks.getAllTags(...args)
}));
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderInput/templates/Reference',
  () => ({
    ReferSelector: () => React.createElement('div', { 'data-testid': 'refer-selector' })
  })
);
vi.mock('@/pageComponents/dataset/detail/CollectionCard/TagValueInputs', () => ({
  tagInputBaseStyles: {},
  ArrayTagSelect: () => React.createElement('div', { 'data-testid': 'array-tag-select' }),
  DateTimeTagInput: () => React.createElement('div', { 'data-testid': 'datetime-tag-input' }),
  NumberTagInput: ({
    value,
    onChange
  }: {
    value?: number | '';
    onChange: (val: number | '') => void;
  }) =>
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'set-number-20',
        'data-value': String(value ?? ''),
        onClick: () => onChange(20)
      },
      'set-number-20'
    )
}));
vi.mock('@/components/core/dataset/TagFilterSelects', () => ({
  TagFilterAttrSelect: () => React.createElement('div', { 'data-testid': 'attr-select' }),
  TagFilterFieldSelect: ({ condition }: { condition: { tag?: string } }) =>
    React.createElement('div', { 'data-testid': `field-select-${condition.tag ?? 'empty'}` }),
  TagFilterOpSelect: ({
    list,
    onChange
  }: {
    value?: string;
    list: TagFilterOperator[];
    onChange: (op: string) => void;
  }) => {
    mocks.opSelectLists.push(list);
    // 复现真实组件中对 list.map 的调用，确保未知 tagType 传入的是安全数组而非 undefined
    const opValues = list.map((item) => item.value);
    return React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'op-select',
        'data-ops': opValues.join(','),
        onClick: () => onChange('$gt')
      },
      'select-gt'
    );
  }
}));

import DatasetTagFilterRows from '@/components/core/dataset/DatasetTagFilterRows';

let dom: JSDOM;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.opSelectLists = [];
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  vi.unstubAllGlobals();
});

const flushAsync = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('DatasetTagFilterRows unknown enum & extension preservation', () => {
  it('loads without destructive onChange, renders safe op lists, and preserves unknown rows on edit and logic toggle', async () => {
    mocks.getAllTags.mockResolvedValue({
      list: [
        { tag: 'price', tagType: DatasetCollectionTagTypeEnum.number, options: [] },
        { tag: 'status', tagType: UNKNOWN_ENUM_VALUE, options: [] }
      ]
    });

    const initialValue = {
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: true,
      conditions: [
        {
          tag: 'price',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$eq',
          valueMode: 'futureMode',
          value: 10,
          futureExt: 1
        },
        {
          tag: 'status',
          tagType: 'boolean',
          op: '$eq',
          value: 1,
          futureStatusExt: 'keep'
        }
      ]
    };

    const onChange = vi.fn<(next: DatasetTagFilterRawValue) => void>();
    const renderComponent = async (val: unknown) => {
      await act(async () => {
        root.render(
          React.createElement(DatasetTagFilterRows, {
            value: val,
            onChange,
            datasetIds: ['ds-1'],
            referenceList: []
          })
        );
      });
      await flushAsync();
    };

    await renderComponent(initialValue);

    // 1. 加载静态知识库（含 UNKNOWN_ENUM_VALUE）后，不触发破坏性 onChange，且操作符列表均为安全数组
    expect(mocks.getAllTags).toHaveBeenCalledWith('ds-1', 0, ['ds-1']);
    expect(onChange).not.toHaveBeenCalled();
    expect(mocks.opSelectLists.every((list) => Array.isArray(list))).toBe(true);
    const opButtons = container.querySelectorAll('[data-testid="op-select"]');
    expect(opButtons[0]?.getAttribute('data-ops')).toContain('$gt');
    expect(opButtons[1]?.getAttribute('data-ops')).toBe('');

    // 2. 编辑已知行 price（修改 op 为 $gt，再修改 value 为 20）时，未编辑的未知行 status 与扩展字段均完好保留
    await act(async () => {
      (opButtons[0] as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    const afterOpChange = onChange.mock.calls[0][0];
    expect(afterOpChange).toEqual({
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: true,
      conditions: [
        {
          tag: 'price',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$gt',
          valueMode: 'futureMode',
          value: undefined,
          futureExt: 1
        },
        {
          tag: 'status',
          tagType: 'boolean',
          op: '$eq',
          value: 1,
          futureStatusExt: 'keep'
        }
      ]
    });

    await renderComponent(afterOpChange);
    const setNumberBtn = container.querySelector('[data-testid="set-number-20"]');
    expect(setNumberBtn).not.toBeNull();
    await act(async () => {
      (setNumberBtn as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    const afterValueChange = onChange.mock.calls[1][0];
    expect(afterValueChange).toEqual({
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: true,
      conditions: [
        {
          tag: 'price',
          tagType: DatasetCollectionTagTypeEnum.number,
          op: '$gt',
          valueMode: 'futureMode',
          value: 20,
          futureExt: 1
        },
        {
          tag: 'status',
          tagType: 'boolean',
          op: '$eq',
          value: 1,
          futureStatusExt: 'keep'
        }
      ]
    });

    // 3. 切换 AND -> OR 时，两条原始条件与全部扩展字段原样保留
    await renderComponent(afterValueChange);
    const logicToggle = container.querySelector('[data-icon="change"]')?.parentElement;
    expect(logicToggle).toBeTruthy();
    await act(async () => {
      logicToggle!.click();
    });
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange.mock.calls[2][0]).toEqual({
      ...afterValueChange,
      logic: DatasetTagFilterLogicEnum.OR
    });
  });

  it('prunes only obsolete managed tags while keeping unknown tagType rows intact', async () => {
    mocks.getAllTags.mockResolvedValue({ list: [] });
    const onChange = vi.fn<(next: DatasetTagFilterRawValue) => void>();

    const mixedRaw = {
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: 'keep-top',
      conditions: [
        { tag: 'gone', tagType: DatasetCollectionTagTypeEnum.number, op: '$eq', value: 1 },
        { tag: 'status', tagType: 'boolean', op: '$eq', value: 1, futureStatusExt: 'keep' }
      ]
    };

    await act(async () => {
      root.render(
        React.createElement(DatasetTagFilterRows, {
          value: mixedRaw,
          onChange,
          datasetIds: ['ds-1'],
          referenceList: []
        })
      );
    });
    await flushAsync();

    expect(onChange).toHaveBeenCalledTimes(1);
    const prunedValue = onChange.mock.calls[0][0];
    expect(prunedValue).toEqual({
      logic: DatasetTagFilterLogicEnum.AND,
      futureTopExt: 'keep-top',
      conditions: [
        { tag: 'status', tagType: 'boolean', op: '$eq', value: 1, futureStatusExt: 'keep' }
      ]
    });

    // 仅剩未知 tagType 行且知识库清空为 [] 时，不再裁剪，不触发 onChange
    onChange.mockClear();
    await act(async () => {
      root.render(
        React.createElement(DatasetTagFilterRows, {
          value: prunedValue,
          onChange,
          datasetIds: [],
          referenceList: []
        })
      );
    });
    await flushAsync();
    expect(onChange).not.toHaveBeenCalled();
  });
});

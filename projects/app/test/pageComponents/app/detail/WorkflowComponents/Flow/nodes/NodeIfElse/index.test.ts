import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement, type ReactNode } from 'react';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { CanvasNodeProps } from '@/web/core/workflow/editor/canvas/canvasTypes';

const mocks = vi.hoisted(() => ({
  draggableDisabledStates: [] as boolean[],
  ifElseList: [] as unknown[]
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');

  return {
    ...actual,
    useCallback: <T>(callback: T) => callback,
    useMemo: <T>(factory: () => T) => factory()
  };
});
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/Handle/useNodeHandleDrag',
  () => ({
    useNodeHandleDrag: () => ({
      onBeforeCapture: vi.fn(),
      onDragEnd: vi.fn(),
      draggingHandle: null
    })
  })
);
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@chakra-ui/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chakra-ui/react')>();
  const Container = ({ children }: { children?: ReactNode }) => children;
  return {
    ...actual,
    Box: Container,
    Button: Container,
    Flex: Container
  };
});
vi.mock('@/web/core/workflow/editor/react/useField', () => ({
  useField: (_query: unknown, selector?: (field: any) => unknown) =>
    selector
      ? selector({ data: { kind: 'input', input: { value: mocks.ifElseList } } })
      : { value: mocks.ifElseList }
}));
vi.mock('@/web/core/workflow/editor/react/useNode', () => ({
  useNodeActions: () => undefined
}));
vi.mock('@/web/core/workflow/editor/react/useWorkflow', () => ({
  useWorkflowActions: () => ({ getEdges: vi.fn() })
}));
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/useWorkflowDocument',
  () => ({
    useWorkflowSnapshotGetter: () => () => null
  })
);
vi.mock('@/web/core/workflow/editor/WorkflowFieldScope', () => ({
  WorkflowFieldScope: ({ children }: { children?: ReactNode }) => children
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/NodeCard', () => ({
  default: ({ children }: { children?: ReactNode }) => children
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/components/Container', () => ({
  default: ({ children }: { children?: ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/DndDrag/index', () => ({
  default: ({ children }: { children: (props: any) => ReactNode }) =>
    children({ provided: { droppableProps: {}, innerRef: vi.fn() }, snapshot: {} }),
  Draggable: ({
    children,
    isDragDisabled
  }: {
    children: (provided: unknown, snapshot: unknown) => ReactNode;
    isDragDisabled: boolean;
  }) => {
    mocks.draggableDisabledStates.push(isDragDisabled);
    return children(
      { innerRef: vi.fn(), draggableProps: { style: {} }, dragHandleProps: {} },
      { isDragging: false }
    );
  }
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/Handle', () => ({
  MySourceHandle: () => null
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodeIfElse/ListItem', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: 'span' }));

import NodeIfElse from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodeIfElse';

const renderNode = ({
  branchIds = ['similar'],
  condition = 'isNotEmpty'
}: {
  branchIds?: string[];
  condition?: string;
} = {}) => {
  mocks.ifElseList = branchIds.map((branchId) => ({
    branchId,
    condition: 'AND',
    list: [{ condition, valueType: 'input' }]
  }));

  const props: CanvasNodeProps = {
    id: 'similarity-route',
    type: FlowNodeTypeEnum.ifElseNode,
    data: {
      id: 'similarity-route',
      nodeId: 'similarity-route',
      name: 'IfElse',
      flowNodeType: FlowNodeTypeEnum.ifElseNode
    },
    selected: false,
    dragging: false,
    zIndex: 0,
    selectable: true,
    deletable: true,
    draggable: true,
    isConnectable: true,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0
  };

  renderToStaticMarkup(createElement(NodeIfElse, props));
};

describe('NodeIfElse branch dragging', () => {
  beforeEach(() => {
    mocks.draggableDisabledStates.length = 0;
  });

  it('should disable dragging until there are multiple branches to reorder', () => {
    renderNode();

    expect(mocks.draggableDisabledStates).toEqual([true]);

    mocks.draggableDisabledStates.length = 0;
    renderNode({ branchIds: ['similar', 'fallback'] });

    expect(mocks.draggableDisabledStates).toEqual([false, false]);
  });
});

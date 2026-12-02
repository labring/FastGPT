import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { WorkflowSnapshot } from '@fastgpt/global/core/workflow/editor/types';
import {
  matchesWorkflowAutoLayoutRequest,
  getWorkflowAutoLayoutNodeSizeSignature,
  mergeWorkflowLayoutNodes,
  useWorkflowAutoLayout
} from '@/pageComponents/app/detail/WorkflowComponents/Flow/hooks/useWorkflowAutoLayout';

const mocks = vi.hoisted(() => ({
  nodes: [] as Node<FlowNodeItemType>[],
  renderedNodes: undefined as Node<FlowNodeItemType>[] | undefined,
  edges: [] as Edge[],
  workflowSnapshot: {} as WorkflowSnapshot,
  contentRevision: 0,
  replaceNodes: vi.fn(),
  commitGeometry: vi.fn(),
  getNodes: vi.fn(),
  getEdges: vi.fn(),
  fitNodes: vi.fn(),
  requestNodeMeasurements: vi.fn(),
  releaseMeasurements: vi.fn(),
  getNodeDimension: vi.fn(),
  getNodeDimensions: vi.fn()
}));
vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  useNodes: () => mocks.renderedNodes ?? mocks.nodes,
  useNodesInitialized: () => false
}));
vi.mock('@/web/core/workflow/editor/react/useWorkflow', () => ({
  useWorkflowActions: () => ({ commitGeometry: mocks.commitGeometry })
}));
vi.mock('@/web/core/workflow/editor/session/workflowSession', () => ({
  useWorkflowRuntime: () => ({
    getWorkflow: () => mocks.workflowSnapshot,
    isDisposed: () => false,
    getSavepoint: () => ({ contentRevision: mocks.contentRevision })
  })
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/canvas/workflowCanvasContext', () => ({
  useWorkflowCanvasRendererValue: (selector: (value: unknown) => unknown) =>
    selector({ getNodes: mocks.getNodes, replaceNodes: mocks.replaceNodes }),
  useWorkflowCanvasValue: (selector: (value: unknown) => unknown) =>
    selector({
      fitNodes: mocks.fitNodes,
      requestNodeMeasurements: mocks.requestNodeMeasurements,
      getNodeDimension: mocks.getNodeDimension,
      getNodeDimensions: mocks.getNodeDimensions
    })
}));

const node = (id: string, extra: Partial<Node<FlowNodeItemType>> = {}): Node<FlowNodeItemType> => ({
  id,
  position: { x: 100, y: 200 },
  width: 420,
  height: 240,
  data: {
    id,
    nodeId: id,
    name: id,
    intro: '',
    avatar: '',
    flowNodeType: id === 'start' ? FlowNodeTypeEnum.workflowStart : FlowNodeTypeEnum.answerNode,
    inputs: [],
    outputs: []
  },
  ...extra
});

const setCanvasNodes = (nodes: Node<FlowNodeItemType>[]) => {
  mocks.nodes = nodes;
  mocks.contentRevision += 1;
  mocks.workflowSnapshot = {
    nodes: nodes.map(({ data }) => ({
      ...data,
      outputs: data.outputs.map((output) => ({
        ...output,
        id: output.id ?? output.key
      })),
      issues: []
    })),
    get edges() {
      return mocks.edges.map((edge) => ({
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle ?? '',
        targetHandle: edge.targetHandle ?? ''
      }));
    },
    chatConfig: {}
  };
};

describe('workflow layout data compatibility', () => {
  it('binds auto-layout readiness to the exact Builder-applied node set', () => {
    const nodes = [node('start'), node('answer')];

    expect(
      matchesWorkflowAutoLayoutRequest({
        nodes,
        nodeIds: new Set(['start', 'answer'])
      })
    ).toBe(true);
    expect(
      matchesWorkflowAutoLayoutRequest({
        nodes,
        nodeIds: new Set(['start', 'old-node'])
      })
    ).toBe(false);
  });

  it('waits for the complete measured node set and ignores node ordering in its size signature', () => {
    const nodes = [node('start'), node('answer', { height: 360 })];
    const nodeIds = new Set(nodes.map(({ id }) => id));
    const dimensions = new Map(
      nodes.map(({ id, width, height }) => [id, { width: width!, height: height! }])
    );
    const getNodeDimension = (id: string) => dimensions.get(id);
    const signature = getWorkflowAutoLayoutNodeSizeSignature({ nodes, nodeIds, getNodeDimension });
    expect(signature).toBe('answer:420:360|start:420:240');
    expect(
      getWorkflowAutoLayoutNodeSizeSignature({
        nodes: [...nodes].reverse(),
        nodeIds,
        getNodeDimension
      })
    ).toBe(signature);
    expect(
      getWorkflowAutoLayoutNodeSizeSignature({ nodes: nodes.slice(1), nodeIds, getNodeDimension })
    ).toBeUndefined();
    dimensions.delete('answer');
    expect(
      getWorkflowAutoLayoutNodeSizeSignature({ nodes, nodeIds, getNodeDimension })
    ).toBeUndefined();
  });

  it('merges layout coordinates into current projection without restoring deleted nodes', () => {
    const parent = node('loop');
    const child = node('child');
    child.data.name = 'latest name';
    const added = node('new');
    const result = mergeWorkflowLayoutNodes({
      currentNodes: [parent, child, added],
      layoutedNodes: [
        {
          ...parent,
          width: 900,
          height: 700,
          position: { x: 20, y: 30 }
        },
        { ...child, width: 999, position: { x: 50, y: 60 }, data: { ...child.data, name: 'old' } },
        node('deleted')
      ]
    });
    expect(result.map(({ id }) => id)).toEqual(['loop', 'child', 'new']);
    expect(result[0]).toMatchObject({
      width: undefined,
      height: undefined,
      position: { x: 20, y: 30 }
    });
    expect(result[1]).toMatchObject({
      width: undefined,
      height: undefined,
      data: { name: 'latest name' }
    });
    expect(result[1].position).toEqual({ x: 50, y: 60 });
    expect(result[1].data).toBe(child.data);
    expect(result[2]).toBe(added);
    expect(
      mergeWorkflowLayoutNodes({
        currentNodes: [added],
        layoutedNodes: []
      })[0]
    ).toBe(added);
    expect(parent.width).toBe(420);
    expect(child.position).toEqual({ x: 100, y: 200 });
  });
});

describe('useWorkflowAutoLayout', () => {
  let dom: JSDOM;
  let root: Root;
  let layout: ReturnType<typeof useWorkflowAutoLayout>;
  let frames: Map<number, FrameRequestCallback>;
  let frameId: number;
  const Harness = () => {
    layout = useWorkflowAutoLayout();
    return null;
  };
  const render = async () => act(async () => root.render(createElement(Harness)));
  const frame = async () => {
    await act(async () => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
    });
  };
  const request = async () => {
    let result!: ReturnType<typeof layout.requestAutoLayout>;
    await act(async () => {
      result = layout.requestAutoLayout({
        nodeIds: mocks.nodes.map(({ id }) => id),
        contentRevision: mocks.contentRevision
      });
    });
    return { result };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    frameId = 0;
    frames = new Map();
    mocks.renderedNodes = undefined;
    setCanvasNodes([node('start'), node('answer'), node('isolated')]);
    mocks.edges = [{ id: 'edge', source: 'start', target: 'answer' }];
    mocks.getNodes.mockImplementation(() => mocks.nodes);
    mocks.getEdges.mockImplementation(() => mocks.edges);
    mocks.replaceNodes.mockImplementation((nodes) => {
      mocks.nodes = nodes as Node<FlowNodeItemType>[];
    });
    mocks.fitNodes.mockReturnValue(true);
    mocks.requestNodeMeasurements.mockReturnValue(mocks.releaseMeasurements);
    mocks.commitGeometry.mockReturnValue({ ok: true });
    const dimensions = new Map<string, { width: number; height: number }>();
    mocks.getNodeDimension.mockImplementation((nodeId) => {
      const current = mocks.nodes.find(({ id }) => id === nodeId);
      if (current?.width && current?.height) {
        dimensions.set(nodeId, { width: current.width, height: current.height });
      }
      return dimensions.get(nodeId);
    });
    mocks.getNodeDimensions.mockImplementation((nodeId) => {
      const dimension = mocks.getNodeDimension(nodeId);
      return dimension ? { card: dimension, occupied: dimension } : undefined;
    });
    dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(dom.window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.spyOn(dom.window, 'cancelAnimationFrame').mockImplementation((id) => frames.delete(id));
    root = createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps manual layout anchored at the entry and preserves disconnected nodes and input data', async () => {
    await render();
    const original = structuredClone(mocks.nodes);
    const result = layout.autoLayout();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    expect(mocks.nodes[0].position).toEqual(original[0].position);
    expect(mocks.nodes[1].position.x).toBeGreaterThan(mocks.nodes[0].position.x);
    expect(mocks.nodes[2]).toEqual({ ...original[2], width: undefined, height: undefined });
    expect(mocks.nodes.map(({ data }) => data)).toEqual(original.map(({ data }) => data));
    expect(mocks.fitNodes).toHaveBeenCalledOnce();
  });

  it.each(['empty', 'unmeasured'] as const)('does not mutate a manual %s canvas', async (state) => {
    setCanvasNodes(state === 'empty' ? [] : [node('start', { width: undefined })]);
    await render();
    await expect(layout.autoLayout()).resolves.toBe('failed');
    expect(mocks.replaceNodes).not.toHaveBeenCalled();
    expect(mocks.fitNodes).not.toHaveBeenCalled();
  });

  it('uses measured canvas dimensions when React Flow has not filled node sizes', async () => {
    setCanvasNodes([node('start', { width: undefined, height: undefined }), node('answer')]);
    mocks.getNodeDimensions.mockImplementation((nodeId) =>
      nodeId === 'start'
        ? {
            card: { width: 420, height: 240 },
            occupied: { width: 420, height: 240 }
          }
        : undefined
    );
    await render();
    const result = layout.autoLayout();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    expect(mocks.replaceNodes).toHaveBeenCalledOnce();
  });

  it('keeps user-selection branches in option order when laying out an ordinary canvas', async () => {
    const selection = node('selection');
    selection.data.flowNodeType = FlowNodeTypeEnum.userSelect;
    selection.data.inputs = [
      {
        key: NodeInputKeyEnum.userSelectOptions,
        label: 'Options',
        renderTypeList: [],
        value: [
          { key: 'first-option', value: 'First' },
          { key: 'second-option', value: 'Second' }
        ]
      }
    ];
    setCanvasNodes([node('start'), selection, node('second'), node('first')]);
    mocks.edges = [
      { id: 'entry', source: 'start', target: 'selection' },
      { id: 'second', source: 'selection', target: 'second', sourceHandle: 'second-option' },
      { id: 'first', source: 'selection', target: 'first', sourceHandle: 'first-option' }
    ];
    await render();
    const result = layout.autoLayout();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    expect(mocks.nodes.find(({ id }) => id === 'first')!.position.y).toBeLessThan(
      mocks.nodes.find(({ id }) => id === 'second')!.position.y
    );
  });

  it('lays out loop children inside the container and moves them together with their resized parent', async () => {
    const loop = node('loop');
    loop.data.flowNodeType = FlowNodeTypeEnum.loopRun;
    loop.data.inputs = [
      { key: NodeInputKeyEnum.nodeWidth, label: 'Width', value: 400, renderTypeList: [] },
      { key: NodeInputKeyEnum.nodeHeight, label: 'Height', value: 200, renderTypeList: [] }
    ];
    const children = [node('child-start'), node('child-answer')];
    children.forEach((child) => {
      child.data.parentNodeId = 'loop';
    });
    setCanvasNodes([node('start'), loop, ...children]);
    const original = structuredClone(mocks.nodes);
    mocks.edges = [
      { id: 'outer', source: 'start', target: 'loop' },
      { id: 'inner', source: 'child-start', target: 'child-answer' }
    ];
    const originalChildPositions = new Map(
      children.map((child) => [child.id, { ...child.position }])
    );
    await render();
    const result = layout.autoLayout();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    const parent = mocks.nodes.find(({ id }) => id === 'loop')!;
    expect(parent.width).toBeUndefined();
    expect(parent.height).toBeUndefined();
    for (const child of mocks.nodes.filter(({ data }) => data.parentNodeId === 'loop')) {
      expect(child.position).not.toEqual(originalChildPositions.get(child.id));
    }
    expect(loop).toEqual(original[1]);
    expect(children).toEqual(original.slice(2));
    expect(mocks.commitGeometry).toHaveBeenCalledOnce();
  });

  it('lays out outer nodes with the container size computed after its children move', async () => {
    const loop = node('loop');
    loop.data.flowNodeType = FlowNodeTypeEnum.loop;
    const children = Array.from({ length: 4 }, (_, index) => {
      const child = node(`child-${index}`, {
        position: { x: 100, y: 200 + index * 300 },
        width: 420,
        height: 240
      });
      child.data.parentNodeId = 'loop';
      return child;
    });
    const answer = node('answer');
    setCanvasNodes([node('start'), loop, ...children, answer]);
    const dimensions = new Map(
      mocks.nodes.map(({ id, width, height }) => [id, { width: width!, height: height! }])
    );
    dimensions.set('loop', { width: 420, height: 240 });
    mocks.edges = [
      { id: 'entry', source: 'start', target: 'loop' },
      { id: 'exit', source: 'loop', target: answer.id }
    ];
    mocks.getNodeDimension.mockImplementation((nodeId) => dimensions.get(nodeId));
    mocks.getNodeDimensions.mockImplementation((nodeId) => {
      const dimension = dimensions.get(nodeId);
      return dimension
        ? {
            card: dimension,
            occupied: dimension,
            ...(nodeId === 'loop'
              ? {
                  containerContentOffset: { x: 33, y: 100 },
                  containerContentSize: { width: 354, height: 40 }
                }
              : {})
          }
        : undefined;
    });
    await render();
    const result = layout.autoLayout();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    const reorderedChildren = mocks.nodes.filter(({ data }) => data.parentNodeId === 'loop');
    const parent = mocks.nodes.find(({ id }) => id === 'loop')!;
    const contentLeft = parent.position.x + 33;
    const contentTop = parent.position.y + 100;
    const right = Math.max(...reorderedChildren.map((child) => child.position.x + 420));
    const bottom = Math.max(...reorderedChildren.map((child) => child.position.y + 240));
    expect(Math.min(...reorderedChildren.map((child) => child.position.x)) - contentLeft).toBe(32);
    expect(Math.min(...reorderedChildren.map((child) => child.position.y)) - contentTop).toBe(32);
    expect(parent.position.x + 550 - 33 - right).toBe(32);
    expect(parent.position.y + 1404 - 100 - bottom).toBe(32);
    expect(mocks.nodes.find(({ id }) => id === 'answer')!.position.x).toBe(
      parent.position.x + 550 + 200
    );
    expect(reorderedChildren.at(-1)!.position.y - reorderedChildren[0].position.y).toBeGreaterThan(
      800
    );
    expect(parent.width).toBeUndefined();
    expect(parent.height).toBeUndefined();
    expect(mocks.nodes.find(({ id }) => id === 'answer')?.position.y).toBeGreaterThan(
      mocks.nodes.find(({ id }) => id === 'loop')!.position.y
    );
  });

  it('stops a manual layout from focusing a replaced or unmounted canvas', async () => {
    await render();
    const replaced = layout.autoLayout();
    setCanvasNodes(mocks.nodes);
    await render();
    await frame();
    await frame();
    await expect(replaced).resolves.toBe('failed');
    const unmounted = layout.autoLayout();
    await act(async () => root.render(null));
    await frame();
    await frame();
    await expect(unmounted).resolves.toBe('failed');
    expect(mocks.fitNodes).not.toHaveBeenCalled();
  });

  it('waits for two stable frames in the dimension index after the last resize', async () => {
    let answerHeight: number | undefined;
    mocks.getNodeDimension.mockImplementation((nodeId) =>
      nodeId !== 'answer'
        ? { width: 420, height: 240 }
        : answerHeight
          ? { width: 420, height: answerHeight }
          : undefined
    );
    await render();
    const { result } = await request();
    await frame();
    expect(mocks.replaceNodes).not.toHaveBeenCalled();
    answerHeight = 240;
    await frame();
    answerHeight = undefined;
    await frame();
    answerHeight = 480;
    await frame();
    expect(mocks.replaceNodes).not.toHaveBeenCalled();
    await frame();
    expect(mocks.replaceNodes).toHaveBeenCalledOnce();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    expect(mocks.fitNodes).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back after the initialization timeout without persisting fake measurements', async () => {
    mocks.nodes[1].width = undefined;
    mocks.nodes[1].height = undefined;
    await render();
    const { result } = await request();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    await frame();
    await frame();
    await expect(result).resolves.toBe('degraded');
    expect(mocks.getNodeDimensions).toHaveBeenCalled();
    expect(mocks.fitNodes).toHaveBeenCalledWith(['start', 'answer', 'isolated'], {
      padding: 0.3,
      useEstimatedDimensions: true
    });
  });

  it('uses full-canvas dimensions when only a subset of nodes is mounted', async () => {
    mocks.renderedNodes = [mocks.nodes[0]];
    await render();
    const { result } = await request();
    expect(mocks.requestNodeMeasurements).toHaveBeenCalledWith(
      new Set(['start', 'answer', 'isolated'])
    );
    await frame();
    await frame();
    expect(mocks.replaceNodes).toHaveBeenCalledOnce();
    await frame();
    await frame();
    await expect(result).resolves.toBe('applied');
    expect(mocks.releaseMeasurements).toHaveBeenCalledOnce();
  });

  it('lays out the newly loaded graph when a Builder callback predates its import', async () => {
    await render();
    const requestAutoLayout = layout.requestAutoLayout;
    setCanvasNodes([node('start'), node('new-target', { width: undefined, height: undefined })]);
    mocks.edges = [{ id: 'new-edge', source: 'start', target: 'new-target' }];
    await render();
    const result = requestAutoLayout({
      nodeIds: ['start', 'new-target'],
      contentRevision: mocks.contentRevision
    });
    mocks.workflowSnapshot = { ...mocks.workflowSnapshot };

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    await frame();
    await frame();
    await expect(result).resolves.toBe('degraded');
    expect(mocks.nodes[1].position.x).toBeGreaterThan(mocks.nodes[0].position.x);
  });

  it.each(['content revision', 'node set'] as const)(
    'rejects a stale %s request without moving the replacement canvas',
    async (changed) => {
      await render();
      const { result } = await request();
      if (changed === 'content revision') mocks.contentRevision += 1;
      else mocks.nodes = [node('replacement')];
      await render();
      if (changed === 'content revision') {
        await frame();
      } else {
        await act(async () => vi.advanceTimersByTimeAsync(5000));
      }
      await expect(result).resolves.toBe('failed');
      expect(mocks.replaceNodes).not.toHaveBeenCalled();
      expect(mocks.fitNodes).not.toHaveBeenCalled();
      expect(frames.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('settles a layout failure and clears its timeout so a later request can run', async () => {
    await render();
    mocks.replaceNodes.mockImplementationOnce(() => {
      throw new Error('Canvas unavailable');
    });
    const { result } = await request();
    await frame();
    await frame();
    await expect(result).resolves.toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    const retry = await request();
    for (let i = 0; i < 4; i += 1) await frame();
    await expect(retry.result).resolves.toBe('applied');
  });

  it.each([false, true])(
    'does not let an earlier in-flight layout complete a newer request or focus its canvas (snapshot changed: %s)',
    async (changeRevision) => {
      await render();
      const first = await request();
      await frame();
      await frame();
      expect(mocks.replaceNodes).toHaveBeenCalledOnce();

      const previousWorkflowSnapshot = mocks.workflowSnapshot;
      const previousContentRevision = mocks.contentRevision;
      setCanvasNodes([node('replacement', { width: undefined, height: undefined })]);
      if (!changeRevision) {
        mocks.workflowSnapshot = previousWorkflowSnapshot;
        mocks.contentRevision = previousContentRevision;
      }
      await render();
      const second = await request();
      await expect(first.result).resolves.toBe('failed');
      const completed = vi.fn();
      void second.result.then(completed);
      await frame();
      await frame();
      expect(completed).not.toHaveBeenCalled();
      expect(mocks.fitNodes).not.toHaveBeenCalled();

      mocks.nodes[0].width = 420;
      mocks.nodes[0].height = 240;
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      await frame();
      await frame();
      await expect(second.result).resolves.toBe('applied');
      expect(mocks.fitNodes).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])(
    'cancels a pending request on unmount (already running: %s)',
    async (running) => {
      await render();
      const { result } = await request();
      if (running) {
        await frame();
        await frame();
      }
      await act(async () => root.render(null));
      await expect(result).resolves.toBe('failed');
      await frame();
      await frame();
      expect(mocks.fitNodes).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(frames.size).toBe(0);
    }
  );
});

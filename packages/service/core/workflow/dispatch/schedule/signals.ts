import { workflowScheduleMessages } from './messages';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { ScheduleCursor } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { WorkflowExecutionBudget } from '../context';
import type { compileSchedule, ScheduleCell, ScheduleLayer, SignalEdge } from './plan';

type SavedFrame = ScheduleCursor['frames'][number];
type Signal = SavedFrame['signals'][number][1];
type Frame = {
  layer: ScheduleLayer;
  path: string[];
  round: number;
  parent?: Activation;
  slots: Map<string, Signal>;
  done: Set<string>;
  arrivals: Map<ScheduleCell, number>;
  closed: boolean;
};
type Activation = { frame: Frame; cell: ScheduleCell; trigger: Signal };
export type ScheduledNode = Activation & { status: 'run' | 'skip' | 'failed' };

/** 每层队列独享节点并发额度，容器共享请求级步数、调度操作额度和截止时间。 */
export class WorkflowSchedule {
  private frames = new Set<Frame>();
  private saved = new Map<string, SavedFrame>();
  private ready: Activation[] = [];
  private head = 0;
  private signature?: () => string;
  constructor(
    private entries: string[],
    private budget: WorkflowExecutionBudget,
    private resetOutputs: (ids: string[]) => void
  ) {}

  countOperation() {
    const remaining = this.budget.remainingOperations ?? 100000;
    if (remaining <= 0) {
      this.budget.exhausted = workflowScheduleMessages.operationLimit;
      throw new UserError(this.budget.exhausted);
    }
    this.budget.remainingOperations = remaining - 1;
    if (this.budget.deadline !== undefined && Date.now() >= this.budget.deadline) {
      this.budget.exhausted = workflowScheduleMessages.timeout;
      throw new UserError(this.budget.exhausted);
    }
  }

  /** 仅让当前轮次首次到达的信号减少一次依赖数。相同边的下轮输入拥有独立的槽。 */
  private deliver(frame: Frame, id: string, signal: Signal, restoring = false) {
    // 恢复快照不重复计入上轮已投递的信号。
    if (!restoring) this.countOperation();
    if (frame.closed) return;
    const previous = frame.slots.get(id);
    if (previous !== undefined) {
      if (previous !== signal)
        throw Object.assign(new Error(workflowScheduleMessages.signalConflict), { edgeId: id });
      return;
    }
    frame.slots.set(id, signal);
    const cell = frame.layer.targets.get(id);
    if (!cell || frame.done.has(cell.id)) return;
    const arrived = (frame.arrivals.get(cell) ?? 0) + 1;
    frame.arrivals.set(cell, arrived);
    if (arrived === cell.inputs.length) this.ready.push({ frame, cell, trigger: signal });
  }

  private open(layer: ScheduleLayer, path: string[], round: number, parent?: Activation) {
    const key = JSON.stringify(path);
    const saved = this.saved.get(key);
    this.saved.delete(key);
    const frame: Frame = {
      layer,
      path,
      round: saved?.round ?? round,
      parent,
      slots: new Map(),
      done: new Set(saved?.done),
      arrivals: new Map(),
      closed: false
    };
    this.frames.add(frame);
    if (saved) {
      const ids = new Set(layer.cells.map((c) => c.id));
      const outputs = new Set(layer.outputs.map((e) => e.id));
      if (saved.done.some((id) => !ids.has(id)))
        throw new Error(workflowScheduleMessages.checkpointNode);
      for (const [id, signal] of saved.signals) {
        if (!layer.targets.has(id) && !outputs.has(id))
          throw new Error(workflowScheduleMessages.checkpointEdge);
        this.deliver(frame, id, signal, true);
      }
    }
    return { frame, restored: !!saved };
  }

  start(
    plan: ReturnType<typeof compileSchedule>,
    cursor?: ScheduleCursor,
    legacy?: { importAll: boolean; resumed: ReadonlySet<string> }
  ) {
    if (this.signature) throw new Error(workflowScheduleMessages.started);
    const { root: layer, signature } = plan;
    this.signature = signature;
    if (cursor && (signature() !== cursor.graph || !cursor.frames.some((f) => !f.path.length)))
      throw new Error(workflowScheduleMessages.checkpointPlan);
    for (const state of cursor?.frames ?? []) this.saved.set(JSON.stringify(state.path), state);
    const { frame, restored } = this.open(layer, [], 1);
    if (restored) return;
    // 已发布的旧游标只有稀疏边。将尚未消费的边一次性导入首轮，后续统一使用信号表。
    // 容器克隆的父图仅用于引用解析，绝不能把父图的边作为本轮控制信号。
    const sources = new Set(this.entries);
    for (const cell of layer.cells) {
      for (const input of cell.inputs) {
        if (!input.edge || sources.has(input.source)) continue;
        if (!legacy?.importAll && !sources.has(input.target)) continue;
        const { status } = input.edge;
        if (status !== 'waiting') this.deliver(frame, input.id, status);
        // 轻量 Agent 断点未保留入边；已获恢复票据的节点在上次暂停前已经完成汇合。
        else if (legacy?.resumed.has(input.target)) this.deliver(frame, input.id, 'skipped');
      }
    }
    for (const e of layer.inputs) this.deliver(frame, e.id, 'active');
  }

  private enter(parent: Activation, previous?: Frame) {
    const { frame: outer, cell } = parent;
    const child = cell.child!;
    const { frame, restored } = this.open(
      child,
      [...outer.path, cell.id],
      (previous?.round ?? 0) + 1,
      parent
    );
    if (restored) return;
    this.countOperation();
    // 旧轮在任何下一轮回调读取输入前失效，外层出口只消费最终轮。
    if (previous) this.resetOutputs(cell.members);
    for (const e of cell.inputs)
      this.deliver(frame, e.id, previous ? 'skipped' : outer.slots.get(e.id)!);
    for (const e of cell.feedback)
      this.deliver(frame, 'next:' + e.id, previous?.slots.get(e.id) ?? 'skipped');
  }

  /** 依赖齐备后只认领一次。循环单元与普通节点共用同一个就绪队列。 */
  next(): ScheduledNode | undefined {
    while (this.head < this.ready.length) {
      const activation = this.ready[this.head++];
      if (
        this.head === this.ready.length ||
        (this.head >= 512 && this.head * 2 >= this.ready.length)
      ) {
        this.ready = this.ready.slice(this.head);
        this.head = 0;
      }
      const { frame, cell } = activation;
      if (frame.closed || frame.done.has(cell.id)) continue;
      const failed = cell.inputs.some((e) => frame.slots.get(e.id) === 'failed');
      const active = cell.inputs.some((e) => frame.slots.get(e.id) === 'active');
      const status = failed ? 'failed' : active ? 'run' : 'skip';
      if (cell.trap && status === 'run') throw new UserError(workflowScheduleMessages.deadLoop);
      if (cell.child || cell.trap) {
        this.countOperation();
        if (status === 'run') this.enter(activation);
        else {
          this.resetOutputs(cell.members);
          this.finish(activation, () => (status === 'failed' ? 'failed' : 'skipped'));
        }
        continue;
      }
      return { ...activation, status };
    }
  }

  /** 交互挂起时不提交。只在真正结束时传播失败、跳过或各出口的实际选路。 */
  complete(task: ScheduledNode, skip: ReadonlySet<string>, failed: boolean) {
    this.finish(task, (e) =>
      failed
        ? 'failed'
        : task.status === 'skip' || skip.has(e.edge!.sourceHandle)
          ? 'skipped'
          : 'active'
    );
  }

  private finish({ frame, cell }: Activation, signal: (e: SignalEdge) => Signal) {
    if (frame.closed || frame.done.has(cell.id)) return;
    frame.done.add(cell.id);
    for (const edge of cell.outputs) {
      const kind = signal(edge);
      // 画布边只投影已发布的信号，循环的中间出口不能提前对外可见。
      if (edge.edge && frame.layer.targets.has(edge.id))
        edge.edge.status = kind === 'failed' ? 'skipped' : kind;
      this.deliver(frame, edge.id, kind);
    }
    if (!frame.parent || frame.done.size !== frame.layer.cells.length) return;
    frame.closed = true;
    this.frames.delete(frame);
    const parent = frame.parent;
    if (frame.layer.outputs.some((e) => frame.slots.get(e.id) === 'failed')) {
      this.resetOutputs(parent.cell.members);
      this.finish(parent, () => 'failed');
    } else if (parent.cell.feedback.some((e) => frame.slots.get(e.id) === 'active')) {
      this.enter(parent, frame);
    } else {
      this.finish(parent, (e) => frame.slots.get(e.id)!);
    }
  }

  claim(task: ScheduledNode) {
    for (const input of task.cell.inputs) {
      if (input.edge) input.edge.status = 'waiting';
    }
  }

  /** 未结束的轮次只向本层与其子层暴露输出，外侧任务和父图始终看不到中间结果。 */
  unpublished(task?: ScheduledNode) {
    const hidden = new Set<string>();
    if (this.frames.size <= 1) return hidden;
    const visible = new Set<Frame>();
    let current = task?.frame;
    while (current) {
      visible.add(current);
      current = current.parent?.frame;
    }
    for (const frame of this.frames) {
      if (frame.parent && !visible.has(frame) && (!task || visible.has(frame.parent.frame))) {
        for (const id of frame.parent.cell.members) hidden.add(id);
      }
    }
    return hidden;
  }

  snapshot(): ScheduleCursor {
    return {
      graph: this.signature!(),
      entries: this.entries,
      frames: [...this.frames].map((f) => ({
        path: f.path,
        round: f.round,
        done: [...f.done],
        signals: [...f.slots].filter(([id]) => {
          const target = f.layer.targets.get(id);
          return !target || !f.done.has(target.id);
        })
      }))
    };
  }

  /** 没有任何信号的孤立子图不报错。只报告已启动但尚未收齐依赖的单元。 */
  blocked() {
    return [...this.frames].flatMap((frame) =>
      [...frame.arrivals].flatMap(([cell, n]) => {
        if (n === cell.inputs.length) return [];
        return [
          {
            target: cell.members,
            missing: cell.inputs.filter((e) => !frame.slots.has(e.id)).map((e) => e.id)
          }
        ];
      })
    );
  }
}

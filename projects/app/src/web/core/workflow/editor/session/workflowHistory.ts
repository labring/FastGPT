import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import type { WorkflowRuntimePort } from '@fastgpt/global/core/workflow/editor/types';
import type { CanonicalWorkflowData } from '@fastgpt/global/core/workflow/migration/schema';

export type WorkflowVersionEntry = {
  title: string;
  content?: CanonicalWorkflowData;
  contentRevision?: number;
  /** 该历史条目对应的云端来源版本 ID（随快照进入版本历史，供切换/回放时同步恢复）。 */
  sourceVersionId?: string;
  live?: boolean;
};

export type WorkflowSnapshotProvenance = {
  sourceVersionId?: string;
  /** 每次独立载入（云端版本、本地草稿或显式切源）分配单调 ID，隔离同 sourceVersionId 的不同编辑线。 */
  lineageId: number;
};

const MAX_VERSION_ENTRIES = 101;

/**
 * 追踪工作流 Runtime 活跃历史栈中每个 revision 的来源版本与编辑谱系，
 * 随 Runtime 提交/淘汰同步裁剪旧映射，避免保存回执误改重做栈中独立载入的快照或导致映射无限增长。
 */
export const createWorkflowSourceLineageTracker = () => {
  let lineageCounter = 0;
  let historyRevisions: number[] = [];
  let presentIndex = -1;
  let current: WorkflowSnapshotProvenance = { lineageId: 0 };
  const provenanceByRevision = new Map<number, WorkflowSnapshotProvenance>();
  let pendingReplacement:
    | {
        revision: number;
        previousHistoryRevisions: number[];
        previousPresentIndex: number;
        evictedEntries: Map<number, WorkflowSnapshotProvenance>;
      }
    | undefined;

  const nextLineage = (sourceVersionId: string | undefined): WorkflowSnapshotProvenance => ({
    sourceVersionId,
    lineageId: ++lineageCounter
  });

  const reset = (revision: number, sourceVersionId: string | undefined) => {
    const provenance = nextLineage(sourceVersionId);
    historyRevisions = [revision];
    presentIndex = 0;
    current = provenance;
    provenanceByRevision.clear();
    provenanceByRevision.set(revision, provenance);
    pendingReplacement = undefined;
    return provenance;
  };

  const clear = () => {
    historyRevisions = [];
    presentIndex = -1;
    current = { lineageId: 0 };
    provenanceByRevision.clear();
    pendingReplacement = undefined;
  };

  const recordCommand = ({
    revision,
    undoCount,
    explicitSource,
    rollbackable = false
  }: {
    revision: number;
    undoCount: number;
    explicitSource?: { specified: boolean; value: string | undefined };
    rollbackable?: boolean;
  }) => {
    const previousHistoryRevisions = historyRevisions;
    const previousPresentIndex = presentIndex;
    const provenance = explicitSource?.specified
      ? nextLineage(explicitSource.value)
      : { ...current };

    const prefix = presentIndex >= 0 ? historyRevisions.slice(0, presentIndex + 1) : [];
    const appended = [...prefix, revision];
    const keepCount = Math.max(1, undoCount + 1);
    const nextHistory =
      appended.length > keepCount ? appended.slice(appended.length - keepCount) : appended;
    const activeRevisions = new Set(nextHistory);

    provenanceByRevision.set(revision, provenance);
    const evictedEntries = new Map<number, WorkflowSnapshotProvenance>();
    for (const [trackedRevision, trackedProvenance] of provenanceByRevision.entries()) {
      if (!activeRevisions.has(trackedRevision)) {
        if (rollbackable) {
          evictedEntries.set(trackedRevision, trackedProvenance);
        }
        provenanceByRevision.delete(trackedRevision);
      }
    }

    historyRevisions = nextHistory;
    presentIndex = nextHistory.length - 1;
    current = provenance;
    pendingReplacement = rollbackable
      ? {
          revision,
          previousHistoryRevisions,
          previousPresentIndex,
          evictedEntries
        }
      : undefined;
    return provenance;
  };

  const syncReplay = (revision: number, fallbackSourceVersionId?: string) => {
    const index = historyRevisions.indexOf(revision);
    if (index >= 0) {
      presentIndex = index;
    }
    const tracked = provenanceByRevision.get(revision);
    if (tracked) {
      current = tracked;
      return tracked;
    }
    const restored = nextLineage(fallbackSourceVersionId);
    provenanceByRevision.set(revision, restored);
    current = restored;
    return restored;
  };

  const replaceCurrentRevisionSource = (revision: number, sourceVersionId: string | undefined) => {
    const provenance = nextLineage(sourceVersionId);
    provenanceByRevision.set(revision, provenance);
    if (historyRevisions.length === 0) {
      historyRevisions = [revision];
      presentIndex = 0;
    }
    current = provenance;
    return provenance;
  };

  const rollback = (
    revision: number,
    restoredRevision: number,
    fallbackSourceVersionId?: string
  ) => {
    const baseline = pendingReplacement;
    if (baseline?.revision === revision) {
      pendingReplacement = undefined;
      historyRevisions = baseline.previousHistoryRevisions;
      for (const [evictedRevision, evictedProvenance] of baseline.evictedEntries.entries()) {
        provenanceByRevision.set(evictedRevision, evictedProvenance);
      }
      provenanceByRevision.delete(revision);
      const restoredIndex = historyRevisions.indexOf(restoredRevision);
      presentIndex = restoredIndex >= 0 ? restoredIndex : baseline.previousPresentIndex;
    } else {
      provenanceByRevision.delete(revision);
      historyRevisions = historyRevisions.filter((item) => item !== revision);
      const restoredIndex = historyRevisions.indexOf(restoredRevision);
      presentIndex = restoredIndex >= 0 ? restoredIndex : historyRevisions.length - 1;
    }

    const restored =
      provenanceByRevision.get(restoredRevision) ?? nextLineage(fallbackSourceVersionId);
    provenanceByRevision.set(restoredRevision, restored);
    current = restored;
    return restored;
  };

  const confirm = (revision: number) => {
    if (pendingReplacement?.revision === revision) {
      pendingReplacement = undefined;
    }
  };

  /** 仅推进同一编辑谱系（lineageId）中 savedRevision 及之后的快照，不改写重做栈中独立载入的快照。 */
  const advanceLineage = ({
    savedRevision,
    lineageId,
    submittedSourceVersionId,
    nextVersionId,
    activeRevision
  }: {
    savedRevision: number;
    lineageId: number;
    submittedSourceVersionId: string | undefined;
    nextVersionId: string;
    activeRevision: number;
  }) => {
    const updatedRevisions = new Set<number>();
    for (const [rev, entry] of provenanceByRevision.entries()) {
      if (
        entry.lineageId === lineageId &&
        rev >= savedRevision &&
        entry.sourceVersionId === submittedSourceVersionId
      ) {
        provenanceByRevision.set(rev, { lineageId, sourceVersionId: nextVersionId });
        updatedRevisions.add(rev);
      }
    }
    if (
      activeRevision >= savedRevision &&
      current.lineageId === lineageId &&
      current.sourceVersionId === submittedSourceVersionId
    ) {
      current = { lineageId, sourceVersionId: nextVersionId };
    }
    return updatedRevisions;
  };

  return {
    reset,
    clear,
    recordCommand,
    syncReplay,
    replaceCurrentRevisionSource,
    rollback,
    confirm,
    advanceLineage,
    getCurrent: () => current,
    getTrackedRevisions: () => [...provenanceByRevision.keys()],
    getSize: () => provenanceByRevision.size
  };
};

/** 新提交清空 redo 分支；云端副本复用同一规则并保留版本标题。 */
export const recordWorkflowVersion = ({
  current,
  versions,
  entry = { title: formatTime2YMDHMS(new Date()) }
}: {
  current: WorkflowRuntimePort;
  versions: readonly WorkflowVersionEntry[];
  entry?: Pick<WorkflowVersionEntry, 'title' | 'content' | 'sourceVersionId'>;
}): WorkflowVersionEntry[] => {
  const liveIndex = versions.findIndex((entry) => entry.live);
  const initial = versions.at(-1);
  // 撤销到侧边栏上限之外时，所有还显示的版本都属于被截断的 redo 分支。
  const currentBranch = liveIndex >= 0 ? versions.slice(liveIndex, -1) : [];
  const recent = [
    {
      ...entry,
      contentRevision: current.getSavepoint().contentRevision,
      live: true
    },
    ...currentBranch.map((entry) => (entry.live ? { ...entry, live: false } : entry))
  ].slice(0, initial ? MAX_VERSION_ENTRIES - 1 : MAX_VERSION_ENTRIES);
  return initial ? [...recent, { ...initial, live: false }] : recent;
};

/** 按 Runtime 当前 revision 移动 live 标记；回放到列表上限之外时清掉旧标记。 */
export const syncWorkflowLiveVersion = ({
  current,
  versions
}: {
  current: WorkflowRuntimePort;
  versions: readonly WorkflowVersionEntry[];
}): WorkflowVersionEntry[] | undefined => {
  const contentRevision = current.getSavepoint().contentRevision;
  let changed = false;
  const next = versions.map((entry) => {
    const live = entry.contentRevision === contentRevision;
    if ((entry.live ?? false) === live) return entry;
    changed = true;
    return { ...entry, live };
  });
  return changed ? next : undefined;
};

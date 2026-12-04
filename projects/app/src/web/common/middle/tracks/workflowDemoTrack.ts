import { nanoid } from 'nanoid';
import { useEffect, useRef } from 'react';
import { webPushTrack } from './utils';
import type { ClientTrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import type { PushTrackDataType } from '@fastgpt/global/openapi/common/other/api';
import { z } from 'zod';

type WorkflowDemoTrackData = PushTrackDataType<typeof ClientTrackEnum.workflowDemoMode>;

const WorkflowDemoTrackDataSchema = z.object({
  appId: z.string().min(1),
  sessionId: z.string().min(1),
  initNodeCount: z.number(),
  demoSessions: z.array(
    z.object({
      nodeCount: z.number(),
      duration: z.number()
    })
  )
});

const STORAGE_KEY = 'workflowDemoTrack';

let trackData: WorkflowDemoTrackData | null = null;
let demoStartTime: number | null = null;
let demoStartNodeCount = 0;

/**
 * 初始化埋点会话。先补报 localStorage 中上次残留的数据，再创建新会话。
 */
async function init(appId: string, nodeCount: number) {
  // 补报上次残留数据
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = WorkflowDemoTrackDataSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        await webPushTrack.workflowDemoMode(parsed.data);
      }
    }
  } catch {
    // localStorage 读取/解析失败时静默忽略，不影响新会话初始化
  }
  localStorage.removeItem(STORAGE_KEY);

  trackData = { appId, sessionId: nanoid(), initNodeCount: nodeCount, demoSessions: [] };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(trackData));
}

/**
 * 演示模式开关回调。打开时记录起始时间，关闭时结算时长。
 * @param isOpen 演示模式是否开启
 * @param nodeCount 当前节点数量，仅在 isOpen=true 时使用；关闭时使用开启时记录的值
 */
function onDemoChange(isOpen: boolean, nodeCount?: number) {
  if (!trackData) return;

  if (isOpen) {
    demoStartTime = Date.now();
    demoStartNodeCount = nodeCount ?? 0;
  } else if (demoStartTime !== null) {
    trackData.demoSessions.push({
      nodeCount: demoStartNodeCount,
      duration: Date.now() - demoStartTime
    });
    demoStartTime = null;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(trackData));
}

/**
 * 上报埋点数据（组件卸载时调用）。未关闭的演示会自动结算。
 * 上报成功清理 localStorage，失败则保留等下次 init 补报。
 */
function report() {
  if (!trackData) return;
  if (demoStartTime !== null) onDemoChange(false);

  const data = trackData;
  trackData = null;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));

  webPushTrack
    .workflowDemoMode(data)
    ?.then(() => localStorage.removeItem(STORAGE_KEY))
    .catch((err) => {
      // 上报失败，数据保留在 localStorage 等待下次 init 补报
      console.debug('workflowDemoTrack report failed, will retry on next init', err);
    });
}

export const workflowDemoTrack = { init, onDemoChange, report };

export function useWorkflowDemoTrack({
  appId,
  nodeAmount,
  presentationMode
}: {
  appId: string;
  nodeAmount: number;
  presentationMode: boolean;
}) {
  const nodeAmountRef = useRef(nodeAmount);
  useEffect(() => {
    nodeAmountRef.current = nodeAmount;
  }, [nodeAmount]);

  // 埋点初始化：等 appId 和节点数据都就绪后，初始化一次埋点会话
  // appId 变化时先上报旧数据再重新初始化
  const trackInited = useRef(false);
  const prevAppIdRef = useRef(appId);
  useEffect(() => {
    if (nodeAmount > 0 && appId && (!trackInited.current || prevAppIdRef.current !== appId)) {
      if (trackInited.current) workflowDemoTrack.report();
      trackInited.current = true;
      prevAppIdRef.current = appId;
      workflowDemoTrack.init(appId, nodeAmount);
    }
  }, [nodeAmount, appId]);

  // presentationMode 变化时记录事件，跳过首次渲染
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    if (!trackInited.current) return;
    workflowDemoTrack.onDemoChange(presentationMode, nodeAmountRef.current);
  }, [presentationMode]);

  // 组件卸载时上报
  useEffect(() => {
    return () => {
      if (trackInited.current) {
        workflowDemoTrack.report();
      }
    };
  }, []);
}

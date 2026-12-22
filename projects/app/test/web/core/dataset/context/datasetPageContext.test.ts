import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { type Context, useContextSelector } from 'use-context-selector';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultDatasetDetail } from '@/web/core/dataset/constants';
import { ToastHandledError } from '@fastgpt/global/common/error/utils';

const mocks = vi.hoisted(() => ({ detail: vi.fn(), status: vi.fn(), toast: vi.fn() }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: {} }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({ useSystemStore: () => ({}) }));
vi.mock('@/web/core/dataset/api', () => ({
  getDatasetById: mocks.detail,
  getDatasetPaths: async () => []
}));
vi.mock('@/web/core/dataset/api/training', () => ({ getDatasetTrainingQueue: mocks.status }));
vi.mock('@/web/core/dataset/api/collection', () => ({}));

const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { DatasetPageContext, DatasetPageContextProvider } =
  await import('@/web/core/dataset/context/datasetPageContext');
const dataset = { ...defaultDatasetDetail, _id: 'ds' };
const enabled = { ...dataset, collectionPermissionEnabled: true };
const opening = { ...dataset, collectionPermissionTask: { enable: true } };

describe('document permission switch in dataset detail', () => {
  let root: Root;
  let context: typeof DatasetPageContext extends Context<infer T> ? T : never;
  function Probe() {
    context = useContextSelector(DatasetPageContext, (v) => v);
    return null;
  }
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.detail.mockResolvedValue(dataset);
    mocks.status.mockResolvedValue(dataset);
    root = createRoot(document.createElement('div'));
    const props = { datasetId: 'ds', children: React.createElement(Probe) };
    await act(async () => root.render(React.createElement(DatasetPageContextProvider, props)));
    await act(async () => {
      await context.loadDatasetDetail('ds');
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });
  afterAll(() => {
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('重建开始和结束时刷新模型，轮询进度时保留详情，训练结束后解除限制', async () => {
    mocks.detail.mockClear();
    mocks.detail.mockResolvedValue({ ...dataset, vectorModelId: 'new' });
    const rebuild = { affectedDataCount: 1000, updatedAt: new Date() };
    mocks.status.mockResolvedValue({ hasTrainingTask: true, rebuild });
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(context.rebuild).toEqual(rebuild);
    expect(context.datasetDetail.vectorModelId).toBe('new');
    mocks.status.mockResolvedValue({
      hasTrainingTask: true,
      rebuild: { ...rebuild, affectedDataCount: 2000 }
    });
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(context.rebuild?.affectedDataCount).toBe(2000);
    expect(mocks.detail).toHaveBeenCalledOnce();
    mocks.status.mockResolvedValue({ hasTrainingTask: true });
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(context.rebuild).toBeUndefined();
    expect(context.hasTrainingTask).toBe(true);
    expect(mocks.detail).toHaveBeenCalledTimes(2);
    mocks.status.mockResolvedValue({ hasTrainingTask: false });
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(context.hasTrainingTask).toBe(false);
  });

  it('进入页面时已在准备，首轮状态早于详情返回，准备结束后也刷新模型', async () => {
    const rebuild = { affectedDataCount: 42, updatedAt: new Date() };
    mocks.status.mockResolvedValue({ hasTrainingTask: true, rebuild });
    const props = { key: 'reload', datasetId: 'ds', children: React.createElement(Probe) };
    await act(async () => root.render(React.createElement(DatasetPageContextProvider, props)));
    await act(async () => {
      await context.loadDatasetDetail('ds');
    });
    expect(context.rebuild).toEqual(rebuild);
    mocks.detail.mockClear();
    mocks.detail.mockResolvedValue({ ...dataset, vectorModelId: 'new' });
    mocks.status.mockResolvedValue({ hasTrainingTask: false });
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(context.rebuild).toBeUndefined();
    expect(context.datasetDetail.vectorModelId).toBe('new');
    expect(mocks.detail).toHaveBeenCalledOnce();
  });

  it('refreshes immediately on success and releases the controls on rejection before registration', async () => {
    const denied = new Error('denied');
    await act(async () => {
      await expect(
        context.runPermissionSwitch('enable', async () => {
          throw denied;
        })
      ).rejects.toBe(denied);
    });
    expect(context.permissionSwitch).toBeUndefined();
    expect(context.datasetDetail.collectionPermissionEnabled).toBeFalsy();
    mocks.detail.mockResolvedValue(enabled);
    await act(async () => context.runPermissionSwitch('enable', async () => undefined));
    expect(context.permissionSwitch).toBeUndefined();
    expect(context.datasetDetail.collectionPermissionEnabled).toBe(true);
  });

  it('finds completion after reloading mid-task within a second and restores normal polling', async () => {
    mocks.detail.mockResolvedValue(opening);
    mocks.status.mockResolvedValue(opening);
    await act(async () => {
      await context.loadDatasetDetail('ds');
    });
    expect(context.permissionSwitch?.enable).toBe(true);
    mocks.status.mockResolvedValue(enabled);
    mocks.detail.mockResolvedValue(enabled);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(context.permissionSwitch).toBeUndefined();
    expect(context.datasetDetail.collectionPermissionEnabled).toBe(true);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'success',
      title: 'common:permission.collection_enabled'
    });
    mocks.status.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(9999));
    expect(mocks.status).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(mocks.status).toHaveBeenCalledOnce();
  });

  it('keeps a registered close locked after an interruption, then reconciles without resubmitting', async () => {
    const closing = { ...dataset, collectionPermissionTask: { enable: false } };
    mocks.detail.mockResolvedValue(closing);
    mocks.status.mockResolvedValue(closing);
    const action = vi.fn().mockRejectedValue(new Error('timeout'));
    await act(async () => {
      await expect(context.runPermissionSwitch('disable', action)).rejects.toBeInstanceOf(
        ToastHandledError
      );
    });
    expect(context.permissionSwitch).toEqual({ enable: false, phase: 'background' });
    await act(async () => vi.advanceTimersByTimeAsync(12000));
    mocks.status.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.status).not.toHaveBeenCalled();
    mocks.detail.mockResolvedValue(dataset);
    mocks.status.mockResolvedValue(dataset);
    await act(async () => context.refetchDatasetTraining());
    expect(context.permissionSwitch).toBeUndefined();
    expect(action).toHaveBeenCalledOnce();
  });

  it('does not unlock when the follow-up read fails, even if the last known flag has not changed', async () => {
    mocks.detail.mockRejectedValueOnce(new Error('offline'));
    mocks.status.mockRejectedValueOnce(new Error('offline'));
    const action = vi.fn().mockRejectedValue(new Error('timeout'));
    await act(async () => {
      await expect(context.runPermissionSwitch('enable', action)).rejects.toBeInstanceOf(
        ToastHandledError
      );
    });
    expect(context.permissionSwitch).toEqual({ enable: true, phase: 'checking' });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(context.permissionSwitch).toBeUndefined();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'common:permission.collection_unchanged'
    });
    expect(action).toHaveBeenCalledOnce();
  });
});

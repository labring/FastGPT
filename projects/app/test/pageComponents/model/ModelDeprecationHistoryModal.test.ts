vi.mock('next/router', () => ({ useRouter: () => ({ query: {} }) }));
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider, Table, Tbody } from '@chakra-ui/react';
import { theme } from '@fastgpt/web/styles/theme';

const mocks = vi.hoisted(() => ({
  recover: vi.fn(),
  retry: vi.fn(),
  listFailures: vi.fn(),
  buttons: [] as (() => void)[]
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, options?: { count: number }) => (options ? `${key}:${options.count}` : key)
  })
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ openConfirm: vi.fn(), ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (request: unknown) => ({ runAsync: request })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => createPortal(children, document.body)
}));
vi.mock('@fastgpt/web/components/common/Textarea/JsonEditor', () => ({
  default: () => null
}));
vi.mock('@/web/admin/system/inform/api', () => ({
  postListModelDeprecationFailures: mocks.listFailures,
  postListModelDeprecationInforms: vi.fn(),
  postRecoverModelDeprecationInformRun: mocks.recover,
  postRetryModelDeprecationInformRun: mocks.retry,
  postTerminateModelDeprecationInform: vi.fn()
}));
vi.mock('@chakra-ui/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chakra-ui/react')>();
  return {
    ...actual,
    Button: ({ onClick, children }: { onClick?: () => void; children: React.ReactNode }) => {
      if (children === 'config_model:model_deprecation.retry' && onClick)
        mocks.buttons.push(onClick);
      return React.createElement('button', null, children);
    }
  };
});
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModelDeprecationInformChannelEnum,
  ModelDeprecationInformRunKindEnum,
  ModelDeprecationInformRunStatusEnum
} from '@fastgpt/global/support/user/inform/constants';
import { describe, expect, it, vi } from 'vitest';
import {
  getLatestModelDeprecationRuns,
  HistoryRow
} from '@/pageComponents/model/ModelDeprecationHistoryModal';

const run = (
  runIndex: number,
  kind: ModelDeprecationInformRunKindEnum,
  scheduledAt: string,
  sourceRunIndex?: number
) => ({
  runIndex,
  kind,
  scheduledAt,
  status: ModelDeprecationInformRunStatusEnum.completed,
  failureCount: 0,
  ...(sourceRunIndex !== undefined && { sourceRunIndex })
});

type HistoryItem = React.ComponentProps<typeof HistoryRow>['item'];
const renderHistoryRow = (
  runs: HistoryItem['runs'],
  modelSchedules?: HistoryItem['modelSchedules']
) =>
  React.createElement(
    ChakraProvider,
    { theme },
    React.createElement(
      Table,
      null,
      React.createElement(
        Tbody,
        null,
        React.createElement(HistoryRow, {
          item: {
            id: 'plan',
            models: modelSchedules?.map(({ modelId }) => modelId) ?? [],
            modelSchedules,
            plannedDeprecationAt: '2026-12-31T23:59:00-07:00',
            createdAt: '2026-01-01T00:00:00.000Z',
            runs
          },
          modelNames: new Map(),
          onRefresh: vi.fn()
        })
      )
    )
  );

describe('getLatestModelDeprecationRuns', () => {
  it('keeps only the tail of each retry chain and all independent runs', () => {
    const runs = [
      run(0, ModelDeprecationInformRunKindEnum.delivery, '2026-01-01T00:00:00.000Z'),
      run(1, ModelDeprecationInformRunKindEnum.retry, '2026-01-04T00:00:00.000Z', 0),
      run(2, ModelDeprecationInformRunKindEnum.retry, '2026-01-05T00:00:00.000Z', 1),
      run(3, ModelDeprecationInformRunKindEnum.delivery, '2026-01-03T00:00:00.000Z')
    ];

    expect(getLatestModelDeprecationRuns(runs)).toEqual([runs[2], runs[3]]);
  });

  it('orders retry tails by the scheduled date of their chain roots', () => {
    const runs = [
      run(0, ModelDeprecationInformRunKindEnum.delivery, '2026-01-01T00:00:00.000Z'),
      run(1, ModelDeprecationInformRunKindEnum.delivery, '2026-01-03T00:00:00.000Z'),
      run(2, ModelDeprecationInformRunKindEnum.delivery, '2026-01-05T00:00:00.000Z'),
      run(3, ModelDeprecationInformRunKindEnum.retry, '2026-01-07T00:00:00.000Z', 0)
    ];

    expect(getLatestModelDeprecationRuns(runs)).toEqual([runs[3], runs[1], runs[2]]);
  });
});

describe('history recovery', () => {
  it('renders each model snapshot in date order and keeps the single deadline for legacy plans', () => {
    const dom = new JSDOM(
      renderToStaticMarkup(
        renderHistoryRow(
          [run(0, ModelDeprecationInformRunKindEnum.delivery, '2027-03-08T10:05:00Z')],
          [
            {
              modelId: 'b',
              name: 'Model B',
              plannedDeprecationAt: '2027-04-07T00:00:00+08:00',
              daysRemaining: 30
            },
            {
              modelId: 'a',
              name: 'Model A',
              plannedDeprecationAt: '2027-03-30T16:00:00.000Z',
              daysRemaining: 23
            }
          ]
        )
      )
    );
    const cells = dom.window.document.querySelectorAll('td');
    expect(cells).toHaveLength(4);
    expect(cells[2].textContent).toContain('2027-03-08 18:05');
    expect(cells[0].textContent).toMatch(/Model A.*Model B/s);
    expect(cells[1].textContent).toMatch(/2027-03-31.*2027-04-07/s);
    expect(cells[1].textContent).not.toContain('2026-12-31');
    dom.window.close();
    const legacy = new JSDOM(renderToStaticMarkup(renderHistoryRow([])));
    const deadline = legacy.window.document.querySelector('time');
    expect(deadline?.textContent).toBe('2026-12-31');
    expect(deadline?.getAttribute('datetime')).toBe('2026-12-31T23:59:00-07:00');
    legacy.window.close();
  });

  it.each([
    ModelDeprecationInformRunStatusEnum.failed,
    ModelDeprecationInformRunStatusEnum.interrupted
  ])('requeues the latest %s retry run with its original index', (status) => {
    mocks.buttons.length = 0;
    mocks.recover.mockClear();
    mocks.retry.mockClear();
    const runs = [
      run(0, ModelDeprecationInformRunKindEnum.delivery, '2026-01-01T00:00:00.000Z'),
      { ...run(1, ModelDeprecationInformRunKindEnum.retry, '2026-01-02T00:00:00.000Z', 0), status }
    ];
    renderToStaticMarkup(renderHistoryRow(runs));
    expect(mocks.buttons).toHaveLength(1);
    mocks.buttons[0]();
    expect(mocks.recover).toHaveBeenCalledWith({ campaignId: 'plan', runIndex: 1 });
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('renders unknown cross-version run status and channel safely and disables plan-level actions when any run has unknown enums', () => {
    mocks.buttons.length = 0;
    const unknownRunHtml = renderToStaticMarkup(
      renderHistoryRow([
        {
          runIndex: 0,
          kind: UNKNOWN_ENUM_VALUE,
          scheduledAt: '2026-01-01T00:00:00.000Z',
          channels: [ModelDeprecationInformChannelEnum.inApp, UNKNOWN_ENUM_VALUE],
          status: UNKNOWN_ENUM_VALUE,
          failureCount: 0
        }
      ])
    );
    expect(unknownRunHtml).toContain('common:UnKnow');
    expect(unknownRunHtml).not.toContain('config_model:model_deprecation.terminate');
    expect(mocks.buttons).toHaveLength(0);

    // 1. 已排期轮次含未知渠道：隐藏终止按钮
    const scheduledUnknownChannelHtml = renderToStaticMarkup(
      renderHistoryRow([
        {
          runIndex: 0,
          kind: ModelDeprecationInformRunKindEnum.delivery,
          scheduledAt: '2026-01-01T00:00:00.000Z',
          channels: [ModelDeprecationInformChannelEnum.inApp, UNKNOWN_ENUM_VALUE],
          status: ModelDeprecationInformRunStatusEnum.scheduled,
          failureCount: 0
        }
      ])
    );
    expect(scheduledUnknownChannelHtml).not.toContain('config_model:model_deprecation.terminate');
    expect(scheduledUnknownChannelHtml).toContain('config_model:model_deprecation.waiting');

    // 2. 已完成且有失败记录的轮次含未知渠道：隐藏重发按钮，但保留失败计数查看入口
    mocks.buttons.length = 0;
    const completedUnknownChannelHtml = renderToStaticMarkup(
      renderHistoryRow([
        {
          runIndex: 0,
          kind: ModelDeprecationInformRunKindEnum.delivery,
          scheduledAt: '2026-01-01T00:00:00.000Z',
          channels: [ModelDeprecationInformChannelEnum.email, UNKNOWN_ENUM_VALUE],
          status: ModelDeprecationInformRunStatusEnum.completed,
          failureCount: 2
        }
      ])
    );
    expect(completedUnknownChannelHtml).toContain('config_model:model_deprecation.failure_count:2');
    expect(mocks.buttons).toHaveLength(0);

    // 3. 计划中另一轮次含未知类型：当前失败轮次同样隐藏恢复按钮（Pro findById 会整份计划严格校验）
    mocks.buttons.length = 0;
    const siblingUnknownKindHtml = renderToStaticMarkup(
      renderHistoryRow([
        {
          runIndex: 0,
          kind: UNKNOWN_ENUM_VALUE,
          scheduledAt: '2026-01-01T00:00:00.000Z',
          channels: [ModelDeprecationInformChannelEnum.inApp],
          status: ModelDeprecationInformRunStatusEnum.completed,
          failureCount: 0
        },
        {
          runIndex: 1,
          kind: ModelDeprecationInformRunKindEnum.delivery,
          scheduledAt: '2026-01-02T00:00:00.000Z',
          channels: [ModelDeprecationInformChannelEnum.email],
          status: ModelDeprecationInformRunStatusEnum.failed,
          failureCount: 1
        }
      ])
    );
    expect(siblingUnknownKindHtml).toContain('config_model:model_deprecation.failure_count:1');
    expect(mocks.buttons).toHaveLength(0);
  });
});

it.each([0, 2])(
  'opens running details with %s failures and shows the count after completion',
  async (failureCount) => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.listFailures.mockReset().mockResolvedValue({ list: [], total: failureCount });
    const rootElement = document.createElement('div');
    document.body.append(rootElement);
    const root = createRoot(rootElement);
    const delivery = run(0, ModelDeprecationInformRunKindEnum.delivery, '2026-01-01T00:00:00.000Z');
    const runningLabel = 'config_model:model_deprecation.status_running';
    const failureLabel = 'config_model:model_deprecation.failure_count';

    try {
      await act(async () => {
        root.render(
          renderHistoryRow([
            {
              ...delivery,
              status: ModelDeprecationInformRunStatusEnum.running,
              failureCount
            }
          ])
        );
      });
      const running = Array.from(rootElement.querySelectorAll('button')).find(
        (button) => button.textContent === runningLabel
      );
      expect(running).toBeDefined();
      expect(rootElement.textContent).not.toContain(failureLabel);
      await act(async () => running?.click());
      expect(mocks.listFailures).toHaveBeenCalledWith(
        {
          campaignId: 'plan',
          runIndex: 0,
          offset: 0,
          pageSize: 20
        },
        expect.any(AbortController)
      );

      await act(async () => {
        root.render(renderHistoryRow([{ ...delivery, failureCount: 2 }]));
      });
      expect(rootElement.textContent).toContain(`${failureLabel}:2`);
      expect(rootElement.textContent).not.toContain(runningLabel);
    } finally {
      await act(async () => root.unmount());
      rootElement.remove();
      dom.window.close();
      vi.unstubAllGlobals();
    }
  }
);

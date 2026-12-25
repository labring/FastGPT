import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '@fastgpt/web/styles/theme';
import {
  GetChannelLogsQuerySchema,
  type ChannelLogListItem,
  type GetChannelLogsQuery
} from '@fastgpt/global/openapi/core/ai/model/channel/api';
import type DateRangePicker from '@fastgpt/web/components/common/DateRangePicker';

type DateRangePickerProps = React.ComponentProps<typeof DateRangePicker>;

type ChannelLogFilterParams = Omit<GetChannelLogsQuery, 'offset' | 'pageSize'>;

const mocks = vi.hoisted(() => ({
  logs: [] as ChannelLogListItem[],
  paginationParams: undefined as ChannelLogFilterParams | undefined,
  dateRangePickerProps: undefined as DateRangePickerProps | undefined,
  getChannelList: vi.fn(),
  getChannelLog: vi.fn(),
  getLogDetail: vi.fn()
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}));
vi.mock('@/web/core/ai/model/useModelConfig', () => ({
  useModelConfig: () => ({
    models: [],
    getModelProvider: () => ({ order: 0, avatar: '' })
  })
}));
vi.mock('@/web/core/ai/model/channel', () => ({
  getChannelList: mocks.getChannelList,
  getChannelLog: mocks.getChannelLog,
  getLogDetail: mocks.getLogDetail
}));
vi.mock('@fastgpt/web/components/common/Pagination', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: (_api: unknown, options?: { params?: ChannelLogFilterParams }) => {
    mocks.paginationParams = options?.params;
    return {
      data: mocks.logs,
      isLoading: false,
      total: mocks.logs.length,
      pageSize: 20,
      paginationProps: {
        pageNum: 1,
        pageSize: 20,
        total: mocks.logs.length,
        onChange: vi.fn()
      }
    };
  }
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: <T>(
    fn: () => Promise<T>,
    options?: { manual?: boolean; refreshDeps?: unknown[] }
  ) => {
    const [data, setData] = React.useState<T | undefined>(undefined);
    const fnRef = React.useRef(fn);
    fnRef.current = fn;
    React.useEffect(() => {
      if (options?.manual) return;
      let cancelled = false;
      void Promise.resolve(fnRef.current()).then((res) => {
        if (!cancelled) setData(res);
      });
      return () => {
        cancelled = true;
      };
    }, [options?.manual]);
    return { data, loading: false };
  }
}));
vi.mock('@fastgpt/web/components/common/DateRangePicker', () => ({
  default: (props: DateRangePickerProps) => {
    mocks.dateRangePickerProps = props;
    return null;
  }
}));
vi.mock('@fastgpt/web/components/common/TagFilter', () => ({ SingleSelectFilter: () => null }));
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: React.forwardRef(function MockIcon() {
    return null;
  })
}));
vi.mock('@/components/core/ai/ModelTabHeader', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableLayout: ({
    renderHeader,
    renderBody
  }: {
    renderHeader: (props: { headerTableWidth: number }) => React.ReactNode;
    renderBody: () => React.ReactNode;
  }) =>
    React.createElement(React.Fragment, null, renderHeader({ headerTableWidth: 970 }), renderBody())
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({
    isOpen,
    title,
    children
  }: {
    isOpen: boolean;
    title?: React.ReactNode;
    children?: React.ReactNode;
  }) =>
    isOpen
      ? React.createElement('div', { 'data-testid': 'log-detail-modal' }, title, children)
      : null
}));

import ChannelLog from '@/pageComponents/model/Log';

const sampleErrorLog = (id: number, requestId: string): ChannelLogListItem => ({
  id,
  channel: 12,
  model: 'gpt-4o',
  request_id: requestId,
  created_at: 1787670001500,
  request_at: 1787670000000,
  code: 500,
  usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
  endpoint: '/v1/chat/completions',
  content: 'upstream rate limit exceeded',
  retry_times: 1,
  ttfb_milliseconds: 200,
  ip: '127.0.0.1'
});

describe('ChannelLog date window and detail request bounds', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('Image', dom.window.Image);
    const raf = (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    };
    const cancelRaf = () => {};
    dom.window.requestAnimationFrame = raf;
    dom.window.cancelAnimationFrame = cancelRaf;
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterAll(() => {
    dom.window.close();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.logs = [];
    mocks.paginationParams = undefined;
    mocks.dateRangePickerProps = undefined;
    mocks.getChannelList.mockResolvedValue([]);
    mocks.getLogDetail.mockResolvedValue({
      request_body: '{"messages":[]}',
      response_body: '{"error":"rate_limit"}'
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  const renderPage = async (channelType: 'team' | 'system') => {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(ChannelLog, { Tab: null, channelType })
        )
      );
    });
  };

  it('passes historyLimitDays=6 for team logs and undefined for system logs with schema-valid default timestamps', async () => {
    await renderPage('team');
    expect(mocks.dateRangePickerProps?.historyLimitDays).toBe(6);
    expect(mocks.paginationParams).toBeDefined();
    expect(
      GetChannelLogsQuerySchema.parse({
        ...mocks.paginationParams,
        offset: 0,
        pageSize: 20
      }).startTimestamp
    ).toBeGreaterThan(0);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    await renderPage('system');
    expect(mocks.dateRangePickerProps?.historyLimitDays).toBeUndefined();
    expect(
      GetChannelLogsQuerySchema.parse({
        ...mocks.paginationParams,
        offset: 0,
        pageSize: 20
      }).startTimestamp
    ).toBeGreaterThan(0);
  });

  it('fetches getLogDetail for failed system logs and renders request/response bodies', async () => {
    mocks.logs = [sampleErrorLog(101, 'req-system-500')];
    await renderPage('system');

    const detailButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('config_model:detail')
    );
    expect(detailButton).toBeDefined();

    await act(async () => {
      detailButton?.click();
    });

    expect(mocks.getLogDetail).toHaveBeenCalledTimes(1);
    expect(mocks.getLogDetail).toHaveBeenCalledWith(101, 'system');

    const modal = container.querySelector('[data-testid="log-detail-modal"]');
    expect(modal?.textContent).toContain('upstream rate limit exceeded');
    expect(modal?.textContent).toContain('{"messages":[]}');
    expect(modal?.textContent).toContain('{"error":"rate_limit"}');
  });

  it('skips getLogDetail for failed team logs while still rendering error content summary', async () => {
    mocks.logs = [sampleErrorLog(202, 'req-team-500')];
    await renderPage('team');

    const detailButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('config_model:detail')
    );
    expect(detailButton).toBeDefined();

    await act(async () => {
      detailButton?.click();
    });

    expect(mocks.getLogDetail).not.toHaveBeenCalled();

    const modal = container.querySelector('[data-testid="log-detail-modal"]');
    expect(modal?.textContent).toContain('req-team-500');
    expect(modal?.textContent).toContain('500');
    expect(modal?.textContent).toContain('upstream rate limit exceeded');
    expect(modal?.textContent).not.toContain('Request Body');
    expect(modal?.textContent).not.toContain('Response Body');
  });

  it('skips getLogDetail for successful system logs (code 200)', async () => {
    mocks.logs = [{ ...sampleErrorLog(303, 'req-system-200'), code: 200, content: undefined }];
    await renderPage('system');

    const detailButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('config_model:detail')
    );
    await act(async () => {
      detailButton?.click();
    });

    expect(mocks.getLogDetail).not.toHaveBeenCalled();
    const modal = container.querySelector('[data-testid="log-detail-modal"]');
    expect(modal?.textContent).toContain('req-system-200');
  });
});

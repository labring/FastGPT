import { getLocalDateRange } from '@fastgpt/global/common/time/dateRange';
import { sortModelSelectorModels } from '@/components/Select/AIModelSelector.utils';
import React, { useCallback, useMemo, useState } from 'react';
import type { BoxProps } from '@chakra-ui/react';
import { Box, Flex, Grid, useTheme } from '@chakra-ui/react';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { addDays } from 'date-fns';
import dayjs from 'dayjs';
import DateRangePicker, {
  type DateRangeType
} from '@fastgpt/web/components/common/DateRangePicker';
import { SingleSelectFilter } from '@fastgpt/web/components/common/TagFilter';
import { getChannelList, getDashboardV2 } from '@/web/core/ai/model/channel';
import AreaChartComponent from '@fastgpt/web/components/common/charts/AreaChartComponent';
import FillRowTabs from '@fastgpt/web/components/common/Tabs/FillRowTabs';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useModelConfig } from '@/web/core/ai/model/useModelConfig';
import { calculateModelPrice } from '@fastgpt/global/core/ai/model/pricing';
import DataTableComponent from './DataTableComponent';
import { type ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelPricingType } from '@fastgpt/global/core/ai/model/schema';
import {
  accountContentLoadingWrapperStyles,
  accountContentScrollStyles,
  accountLoadingIndicatorStyles
} from '@/pageComponents/account/styles';
import ModelTabHeader from '@/components/core/ai/ModelTabHeader';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import { formatNumber } from '@fastgpt/global/common/math/tools';
import { calcAvgTps } from './utils';

type ModelDashboardData = {
  x: string;
  xLabel?: string;
  totalCalls: number;
  errorCalls: number;
  errorRate: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalCost: number;
  avgResponseTime: number;
  avgTtfb: number;
  avgTps: number;
  maxRpm: number;
  maxTpm: number;
  cacheHitCount: number;
  cacheHitRate: number;
};

const ChartsBoxStyles: BoxProps = {
  px: 5,
  pt: 4,
  pb: 8,
  h: '300px',
  border: 'base',
  borderRadius: 'md',
  overflow: 'hidden'
};

/** 默认展示昨天和今天，与日期选择器的自然日边界保持一致。 */
const getDefaultDateRange = (): DateRangeType =>
  getLocalDateRange(addDays(new Date(), -1), new Date());

const ModelDashboard = ({
  Tab,
  channelType
}: {
  Tab: React.ReactNode;
  channelType: ChannelType;
}) => {
  const { t, i18n } = useSafeTranslation();
  const theme = useTheme();
  const { feConfigs } = useSystemStore();
  const { models: availableModels, getModelProvider } = useModelConfig({
    channelType,
    language: i18n.language
  });

  const [viewMode, setViewMode] = useState<'chart' | 'table'>('chart');

  // view detail handler
  const handleViewDetail = (model: string) => {
    setFilterProps({
      ...filterProps,
      model
    });
    setViewMode('chart');
  };

  const [filterProps, setFilterProps] = useState<{
    channelId?: string;
    model?: string;
    dateRange: DateRangeType;
    timespan: 'minute' | 'hour' | 'day';
  }>({
    channelId: undefined,
    model: undefined,
    timespan: 'hour',
    dateRange: getDefaultDateRange()
  });

  // Fetch channel list with "All" option
  const { data: channelList = [] } = useRequest(
    async () => {
      const res = (await getChannelList({ channelType })).map((item) => ({
        label: item.name,
        value: `${item.id}`
      }));
      return [{ label: t('common:All'), value: '' }, ...res];
    },
    {
      manual: false,
      refreshDeps: [channelType]
    }
  );

  // Get model list filtered by selected channel
  const llmModelSet = useMemo(
    () =>
      new Set(
        availableModels.filter((item) => item.type === ModelTypeEnum.llm).map((item) => item.model)
      ),
    [availableModels]
  );
  const isLLMModel = useCallback(
    (model: string) => {
      return llmModelSet.has(model);
    },
    [llmModelSet]
  );

  const modelList = useMemo(() => {
    const res = sortModelSelectorModels(availableModels).map((item) => {
      const provider = getModelProvider(item.provider, i18n.language);
      return {
        avatar: provider.avatar,
        label: item.model,
        value: item.model
      };
    });
    return [{ label: t('common:All'), value: '' }, ...res];
  }, [availableModels, getModelProvider, i18n.language, t]);
  // Model metadata & price map
  const modelPriceMap = useMemo(() => {
    const map = new Map<
      string,
      {
        name?: string;
        avatar?: string;
        pricing?: ModelPricingType;
        scope?: ModelScopeEnum;
        type?: ModelTypeEnum;
      }
    >();
    availableModels.forEach((model) => {
      const provider = getModelProvider(model.provider, i18n.language);
      map.set(model.model, {
        name: model.name,
        avatar: model.avatar || provider.avatar,
        pricing: model.pricing,
        scope: model.scope,
        type: model.type
      });
    });
    return map;
  }, [availableModels, getModelProvider, i18n.language]);

  const computeTimespan = (hoursDiff: number) => {
    const options: { label: string; value: 'minute' | 'hour' | 'day' }[] = [];
    if (hoursDiff <= 1 * 24) {
      options.push({ label: t('config_model:timespan_minute'), value: 'minute' });
    }
    if (hoursDiff < 7 * 24) {
      options.push({ label: t('config_model:timespan_hour'), value: 'hour' });
    }
    if (hoursDiff >= 1 * 24) {
      options.push({ label: t('config_model:timespan_day'), value: 'day' });
    }

    const defaultTimespan: 'minute' | 'hour' | 'day' = (() => {
      if (hoursDiff < 1) {
        return 'minute';
      } else if (hoursDiff < 2 * 24) {
        return 'hour';
      } else {
        return 'day';
      }
    })();

    return { options, defaultTimespan };
  };
  const [timespanOptions, setTimespanOptions] = useState(computeTimespan(48).options);

  // Handle date range change with automatic timespan adjustment
  const handleDateRangeChange = (dateRange: DateRangeType) => {
    const newFilterProps = { ...filterProps, dateRange };

    // Computed timespan
    if (dateRange.from && dateRange.to) {
      const hoursDiff = dayjs(dateRange.to).diff(dayjs(dateRange.from), 'hour');
      const { options: newTimespanOptions, defaultTimespan: newDefaultTimespan } =
        computeTimespan(hoursDiff);

      setTimespanOptions(newTimespanOptions);
      newFilterProps.timespan = newDefaultTimespan;
    }

    setFilterProps(newFilterProps);
  };

  // Fetch dashboard data with date range and channel filters
  const { data: dashboardData = [], loading: isLoading } = useRequest(
    async () => {
      const params = {
        channelType,
        channelId: filterProps.channelId ? parseInt(filterProps.channelId) : undefined,
        model: filterProps.model,
        startTimestamp: filterProps.dateRange.from
          ? Math.floor(filterProps.dateRange.from.getTime())
          : undefined,
        endTimestamp: filterProps.dateRange.to
          ? Math.floor(filterProps.dateRange.to.getTime())
          : undefined,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        timespan: filterProps.timespan
      };

      const data = await getDashboardV2(params);

      // Auto-fill missing periods based on timespan
      const startDate = dayjs(filterProps.dateRange.from);
      const currentTime = dayjs();
      const endDate = dayjs(filterProps.dateRange.to).isBefore(currentTime)
        ? dayjs(filterProps.dateRange.to)
        : currentTime;
      const timespan = filterProps.timespan;

      const { periodCount } = (() => {
        if (timespan === 'minute') {
          return {
            periodCount: endDate.diff(startDate, 'minute') + 1
          };
        } else if (timespan === 'hour') {
          return {
            periodCount: endDate.diff(startDate, 'hour') + 1
          };
        } else {
          return {
            periodCount: endDate.diff(startDate, 'day') + 1
          };
        }
      })();

      // Create complete period list
      const completePeriodList = Array.from({ length: periodCount }, (_, i) =>
        startDate.add(i, timespan)
      );

      // Create a map of existing data by timestamp
      const existingDataMap = new Map(
        data.map((item) => [dayjs(item.timestamp * 1000).format('YYYY-MM-DD HH:mm'), item])
      );

      // Fill missing periods with empty data
      return completePeriodList.map((period) => {
        const periodKey = period.format('YYYY-MM-DD HH:mm');
        const existingItem = existingDataMap.get(periodKey);

        if (existingItem) {
          return existingItem;
        } else {
          // Create empty data structure for missing periods
          return {
            timestamp: Math.floor(period.valueOf() / 1000),
            summary: []
          };
        }
      });
    },
    {
      manual: false,
      refreshDeps: [
        filterProps.channelId,
        filterProps.dateRange,
        filterProps.model,
        filterProps.timespan,
        channelType
      ]
    }
  );

  // Process chart data - aggregate model calls, token usage and cost data based on timespan
  const chartData: ModelDashboardData[] = useMemo(() => {
    if (dashboardData.length === 0) {
      return [];
    }

    return dashboardData.map((item) => {
      // Format date based on timespan
      const dateFormat = (() => {
        if (filterProps.timespan === 'minute') {
          return 'HH:mm';
        } else if (filterProps.timespan === 'hour') {
          return 'HH:00';
        } else {
          return 'MM-DD';
        }
      })();

      const date = dayjs(item.timestamp * 1000).format(dateFormat);
      const xLabel = dayjs(item.timestamp * 1000).format('YYYY-MM-DD HH:mm');
      const summary = item.summary || [];
      const totalCalls = summary.reduce((acc, model) => acc + (model.request_count || 0), 0);
      const errorCalls = summary.reduce((acc, model) => acc + (model.exception_count || 0), 0);
      const errorRate = totalCalls === 0 ? 0 : Number((errorCalls / totalCalls).toFixed(2));

      const inputTokens = summary.reduce((acc, model) => acc + (model.input_tokens || 0), 0);
      const outputTokens = summary.reduce((acc, model) => acc + (model?.output_tokens || 0), 0);
      const totalTokens = summary.reduce((acc, model) => acc + (model.total_tokens || 0), 0);
      const cacheReadTokens = summary.reduce((acc, model) => acc + (model.cached_tokens ?? 0), 0);
      const cacheCreationTokens = summary.reduce(
        (acc, model) => acc + (model.cache_creation_tokens ?? 0),
        0
      );

      const successCalls = totalCalls - errorCalls;
      const avgResponseTime = successCalls
        ? summary.reduce((acc, model) => acc + (model.total_time_milliseconds || 0), 0) /
          successCalls /
          1000
        : 0;
      const avgTtfb = successCalls
        ? summary.reduce((acc, model) => acc + (model.total_ttfb_milliseconds || 0), 0) /
          successCalls /
          1000
        : 0;

      const maxRpm = filterProps.model
        ? summary.reduce((acc, model) => Math.max(acc, model.max_rpm || 0), 0)
        : 0;
      const maxTpm = filterProps.model
        ? summary.reduce((acc, model) => Math.max(acc, model.max_tpm || 0), 0)
        : 0;

      const totalCost = summary.reduce((acc, model) => {
        const modelPricing = modelPriceMap.get(model.model);

        if (modelPricing) {
          const inputTokens = model.input_tokens || 0;
          const outputTokens = model.output_tokens || 0;
          const { totalPoints } = calculateModelPrice({
            config: modelPricing,
            inputTokens,
            outputTokens,
            cacheReadTokens: model.cached_tokens,
            cacheCreationTokens: model.cache_creation_tokens
          });

          return acc + totalPoints;
        }

        return acc;
      }, 0);

      // 仅对 LLM 模型聚合吐字速度（TPS）与缓存命中分母，避免非 LLM 模型耗时拉偏指标。
      let llmRequestCount = 0;
      let llmOutputTokens = 0;
      let llmTotalTimeMs = 0;
      summary.forEach((item) => {
        if (isLLMModel(item.model)) {
          llmRequestCount += item.request_count ?? 0;
          llmOutputTokens += item.output_tokens ?? 0;
          llmTotalTimeMs += item.total_time_milliseconds ?? 0;
        }
      });

      const avgTps = calcAvgTps(llmOutputTokens, llmTotalTimeMs);
      const cacheHitCount = summary.reduce((acc, item) => acc + (item.cache_hit_count || 0), 0);

      return {
        x: date,
        xLabel: xLabel,
        totalCalls,
        errorCalls,
        errorRate,
        inputTokens,
        outputTokens,
        totalTokens,
        cacheReadTokens,
        cacheCreationTokens,
        // 保留费用精度供累计图使用，只在显示时舍入。
        totalCost,
        avgResponseTime: Math.round(avgResponseTime * 100) / 100,
        avgTtfb: Math.round(avgTtfb * 100) / 100,
        avgTps,
        maxRpm,
        maxTpm,
        cacheHitCount,
        cacheHitRate: llmRequestCount === 0 ? 0 : +`${(cacheHitCount / llmRequestCount).toFixed(4)}`
      };
    });
  }, [dashboardData, filterProps.model, filterProps.timespan, isLLMModel, modelPriceMap]);

  const [tokensUsageType, setTokensUsageType] = useState<
    'inputTokens' | 'outputTokens' | 'totalTokens'
  >('totalTokens');

  return (
    <Flex flex={['1 0 auto', '1 0 0']} h={['auto', 0]} minH={0} flexDirection={'column'} gap={4}>
      <ModelTabHeader Tab={Tab} />

      <Flex
        px={6}
        flexDirection={['column', 'row']}
        flexWrap={['nowrap', 'wrap']}
        alignItems={['stretch', 'flex-start']}
        justifyContent={'space-between'}
        gap={2}
      >
        <Flex
          flexDirection={['column', 'row']}
          flexWrap={['nowrap', 'wrap']}
          alignItems={['stretch', 'flex-start']}
          gap={2}
        >
          <DateRangePicker
            formLabel={t('common:user.Time')}
            w={['100%', 'fit-content']}
            flexShrink={0}
            defaultDate={filterProps.dateRange}
            dateRange={filterProps.dateRange}
            onSuccess={handleDateRangeChange}
          />
          <SingleSelectFilter
            title={t('config_model:channel_name')}
            value={filterProps.channelId ?? ''}
            options={channelList}
            onChange={(val) => setFilterProps({ ...filterProps, channelId: val || undefined })}
            showSearch
          />
          <SingleSelectFilter
            title={t('config_model:model_name')}
            value={filterProps.model ?? ''}
            options={modelList}
            onChange={(val) => setFilterProps({ ...filterProps, model: val || undefined })}
            showSearch
          />
          {viewMode === 'chart' && (
            <SingleSelectFilter
              title={t('config_model:timespan_label')}
              value={filterProps.timespan}
              options={timespanOptions}
              onChange={(val) => {
                setFilterProps({ ...filterProps, timespan: val });
              }}
            />
          )}
        </Flex>

        <FillRowTabs<'chart' | 'table'>
          w={['100%', 'auto']}
          flexShrink={0}
          size={'sm'}
          list={[
            {
              label: t('config_model:view_chart'),
              value: 'chart'
            },
            {
              label: t('config_model:view_table'),
              value: 'table'
            }
          ]}
          value={viewMode}
          onChange={(val) => setViewMode(val)}
        />
      </Flex>

      <MyBox
        {...accountContentLoadingWrapperStyles}
        isLoading={isLoading}
        loadingIndicatorProps={accountLoadingIndicatorStyles}
      >
        <Box {...accountContentScrollStyles} px={6}>
          {viewMode === 'chart' ? (
            dashboardData.length > 0 && (
              <>
                <Box {...ChartsBoxStyles}>
                  <AreaChartComponent
                    data={chartData}
                    title={t('config_model:model_request_times')}
                    enableCumulative={true}
                    lines={[
                      {
                        dataKey: 'totalCalls',
                        name: t('config_model:model_request_times'),
                        color: theme.colors.primary['600']
                      }
                    ]}
                    tooltipItems={[
                      {
                        label: t('config_model:model_request_times'),
                        dataKey: 'totalCalls',
                        color: theme.colors.primary['600']
                      }
                    ]}
                  />
                </Box>

                <Grid mt={5} gridTemplateColumns={['1fr', '1fr 1fr']} gap={5}>
                  <Box {...ChartsBoxStyles}>
                    <AreaChartComponent
                      data={chartData}
                      title={t('config_model:model_error_request_times')}
                      enableCumulative={false}
                      lines={[
                        {
                          dataKey: 'errorCalls',
                          name: t('config_model:model_error_request_times'),
                          color: '#f98e1a'
                        }
                      ]}
                      tooltipItems={[
                        {
                          label: t('config_model:model_error_request_times'),
                          dataKey: 'errorCalls',
                          color: '#f98e1a'
                        }
                      ]}
                    />
                  </Box>
                  <Box {...ChartsBoxStyles}>
                    <AreaChartComponent
                      data={chartData}
                      title={t('config_model:model_error_rate')}
                      enableCumulative={false}
                      lines={[
                        {
                          dataKey: 'errorRate',
                          name: t('config_model:model_error_rate'),
                          color: '#e84738'
                        }
                      ]}
                      tooltipItems={[
                        {
                          label: t('config_model:model_error_rate'),
                          dataKey: 'errorRate',
                          color: '#e84738'
                        }
                      ]}
                    />
                  </Box>
                </Grid>

                <Box mt={5} {...ChartsBoxStyles}>
                  <AreaChartComponent
                    data={chartData}
                    title={t('config_model:dashboard_token_usage')}
                    enableCumulative={true}
                    lines={[
                      {
                        dataKey: tokensUsageType,
                        name: t('config_model:dashboard_token_usage'),
                        color: theme.colors.primary['600']
                      }
                    ]}
                    tooltipItems={[
                      {
                        label: t('config_model:dashboard_token_usage'),
                        dataKey: tokensUsageType,
                        color: theme.colors.primary['600']
                      },
                      {
                        label: t('account_usage:cache_read_token_length'),
                        dataKey: 'cacheReadTokens',
                        color: theme.colors.myGray['500'],
                        accumulate: true
                      },
                      {
                        label: t('account_usage:cache_creation_token_length'),
                        dataKey: 'cacheCreationTokens',
                        color: theme.colors.myGray['500'],
                        accumulate: true
                      }
                    ]}
                    HeaderLeftChildren={
                      <FillRowTabs<'inputTokens' | 'outputTokens' | 'totalTokens'>
                        list={[
                          {
                            label: t('config_model:all'),
                            value: 'totalTokens'
                          },
                          {
                            label: t('config_model:input'),
                            value: 'inputTokens'
                          },
                          {
                            label: t('config_model:output'),
                            value: 'outputTokens'
                          }
                        ]}
                        py={0.5}
                        px={2}
                        value={tokensUsageType}
                        onChange={(val) => setTokensUsageType(val)}
                      />
                    }
                  />
                </Box>

                {feConfigs?.isPlus && (
                  <Box mt={5} {...ChartsBoxStyles}>
                    <AreaChartComponent
                      data={chartData}
                      title={t('config_model:aipoint_usage')}
                      enableCumulative={true}
                      lines={[
                        {
                          dataKey: 'totalCost',
                          name: t('config_model:aipoint_usage'),
                          color: '#8774EE'
                        }
                      ]}
                      tooltipItems={[
                        {
                          label: t('config_model:aipoint_usage'),
                          dataKey: 'totalCost',
                          color: '#8774EE',
                          formatter: (value: number) => formatNumber(value, 100).toLocaleString()
                        }
                      ]}
                    />
                  </Box>
                )}

                <Grid mt={5} gridTemplateColumns={['1fr', '1fr 1fr']} gap={5}>
                  <Box {...ChartsBoxStyles}>
                    <AreaChartComponent
                      data={chartData}
                      title={t('config_model:avg_response_time')}
                      enableCumulative={false}
                      lines={[
                        {
                          dataKey: 'avgResponseTime',
                          name: t('config_model:avg_response_time'),
                          color: '#36B37E'
                        }
                      ]}
                      tooltipItems={[
                        {
                          label: t('config_model:avg_response_time'),
                          dataKey: 'avgResponseTime',
                          color: '#36B37E',
                          formatter: (value: number) => `${value.toFixed(2)}s`
                        }
                      ]}
                    />
                  </Box>
                  <Box {...ChartsBoxStyles}>
                    <AreaChartComponent
                      data={chartData}
                      title={t('config_model:avg_ttfb')}
                      enableCumulative={false}
                      lines={[
                        {
                          dataKey: 'avgTtfb',
                          name: t('config_model:avg_ttfb'),
                          color: '#FF5630'
                        }
                      ]}
                      tooltipItems={[
                        {
                          label: t('config_model:avg_ttfb'),
                          dataKey: 'avgTtfb',
                          color: '#FF5630',
                          formatter: (value: number) => `${value.toFixed(2)}s`
                        }
                      ]}
                    />
                  </Box>
                </Grid>

                {/* LLM throughput & cache analysis */}
                {(!filterProps?.model || isLLMModel(filterProps.model)) && (
                  <Grid mt={5} gridTemplateColumns={['1fr', '1fr 1fr']} gap={5}>
                    <Box {...ChartsBoxStyles}>
                      <AreaChartComponent
                        data={chartData}
                        title={t('config_model:avg_tps')}
                        enableCumulative={false}
                        lines={[
                          {
                            dataKey: 'avgTps',
                            name: t('config_model:avg_tps'),
                            color: '#00B8D9'
                          }
                        ]}
                        tooltipItems={[
                          {
                            label: t('config_model:avg_tps'),
                            dataKey: 'avgTps',
                            color: '#00B8D9',
                            formatter: (value: number) => `${value.toFixed(2)} tokens/s`
                          }
                        ]}
                      />
                    </Box>
                    <Box {...ChartsBoxStyles}>
                      <AreaChartComponent
                        data={chartData}
                        title={t('config_model:cache_hit_rate')}
                        enableCumulative={false}
                        lines={[
                          {
                            dataKey: 'cacheHitRate',
                            name: t('config_model:cache_hit_rate'),
                            color: '#8774EE'
                          }
                        ]}
                        tooltipItems={[
                          {
                            label: t('config_model:cache_hit_rate'),
                            dataKey: 'cacheHitRate',
                            color: '#8774EE'
                          },
                          {
                            label: t('config_model:cache_hit_count'),
                            dataKey: 'cacheHitCount',
                            color: theme.colors.green['600']
                          }
                        ]}
                      />
                    </Box>
                  </Grid>
                )}

                {filterProps?.model && (
                  <Grid mt={5} gridTemplateColumns={['1fr', '1fr 1fr']} gap={5}>
                    <Box {...ChartsBoxStyles}>
                      <AreaChartComponent
                        data={chartData}
                        title={t('config_model:max_rpm')}
                        titleTip={t('config_model:max_rpm_tip')}
                        enableCumulative={false}
                        lines={[
                          {
                            dataKey: 'maxRpm',
                            name: t('config_model:max_rpm'),
                            color: '#6554C0'
                          }
                        ]}
                        tooltipItems={[
                          {
                            label: t('config_model:max_rpm'),
                            dataKey: 'maxRpm',
                            color: '#6554C0'
                          }
                        ]}
                      />
                    </Box>
                    <Box {...ChartsBoxStyles}>
                      <AreaChartComponent
                        data={chartData}
                        title={t('config_model:max_tpm')}
                        titleTip={t('config_model:max_tpm_tip')}
                        enableCumulative={false}
                        lines={[
                          {
                            dataKey: 'maxTpm',
                            name: t('config_model:max_tpm'),
                            color: '#FF8B00'
                          }
                        ]}
                        tooltipItems={[
                          {
                            label: t('config_model:max_tpm'),
                            dataKey: 'maxTpm',
                            color: '#FF8B00'
                          }
                        ]}
                      />
                    </Box>
                  </Grid>
                )}
              </>
            )
          ) : (
            <DataTableComponent
              data={dashboardData}
              filterProps={filterProps}
              channelList={channelList}
              modelPriceMap={modelPriceMap}
              onViewDetail={handleViewDetail}
              isLLMModel={isLLMModel}
            />
          )}
        </Box>
      </MyBox>
    </Flex>
  );
};

export default React.memo(ModelDashboard);

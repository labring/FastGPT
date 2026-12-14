'use client';
import React, { useMemo } from 'react';
import { Box, useTheme } from '@chakra-ui/react';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getUserFormData } from '@/web/admin/dashboard/api';
import AreaChartComponent from '@fastgpt/web/components/common/charts/AreaChartComponent';
import MyBox from '@fastgpt/web/components/common/MyBox';
import {
  formatList2ChartsData,
  getStartTime,
  useDashboardFilters
} from '@/pageComponents/admin/dashboard/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

const ChartsBoxStyles = {
  px: 5,
  pt: 4,
  pb: 10,
  h: '400px',
  border: 'base',
  borderRadius: 'md',
  overflow: 'hidden'
};

export default function TrafficPage(): JSX.Element {
  const theme = useTheme();
  const { t } = useSafeTranslation();

  const { dateRange, granularity } = useDashboardFilters();

  const startTime = useMemo(() => getStartTime(dateRange), [dateRange]);

  const { data: trafficData, loading } = useRequest(
    async () => {
      return await getUserFormData({ startTime, granularity }).then((res) => {
        return {
          startUserCount: res.startUserCount,
          registeredUserCount: formatList2ChartsData(res.registeredUserCount, {
            defaultValues: {
              count: 0
            },
            startTime,
            granularity
          })
        };
      });
    },
    {
      manual: false,
      refreshDeps: [dateRange, startTime, granularity]
    }
  );

  return (
    <MyBox minH={'400px'} isLoading={loading}>
      {trafficData && (
        <>
          <Box {...ChartsBoxStyles}>
            <AreaChartComponent
              data={trafficData.registeredUserCount}
              startDateValue={trafficData.startUserCount}
              title={t('admin:total_users')}
              enableIncremental={false}
              defaultDisplayMode="cumulative"
              lines={[
                {
                  dataKey: 'count',
                  name: t('admin:total_users'),
                  color: theme.colors.blue['500']
                }
              ]}
              tooltipItems={[
                { label: t('admin:total_users'), dataKey: 'count', color: theme.colors.blue['500'] }
              ]}
            />
          </Box>
          <Box {...ChartsBoxStyles} mt={4}>
            <AreaChartComponent
              data={trafficData.registeredUserCount}
              title={t('admin:registered_users')}
              lines={[
                {
                  dataKey: 'count',
                  name: t('admin:registered_users'),
                  color: theme.colors.blue['500']
                }
              ]}
              tooltipItems={[
                {
                  label: t('admin:registered_users'),
                  dataKey: 'count',
                  color: theme.colors.adora['500']
                }
              ]}
            />
          </Box>
        </>
      )}
    </MyBox>
  );
}

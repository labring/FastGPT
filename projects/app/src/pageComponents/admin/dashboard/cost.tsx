'use client';
import React, { useMemo } from 'react';
import { Box, useTheme } from '@chakra-ui/react';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getCostFormData } from '@/web/admin/dashboard/api';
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

export default function CostPage(): JSX.Element {
  const theme = useTheme();
  const { t } = useSafeTranslation();

  const { dateRange, granularity } = useDashboardFilters();

  const startTime = useMemo(() => getStartTime(dateRange), [dateRange]);

  const { data: costData, loading } = useRequest(
    async () => {
      return await getCostFormData({ startTime, granularity }).then((res) => ({
        pointUsages: formatList2ChartsData(res.pointUsages, {
          defaultValues: {
            totalCount: 0
          },
          startTime,
          granularity
        })
      }));
    },
    {
      manual: false,
      refreshDeps: [dateRange, startTime, granularity]
    }
  );

  return (
    <MyBox minH={'400px'} isLoading={loading}>
      {costData && (
        <>
          <Box {...ChartsBoxStyles}>
            <AreaChartComponent
              data={costData.pointUsages}
              title={t('admin:points_consumption')}
              lines={[
                {
                  dataKey: 'totalCount',
                  name: t('admin:points_consumption'),
                  color: theme.colors.blue['500']
                }
              ]}
              tooltipItems={[
                {
                  label: t('admin:points_consumption'),
                  dataKey: 'totalCount',
                  color: theme.colors.blue['500']
                }
              ]}
            />
          </Box>
        </>
      )}
    </MyBox>
  );
}

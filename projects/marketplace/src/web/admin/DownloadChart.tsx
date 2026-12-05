import React, { useMemo, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Box, Flex, Text } from '@chakra-ui/react';
import type { AdminDownloadDailyPoint } from '@/global/admin/type';
import { formatNumber } from './utils';

type DownloadChartProps = {
  data: AdminDownloadDailyPoint[];
  height?: number;
  title?: string;
  subtitle?: string;
  accentColor?: string;
};

/**
 * 轻量 SVG 柱状趋势图，用于展示近 30 天全局或单插件按日下载量。
 */
const DownloadChart = ({
  data,
  height = 148,
  title,
  subtitle,
  accentColor = '#3370FF'
}: DownloadChartProps) => {
  const { t, i18n } = useTranslation();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const { maxCount, totalInRange, peakPoint } = useMemo(() => {
    let max = 0;
    let total = 0;
    let peak: AdminDownloadDailyPoint | null = null;

    for (const point of data) {
      total += point.count;
      if (point.count >= max) {
        max = point.count;
        peak = point;
      }
    }

    return {
      maxCount: Math.max(max, 1),
      totalInRange: total,
      peakPoint: peak
    };
  }, [data]);

  const activePoint = activeIndex !== null ? data[activeIndex] : null;
  const firstDate = data[0]?.date ?? '';
  const midDate = data[Math.floor(data.length / 2)]?.date ?? '';
  const lastDate = data[data.length - 1]?.date ?? '';

  const viewWidth = 600;
  const viewHeight = height;
  const padTop = 10;
  const padBottom = 6;
  const chartHeight = Math.max(viewHeight - padTop - padBottom, 20);
  const slotWidth = data.length > 0 ? viewWidth / data.length : viewWidth;
  const barWidth = Math.max(slotWidth * 0.64, 4);

  return (
    <Box w={'full'}>
      {(title || subtitle || activePoint) && (
        <Flex
          alignItems={'center'}
          justifyContent={'space-between'}
          mb={2}
          gap={2}
          flexWrap={'wrap'}
        >
          <Box>
            {title && (
              <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'}>
                {title}
              </Text>
            )}
            {subtitle && (
              <Text fontSize={'xs'} color={'myGray.500'}>
                {subtitle}
              </Text>
            )}
          </Box>
          <Box textAlign={'right'} minH={'20px'}>
            {activePoint ? (
              <Flex alignItems={'center'} gap={2} fontSize={'xs'}>
                <Text fontFamily={'mono'} color={'myGray.600'}>
                  {activePoint.date}
                </Text>
                <Text
                  fontWeight={'semibold'}
                  color={'primary.600'}
                  sx={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {t('marketplace:admin_chart_downloads_count', {
                    count: formatNumber(activePoint.count, i18n.language)
                  })}
                </Text>
              </Flex>
            ) : (
              <Text
                fontSize={'xs'}
                color={'myGray.500'}
                sx={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {t('marketplace:admin_chart_range_total', {
                  days: data.length,
                  total: formatNumber(totalInRange, i18n.language)
                })}
                {peakPoint && peakPoint.count > 0
                  ? ` · ${t('marketplace:admin_chart_peak', {
                      count: formatNumber(peakPoint.count, i18n.language),
                      date: peakPoint.date.slice(5)
                    })}`
                  : ''}
              </Text>
            )}
          </Box>
        </Flex>
      )}

      <Box
        position={'relative'}
        w={'full'}
        borderRadius={'md'}
        bg={'myGray.50'}
        border={'1px solid'}
        borderColor={'myGray.150'}
        px={3}
        pt={2.5}
        pb={2}
      >
        <svg
          viewBox={`0 0 ${viewWidth} ${viewHeight}`}
          width="100%"
          height={viewHeight}
          preserveAspectRatio="none"
          role="img"
          aria-label={title || t('marketplace:admin_chart_aria_label')}
          style={{ display: 'block' }}
          onMouseLeave={() => setActiveIndex(null)}
        >
          {[0.25, 0.5, 0.75, 1].map((ratio) => {
            const y = padTop + chartHeight * (1 - ratio);
            return (
              <line
                key={ratio}
                x1={0}
                y1={y}
                x2={viewWidth}
                y2={y}
                stroke="#E5E7EB"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
            );
          })}

          {data.map((point, index) => {
            const x = index * slotWidth + (slotWidth - barWidth) / 2;
            const rawBarHeight = (point.count / maxCount) * chartHeight;
            const barHeight = point.count > 0 ? Math.max(rawBarHeight, 3) : 2;
            const y = padTop + chartHeight - barHeight;
            const isHovered = activeIndex === index;

            return (
              <g
                key={point.date}
                tabIndex={0}
                role={'button'}
                aria-label={t('marketplace:admin_chart_bar_aria', {
                  date: point.date,
                  count: formatNumber(point.count, i18n.language)
                })}
                onMouseEnter={() => setActiveIndex(index)}
                onFocus={() => setActiveIndex(index)}
                onBlur={() => setActiveIndex((prev) => (prev === index ? null : prev))}
                style={{ cursor: 'pointer', outline: 'none' }}
              >
                <rect
                  x={index * slotWidth}
                  y={0}
                  width={slotWidth}
                  height={viewHeight}
                  fill="transparent"
                />
                <rect
                  x={x}
                  y={y}
                  width={barWidth}
                  height={barHeight}
                  rx={2}
                  fill={point.count === 0 ? '#E2E8F0' : accentColor}
                  fillOpacity={isHovered ? 1 : point.count === 0 ? 0.8 : 0.78}
                />
              </g>
            );
          })}
        </svg>

        <Flex
          justifyContent={'space-between'}
          mt={1.5}
          fontSize={'11px'}
          fontFamily={'mono'}
          color={'myGray.500'}
        >
          <Text>{firstDate.slice(5)}</Text>
          <Text>{midDate.slice(5)}</Text>
          <Text>{lastDate.slice(5)}</Text>
        </Flex>
      </Box>
    </Box>
  );
};

export default DownloadChart;

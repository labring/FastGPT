import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useContext
} from 'react';
import type { ECharts, TooltipComponentFormatterCallbackParams } from 'echarts';
import { Box, HStack, IconButton, Skeleton } from '@chakra-ui/react';
import json5 from 'json5';
import { useTranslation } from 'next-i18next';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { MarkdownRendererRuntimeContext } from '../utils/runtimeContext';
import { enableGlTooltips, glSeriesWithHtmlTooltip } from '../utils/echartsTooltip';
import CodeBlockErrorCard from './CodeBlockErrorCard';

const ECHARTS_GL_OPTION_KEYS = [
  'grid3D',
  'xAxis3D',
  'yAxis3D',
  'zAxis3D',
  'geo3D',
  'globe',
  'mapbox3D',
  'maptalks3D'
] as const;

const ECHARTS_GL_SERIES_TYPES = new Set([
  ...glSeriesWithHtmlTooltip,
  'lines3D',
  'polygons3D',
  'scatterGL',
  'graphGL',
  'flowGL',
  'linesGL'
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const hasGlInSingleOption = (option: Record<string, unknown>): boolean => {
  if (ECHARTS_GL_OPTION_KEYS.some((key) => option[key] !== undefined)) {
    return true;
  }

  const seriesList = Array.isArray(option.series)
    ? option.series
    : isRecord(option.series)
      ? [option.series]
      : [];

  return seriesList.some(
    (item) =>
      isRecord(item) && typeof item.type === 'string' && ECHARTS_GL_SERIES_TYPES.has(item.type)
  );
};

// ECharts 会分别合并基础配置、时间轴帧和响应式配置，三者共用相同的渲染规则。
const getChartOptions = (option: Record<string, unknown>) =>
  [
    option,
    option.baseOption,
    ...(isRecord(option.options) ? Object.values(option.options) : []),
    ...(Array.isArray(option.media)
      ? option.media.map((entry) => (isRecord(entry) ? entry.option : undefined))
      : [])
  ].filter(isRecord);

/** 仅处理新解析的图表、系列和数据项提示，保留 dataset 中同名的业务字段。 */
const prepareTooltips = (
  { format, time }: typeof import('echarts'),
  options: Record<string, unknown>[]
) => {
  const root = options[0];
  const useUTC = (isRecord(root.baseOption) ? root.baseOption : root).useUTC === true;

  // 与 ECharts 字符串模板保持相同的时间轴和多系列替换顺序，画布直接使用原字符。
  const asText = (template: string) => (params: TooltipComponentFormatterCallbackParams) => {
    const first = Array.isArray(params) ? params[0] : params;
    const pattern =
      first &&
      'axisType' in first &&
      typeof first.axisType === 'string' &&
      first.axisType.includes('time') &&
      'axisValue' in first
        ? time.format(first.axisValue, template, useUTC)
        : template;
    return format.formatTpl(pattern, params, false);
  };

  const prepare = (owner: unknown, allowShorthand = false) => {
    if (!isRecord(owner) || !('tooltip' in owner)) return;
    const { tooltip } = owner;
    if (allowShorthand && typeof tooltip === 'string') {
      owner.tooltip = { renderMode: 'richText', formatter: asText(tooltip) };
      return;
    }
    for (const item of Array.isArray(tooltip) ? tooltip : [tooltip]) {
      if (Array.isArray(item)) throw new Error('Invalid tooltip array');
      if (!isRecord(item)) continue;
      item.renderMode = 'richText';
      if (typeof item.formatter === 'string') item.formatter = asText(item.formatter);
    }
  };

  for (const option of options) {
    prepare(option);
    for (const series of Array.isArray(option.series) ? option.series : [option.series]) {
      if (!isRecord(series)) continue;
      prepare(series, true);
      if (Array.isArray(series.data)) series.data.forEach((point) => prepare(point, true));
    }
  }
};

const EChartsCodeBlock = ({ code }: { code: string }) => {
  const { t } = useTranslation();
  const { copyData } = useCopyData();
  const { showAnimation } = useContext(MarkdownRendererRuntimeContext);
  const chartRef = useRef<HTMLDivElement>(null);
  const eChart = useRef<ECharts>();
  const [hasRenderError, setHasRenderError] = useState(false);

  const parsedOption = useMemo(() => {
    const trimmed = (code || '').trim();
    // 快速边界检查：在大模型流式打字输出期间，如果首尾大括号尚未闭合，直接视为未就绪，避免抛出 JSON5 语法错误
    if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      return null;
    }

    try {
      const userOption: unknown = json5.parse(trimmed);
      if (!isRecord(userOption)) return null;

      const options = getChartOptions(userOption);
      return {
        requiresGl: options.some(hasGlInSingleOption),
        options,
        // 工具栏由外部 Chakra UI 操作栏接管
        option: { ...userOption, toolbox: { show: false } }
      };
    } catch {
      // 流式输出期间中间语法不完整属于正常现象，静默返回 null 进入占位态，避免触发控制台或 Dev Overlay 报错
      return null;
    }
  }, [code]);

  useLayoutEffect(() => {
    if (!parsedOption || !chartRef.current) return;

    let isMounted = true;
    // 普通二维图仅依赖 echarts 核心，避免被 GL 扩展慢加载或 chunk 失败拖垮；
    // 仅三维/GL 配置等待 echarts-gl 完成组件注册后再 init/setOption，消除首帧空白竞态。
    const loadECharts = parsedOption.requiresGl
      ? Promise.all([
          import('echarts'),
          // @ts-expect-error echarts-gl 未提供类型声明
          import('echarts-gl')
        ]).then(([module]) => module)
      : import('echarts');

    loadECharts
      .then((module) => {
        if (!isMounted || !chartRef.current) return;

        try {
          // 重新初始化前先销毁旧实例
          if (eChart.current) {
            eChart.current.dispose();
          }
          prepareTooltips(module, parsedOption.options);
          eChart.current = module.init(chartRef.current);
          if (parsedOption.requiresGl) enableGlTooltips(module, eChart.current);
          eChart.current.setOption(parsedOption.option);
          // 初始化完成后立即根据容器真实宽度自适应拉满
          eChart.current.resize();
          setHasRenderError(false);
        } catch {
          // 捕获 ECharts 内部因非法配置（如 legend: true 等）抛出的运行时错误，杜绝未捕获异常击穿触发 Dev Overlay
          if (eChart.current) {
            eChart.current.dispose();
            eChart.current = undefined;
          }
          if (isMounted) {
            setHasRenderError(true);
          }
        }
      })
      .catch(() => {
        if (isMounted) {
          setHasRenderError(true);
        }
      });

    return () => {
      isMounted = false;
      if (eChart.current) {
        eChart.current.dispose();
        eChart.current = undefined;
      }
    };
  }, [parsedOption]);

  // 监听容器自身尺寸变化，无论处于何种页面布局或侧边栏展开状态，自动 100% 拉满重绘
  useEffect(() => {
    const chartDom = chartRef.current;
    if (!chartDom) return;

    const resizeObserver = new ResizeObserver(() => {
      eChart.current?.resize();
    });

    resizeObserver.observe(chartDom);

    return () => {
      resizeObserver.disconnect();
    };
  }, [parsedOption]);

  // 复制图表配置 JSON
  const handleCopyCode = useCallback(() => {
    copyData(code);
  }, [code, copyData]);

  // 导出 2 倍高清 PNG 图片并自动下载
  const handleExportPng = useCallback(() => {
    if (!eChart.current) return;

    try {
      const dataUrl = eChart.current.getDataURL({
        type: 'png',
        pixelRatio: 2,
        backgroundColor: '#fff'
      });

      const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `echarts-${timestamp}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch {
      // 导出异常处理
    }
  }, []);

  // 1. 流式打字生成中且图表未就绪：骨架屏完全拉满卡片，静默防抖，杜绝红框报错和尺寸抖动
  if (showAnimation && (!parsedOption || hasRenderError)) {
    return (
      <Box
        my={3}
        h={'400px'}
        w={'100%'}
        borderRadius={'md'}
        overflow={'hidden'}
        border={'1px solid'}
        borderColor={'myGray.200'}
        bg={'white'}
      >
        <Skeleton isLoaded={false} h={'100%'} w={'100%'} borderRadius={'md'} />
      </Box>
    );
  }

  // 2. 流式已结束且配置 JSON 语法错误或 ECharts 内部渲染抛错：展示统一错误卡片（此时无下载图片，仅提供复制代码按钮）
  if (!showAnimation && (!parsedOption || hasRenderError)) {
    return <CodeBlockErrorCard title={t('common:echarts_syntax_error')} code={code} />;
  }

  // 3. 正常完成态：展示图表与全功能悬浮操作栏，w="100%" 完全拉满
  return (
    <Box
      position={'relative'}
      my={3}
      w={'100%'}
      borderRadius={'md'}
      overflow={'hidden'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      bg={'white'}
      _hover={{
        '.echarts-action-bar': {
          opacity: 1,
          pointerEvents: 'auto'
        }
      }}
    >
      {/* 悬浮操作栏 */}
      <HStack
        className="echarts-action-bar"
        spacing={1}
        position={'absolute'}
        top={2}
        right={2}
        zIndex={2}
        opacity={0}
        pointerEvents={'none'}
        transition={'opacity 0.2s'}
        bg={'rgba(255, 255, 255, 0.9)'}
        _dark={{
          bg: 'rgba(30, 36, 46, 0.9)'
        }}
        backdropFilter={'blur(4px)'}
        p={1}
        borderRadius={'md'}
        boxShadow={'0 1px 3px rgba(0, 0, 0, 0.1)'}
        border={'1px solid'}
        borderColor={'myGray.200'}
      >
        <MyTooltip label={t('common:Copy')} placement="top" hasArrow>
          <IconButton
            icon={<MyIcon name="copy" w={'13px'} />}
            size={'xs'}
            variant={'ghost'}
            color={'myGray.600'}
            _hover={{ color: 'primary.600', bg: 'myGray.100' }}
            onClick={handleCopyCode}
            aria-label={t('common:Copy')}
          />
        </MyTooltip>
        <MyTooltip label={t('common:download_image')} placement="top" hasArrow>
          <IconButton
            icon={<MyIcon name="image" w={'14px'} h={'14px'} />}
            size={'xs'}
            variant={'ghost'}
            color={'myGray.600'}
            _hover={{ color: 'primary.600', bg: 'myGray.100' }}
            onClick={handleExportPng}
            aria-label={t('common:download_image')}
          />
        </MyTooltip>
      </HStack>

      <Box p={2} w={'100%'}>
        <Box h={'400px'} w={'100%'} ref={chartRef} />
      </Box>
    </Box>
  );
};

export default React.memo(EChartsCodeBlock);

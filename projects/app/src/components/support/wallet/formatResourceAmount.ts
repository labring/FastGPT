const exact = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 21 });
const compact = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

/** 知识库索引始终展示完整条数，不按语言缩写。 */
export const formatIndexCount = (value: number) => exact.format(value);

/** 仅积分展示时换算，完整值和阈值比较始终使用原始数量。 */
export const formatPointAmount = (value: number, language: string) => {
  const full = exact.format(value);
  const zh = language.startsWith('zh');
  const traditional = language === 'zh-Hant';
  const base = zh ? 10000 : 1000;
  if (value < base)
    return { full, short: value > 0 && value < 0.01 ? '< 0.01' : small.format(value) };
  const lower = compact.format(value / base);
  const short =
    Number(lower) >= base
      ? compact.format(value / (base * base)) + (traditional ? ' 億' : zh ? ' 亿' : 'M')
      : lower + (traditional ? ' 萬' : zh ? ' 万' : 'k');
  return { full, short };
};

const small = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 });

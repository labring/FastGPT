import Papa from 'papaparse';
import { type ReadRawTextByBuffer, type ReadFileResponse } from '../type';
import { readFileRawText } from './rawText';
import { filterEmptyTableData, formatMarkdownTableRow } from './utils';

// 加载源文件内容；调用方明确关闭 formatText（如模板/备份导入与 V2 预检）时直接返回原文，避免全量解析并拼接 Markdown 表格。
export const readCsvRawText = async (
  params: ReadRawTextByBuffer,
  { formatText: needFormatText = true }: { formatText?: boolean } = {}
): Promise<ReadFileResponse> => {
  const { rawText } = await readFileRawText(params);
  if (!needFormatText) {
    return { rawText };
  }

  const csvArr = Papa.parse<string[]>(rawText, {
    // 后续不会保留全空行；解析时提前跳过，避免短 CSV 中的空行干扰分隔符推断。
    skipEmptyLines: 'greedy'
  }).data;

  const filteredData = filterEmptyTableData(csvArr);
  const header = filteredData[0];
  if (!header) {
    return {
      rawText,
      formatText: ''
    };
  }

  // format to md table
  const formatText = `${formatMarkdownTableRow(header)}
| ${header.map(() => '---').join(' | ')} |
${filteredData.slice(1).map(formatMarkdownTableRow).join('\n')}`;

  return {
    rawText,
    formatText
  };
};

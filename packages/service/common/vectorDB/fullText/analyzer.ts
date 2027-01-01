import type { FullTextSearchProps } from '../type';
import { jiebaSearchTokens } from '../../string/jieba/index';
import type { SqlFullTextRow, SqlFullTextTokenRow } from './type';
import {
  assertSqlFullText,
  assertSqlFullTextQuery,
  assertSqlFullTextTokens,
  normalizeSqlFullTextScope
} from './utils';

export type PreparedFullTextSearch = {
  teamId: string;
  datasetIds: string[];
  limit: number;
  allowed?: string[];
  forbidCollectionIdList: string[];
  terms: string[];
};

/**
 * 写入与回填核对：把原文转换为空格分隔的词串。
 * 空原文（如图片索引）得到空串；原文受 1 MiB / 空字符契约约束，超限直接失败而不截断。
 */
export const toSqlFullTextTokens = async (text: string) => {
  assertSqlFullText(text);
  const tokens = (await jiebaSearchTokens({ text })).join(' ');
  assertSqlFullTextTokens(tokens);
  return tokens;
};

/**
 * 检索：用同一个分析器切分查询并去重。
 * 返回空数组表示查询里只有停用词、标点或空白，调用方应直接返回空结果，不再访问数据库。
 */
export const toSqlFullTextQueryTerms = async (query: string) => {
  assertSqlFullTextQuery(query);
  return [...new Set(await jiebaSearchTokens({ text: query }))];
};

/**
 * 检索前置统一归一化：规范作用域、过滤白黑名单交集、空条件短路并完成外置分词。
 * 返回 null 表示范围为空或查询无有效词项，各适配器可直接返回空列表而不访问数据库。
 */
export const prepareSqlFullTextSearch = async (
  input: FullTextSearchProps
): Promise<PreparedFullTextSearch | null> => {
  const props = normalizeSqlFullTextScope(input);
  const allowed = props.filterCollectionIdList?.filter(
    (id) => !props.forbidCollectionIdList.includes(id)
  );
  if (
    !props.query.trim() ||
    props.limit <= 0 ||
    !props.datasetIds.length ||
    allowed?.length === 0
  ) {
    return null;
  }
  const terms = await toSqlFullTextQueryTerms(props.query);
  if (!terms.length) return null;
  return {
    teamId: props.teamId,
    datasetIds: [...new Set(props.datasetIds)],
    limit: props.limit,
    allowed,
    forbidCollectionIdList: props.forbidCollectionIdList,
    terms
  };
};

/** 按原顺序把业务全文输入批量转换为待写库的词串行。 */
export const tokenizeSqlFullTextRows = (rows: SqlFullTextRow[]): Promise<SqlFullTextTokenRow[]> =>
  Promise.all(
    rows.map(async ({ text, ...row }) => ({ ...row, tokens: await toSqlFullTextTokens(text) }))
  );

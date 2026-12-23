import { z } from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { SQL_FULL_TEXT_ANALYZER_VERSION, SQL_FULL_TEXT_SCHEMA_VERSION } from './constants';

export const SqlFullTextProviderSchema = strictEnum(
  ['pg', 'oceanbase', 'seekdb', 'opengauss'] as const,
  {
    reason: 'SQL 全文检索物理引擎适配器标识决定 DDL 与查询方言路由，不可静默降级'
  }
);
export type SqlFullTextProvider = z.infer<typeof SqlFullTextProviderSchema>;

export const NativeFullTextProviderSchema = z.union([
  SqlFullTextProviderSchema,
  z.literal('mongo')
]);
export type NativeFullTextProvider = z.infer<typeof NativeFullTextProviderSchema>;

/**
 * 物理目标身份由数据库持久化，断点及就绪记录必须绑定同一目标和分词规则。
 * 各 SQL provider 统一消费 FastGPT 外置分析器（jieba 搜索模式）的分词输出（PG 存 fulltext_tsv/fulltext_len，其余存 fulltext_tokens），
 * 数据库侧配置由适配器核验，analyzerVersion 只描述外置分词规则。
 */
export const SqlFullTextMetadataSchema = z.object({
  targetId: z.uuid(),
  schemaVersion: z.literal(SQL_FULL_TEXT_SCHEMA_VERSION),
  analyzerVersion: z.literal(SQL_FULL_TEXT_ANALYZER_VERSION)
});
export type SqlFullTextMetadata = z.infer<typeof SqlFullTextMetadataSchema>;

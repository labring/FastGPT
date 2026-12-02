import type {
  NativeFullTextProvider,
  SqlFullTextMetadata,
  SqlFullTextProvider
} from '@fastgpt/global/core/dataset/fullText/schema';
import type { EmbeddingRecallItemType, FullTextSearchProps } from '../type';

/** 业务侧的全文输入：text 为同义词处理后的原文，写库前统一经外置分析器转成词串。 */
export type SqlFullTextRow = {
  vectorId: string;
  teamId: string;
  datasetId: string;
  collectionId: string;
  text: string;
};

/** 写入/核对数据库时使用的行：tokens 为外置分析器输出、以空格分隔的词串。 */
export type SqlFullTextTokenRow = Omit<SqlFullTextRow, 'text'> & { tokens: string };

/** 底层全文召回行，与向量召回 EmbeddingRecallItemType 结构完全对称。 */
export type FullTextRecallHit = EmbeddingRecallItemType;

/** 向量行的物理归属信息，用于区分物理缺失/异归属碰撞与同归属全文内容冲突。 */
export type SqlFullTextVectorOwner = {
  teamId: string;
  datasetId: string;
  collectionId: string;
};

/**
 * 底层全文迁移与检索适配器（覆盖 PG/OceanBase/SeekDB/openGauss/MongoDB，不含 Milvus）。
 * 不读取业务 Mongo 路由或正文；入参中的 text/query 均为原文，适配器内部统一调用外置分析器分词。
 */
export type NativeFullTextAdapter<
  Provider extends NativeFullTextProvider = NativeFullTextProvider
> = {
  provider: Provider;
  /** 准备物理结构并核验能力后返回目标身份，失败不得返回可用元数据。 */
  prepare: (options?: { signal?: AbortSignal }) => Promise<SqlFullTextMetadata>;
  assertCapability: () => Promise<void>;
  getMetadata: () => Promise<SqlFullTextMetadata>;
  fill: (rows: SqlFullTextRow[], validateOnly?: boolean) => Promise<string[]>;
  /** 按主键批量查询已存在向量行的物理归属；不在返回映射中的 ID 即物理缺失。 */
  findVectorOwners: (ids: string[]) => Promise<Map<string, SqlFullTextVectorOwner>>;
  search: (props: FullTextSearchProps) => Promise<FullTextRecallHit[]>;
};

export type SqlFullTextAdapter = NativeFullTextAdapter<SqlFullTextProvider>;

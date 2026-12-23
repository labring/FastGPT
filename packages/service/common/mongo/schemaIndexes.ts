import type { IndexDefinition, IndexOptions, Schema } from 'mongoose';

export type DefineMongoIndexOptions = {
  key: IndexDefinition;
  options?: IndexOptions;
};

/** 显式声明存量非 DAL Mongoose Schema 的当前索引，统一代理至 `Schema.index()`。 */
export const defineIndex = (schema: Schema, { key, options }: DefineMongoIndexOptions) => {
  schema.index(key, options);
};

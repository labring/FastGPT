import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const SystemPluginToolTagCollectionName = 'system_plugin_tool_tags';

export type SystemPluginToolTagMongoDoc = {
  _id: unknown;
  tagId: string;
  tagName: unknown;
  tagOrder?: number | null;
  isSystem?: boolean | null;
};

const SystemPluginToolTagMongoSchema = new Schema<SystemPluginToolTagMongoDoc>(
  {
    tagId: {
      type: String,
      required: true
    },
    tagName: {
      type: Schema.Types.Mixed,
      required: true
    },
    tagOrder: {
      type: Number,
      default: 0
    },
    isSystem: {
      type: Boolean,
      default: false
    }
  },
  {
    versionKey: false
  }
);

/**
 * SystemPluginToolTag MongoDB 纯声明式集合定义（零导入副作用）：
 * - 原位冻结存量 `{ tagId: 1 }`（unique）与 `{ tagOrder: 1 }` 索引与名称，避免现网重建冲突。
 */
export const systemPluginToolTagMongoCollection =
  defineMongoCollection<SystemPluginToolTagMongoDoc>({
    name: SystemPluginToolTagCollectionName,
    datasource: 'main',
    schema: SystemPluginToolTagMongoSchema,
    indexes: [
      {
        key: { tagId: 1 },
        options: { unique: true }
      },
      {
        key: { tagOrder: 1 }
      }
    ]
  });

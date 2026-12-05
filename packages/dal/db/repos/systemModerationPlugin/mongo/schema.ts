import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const SystemModerationPluginCollectionName = 'system_moderation_plugins';

export type SystemModerationPluginMongoDoc = {
  _id?: unknown;
  pluginId: string;
  source?: string | null;
  version?: string | null;
  enabled?: boolean | null;
  secretsVal?: Record<string, unknown> | null;
  deleted?: boolean | null;
  deletedAt?: Date | null;
  deletedByTmbId?: string | null;
  createTime?: Date | null;
  updateTime?: Date | null;
};

const systemModerationPluginMongoSchema = new Schema(
  {
    pluginId: {
      type: String,
      required: true
    },
    source: {
      type: String
    },
    version: {
      type: String
    },
    enabled: {
      type: Boolean,
      default: false
    },
    secretsVal: {
      type: Schema.Types.Mixed
    },
    deleted: {
      type: Boolean,
      default: false
    },
    deletedAt: {
      type: Date
    },
    deletedByTmbId: {
      type: String
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    versionKey: false
  }
);

/**
 * SystemModerationPlugin MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引）。
 */
export const systemModerationPluginMongoCollection =
  defineMongoCollection<SystemModerationPluginMongoDoc>({
    name: SystemModerationPluginCollectionName,
    datasource: 'main',
    schema: systemModerationPluginMongoSchema,
    indexes: [
      {
        key: { pluginId: 1, source: 1 },
        options: { unique: true }
      },
      {
        key: { enabled: 1, updateTime: -1 }
      }
    ]
  });

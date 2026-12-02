import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const PluginToolSecretCollectionName = 'plugin_tool_secrets';

export type PluginToolSecretMongoDoc = {
  teamId: unknown;
  tmbId: unknown;
  pluginId: string;
  source: string;
  name: string;
  description?: string | null;
  secretsVal?: Record<string, unknown> | null;
  createTime: Date;
  updateTime: Date;
};

const PluginToolSecretMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members',
      required: true
    },
    pluginId: {
      type: String,
      required: true
    },
    source: {
      type: String,
      required: true
    },
    name: {
      type: String,
      required: true
    },
    description: {
      type: String
    },
    secretsVal: {
      type: Schema.Types.Mixed,
      default: () => ({})
    },
    createTime: {
      type: Date,
      required: true,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      required: true,
      default: () => new Date()
    }
  },
  { versionKey: false }
);

/**
 * PluginToolSecret MongoDB 纯声明式集合定义（零导入副作用，由 MongoRepositoryBase 构造期绑定 Model）。
 * 所有新增索引严格遵循 `fg_<table_short>_<purpose>` 命名规范。
 */
export const pluginToolSecretMongoCollection = defineMongoCollection<PluginToolSecretMongoDoc>({
  name: PluginToolSecretCollectionName,
  datasource: 'main',
  schema: PluginToolSecretMongoSchema,
  indexes: [
    {
      key: { teamId: 1, tmbId: 1, source: 1, pluginId: 1, name: 1 },
      options: {
        unique: true,
        name: 'fg_tool_secret_owner_name_uniq'
      }
    },
    {
      key: { teamId: 1, tmbId: 1, source: 1, pluginId: 1, createTime: -1, _id: -1 },
      options: {
        name: 'fg_tool_secret_owner_tool'
      }
    }
  ]
});

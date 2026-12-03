import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const McpKeyCollectionName = 'mcp_keys';

export type McpKeyAppMongoDoc = {
  appId: Types.ObjectId;
  appName?: string | null;
  toolName: string;
  description: string;
};

export type McpKeyMongoDoc = {
  _id?: unknown;
  name: string;
  key: string;
  teamId: unknown;
  tmbId: unknown;
  authProxy?: boolean | null;
  apps?: McpKeyAppMongoDoc[] | null;
};

const McpKeyAppMongoSchema = new Schema(
  {
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    appName: {
      type: String
    },
    toolName: {
      type: String,
      required: true
    },
    description: {
      type: String,
      required: true
    }
  },
  {
    _id: false
  }
);

const McpKeyMongoSchema = new Schema(
  {
    name: {
      type: String,
      required: true
    },
    key: {
      type: String,
      required: true
    },
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    authProxy: {
      type: Boolean,
      default: false
    },
    apps: {
      type: [McpKeyAppMongoSchema],
      default: []
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** McpKey MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量 `{ key: 1 }` 唯一索引）。 */
export const mcpKeyMongoCollection = defineMongoCollection<McpKeyMongoDoc>({
  name: McpKeyCollectionName,
  datasource: 'main',
  schema: McpKeyMongoSchema,
  indexes: [
    // 原样保留存量唯一索引与索引名 `key_1`，零漂移兼容既有 Mongo 集群
    { key: { key: 1 }, options: { unique: true } }
  ]
});

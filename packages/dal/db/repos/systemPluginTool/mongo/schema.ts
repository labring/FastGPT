import { Schema } from 'mongoose';
import { UserTagsSchema } from '@fastgpt/global/support/user/type';
import { defineMongoCollection } from '../../../mongo/collection';

export const SystemPluginToolCollectionName = 'system_plugin_tools';

export type SystemPluginToolMongoDoc = {
  _id: unknown;
  pluginId: string;
  status?: number | null;
  originCost?: number | null;
  currentCost?: number | null;
  hasTokenFee?: boolean | null;
  pluginOrder?: number | null;
  systemKeyCost?: number | null;
  customConfig?: Record<string, unknown> | null;
  secretsVal?: Record<string, unknown> | null;
  /** @deprecated 仅保留历史只读回退 */
  inputListVal?: Record<string, unknown> | null;
  promoteTags?: string[] | null;
  hideTags?: string[] | null;
  /** @deprecated 保留字段声明维持物理零漂移 */
  inputConfig?: unknown[] | null;
  /** @deprecated 保留字段声明维持物理零漂移 */
  isActive?: boolean | null;
};

const SystemPluginToolMongoSchema = new Schema<SystemPluginToolMongoDoc>(
  {
    pluginId: {
      type: String,
      required: true
    },
    status: {
      type: Number
    },
    originCost: {
      type: Number,
      default: 0
    },
    currentCost: {
      type: Number,
      default: 0
    },
    hasTokenFee: {
      type: Boolean,
      default: false
    },
    pluginOrder: {
      type: Number
    },
    systemKeyCost: {
      type: Number,
      default: 0
    },
    customConfig: {
      type: Schema.Types.Mixed
    },
    secretsVal: {
      type: Schema.Types.Mixed
    },
    inputListVal: {
      type: Schema.Types.Mixed
    },
    promoteTags: {
      type: [String],
      enum: UserTagsSchema.enum
    },
    hideTags: {
      type: [String],
      enum: UserTagsSchema.enum
    },
    inputConfig: {
      type: Array
    },
    isActive: {
      type: Boolean,
      required: false
    }
  },
  {
    versionKey: false
  }
);

/**
 * SystemPluginTool MongoDB 纯声明式集合定义（零导入副作用）：
 * - 原位冻结存量非唯一索引 `{ pluginId: 1 }`（索引名 `pluginId_1`），避免现网重建冲突；
 * - 新增稀疏托管索引 `fg_sys_tool_assoc_plugin` 覆盖工作流应用删除时的 `associatedPluginId` 反查，
 *   消除全表扫描并与 Phase 1B OceanBase 抽取的 `associated_plugin_id` 索引列语义对齐。
 */
export const systemPluginToolMongoCollection = defineMongoCollection<SystemPluginToolMongoDoc>({
  name: SystemPluginToolCollectionName,
  datasource: 'main',
  schema: SystemPluginToolMongoSchema,
  indexes: [
    {
      key: { pluginId: 1 }
    },
    {
      key: { 'customConfig.associatedPluginId': 1 },
      options: {
        name: 'fg_sys_tool_assoc_plugin',
        sparse: true
      }
    }
  ]
});

import { Schema } from 'mongoose';
import {
  SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
  SYSTEM_INSTANCE_CONFIG_SCOPES,
  SystemInstanceConfigUpdatedBySchema,
  type SystemInstanceConfigScopeKey
} from '@fastgpt/global/common/system/config/schema';
import type { SystemInstanceConfigActorType } from '@fastgpt/global/common/system/config/type';
import { defineMongoCollection } from '../../../mongo/collection';

export const SystemInstanceConfigCollectionName = 'system_instance_configs';

export type SystemInstanceConfigUpdatedByMongoDoc = {
  userId?: string | null;
  actor: SystemInstanceConfigActorType;
  username?: string | null;
};

export type SystemInstanceConfigMongoDoc = {
  _id?: unknown;
  domain: SystemInstanceConfigScopeKey;
  schemaVersion: number;
  revision: number;
  overrides: Record<string, unknown>;
  explicitDefaultPaths: string[];
  updatedBy?: SystemInstanceConfigUpdatedByMongoDoc | null;
  createdAt?: Date;
  updatedAt?: Date;
};

const systemInstanceConfigUpdatedBySchema = new Schema(
  {
    userId: {
      type: String
    },
    actor: {
      type: String,
      enum: [...SystemInstanceConfigUpdatedBySchema.shape.actor.options],
      required: true
    },
    username: {
      type: String
    }
  },
  { _id: false, strict: 'throw' }
);

const systemInstanceConfigMongoSchema = new Schema(
  {
    domain: {
      type: String,
      required: true,
      immutable: true,
      enum: SYSTEM_INSTANCE_CONFIG_SCOPES
    },
    schemaVersion: {
      type: Number,
      required: true,
      default: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
      min: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
      max: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
      validate: Number.isInteger
    },
    revision: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
      validate: Number.isInteger
    },
    overrides: {
      type: Schema.Types.Mixed,
      required: true,
      default: () => ({})
    },
    explicitDefaultPaths: {
      type: [String],
      required: true,
      default: () => []
    },
    updatedBy: {
      type: systemInstanceConfigUpdatedBySchema
    }
  },
  {
    timestamps: true,
    minimize: false,
    strict: 'throw',
    versionKey: false,
    // 覆盖连接串的副本读取偏好，让运行时、管理端及迁移读到同一主库配置。
    read: 'primary',
    writeConcern: { w: 'majority' }
  }
);

/**
 * SystemInstanceConfig MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引）。
 * 解密后 overrides 的域级业务结构校验收敛在 `@fastgpt/service` 写入边界，避免 `@fastgpt/dal` 反向依赖 `@fastgpt/service`。
 */
export const systemInstanceConfigMongoCollection =
  defineMongoCollection<SystemInstanceConfigMongoDoc>({
    name: SystemInstanceConfigCollectionName,
    datasource: 'main',
    schema: systemInstanceConfigMongoSchema,
    indexes: [
      {
        key: { domain: 1 },
        options: { unique: true }
      }
    ]
  });

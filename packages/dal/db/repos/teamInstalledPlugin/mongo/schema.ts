import { Schema } from 'mongoose';
import {
  TeamPluginInstallSourceEnum,
  TeamPluginPolicyStatusEnum
} from '@fastgpt/global/core/plugin/schema/type';
import { defineMongoCollection } from '../../../mongo/collection';

export const TeamInstalledPluginCollectionName = 'team_installed_plugins';

export type TeamInstalledPluginMongoDoc = {
  teamId: unknown;
  pluginType?: string | null;
  pluginId: string;
  version?: string | null;
  etag?: string | null;
  installSource?: string | null;
  status?: string | null;
  packageSource?: {
    marketplaceToolId?: string | null;
    marketplaceSource?: string | null;
    downloadUrlHash?: string | null;
    uploadedFileName?: string | null;
  } | null;
  confirmedPermissions?: string[] | null;
  permissionsConfirmedAt?: Date | null;
  installedByTmbId?: string | null;
  installedAt?: Date | null;
  updatedByTmbId?: string | null;
  updatedAt?: Date | null;
  deletedByTmbId?: string | null;
  deletedAt?: Date | null;
  createTime?: Date | null;
  updateTime?: Date | null;
  installed?: boolean | null;
};

const TeamInstalledPluginMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    pluginType: {
      type: String,
      default: 'tool'
    },
    pluginId: {
      type: String,
      required: true
    },
    version: String,
    etag: String,
    installSource: {
      type: String,
      enum: Object.values(TeamPluginInstallSourceEnum)
    },
    status: {
      type: String,
      enum: Object.values(TeamPluginPolicyStatusEnum)
    },
    packageSource: {
      marketplaceToolId: String,
      marketplaceSource: String,
      downloadUrlHash: String,
      uploadedFileName: String
    },
    confirmedPermissions: {
      type: [String],
      default: []
    },
    permissionsConfirmedAt: Date,
    installedByTmbId: String,
    installedAt: Date,
    updatedByTmbId: String,
    updatedAt: Date,
    deletedByTmbId: String,
    deletedAt: Date,
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },
    installed: {
      type: Boolean
    }
  },
  { versionKey: false }
);

/**
 * TeamInstalledPlugin MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引，
 * 由 MongoRepositoryBase 构造期绑定 Model）。
 */
export const teamInstalledPluginMongoCollection =
  defineMongoCollection<TeamInstalledPluginMongoDoc>({
    name: TeamInstalledPluginCollectionName,
    datasource: 'main',
    schema: TeamInstalledPluginMongoSchema,
    indexes: [
      // 原样保留存量现行索引键名（teamId_1_pluginId_1 与 teamId_1_status_1_updateTime_-1），零重建兼容既有 Mongo 集群
      {
        key: { teamId: 1, pluginId: 1 },
        options: { unique: true }
      },
      {
        key: { teamId: 1, status: 1, updateTime: -1 }
      }
    ]
  });

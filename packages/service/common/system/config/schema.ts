import { type SystemConfigsType } from '@fastgpt/global/common/system/config/type';
import { defineIndex, connectionMongo, getMongoModel } from '../../../common/mongo';
import { SystemConfigsTypeMap } from '@fastgpt/global/common/system/config/constants';

/**
 * Mongo-legacy 历史配置集合（`systemConfigs`）。
 *
 * 仅用于兼容历史 Mongo 版本向 `system_instance_configs` 升级迁移与迁移前只读审计；
 * 不再作为运行时业务存储，不迁入业务 DAL 仓储，也不在 OceanBase 中建表。
 * 在无伴生历史 Mongo 源的纯 OceanBase 模式下，迁移与巡检路径必须跳过本集合查询；伴生 Mongo 混合模式按 `hasLegacyMongoSource` 继续读取迁移。
 */
const { Schema } = connectionMongo;

const collectionName = 'systemConfigs';
const systemConfigSchema = new Schema(
  {
    type: {
      type: String,
      required: true,
      enum: Object.keys(SystemConfigsTypeMap)
    },
    value: {
      type: Object,
      required: true
    },
    createTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    // 此模型仅供迁移读取历史配置；从主库读取，避免迁入滞后副本中的旧快照。
    read: 'primary',
    writeConcern: { w: 'majority' }
  }
);

defineIndex(systemConfigSchema, { key: { type: 1 } });

export const MongoSystemConfigs = getMongoModel<SystemConfigsType>(
  collectionName,
  systemConfigSchema
);

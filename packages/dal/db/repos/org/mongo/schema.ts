import { Schema } from 'mongoose';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { TeamCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const OrgCollectionName = DAL_MONGO_COLLECTION_NAMES.orgs;

export type OrgMongoDoc = {
  _id: unknown;
  teamId: unknown;
  pathId: string;
  path: string;
  name: string;
  avatar?: string | null;
  description?: string | null;
  updateTime?: Date | null;
};

const OrgMongoSchema = new Schema<OrgMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: TeamCollectionName,
      required: true
    },
    pathId: {
      // path id, only used for path
      type: String,
      required: true,
      default: () => getNanoid()
    },
    path: {
      type: String,
      required: function (this: OrgMongoDoc) {
        return typeof this.path !== 'string';
      } // allow empty string, but not null
    },
    name: {
      type: String,
      required: true
    },
    avatar: {
      type: String
    },
    description: {
      type: String
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    versionKey: false,
    timestamps: {
      updatedAt: 'updateTime'
    }
  }
);

/**
 * 团队组织（部门）MongoDB 集合声明（零导入副作用）：
 * - 100% 原位冻结存量两条索引 `{ teamId: 1, path: 1 }` 与 `{ teamId: 1, pathId: 1 }`（unique）；
 * - 保留 `timestamps: { updatedAt: 'updateTime' }` 维持写入与更新时 `updateTime` 自动维护语义；
 * - 移除历史 Mongoose virtual `members`，关联查询改为同域 `OrgMemberRepository` 显式批量回表。
 */
export const orgMongoCollection = defineMongoCollection<OrgMongoDoc>({
  name: OrgCollectionName,
  datasource: 'main',
  schema: OrgMongoSchema,
  indexes: [
    {
      key: { teamId: 1, path: 1 }
    },
    {
      key: { teamId: 1, pathId: 1 },
      options: { unique: true }
    }
  ]
});

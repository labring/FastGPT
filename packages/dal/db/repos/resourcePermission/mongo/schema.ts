import { Schema } from 'mongoose';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const ResourcePermissionCollectionName = 'resource_permissions';

export type ResourcePermissionMongoDoc = {
  _id: unknown;
  teamId: unknown;
  tmbId?: unknown;
  groupId?: unknown;
  orgId?: unknown;
  resourceType: string;
  permission: number;
  resourceId?: unknown;
  resourceName?: string | null;
};

const ResourcePermissionMongoSchema = new Schema<ResourcePermissionMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: TeamMemberCollectionName
    },
    groupId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.memberGroups
    },
    orgId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.orgs
    },
    resourceType: {
      type: String,
      enum: Object.values(PerResourceTypeEnum),
      required: true
    },
    /** The **Role** bitmask of the collaborator on the resource. */
    permission: {
      type: Number,
      required: true
    },
    /** The resource that owns this ACL row. Every resource stores its effective ACL here. */
    resourceId: {
      type: Schema.Types.ObjectId
    },
    /** Legacy identifier for resources without `resourceId` (pre-4163 model ACL rows). */
    resourceName: {
      type: String
    }
  },
  {
    versionKey: false
  }
);

/**
 * `resource_permissions` 纯声明式 MongoDB 集合定义（零导入副作用）：
 * 存量无前缀索引按 key、默认索引名与 partialFilterExpression 100% 原位冻结，保证旧库就地升级零漂移；
 * 新增托管索引统一使用 `fg_` 前缀。
 */
export const resourcePermissionMongoCollection = defineMongoCollection<ResourcePermissionMongoDoc>({
  name: ResourcePermissionCollectionName,
  datasource: 'main',
  schema: ResourcePermissionMongoSchema,
  indexes: [
    {
      key: {
        resourceType: 1,
        teamId: 1
      }
    },
    // Indexes for resourceId-based resources
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceId: 1,
        groupId: 1
      },
      options: {
        unique: true,
        partialFilterExpression: {
          groupId: { $exists: true },
          resourceId: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceId: 1,
        orgId: 1
      },
      options: {
        unique: true,
        partialFilterExpression: {
          orgId: { $exists: true },
          resourceId: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceId: 1,
        tmbId: 1
      },
      options: {
        unique: true,
        partialFilterExpression: {
          tmbId: { $exists: true },
          resourceId: { $exists: true }
        }
      }
    },
    // General index for resourceId-based resources
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceId: 1
      },
      options: {
        partialFilterExpression: {
          resourceId: { $exists: true }
        }
      }
    },
    // Indexes for resourceName-based resources
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceName: 1,
        groupId: 1
      },
      options: {
        unique: true,
        partialFilterExpression: {
          groupId: { $exists: true },
          resourceName: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceName: 1,
        orgId: 1
      },
      options: {
        unique: true,
        partialFilterExpression: {
          orgId: { $exists: true },
          resourceName: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceName: 1,
        tmbId: 1
      },
      options: {
        unique: true,
        partialFilterExpression: {
          tmbId: { $exists: true },
          resourceName: { $exists: true }
        }
      }
    },
    // General index for resourceName-based resources
    {
      key: {
        resourceType: 1,
        teamId: 1,
        resourceName: 1
      },
      options: {
        partialFilterExpression: {
          resourceName: { $exists: true }
        }
      }
    },
    // Collaborator-first indexes for resource list queries
    {
      key: {
        resourceType: 1,
        teamId: 1,
        tmbId: 1,
        resourceId: 1
      },
      options: {
        partialFilterExpression: {
          tmbId: { $exists: true },
          resourceId: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        groupId: 1,
        resourceId: 1
      },
      options: {
        partialFilterExpression: {
          groupId: { $exists: true },
          resourceId: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        orgId: 1,
        resourceId: 1
      },
      options: {
        partialFilterExpression: {
          orgId: { $exists: true },
          resourceId: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        tmbId: 1,
        resourceName: 1
      },
      options: {
        partialFilterExpression: {
          tmbId: { $exists: true },
          resourceName: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        groupId: 1,
        resourceName: 1
      },
      options: {
        partialFilterExpression: {
          groupId: { $exists: true },
          resourceName: { $exists: true }
        }
      }
    },
    {
      key: {
        resourceType: 1,
        teamId: 1,
        orgId: 1,
        resourceName: 1
      },
      options: {
        partialFilterExpression: {
          orgId: { $exists: true },
          resourceName: { $exists: true }
        }
      }
    },
    // 启停文档权限时按知识库和 _id 分页读取。只索引知识库授权，避免每篇文档的授权写入维护此索引。
    {
      key: { resourceType: 1, teamId: 1, resourceId: 1, _id: 1 },
      options: {
        name: 'fg_rp_dataset_page',
        partialFilterExpression: {
          resourceType: PerResourceTypeEnum.dataset,
          resourceId: { $exists: true }
        }
      }
    },
    // Collaborator-wide cleanup indexes (e.g. group/org deletion across all resource types)
    {
      key: {
        teamId: 1,
        groupId: 1
      },
      options: {
        name: 'fg_rp_team_group',
        partialFilterExpression: {
          groupId: { $exists: true }
        }
      }
    },
    {
      key: {
        teamId: 1,
        orgId: 1
      },
      options: {
        name: 'fg_rp_team_org',
        partialFilterExpression: {
          orgId: { $exists: true }
        }
      }
    },
    // 成员离职异步交接按 _id 升序游标分页扫描集合个人 ACL
    {
      key: {
        resourceType: 1,
        teamId: 1,
        tmbId: 1,
        _id: 1
      },
      options: {
        name: 'fg_rp_collection_tmb_page',
        partialFilterExpression: {
          resourceType: PerResourceTypeEnum.collection,
          tmbId: { $exists: true },
          resourceId: { $exists: true }
        },
        background: true
      }
    }
  ]
});

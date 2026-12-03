import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const AgentSkillsVersionCollectionName = 'agent_skills_versions' as const;

export type RuntimeSkillMetadataMongoDoc = {
  name: string;
  description?: string | null;
  path: string;
};

export type AgentSkillsVersionImportSourceMongoDoc = {
  originalFilename?: string | null;
  importedAt?: Date | null;
};

export type AgentSkillsVersionMongoDoc = {
  _id?: unknown;
  skillId: Types.ObjectId;
  tmbId: Types.ObjectId;
  versionName?: string | null;
  storageKey: string;
  runtimeSkills?: RuntimeSkillMetadataMongoDoc[] | null;
  importSource?: AgentSkillsVersionImportSourceMongoDoc | null;
  createdAt: Date;
};

const RuntimeSkillMetadataMongoSchema = new Schema(
  {
    name: {
      type: String,
      required: true
    },
    description: {
      type: String,
      default: ''
    },
    path: {
      type: String,
      required: true
    }
  },
  { _id: false }
);

const AgentSkillsVersionMongoSchema = new Schema(
  {
    skillId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    versionName: {
      type: String,
      default: ''
    },
    // 对应版本包的私有对象存储 key。
    storageKey: {
      type: String,
      required: true
    },
    // 该版本包内实际包含的子 Skill 元数据。
    runtimeSkills: {
      type: [RuntimeSkillMetadataMongoSchema],
      default: []
    },
    // 导入来源信息，仅导入场景存在。
    importSource: {
      originalFilename: {
        type: String
      },
      importedAt: {
        type: Date
      }
    },
    createdAt: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    versionKey: false
  }
);

/** AgentSkillsVersion MongoDB 纯声明式集合定义（零导入副作用，原位冻结存量复合索引）。 */
export const agentSkillsVersionMongoCollection = defineMongoCollection<AgentSkillsVersionMongoDoc>({
  name: AgentSkillsVersionCollectionName,
  modelName: AgentSkillsVersionCollectionName,
  datasource: 'main',
  schema: AgentSkillsVersionMongoSchema,
  // 原位冻结存量非前缀复合索引 `skillId_1_createdAt_-1__id_-1`（用于按 skillId 查询、清理及按创建时间排序分页）。
  indexes: [
    {
      key: { skillId: 1, createdAt: -1, _id: -1 }
    }
  ]
});

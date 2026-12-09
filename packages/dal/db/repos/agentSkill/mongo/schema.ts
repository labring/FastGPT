import { Schema, type Types } from 'mongoose';
import {
  AgentSkillCategoryEnum,
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const AgentSkillCollectionName = 'agent_skills' as const;

export type AgentSkillRuntimeSkillMongoDoc = {
  name: string;
  description?: string | null;
  path: string;
};

export type AgentSkillMongoDoc = {
  _id?: unknown;
  parentId?: Types.ObjectId | null;
  type?: AgentSkillTypeEnum | null;
  inheritPermission?: boolean | null;
  source: AgentSkillSourceEnum;
  name: string;
  description?: string | null;
  avatar?: string | null;
  teamId?: Types.ObjectId | null;
  tmbId?: Types.ObjectId | null;
  category?: AgentSkillCategoryEnum[] | null;
  createTime?: Date | null;
  updateTime?: Date | null;
  deleteTime?: Date | null;
  currentVersionId?: Types.ObjectId | null;
  currentRuntimeSkills?: AgentSkillRuntimeSkillMongoDoc[] | null;
  creationStatus?: AgentSkillCreationStatusEnum | null;
  creationError?: string | null;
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

/**
 * Agent Skill 主表 MongoDB Schema。
 *
 * Skill 与 Folder 共用同一集合：`type` 区分节点类型，`parentId` 表达目录层级；
 * 仅保存当前激活版本指针与子 Skill 摘要缓存，历史版本明细由 `agent_skills_versions` 维护。
 */
const AgentSkillMongoSchema = new Schema(
  {
    parentId: {
      type: Schema.Types.ObjectId,
      default: null
    },
    type: {
      type: String,
      enum: Object.values(AgentSkillTypeEnum),
      default: AgentSkillTypeEnum.skill
    },
    inheritPermission: {
      type: Boolean,
      default: true
    },
    source: {
      type: String,
      enum: Object.values(AgentSkillSourceEnum),
      required: true
    },
    name: {
      type: String,
      required: true
    },
    description: {
      type: String,
      default: ''
    },
    avatar: {
      type: String
    },
    teamId: {
      type: Schema.Types.ObjectId
    },
    tmbId: {
      type: Schema.Types.ObjectId
    },
    category: {
      type: [String],
      enum: Object.values(AgentSkillCategoryEnum),
      default: []
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },
    deleteTime: {
      type: Date,
      default: null
    },
    currentVersionId: {
      type: Schema.Types.ObjectId
    },
    currentRuntimeSkills: {
      type: [RuntimeSkillMetadataMongoSchema],
      default: []
    },
    creationStatus: {
      type: String,
      enum: Object.values(AgentSkillCreationStatusEnum),
      default: AgentSkillCreationStatusEnum.ready
    },
    creationError: {
      type: String
    }
  },
  {
    versionKey: false
  }
);

/** AgentSkill MongoDB 纯声明式集合定义（零导入副作用，5 条存量索引 100% 原位冻结）。 */
export const agentSkillMongoCollection = defineMongoCollection<AgentSkillMongoDoc>({
  name: AgentSkillCollectionName,
  datasource: 'main',
  schema: AgentSkillMongoSchema,
  indexes: [
    // 名称和描述用于列表页搜索。
    {
      key: { teamId: 1, name: 'text', description: 'text' }
    },
    // 列表页按来源、团队和创建时间过滤排序。
    {
      key: { source: 1, teamId: 1, createTime: 1 }
    },
    // 列表页按来源、团队和更新时间倒序排序。
    {
      key: { source: 1, teamId: 1, updateTime: -1 }
    },
    // 分类筛选。
    {
      key: { category: 1 }
    },
    // 团队目录层级及软删除过滤。
    {
      key: { teamId: 1, parentId: 1, deleteTime: 1 }
    }
  ]
});

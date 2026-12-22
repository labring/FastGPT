import { Schema, type Types } from 'mongoose';
import { UserTagsSchema, type UserTagsType } from '@fastgpt/global/support/user/type';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import type { AppTemplateUserGuideType } from '@fastgpt/global/core/app/type';
import type { WorkflowTemplateBasicType } from '@fastgpt/global/core/workflow/type';
import { defineMongoCollection } from '../../../mongo/collection';

export const AppTemplateCollectionName = 'app_templates' as const;

export type AppTemplateDoc = {
  _id: Types.ObjectId;
  templateId: string;
  name?: string;
  intro?: string | null;
  avatar?: string | null;
  author?: string;
  tags?: string[];
  type?: string;
  isActive?: boolean;
  isPromoted?: boolean;
  promoteTags?: UserTagsType[];
  hideTags?: UserTagsType[];
  recommendText?: string;
  userGuide?: AppTemplateUserGuideType;
  isQuickTemplate?: boolean;
  order?: number;
  workflow?: WorkflowTemplateBasicType | AppFormEditFormType;
  experienceUrl?: string;
};

const AppTemplateSchema = new Schema<AppTemplateDoc>(
  {
    templateId: {
      type: String,
      required: true
    },
    name: String,
    intro: String,
    avatar: String,
    author: String,
    tags: {
      type: [String],
      default: undefined
    },
    type: String,
    isActive: Boolean,
    isPromoted: Boolean,
    promoteTags: {
      type: [String],
      enum: UserTagsSchema.enum
    },
    hideTags: {
      type: [String],
      enum: UserTagsSchema.enum
    },
    recommendText: String,
    userGuide: Object,
    isQuickTemplate: Boolean,
    order: {
      type: Number,
      default: -1
    },
    workflow: Object,
    experienceUrl: String
  },
  {
    versionKey: false
  }
);

export const appTemplateMongoCollection = defineMongoCollection<AppTemplateDoc>({
  name: AppTemplateCollectionName,
  datasource: 'main',
  schema: AppTemplateSchema,
  indexes: [
    { key: { templateId: 1 } },
    // 支撑 countByTag / deleteByTag 的 tags 多键等值匹配，避免标签计数走全表扫描。
    { key: { tags: 1 }, options: { name: 'fg_app_templates_tags' } }
  ]
});

import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const AppTemplateTypeCollectionName = 'app_template_types' as const;

export type AppTemplateTypeDoc = {
  _id: Types.ObjectId;
  typeName: string;
  typeId: string;
  typeOrder: number;
};

const AppTemplateTypeSchema = new Schema<AppTemplateTypeDoc>(
  {
    typeName: {
      type: String,
      required: true
    },
    typeId: {
      type: String,
      required: true
    },
    typeOrder: {
      type: Number,
      default: 0
    }
  },
  {
    versionKey: false
  }
);

export const appTemplateTypeMongoCollection = defineMongoCollection<AppTemplateTypeDoc>({
  name: AppTemplateTypeCollectionName,
  datasource: 'main',
  schema: AppTemplateTypeSchema,
  indexes: []
});

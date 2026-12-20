import { DELETE, GET, POST, PUT } from '@/web/admin/common/request';
import { normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { normalizeAppTemplateItem } from '@/web/core/app/readBoundary';
import type { AppTemplateSchemaType } from '@fastgpt/global/core/app/type';
import type {
  CreateTemplateBodyType,
  UpdateTemplateBodyType
} from '@fastgpt/global/openapi/admin/app/templates/api';

/**
 * 模板列表与类型列表的契约都是数组，但 pro 服务不可用时请求层会降级为空分页结构（对象）。
 * 在 API 边界收敛为数组，调用方（模板管理页）无需重复判断降级形态。
 */
export const getSystemTemplates = async () => {
  const res = await GET<AppTemplateSchemaType[]>({ url: '/proApi/admin/app/templates/list' });
  return Array.isArray(res) ? normalizeArrayResponse(res, normalizeAppTemplateItem) : [];
};

export const postCreateTemplate = (data: CreateTemplateBodyType) =>
  POST({ url: '/proApi/admin/app/templates/create', data });

export const putUpdateTemplate = (data: UpdateTemplateBodyType) =>
  PUT({ url: '/proApi/admin/app/templates/update', data });

export const delTemplate = (data: { id: string }) =>
  DELETE({ url: '/proApi/admin/app/templates/delete', data });

export const putUpdateQuickTemplate = (data: { templateIds: string[] }) =>
  PUT({ url: '/proApi/admin/app/templates/updateQuickTemplate', data });

export const putUpdateTemplateOrder = (data: {
  templates: { templateId: string; order: number }[];
}) => PUT({ url: '/proApi/admin/app/templates/updateOrder', data });

export const postSaveTemplateType = (data: {
  typeId: string;
  typeName: string;
  typeOrder: number;
}) => POST({ url: '/proApi/admin/app/templateType/save', data });

export const delTemplateType = (data: { typeId: string }) =>
  DELETE({ url: '/proApi/admin/app/templateType/delete', data });

export const putUpdateTemplateTypeOrder = (data: {
  types: { typeId: string; typeOrder: number }[];
}) => PUT({ url: '/proApi/admin/app/templateType/updateOrder', data });

import { POST } from '@/web/admin/common/request';
import { assertResponseObject, normalizeListResponse } from '@/web/common/api/readBoundary';
import { BillSchema } from '@fastgpt/global/support/wallet/bill/type';
import type {
  GetPaysBodyType,
  GetPaysResponseType
} from '@fastgpt/global/openapi/admin/wallet/pay/api';

export const getPays = async (data: GetPaysBodyType): Promise<GetPaysResponseType> => {
  const response = await POST<GetPaysResponseType>({
    url: '/proApi/admin/wallet/pay/getPays',
    data,
    config: { maxQuantity: 1 }
  });
  return normalizeListResponse(response, (item) => {
    if (item.metadata === undefined) {
      return item;
    }
    const validMetadata = assertResponseObject(item.metadata, 'admin pay metadata');
    return {
      ...item,
      metadata: {
        ...validMetadata,
        ...(validMetadata.payWay !== undefined
          ? { payWay: BillSchema.shape.metadata.shape.payWay.parse(validMetadata.payWay) }
          : {}),
        ...(validMetadata.subMode !== undefined
          ? { subMode: BillSchema.shape.metadata.shape.subMode.parse(validMetadata.subMode) }
          : {}),
        ...(validMetadata.standSubLevel !== undefined
          ? {
              standSubLevel: BillSchema.shape.metadata.shape.standSubLevel.parse(
                validMetadata.standSubLevel
              )
            }
          : {})
      }
    };
  });
};

import {
  isCollectionAuditResource,
  type AuditResourceType
} from '@fastgpt/global/support/user/audit/type';

type NormalizedCollectionAuditResource<
  T extends Extract<AuditResourceType, { datasetId?: string; parentId?: string }>,
  TId
> = Omit<T, 'datasetId' | 'parentId'> & {
  datasetId?: TId;
  parentId?: TId;
};

type MappedAuditResource<TId> =
  | Exclude<
      AuditResourceType,
      Extract<AuditResourceType, { type: 'collection' | 'collectionFolder' }>
    >
  | NormalizedCollectionAuditResource<
      Extract<AuditResourceType, { type: 'collection' | 'collectionFolder' }>,
      TId
    >;

/** 统一规范化集合审计资源中的 `datasetId` / `parentId`，消除 Mongo 与 OceanBase 双端写映射重复。 */
export const mapCollectionAuditResourceIds = <TId>(
  resources: readonly AuditResourceType[],
  mapId: (id: string) => TId
): MappedAuditResource<TId>[] =>
  resources.map((item) => {
    if (!isCollectionAuditResource(item)) {
      return item;
    }
    const { datasetId, parentId, ...rest } = item;
    return {
      ...rest,
      ...(datasetId !== undefined ? { datasetId: mapId(datasetId) } : {}),
      ...(parentId !== undefined ? { parentId: mapId(parentId) } : {})
    };
  });

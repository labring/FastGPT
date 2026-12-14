import { type OrgSchemaType } from './type';

export const getOrgChildrenPath = (org: Pick<OrgSchemaType, 'path' | 'pathId'>) => {
  if (org.path === '' && org.pathId === '') return '';
  return `${org.path ?? ''}/${org.pathId}`;
};

export enum SyncOrgSourceEnum {
  wecom = 'wecom'
}

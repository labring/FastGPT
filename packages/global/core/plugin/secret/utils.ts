import type { CollaboratorIdType } from '../../../support/permission/collaborator';

export type ParsedCollaboratorTarget = {
  kind: 'tmbId' | 'groupId' | 'orgId';
  id: string;
  key: string;
  target: CollaboratorIdType;
};

const COLLABORATOR_TARGET_FIELDS = [
  { kind: 'tmbId', prefix: 'tmb', build: (id: string): CollaboratorIdType => ({ tmbId: id }) },
  {
    kind: 'groupId',
    prefix: 'group',
    build: (id: string): CollaboratorIdType => ({ groupId: id })
  },
  { kind: 'orgId', prefix: 'org', build: (id: string): CollaboratorIdType => ({ orgId: id }) }
] as const;

/** 统一解析细粒度协作者目标（成员 / 群组 / 部门），避免在多处重复分支判断。 */
export const parseCollaboratorTarget = (input: {
  tmbId?: string;
  groupId?: string;
  orgId?: string;
}): ParsedCollaboratorTarget | null => {
  for (const field of COLLABORATOR_TARGET_FIELDS) {
    const rawId = input[field.kind];
    if (typeof rawId === 'string' && rawId.length > 0) {
      return {
        kind: field.kind,
        id: rawId,
        key: `${field.prefix}:${rawId}`,
        target: field.build(rawId)
      };
    }
  }
  return null;
};

import { describe, expect, it } from 'vitest';
import { createInstance } from 'i18next';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { AuditFilterSchema } from '@fastgpt/global/openapi/support/user/team/audit/api';
import { auditLogMap } from '../../../../support/user/audit/constants';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { AuditResourceTypeEnum } from '@fastgpt/global/support/user/audit/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { ManageRoleVal, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import zhCnAccountTeam from '../../../../i18n/zh-CN/account_team.json';
import zhCnCommon from '../../../../i18n/zh-CN/common.json';
import {
  formatAuditResourcesText,
  formatAuditSummary,
  resolveAuditResourceAvatar,
  resolveAuditResourceHref,
  resolveAuditResources
} from '../../../../support/user/audit/presenter';

const t = (key: string, options?: Record<string, any>) => {
  if (!options) return key;
  const pairs = Object.entries(options)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('|');
  return `${key}(${pairs})`;
};

it('exposes replacement audit in the event filter and displays the committed mappings', () => {
  const event = AuditEventEnum.REPLACE_MODEL_REFERENCES;
  expect(auditLogMap[event].typeLabel).toBe('account_team:replace_model_references');
  expect(
    AuditFilterSchema.parse({
      dateStart: '2026-01-01T00:00:00+08:00',
      dateEnd: '2026-01-02T00:00:00+08:00',
      tmbIds: ['68ad85a7463006c963799a05'],
      events: [event]
    })
  ).toHaveProperty('events', [event]);

  const replacements = [
    'Old LLM (old-llm) → New LLM (new-llm)',
    'deleted-index → Index (new-index)'
  ];
  expect(formatAuditSummary({ event, metadata: { replacements, result: 'partial' }, t })).toBe(
    ['account_team:audit_model_replacement_partial', ...replacements].join('\n')
  );
});

describe('audit presenter resources', () => {
  const id = '68ad85a7463006c963799a05';
  const parentId = '68ad85a7463006c963799a06';

  it('resolves hrefs only for active routable entities and omits them when deleted or unroutable', () => {
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.app, id })).toBe(
      `/app/detail?appId=${id}`
    );
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.tool, id })).toBe(
      `/app/detail?appId=${id}`
    );
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.appFolder, id })).toBe(
      `/dashboard/agent?parentId=${id}`
    );
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.toolFolder, id })).toBe(
      `/dashboard/tool?parentId=${id}`
    );
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.dataset, id })).toBe(
      `/dataset/detail?datasetId=${id}`
    );
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.datasetFolder, id })).toBe(
      `/dataset/list?parentId=${id}`
    );
    expect(
      resolveAuditResourceHref({
        type: AuditResourceTypeEnum.collection,
        id,
        parentId
      })
    ).toBe(`/dataset/detail?datasetId=${parentId}&currentTab=dataCard&collectionId=${id}`);
    expect(
      resolveAuditResourceHref({
        type: AuditResourceTypeEnum.collection,
        id,
        datasetId: parentId
      })
    ).toBe(`/dataset/detail?datasetId=${parentId}&currentTab=dataCard&collectionId=${id}`);
    expect(
      resolveAuditResourceHref({
        type: AuditResourceTypeEnum.collectionFolder,
        id,
        parentId
      })
    ).toBe(`/dataset/detail?datasetId=${parentId}&currentTab=collectionCard&parentId=${id}`);
    expect(
      resolveAuditResourceHref({
        type: AuditResourceTypeEnum.collectionFolder,
        id,
        datasetId: parentId
      })
    ).toBe(`/dataset/detail?datasetId=${parentId}&currentTab=collectionCard&parentId=${id}`);
    expect(
      resolveAuditResourceHref({ type: AuditResourceTypeEnum.collection, id })
    ).toBeUndefined();
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.skill, id })).toBe(
      `/skill/detail?skillId=${id}`
    );
    expect(resolveAuditResourceHref({ type: AuditResourceTypeEnum.skillFolder, id })).toBe(
      `/dashboard/skill?parentId=${id}`
    );
    expect(
      resolveAuditResourceHref({ type: AuditResourceTypeEnum.app, id, deleted: true })
    ).toBeUndefined();
    for (const type of [
      AuditResourceTypeEnum.member,
      AuditResourceTypeEnum.department,
      AuditResourceTypeEnum.group,
      AuditResourceTypeEnum.team,
      AuditResourceTypeEnum.apiKey,
      AuditResourceTypeEnum.enterprise
    ]) {
      expect(resolveAuditResourceHref({ type, id, name: 'x' })).toBeUndefined();
    }
  });

  it('omits avatars for avatarless entity types and falls back to defaults for others', () => {
    expect(
      resolveAuditResourceAvatar({ type: AuditResourceTypeEnum.apiKey, name: 'Key' })
    ).toBeUndefined();
    expect(
      resolveAuditResourceAvatar({ type: AuditResourceTypeEnum.enterprise, name: 'Acme' })
    ).toBeUndefined();
    expect(resolveAuditResourceAvatar({ type: AuditResourceTypeEnum.app, name: 'Bot' })).toBe(
      'core/app/type/simpleFill'
    );
    expect(
      resolveAuditResourceAvatar({
        type: AuditResourceTypeEnum.app,
        name: 'Bot',
        avatar: '/custom.png'
      })
    ).toBe('/custom.png');
    expect(
      resolveAuditResourceAvatar({
        type: AuditResourceTypeEnum.collection,
        name: 'guide.pdf',
        collectionType: DatasetCollectionTypeEnum.file
      })
    ).toBeTruthy();
  });

  it('suppresses links on delete events and normalizes legacy resources and metadata fallbacks', () => {
    const deleted = resolveAuditResources({
      event: AuditEventEnum.DELETE_APP,
      resources: [{ type: AuditResourceTypeEnum.app, id, name: 'Gone App' }]
    });
    expect(deleted).toHaveLength(1);
    expect(deleted[0].href).toBeUndefined();
    expect(deleted[0].deleted).toBe(true);

    const legacyStored = resolveAuditResources({
      event: AuditEventEnum.CREATE_APP,
      resources: [{ appId: id, appType: AppTypeEnum.workflowTool }],
      metadata: { appName: 'Legacy Tool' }
    });
    expect(legacyStored[0]).toMatchObject({
      type: AuditResourceTypeEnum.tool,
      name: 'Legacy Tool',
      href: `/app/detail?appId=${id}`
    });

    const legacyMetadataOnly = resolveAuditResources({
      event: AuditEventEnum.KICK_OUT_TEAM,
      metadata: { memberName: 'Alice' }
    });
    expect(legacyMetadataOnly[0]).toMatchObject({
      type: AuditResourceTypeEnum.member,
      name: 'Alice'
    });
    expect(legacyMetadataOnly[0].href).toBeUndefined();

    expect(
      resolveAuditResources({
        event: AuditEventEnum.LOGIN,
        metadata: { name: 'Alice' }
      })
    ).toEqual([]);
    expect(formatAuditResourcesText([])).toBe('-');
    expect(formatAuditResourcesText(legacyStored)).toBe('Legacy Tool');
    expect(
      formatAuditResourcesText([
        { key: 'a', name: 'Prod Key' },
        { key: 'b', name: 'Chat Bot' }
      ])
    ).toBe('Prod Key\nChat Bot');
  });
});

describe('audit presenter summary', () => {
  it.each([
    { event: AuditEventEnum.CREATE_APP_PUBLISH_CHANNEL, authProxy: true, status: '已启用' },
    { event: AuditEventEnum.UPDATE_APP_PUBLISH_CHANNEL, authProxy: false, status: '已停用' }
  ])(
    'localizes MCP identity proxy status for $event using export namespaces',
    async ({ event, authProxy, status }) => {
      const translator = createInstance();
      await translator.init({
        lng: 'zh-CN',
        keySeparator: false,
        nsSeparator: ':',
        resources: { 'zh-CN': { account_team: zhCnAccountTeam, common: zhCnCommon } }
      });

      expect(
        formatAuditSummary({
          event,
          metadata: { channelName: '客服 MCP', authProxy },
          t: translator.t
        })
      ).toBe(`渠道：客服 MCP\n身份代理 · ${status}`);
    }
  );

  it('returns "-" for action-only events without detail changes', () => {
    for (const event of [
      AuditEventEnum.LOGIN,
      AuditEventEnum.CREATE_APP,
      AuditEventEnum.SAVE_APP,
      AuditEventEnum.PUBLISH_APP,
      AuditEventEnum.CREATE_DATASET,
      AuditEventEnum.CREATE_API_KEY,
      AuditEventEnum.START_ENTERPRISE_AUTH,
      AuditEventEnum.CREATE_DEPARTMENT,
      AuditEventEnum.KICK_OUT_TEAM,
      AuditEventEnum.FORBID_TEAM_MEMBER,
      AuditEventEnum.CONFIRM_LEAVE_TEAM,
      AuditEventEnum.LEAVE_TEAM,
      AuditEventEnum.CHANGE_PASSWORD
    ]) {
      expect(
        formatAuditSummary({
          event,
          metadata: { name: 'Alice', appName: 'Bot', keyName: 'k' },
          t
        })
      ).toBe('-');
    }
  });

  it('explains system fallback and retains the actual recipient even if their display name is missing', () => {
    const metadata = {
      fallbackReason: 'effective_target_inactive',
      transferTmbId: '68ad85a7463006c963799b02'
    };
    expect(formatAuditSummary({ event: AuditEventEnum.CONFIRM_LEAVE_TEAM, metadata, t })).toBe(
      'account_team:audit_detail_transfer_fallback(targetName=68ad85a7463006c963799b02)'
    );
  });

  it('formats transfer recipient summary for kick, confirmLeave, and leave events', () => {
    for (const event of [
      AuditEventEnum.KICK_OUT_TEAM,
      AuditEventEnum.CONFIRM_LEAVE_TEAM,
      AuditEventEnum.LEAVE_TEAM
    ]) {
      expect(
        formatAuditSummary({
          event,
          metadata: { memberName: 'Zhang', transferTargetName: 'Li' },
          t
        })
      ).toBe('account_team:audit_detail_transfer_recipient(targetName=Li)');
    }

    expect(
      resolveAuditResources({
        event: AuditEventEnum.CONFIRM_LEAVE_TEAM,
        metadata: { memberName: 'Zhang' }
      })[0]
    ).toMatchObject({ type: AuditResourceTypeEnum.member, name: 'Zhang' });
    expect(
      resolveAuditResources({
        event: AuditEventEnum.FORBID_TEAM_MEMBER,
        metadata: { memberName: 'Zhou' }
      })[0]
    ).toMatchObject({ type: AuditResourceTypeEnum.member, name: 'Zhou' });
  });

  it('formats deleted resource name and id line by line for resource deletion events', () => {
    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_APP,
        resources: [
          {
            type: AuditResourceTypeEnum.app,
            id: '68ad85a7463006c963799a01',
            name: '客服助手',
            deleted: true
          }
        ],
        metadata: { appName: '客服助手' },
        t
      })
    ).toBe('account_team:audit_detail_resource_id(id=68ad85a7463006c963799a01)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_APP,
        metadata: { appName: '旧应用' },
        t
      })
    ).toBe('-');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_API_KEY,
        resources: [
          {
            type: AuditResourceTypeEnum.apiKey,
            id: '68ad85a7463006c963799f01',
            name: '线上生产 Key',
            deleted: true
          },
          {
            type: AuditResourceTypeEnum.app,
            id: '68ad85a7463006c963799a01',
            name: '客服助手'
          }
        ],
        metadata: { keyName: '线上生产 Key', keyId: '68ad85a7463006c963799f01' },
        t
      })
    ).toBe('account_team:audit_detail_resource_id(id=68ad85a7463006c963799f01)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_COLLECTION,
        resources: [
          {
            type: AuditResourceTypeEnum.collection,
            id: '68ad85a7463006c963799c01',
            parentId: '68ad85a7463006c963799b01',
            name: '接入指南.pdf',
            deleted: true
          },
          {
            type: AuditResourceTypeEnum.collection,
            id: '68ad85a7463006c963799c02',
            parentId: '68ad85a7463006c963799b01',
            name: 'FAQ.docx',
            deleted: true
          }
        ],
        metadata: { datasetName: '产品手册', collectionName: '接入指南.pdf' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collection_dataset(datasetName=产品手册)',
        'account_team:audit_detail_resource_id(id=68ad85a7463006c963799c01)',
        'account_team:audit_detail_resource_id(id=68ad85a7463006c963799c02)'
      ].join('\n')
    );
  });

  it('formats concise change details for rename, move, ownership, collaborators, and dataset configs', () => {
    expect(
      formatAuditSummary({
        event: AuditEventEnum.CHANGE_MEMBER_NAME,
        metadata: { memberName: 'Old', newName: 'New' },
        t
      })
    ).toBe('account_team:audit_detail_rename(newName=New|oldName=Old)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.CHANGE_DEPARTMENT,
        metadata: { departmentName: 'Dept', oldName: 'OldDept', newName: 'NewDept' },
        t
      })
    ).toBe('account_team:audit_detail_rename(newName=NewDept|oldName=OldDept)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.CHANGE_DEPARTMENT,
        metadata: { departmentName: 'Dept' },
        t
      })
    ).toBe('-');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.CHANGE_DEPARTMENT,
        metadata: {
          departmentName: 'NewDept',
          newItemNames: ['common:name', 'common:Intro', 'account_team:dataset_config_item_avatar'],
          newItemValues: ['NewDept', 'Core infra', '']
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_update_fields(newItemNames=common:name|newItemValues=NewDept)',
        'account_team:audit_detail_update_fields(newItemNames=common:Intro|newItemValues=Core infra)',
        'account_team:audit_detail_update_fields(newItemNames=account_team:dataset_config_item_avatar|newItemValues=-)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_APP_INFO,
        metadata: {
          appName: 'Bot',
          newItemNames: ['common:name', 'common:Intro', 'account_team:dataset_config_item_avatar'],
          newItemValues: ['客服助手', '处理售后, 工单分流', '']
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_update_fields(newItemNames=common:name|newItemValues=客服助手)',
        'account_team:audit_detail_update_fields(newItemNames=common:Intro|newItemValues=处理售后, 工单分流)',
        'account_team:audit_detail_update_fields(newItemNames=account_team:dataset_config_item_avatar|newItemValues=-)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_SKILL,
        metadata: {
          skillName: 'SQL',
          newItemNames: ['common:name', 'common:Intro'],
          newItemValues: ['SQL 生成', '']
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_update_fields(newItemNames=common:name|newItemValues=SQL 生成)',
        'account_team:audit_detail_update_fields(newItemNames=common:Intro|newItemValues=-)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.RELOCATE_DEPARTMENT,
        metadata: {
          departmentName: 'Dept X',
          targetDepartmentName: 'Dept B'
        },
        t
      })
    ).toBe('account_team:audit_detail_move_to(target=Dept B)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.MOVE_APP,
        metadata: { appName: 'Bot', targetFolderName: 'Root' },
        t
      })
    ).toBe('account_team:audit_detail_move_to(target=Root)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_SKILL_COLLABORATOR,
        metadata: {
          skillName: 'Search',
          tmbList: ['Bob'],
          orgList: [],
          groupList: [],
          permission: String(ReadRoleVal)
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collaborator_member(value=Bob)',
        'account_team:audit_detail_collaborator_permissions(managePermission=✘|readPermission=✔|writePermission=✘)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_APP_COLLABORATOR,
        metadata: {
          appName: 'Bot',
          tmbList: ['Bob'],
          orgList: [],
          groupList: [],
          permission: String(ManageRoleVal)
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collaborator_member(value=Bob)',
        'account_team:audit_detail_collaborator_permissions(managePermission=✔|readPermission=✔|writePermission=✔)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: {
          datasetName: 'KB',
          changeItem: 'account_team:dataset_config_item_name',
          oldValue: 'A',
          newValue: 'B'
        },
        t
      })
    ).toBe(
      'account_team:audit_detail_dataset_config(changeItem=account_team:dataset_config_item_name|newValue=B|oldValue=A)'
    );

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: {
          datasetName: 'KB',
          changeItem: 'account_team:dataset_config_item_apiDatasetServer · apiServer.authorization'
        },
        t
      })
    ).toBe(
      'account_team:dataset_config_item_apiDatasetServer · account_team:dataset_config_field_apiDatasetServer_apiServer_authorization'
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.CREATE_COLLECTION,
        metadata: { collectionName: 'doc.pdf', datasetName: 'KB' },
        t
      })
    ).toBe('account_team:audit_detail_collection_dataset(datasetName=KB)');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [
          { datasetId: '68ad85a7463006c963799e10' },
          { collectionId: '68ad85a7463006c963799e11' }
        ],
        metadata: { targetResource: '产品手册.pdf', parentResource: '知识库 A' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_resource_type(type=account_team:audit_resource_type_collection)',
        'account_team:audit_detail_inherit_parent(parentResource=知识库 A)'
      ].join('\n')
    );
    expect(
      resolveAuditResources({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [
          { datasetId: '68ad85a7463006c963799e10' },
          { collectionId: '68ad85a7463006c963799e11' }
        ],
        metadata: { targetResource: '产品手册.pdf', parentResource: '知识库 A' }
      })
    ).toEqual([
      expect.objectContaining({
        type: AuditResourceTypeEnum.collection,
        name: '产品手册.pdf',
        href: '/dataset/detail?datasetId=68ad85a7463006c963799e10&currentTab=dataCard&collectionId=68ad85a7463006c963799e11'
      })
    ]);

    expect(
      formatAuditSummary({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [
          {
            type: AuditResourceTypeEnum.app,
            id: '68ad85a7463006c963799a01',
            name: '客服助手'
          }
        ],
        metadata: { targetResource: '客服助手', parentResource: '客服应用目录' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_resource_type(type=account_team:audit_resource_type_app)',
        'account_team:audit_detail_inherit_parent(parentResource=客服应用目录)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.ASSIGN_PERMISSION,
        resources: [
          {
            type: AuditResourceTypeEnum.department,
            id: '68ad85a7463006c963799e02',
            name: '基础架构部'
          }
        ],
        metadata: { objectName: '基础架构部', permission: '0' },
        t
      })
    ).toContain(
      'account_team:audit_detail_resource_type(type=account_team:audit_resource_type_department)\n'
    );
  });

  it('keeps invitation link out of resources and renders link name in summary', () => {
    for (const event of [AuditEventEnum.CREATE_INVITATION_LINK, AuditEventEnum.JOIN_TEAM]) {
      expect(
        resolveAuditResources({
          event,
          resources: [
            {
              type: 'invitationLink',
              id: 'link-1',
              name: '2026 研发部邀请'
            }
          ],
          metadata: { link: '2026 研发部邀请' }
        })
      ).toEqual([]);

      expect(
        formatAuditSummary({
          event,
          metadata: { link: '2026 研发部邀请' },
          t
        })
      ).toBe('account_team:audit_detail_invitation_link(link=2026 研发部邀请)');
    }
  });

  it('uses currentType for navigation link while keeping snapshot type in summary', () => {
    const folderId = '68ad85a7463006c963799f01';
    const resource = {
      type: AuditResourceTypeEnum.appFolder,
      currentType: AuditResourceTypeEnum.toolFolder,
      id: folderId,
      name: '共享目录'
    };

    expect(
      resolveAuditResources({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [resource],
        metadata: { targetResource: '共享目录', parentResource: '根目录' }
      })
    ).toEqual([
      expect.objectContaining({
        type: AuditResourceTypeEnum.appFolder,
        name: '共享目录',
        href: `/dashboard/tool?parentId=${folderId}`
      })
    ]);

    expect(
      formatAuditSummary({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [resource],
        metadata: { targetResource: '共享目录', parentResource: '根目录' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_resource_type(type=account_team:audit_resource_type_appFolder)',
        'account_team:audit_detail_inherit_parent(parentResource=根目录)'
      ].join('\n')
    );

    // 遇到未识别的 currentType 时保留有效快照，并回退到快照类型构造链接。
    expect(
      resolveAuditResources({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [
          {
            type: AuditResourceTypeEnum.appFolder,
            currentType: 'futureResourceType',
            id: folderId,
            name: '共享目录'
          }
        ],
        metadata: { targetResource: '共享目录', parentResource: '根目录' }
      })
    ).toEqual([
      expect.objectContaining({
        type: AuditResourceTypeEnum.appFolder,
        name: '共享目录',
        href: `/dashboard/agent?parentId=${folderId}`
      })
    ]);
  });

  it('formats structured summaries and resources for dataset collection audit events', () => {
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_CREATE,
        metadata: {
          collectionName: 'API 设计.pdf',
          objectType: 'common:core.dataset.file',
          location: '产品手册/技术文档'
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_resource_type(type=common:core.dataset.file)',
        'account_team:audit_detail_collection_location(location=产品手册/技术文档)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
        metadata: {
          oldName: '旧名称',
          newName: '新名称'
        },
        t
      })
    ).toBe('account_team:audit_detail_rename(newName=新名称|oldName=旧名称)');

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
        metadata: {
          oldPath: '产品手册/旧目录/API 设计.pdf',
          newPath: '产品手册/新目录/API 设计.pdf'
        },
        t
      })
    ).toBe(
      'account_team:audit_detail_rename(newName=产品手册/新目录/API 设计.pdf|oldName=产品手册/旧目录/API 设计.pdf)'
    );

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD,
        metadata: { tagName: '已审核' },
        t
      })
    ).toBe('account_team:audit_detail_dataset_tag(tagName=已审核)');

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_PERMISSION_INHERITANCE_RESUME,
        metadata: {
          parentResource: '技术文档'
        },
        t
      })
    ).toBe('account_team:audit_detail_inherit_parent(parentResource=技术文档)');

    for (const event of [
      DatasetAuditEventEnum.DATASET_COLLECTION_ENABLE,
      DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE,
      DatasetAuditEventEnum.DATASET_COLLECTION_SOURCE_READ,
      DatasetAuditEventEnum.DATASET_COLLECTION_QA_EXPORT,
      DatasetAuditEventEnum.DATASET_COLLECTION_SYNC
    ]) {
      expect(
        formatAuditSummary({
          event,
          metadata: {},
          t
        })
      ).toBe('-');
      expect(
        resolveAuditResources({
          event,
          metadata: { datasetName: '产品手册', collectionName: 'API 设计.pdf' }
        })
      ).toEqual([
        expect.objectContaining({
          type: AuditResourceTypeEnum.collection,
          name: 'API 设计.pdf'
        })
      ]);
    }
  });

  it('places live datasetName or deleted dataset notice first in collection detail summary while keeping resource column collection-only', () => {
    const liveCollectionResource = {
      type: AuditResourceTypeEnum.collection,
      id: '68ad85a7463006c963799c01',
      datasetId: '68ad85a7463006c963799b01',
      name: '接入指南.pdf',
      datasetName: '产品手册（最新）'
    };
    const deletedDatasetCollectionResource = {
      type: AuditResourceTypeEnum.collection,
      id: '68ad85a7463006c963799c01',
      datasetId: '68ad85a7463006c963799b01',
      name: '接入指南.pdf',
      deleted: true,
      datasetDeleted: true
    };

    const presented = resolveAuditResources({
      event: DatasetAuditEventEnum.DATASET_COLLECTION_SYNC,
      resources: [liveCollectionResource]
    });
    expect(presented).toHaveLength(1);
    expect(presented[0]).toMatchObject({
      type: AuditResourceTypeEnum.collection,
      name: '接入指南.pdf',
      href: '/dataset/detail?datasetId=68ad85a7463006c963799b01&currentTab=dataCard&collectionId=68ad85a7463006c963799c01'
    });

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_SYNC,
        resources: [liveCollectionResource],
        t
      })
    ).toBe('account_team:audit_detail_collection_dataset(datasetName=产品手册（最新）)');

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_SYNC,
        resources: [deletedDatasetCollectionResource],
        t
      })
    ).toBe(
      'account_team:audit_detail_collection_dataset(datasetName=account_team:audit_detail_dataset_deleted)'
    );

    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD,
        resources: [liveCollectionResource],
        metadata: { tagName: '已审核' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collection_dataset(datasetName=产品手册（最新）)',
        'account_team:audit_detail_dataset_tag(tagName=已审核)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_COLLECTION,
        resources: [{ ...liveCollectionResource, deleted: true }],
        metadata: { collectionName: '接入指南.pdf' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collection_dataset(datasetName=产品手册（最新）)',
        'account_team:audit_detail_resource_id(id=68ad85a7463006c963799c01)'
      ].join('\n')
    );

    // 已有 metadata.datasetName 的旧集合删除日志保留操作时的知识库名，不被实时改名或删除提示覆盖。
    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_COLLECTION,
        resources: [deletedDatasetCollectionResource],
        metadata: { datasetName: '历史知识库快照', collectionName: '接入指南.pdf' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collection_dataset(datasetName=历史知识库快照)',
        'account_team:audit_detail_resource_id(id=68ad85a7463006c963799c01)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [liveCollectionResource],
        metadata: { parentResource: '产品手册（最新）' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_resource_type(type=account_team:audit_resource_type_collection)',
        'account_team:audit_detail_collection_dataset(datasetName=产品手册（最新）)',
        'account_team:audit_detail_inherit_parent(parentResource=产品手册（最新）)'
      ].join('\n')
    );

    const deletedNamedDash = resolveAuditResources({
      event: AuditEventEnum.DELETE_DATASET,
      resources: [
        {
          type: AuditResourceTypeEnum.dataset,
          id: '68ad85a7463006c963799b02',
          name: '-',
          deleted: true
        }
      ]
    });
    expect(deletedNamedDash[0].name).toBe('-');
    expect(deletedNamedDash[0].nameMissing).toBeUndefined();
    expect(formatAuditResourcesText(deletedNamedDash, t)).toBe('-');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.LOGIN,
        metadata: { ip: '203.0.113.50', region: '中国，浙江省，杭州市' },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_login_ip(ip=203.0.113.50)',
        'account_team:audit_detail_login_region(region=中国，浙江省，杭州市)'
      ].join('\n')
    );
    expect(
      formatAuditSummary({
        event: AuditEventEnum.LOGIN,
        metadata: { ip: '127.0.0.1' },
        t
      })
    ).toBe('account_team:audit_detail_login_ip(ip=127.0.0.1)');
    expect(
      formatAuditSummary({
        event: AuditEventEnum.LOGIN,
        metadata: {},
        t
      })
    ).toBe('-');
  });

  it('formats team model, model collaborator, and channel audit events', () => {
    expect(
      resolveAuditResourceAvatar({
        type: AuditResourceTypeEnum.model,
        id: '68ad85a7463006c963799a01',
        name: 'Team GPT'
      })
    ).toBe('common/model');
    expect(
      resolveAuditResourceAvatar({
        type: AuditResourceTypeEnum.modelChannel,
        id: '9',
        name: 'Team Channel'
      })
    ).toBe('common/link');

    expect(
      resolveAuditResources({
        event: AuditEventEnum.DELETE_MODEL,
        resources: [
          {
            type: AuditResourceTypeEnum.model,
            id: '68ad85a7463006c963799a01',
            name: 'Team GPT'
          }
        ]
      })[0]
    ).toMatchObject({ deleted: true, avatar: 'common/model' });

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_MODEL_ORDER,
        metadata: {},
        t
      })
    ).toBe('-');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_MODEL_COLLABORATOR,
        metadata: {
          orgList: ['研发部'],
          groupList: ['AI 组'],
          tmbList: ['Alice']
        },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_collaborator_org(value=研发部)',
        'account_team:audit_detail_collaborator_group(value=AI 组)',
        'account_team:audit_detail_collaborator_member(value=Alice)'
      ].join('\n')
    );

    expect(
      formatAuditSummary({
        event: AuditEventEnum.UPDATE_MODEL_COLLABORATOR,
        metadata: { orgList: [], groupList: [], tmbList: [], empty: true },
        t
      })
    ).toBe('account_team:audit_detail_model_collaborator_cleared');

    expect(
      formatAuditSummary({
        event: AuditEventEnum.DELETE_MODEL_CHANNEL,
        metadata: { channelIds: ['9'], affectedModelCount: 2 },
        t
      })
    ).toBe(
      [
        'account_team:audit_detail_channel_id(id=9)',
        'account_team:audit_detail_channel_affected_models(count=2)'
      ].join('\n')
    );
  });

  it('handles unknown event names, prototype keys, and unknown resource types without throwing or generating broken links', () => {
    const id = '68ad85a7463006c963799a05';
    const presented = resolveAuditResources({
      event: 'unknown',
      resources: [
        { type: 'futureWidget', id, name: 'Future Widget' },
        {
          type: 'futureWidget',
          currentType: AuditResourceTypeEnum.app,
          id: 'demo',
          name: 'Example',
          avatar: '/future-widget.png'
        },
        {
          type: AuditResourceTypeEnum.collection,
          id,
          datasetId: '68ad85a7463006c963799a06',
          name: 'spec.pdf',
          collectionType: 'future_collection_type'
        }
      ]
    });

    expect(presented).toEqual([
      {
        key: `unknown:${id}:0`,
        type: 'unknown',
        name: 'Future Widget',
        avatar: undefined,
        href: undefined
      },
      {
        key: 'unknown:demo:1',
        type: 'unknown',
        name: 'Example',
        avatar: undefined,
        href: undefined
      },
      expect.objectContaining({
        type: AuditResourceTypeEnum.collection,
        name: 'spec.pdf',
        href: `/dataset/detail?datasetId=68ad85a7463006c963799a06&currentTab=dataCard&collectionId=${id}`
      })
    ]);
    expect(presented[2]?.avatar).toBeTruthy();

    // 直接传入已归一化的 unknown 快照 + 已知 currentType 时同样禁止借用图标与站内链接
    const unknownWithKnownLiveType = {
      type: 'unknown' as const,
      currentType: AuditResourceTypeEnum.app,
      id: 'demo',
      name: 'Example',
      avatar: '/future-widget.png'
    };
    expect(resolveAuditResourceAvatar(unknownWithKnownLiveType)).toBeUndefined();
    expect(resolveAuditResourceHref(unknownWithKnownLiveType)).toBeUndefined();

    // 已知快照类型携带已知 currentType 时仍按实时类型解析图标与路由
    const knownWithLiveType = resolveAuditResources({
      event: AuditEventEnum.UPDATE_APP_INFO,
      resources: [
        {
          type: AuditResourceTypeEnum.app,
          currentType: AuditResourceTypeEnum.tool,
          id: 'demo',
          name: 'Converted Tool'
        }
      ]
    });
    expect(knownWithLiveType).toEqual([
      {
        key: 'app:demo:0',
        type: AuditResourceTypeEnum.app,
        name: 'Converted Tool',
        avatar: 'core/app/type/pluginFill',
        href: '/app/detail?appId=demo'
      }
    ]);

    expect(formatAuditSummary({ event: 'unknown', metadata: { foo: 'bar' }, t })).toBe(
      '{"foo":"bar"}'
    );
    expect(formatAuditSummary({ event: 'toString', metadata: { foo: 'bar' }, t })).toBe(
      '{"foo":"bar"}'
    );
    expect(
      formatAuditSummary({
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
        resources: [
          {
            type: 'futureWidget',
            currentType: AuditResourceTypeEnum.app,
            id: 'demo',
            name: 'Example'
          }
        ],
        metadata: { parentResource: 'Root' },
        t
      })
    ).toBe('account_team:audit_detail_inherit_parent(parentResource=Root)');
  });

  it('distinguishes tool secret rotation, collaborator replacement, and share clearing in audit summary', () => {
    const shareB = formatAuditSummary({
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      metadata: {
        secretName: 'review',
        pluginId: 'searxng',
        rotatedSecret: false,
        collaboratorsUpdated: true,
        sharedCount: 1,
        tmbList: ['member-b']
      },
      t
    });
    const shareC = formatAuditSummary({
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      metadata: {
        secretName: 'review',
        pluginId: 'searxng',
        rotatedSecret: false,
        collaboratorsUpdated: true,
        sharedCount: 1,
        tmbList: ['member-c']
      },
      t
    });
    const cleared = formatAuditSummary({
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      metadata: {
        secretName: 'review',
        pluginId: 'searxng',
        rotatedSecret: false,
        collaboratorsUpdated: true,
        sharedCount: 0
      },
      t
    });
    const rotated = formatAuditSummary({
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      metadata: {
        secretName: 'review',
        pluginId: 'searxng',
        rotatedSecret: true,
        collaboratorsUpdated: false
      },
      t
    });

    expect(shareB).not.toBe(shareC);
    expect(shareB).toContain('member-b');
    expect(shareC).toContain('member-c');
    expect(cleared).toContain('account_team:audit_detail_tool_secret_share_cleared');
    expect(rotated).toContain('account_team:audit_detail_tool_secret_rotated');
  });

  it('registers and formats INSTALL_TEAM_PLUGIN audit events', () => {
    expect(auditLogMap[AuditEventEnum.INSTALL_TEAM_PLUGIN].typeLabel).toBe(
      'account_team:install_team_plugin'
    );
    expect(
      formatAuditSummary({
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        metadata: { pluginId: 'weather', version: '1.0.1' },
        t
      })
    ).toBe('weather · 1.0.1');
    expect(
      formatAuditSummary({
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        metadata: {},
        t
      })
    ).toBe('-');
  });
});

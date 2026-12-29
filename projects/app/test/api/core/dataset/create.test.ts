import { findDatasetRawDoc } from '@test/utils/datasetModelIssueFixture';
import {
  getSystemInstanceConfig,
  publishSystemInstanceConfigSnapshot
} from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { getTestInstanceConfig, setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';

import { addModelTestModel, getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import createHandler from '@/pages/api/core/dataset/create';
import folderCreateHandler from '@/pages/api/core/dataset/folder/create';
import {
  CreateDatasetBodySchema,
  type CreateDatasetBody,
  type CreateDatasetResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import {
  findResourcePermissionDocs,
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { getFakeUsers, getRootUser, getUser } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { Call } from '@test/utils/request';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import * as externalDatasetPluginProvider from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';
import * as externalDatasetService from '@fastgpt/service/core/dataset/externalDataset/service';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import * as memberWriteBarrierService from '@fastgpt/service/support/user/memberWriteBarrier';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';

describe('create dataset', () => {
  it('initializes issues for the selected model slots at creation', async () => {
    const owner = await getRootUser();
    const models = getCachedSystemModelHandle()!.getAllModels();
    onTestFinished(() => setModelTestSnapshot({ models }));
    const model = {
      ...getModelTestDefaults().llm!,
      modelId: createEntityId(),
      model: 'dataset-create-deprecating-model',
      isUpcomingDeprecation: true
    };
    addModelTestModel(model);
    const result = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: owner,
        body: {
          name: 'new-model-issue',
          type: DatasetTypeEnum.dataset,
          intro: '',
          agentModelId: model.modelId,
          vlmModelId: null
        }
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(200);
    expect((await findDatasetRawDoc(result.data))?.modelIssues).toEqual([
      { modelId: model.modelId, slot: 'agent', status: 'upcoming_deprecation' }
    ]);
  });

  it.each([undefined, null, '', '   '])(
    'only inherits the default VLM when its reference is omitted (%s)',
    async (vlmModelId) => {
      const users = await getFakeUsers(1);
      const owner = users.members[0];
      await insertResourcePermissionDoc({
        resourceType: 'team',
        teamId: owner.teamId,
        resourceId: null,
        tmbId: owner.tmbId,
        permission: TeamDatasetCreatePermissionVal
      });
      const previousDefaults = getModelTestDefaults();
      setModelTestSnapshot({
        defaultModels: {
          ...previousDefaults,
          datasetImageLLM: {
            ...previousDefaults.llm!,
            config: { ...previousDefaults.llm!.config, vision: true }
          }
        }
      });
      try {
        const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
          createHandler,
          {
            auth: owner,
            body: {
              name: 'optional-vision',
              intro: '',
              avatar: '',
              type: DatasetTypeEnum.dataset,
              vlmModelId
            }
          }
        );
        expect(res.code).toBe(200);
        const dataset = await injectRepo(DatasetRepoToken).findById({ id: res.data });
        expect(dataset?.vlmModelId).toBe(
          vlmModelId === undefined ? previousDefaults.llm!.modelId : undefined
        );
      } finally {
        setModelTestSnapshot({ defaultModels: previousDefaults });
      }
    }
  );

  it('does not restore a legacy VLM name when the canonical selection is explicitly unset', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: owner.teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });
    const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: owner,
        body: {
          name: 'unset-vision',
          intro: '',
          avatar: '',
          type: DatasetTypeEnum.dataset,
          vlmModelId: '',
          vlmModel: 'deleted-legacy'
        }
      }
    );
    expect(res.code).toBe(200);
    const row = await injectRepo(DatasetRepoToken).findModelReplacementRow({
      teamId: owner.teamId,
      datasetId: res.data
    });
    expect(row).not.toBeNull();
    // 读模型会把显式 null 归一为 undefined，使用 CAS 槽位状态区分缺失字段与 null。
    expect(row?.vlmModelIdCas).toEqual({ kind: 'missing' });
  });
  it('rejects permissionSync when creating a folder', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: owner.teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: owner,
        body: {
          name: 'managed-folder',
          intro: '',
          avatar: '',
          type: DatasetTypeEnum.folder,
          apiDatasetServer: {
            apiServer: { baseUrl: 'https://example.com' },
            permissionSync: true
          }
        }
      }
    );

    expect(res.code).not.toBe(200);
    expect(
      (
        await injectRepo(DatasetRepoToken).listActiveForList({
          teamId: owner.teamId,
          access: { kind: 'all' },
          parentScope: { kind: 'any' },
          searchKey: 'managed-folder'
        })
      ).filter((item) => item.name === 'managed-folder')
    ).toHaveLength(0);
  });

  it('should return 200 when create dataset success', async () => {
    const users = await getFakeUsers(2);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: users.members[0].teamId,
      resourceId: null,
      tmbId: users.members[0].tmbId,
      permission: TeamDatasetCreatePermissionVal
    });
    const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: users.members[0],
        body: {
          name: 'folder',
          intro: 'intro',
          avatar: 'avatar',
          type: DatasetTypeEnum.folder
        }
      }
    );
    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const folderId = res.data as string;

    const res2 = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: users.members[0],
        body: {
          name: 'test',
          intro: 'intro',
          avatar: 'avatar',
          type: DatasetTypeEnum.dataset,
          parentId: folderId
        }
      }
    );

    expect(res2.error).toBeUndefined();
    expect(res2.code).toBe(200);
  });
});

describe('generic dataset creation quota', () => {
  it('applies a newly published folder limit to both creation routes', async () => {
    const owner = await getRootUser();
    const originalSnapshot = getTestInstanceConfig();
    const publishLimit = (datasetFolderMaxAmount: number) => {
      publishSystemInstanceConfigSnapshot({
        snapshot: {
          ...originalSnapshot,
          resource: { ...originalSnapshot.resource, datasetFolderMaxAmount }
        }
      });
    };
    const createGenericFolder = (name: string) =>
      Call(createHandler, {
        auth: owner,
        body: { name, intro: '', type: DatasetTypeEnum.folder }
      });
    const createDedicatedFolder = (name: string) =>
      Call(folderCreateHandler, { auth: owner, body: { name, intro: '' } });

    try {
      publishLimit(0);
      expect((await createGenericFolder('generic-denied')).error).toBe(
        TeamErrEnum.datasetFolderAmountNotEnough
      );
      expect((await createDedicatedFolder('dedicated-denied')).error).toBe(
        TeamErrEnum.datasetFolderAmountNotEnough
      );
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(0);

      publishLimit(1);
      const allowed = await createGenericFolder('generic-allowed');
      expect(allowed.code).toBe(200);
      expect((await injectRepo(DatasetRepoToken).findById({ id: allowed.data }))?.type).toBe(
        DatasetTypeEnum.folder
      );
      expect((await createDedicatedFolder('dedicated-overflow')).error).toBe(
        TeamErrEnum.datasetFolderAmountNotEnough
      );
      expect((await createGenericFolder('generic-overflow')).error).toBe(
        TeamErrEnum.datasetFolderAmountNotEnough
      );
      expect(
        await injectRepo(DatasetRepoToken).count({
          teamId: String(owner.teamId),
          type: DatasetTypeEnum.folder
        })
      ).toBe(1);
    } finally {
      publishSystemInstanceConfigSnapshot({ snapshot: originalSnapshot });
    }
  });

  it('enforces the dataset license quota for datasets while allowing folders on both routes', async () => {
    const owner = await getRootUser();
    await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'existing-dataset',
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        type: DatasetTypeEnum.dataset
      }
    });
    const originalLicense = getSystemInstanceConfig().license.data;

    try {
      getSystemInstanceConfig().license.data = { maxDatasets: 1 } as ReturnType<
        typeof getSystemInstanceConfig
      >['license']['data'];
      const dataset = await Call(createHandler, {
        auth: owner,
        body: { name: 'denied-dataset', intro: '', type: DatasetTypeEnum.dataset }
      });
      const genericFolder = await Call(createHandler, {
        auth: owner,
        body: { name: 'generic-folder', intro: '', type: DatasetTypeEnum.folder }
      });
      const dedicatedFolder = await Call(folderCreateHandler, {
        auth: owner,
        body: { name: 'dedicated-folder', intro: '' }
      });

      expect(dataset.error).toBe(SystemErrEnum.licenseDatasetAmountLimit);
      expect(genericFolder.code).toBe(200);
      expect(dedicatedFolder.code).toBe(200);
      expect(
        await injectRepo(DatasetRepoToken).count({
          teamId: String(owner.teamId),
          type: DatasetTypeEnum.folder
        })
      ).toBe(2);
    } finally {
      getSystemInstanceConfig().license.data = originalLicense;
    }
  });
});

describe('create dataset inheritPermission', () => {
  it('parses an omitted inheritPermission as true', () => {
    expect(
      CreateDatasetBodySchema.parse({
        name: 'folder',
        intro: '',
        type: DatasetTypeEnum.folder
      }).inheritPermission
    ).toBe(true);
  });

  /** 父级 folder + 一个 read 协作者：子级是否合并父级快照可以直接观察。 */
  const setupParentFolder = async () => {
    const users = await getFakeUsers(2);
    const [owner, collaborator] = users.members;
    const teamId = users.owner.teamId;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });
    const parent = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'parent-folder',
        type: DatasetTypeEnum.folder,
        teamId: String(teamId),
        tmbId: String(owner.tmbId)
      }
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId,
        resourceId: parent._id,
        tmbId: owner.tmbId,
        permission: OwnerRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId,
        resourceId: parent._id,
        tmbId: collaborator.tmbId,
        permission: ReadRoleVal
      }
    ]);
    return { owner, collaborator, teamId, parent };
  };

  /** dataset ACL 快照的可比较形式（协作者 + 权限位）。 */
  const datasetPermissions = async ({
    teamId,
    datasetId
  }: {
    teamId: string;
    datasetId: string;
  }) => {
    const rows = await findResourcePermissionDocs({
      resourceType: PerResourceTypeEnum.dataset,
      teamId,
      resourceId: datasetId
    });
    return rows.map((row) => `${String(row.tmbId)}:${row.permission}`).sort();
  };

  const createChild = async ({
    owner,
    parentId,
    type,
    inheritPermission
  }: {
    owner: parseHeaderCertRet;
    parentId: string;
    type: DatasetTypeEnum;
    inheritPermission?: boolean;
  }) => {
    const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: owner,
        body: { name: 'child', intro: '', avatar: '', type, parentId, inheritPermission }
      }
    );
    return { res, dataset: await injectRepo(DatasetRepoToken).findById({ id: res.data }) };
  };

  it('inherits the parent snapshot when inheritPermission is omitted', async () => {
    const { owner, collaborator, teamId, parent } = await setupParentFolder();

    const { res, dataset } = await createChild({
      owner,
      parentId: String(parent._id),
      type: DatasetTypeEnum.folder
    });

    expect(res.code).toBe(200);
    expect(dataset?.inheritPermission).toBe(true);
    await expect(datasetPermissions({ teamId, datasetId: String(dataset?._id) })).resolves.toEqual(
      [
        `${String(owner.tmbId)}:${OwnerRoleVal}`,
        `${String(collaborator.tmbId)}:${ReadRoleVal}`
      ].sort()
    );
  });

  it('writes only the owner snapshot for an independent folder', async () => {
    const { owner, teamId, parent } = await setupParentFolder();

    const { res, dataset } = await createChild({
      owner,
      parentId: String(parent._id),
      type: DatasetTypeEnum.folder,
      inheritPermission: false
    });

    expect(res.code).toBe(200);
    expect(dataset?.inheritPermission).toBe(false);
    await expect(datasetPermissions({ teamId, datasetId: String(dataset?._id) })).resolves.toEqual([
      `${String(owner.tmbId)}:${OwnerRoleVal}`
    ]);
  });

  // 普通知识库与 folder 一致：非 folder 类型同样写入并生效。
  it('writes only the owner snapshot for an independent dataset', async () => {
    const { owner, teamId, parent } = await setupParentFolder();

    const { res, dataset } = await createChild({
      owner,
      parentId: String(parent._id),
      type: DatasetTypeEnum.dataset,
      inheritPermission: false
    });

    expect(res.code).toBe(200);
    expect(dataset?.inheritPermission).toBe(false);
    await expect(datasetPermissions({ teamId, datasetId: String(dataset?._id) })).resolves.toEqual([
      `${String(owner.tmbId)}:${OwnerRoleVal}`
    ]);
  });

  it('inherits the parent snapshot for a dataset when inheritPermission is omitted', async () => {
    const { owner, collaborator, teamId, parent } = await setupParentFolder();

    const { res, dataset } = await createChild({
      owner,
      parentId: String(parent._id),
      type: DatasetTypeEnum.dataset
    });

    expect(res.code).toBe(200);
    expect(dataset?.inheritPermission).toBe(true);
    await expect(datasetPermissions({ teamId, datasetId: String(dataset?._id) })).resolves.toEqual(
      [
        `${String(owner.tmbId)}:${OwnerRoleVal}`,
        `${String(collaborator.tmbId)}:${ReadRoleVal}`
      ].sort()
    );
  });
});

describe('generic dataset creation parent checks', () => {
  it('rejects a foreign-team ancestor behind an authorized parent folder', async () => {
    const { owner } = await getFakeUsers(1);
    const foreign = await getUser('foreign-team-owner');
    const ancestor = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'foreign-ancestor',
        type: DatasetTypeEnum.folder,
        teamId: String(foreign.teamId),
        tmbId: String(foreign.tmbId)
      }
    });
    const parent = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'local-parent',
        type: DatasetTypeEnum.folder,
        parentId: ancestor._id,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      }
    });
    const result = await Call(createHandler, {
      auth: owner,
      body: {
        name: 'invalid-child',
        intro: '',
        type: DatasetTypeEnum.dataset,
        parentId: String(parent._id)
      }
    });
    expect(result.error).toBe(CommonErrEnum.invalidParams);
    expect(
      (
        await injectRepo(DatasetRepoToken).listActiveForList({
          teamId: owner.teamId,
          access: { kind: 'all' },
          parentScope: { kind: 'any' },
          searchKey: 'invalid-child'
        })
      ).filter((item) => item.name === 'invalid-child')
    ).toHaveLength(0);
  });

  it('enforces folder depth at the boundary and permits a dataset in the deepest folder', async () => {
    const { owner } = await getFakeUsers(1);
    const ids: string[] = [];
    for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth - 1; i++) {
      const folder = await injectRepo(DatasetRepoToken).create({
        data: {
          name: `level-${i}`,
          type: DatasetTypeEnum.folder,
          parentId: ids.at(-1) ?? null,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        }
      });
      ids.push(String(folder._id));
    }
    const last = await Call(createHandler, {
      auth: owner,
      body: { name: 'last', intro: '', type: DatasetTypeEnum.folder, parentId: ids.at(-1) }
    });
    expect(last.code).toBe(200);
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: last.data }))?.ancestorIds?.map(String)
    ).toEqual(ids);
    const overflow = await Call(createHandler, {
      auth: owner,
      body: { name: 'overflow', intro: '', type: DatasetTypeEnum.folder, parentId: last.data }
    });
    expect(overflow.error).toBe(CommonErrEnum.folderDepthLimit);
    expect(
      (
        await injectRepo(DatasetRepoToken).listActiveForList({
          teamId: owner.teamId,
          access: { kind: 'all' },
          parentScope: { kind: 'any' },
          searchKey: 'overflow'
        })
      ).filter((item) => item.name === 'overflow')
    ).toHaveLength(0);
    const leaf = await Call(createHandler, {
      auth: owner,
      body: { name: 'leaf', intro: '', type: DatasetTypeEnum.dataset, parentId: last.data }
    });
    expect(leaf.code).toBe(200);
    const historical = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'historical-deep-folder',
        type: DatasetTypeEnum.folder,
        parentId: last.data,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      }
    });
    const deepLeaf = await Call(createHandler, {
      auth: owner,
      body: {
        name: 'invalid-deep-leaf',
        intro: '',
        type: DatasetTypeEnum.dataset,
        parentId: String(historical._id)
      }
    });
    expect(deepLeaf.error).toBe(CommonErrEnum.folderDepthLimit);
    expect(
      (
        await injectRepo(DatasetRepoToken).listActiveForList({
          teamId: owner.teamId,
          access: { kind: 'all' },
          parentScope: { kind: 'any' },
          searchKey: 'invalid-deep-leaf'
        })
      ).filter((item) => item.name === 'invalid-deep-leaf')
    ).toHaveLength(0);
  });

  it.each([DatasetTypeEnum.folder, DatasetTypeEnum.dataset])(
    'rejects a dataset as the parent of %s',
    async (type) => {
      const { owner } = await getFakeUsers(1);
      const parent = await injectRepo(DatasetRepoToken).create({
        data: {
          name: 'leaf-parent',
          type: DatasetTypeEnum.dataset,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        }
      });
      const res = await Call(createHandler, {
        auth: owner,
        body: { name: 'invalid', intro: '', type, parentId: String(parent._id) }
      });
      expect(res.error).toBe(CommonErrEnum.invalidParams);
      expect(
        await injectRepo(DatasetRepoToken).listByParent({
          teamId: owner.teamId,
          parentId: parent._id
        })
      ).toHaveLength(0);
    }
  );

  it.each(['audioModelId', 'videoModelId'] as const)(
    'rejects binding %s on community edition',
    async (field) => {
      const { owner } = await getFakeUsers(1);
      await insertResourcePermissionDoc({
        resourceType: 'team',
        teamId: owner.teamId,
        resourceId: null,
        tmbId: owner.tmbId,
        permission: TeamDatasetCreatePermissionVal
      });
      setTestLicenseActive(false);
      try {
        const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
          createHandler,
          {
            auth: owner,
            body: {
              name: `community-${field}`,
              intro: '',
              avatar: '',
              type: DatasetTypeEnum.dataset,
              [field]: getModelTestDefaults().llm!.modelId
            }
          }
        );
        expect(res.error).toBe(CommonErrEnum.unAuthFile);
      } finally {
        setTestLicenseActive(true);
      }
    }
  );

  it('creates externalDataset without local models while preparing plugin config outside member write barrier', async () => {
    const {
      members: [member]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const models = getCachedSystemModelHandle()!.getAllModels();
    onTestFinished(() => {
      setModelTestSnapshot({ models });
      vi.restoreAllMocks();
    });
    // 清空全部本地模型，验证外部只读知识库创建不依赖本地向量/文本/视觉模型。
    setModelTestSnapshot({ models: [] });

    vi.spyOn(externalDatasetPluginProvider, 'getExternalDatasetPluginDetail').mockResolvedValue({
      pluginId: 'dify',
      type: 'externalDataset',
      version: '1.0.0',
      icon: 'https://example.com/dify.svg',
      supportedEvents: ['search', 'validate', 'listDatasets'],
      secretSchema: {
        type: 'object',
        required: ['baseUrl', 'apiKey'],
        properties: {
          baseUrl: { type: 'string' },
          apiKey: { type: 'string', isSecret: true }
        }
      }
    } as Awaited<ReturnType<typeof externalDatasetPluginProvider.getExternalDatasetPluginDetail>>);

    const events: string[] = [];
    const origPrepare = externalDatasetService.prepareExternalDatasetConfigForSave;
    vi.spyOn(externalDatasetService, 'prepareExternalDatasetConfigForSave').mockImplementation(
      async (params) => {
        events.push('prepareExternalDataset');
        return origPrepare(params);
      }
    );
    const origBarrier = memberWriteBarrierService.withMemberResourceWriteBarrier;
    vi.spyOn(memberWriteBarrierService, 'withMemberResourceWriteBarrier').mockImplementation(
      async (params) => {
        events.push('barrier:enter');
        try {
          return await origBarrier(params);
        } finally {
          events.push('barrier:exit');
        }
      }
    );
    const origQuotaLock = teamLimit.withTeamResourceQuotaLock;
    vi.spyOn(teamLimit, 'withTeamResourceQuotaLock').mockImplementation(async (params, fn) => {
      events.push('quota:enter');
      return origQuotaLock(params, fn);
    });

    const res = await Call<CreateDatasetBody, Record<string, never>, CreateDatasetResponse>(
      createHandler,
      {
        auth: member,
        body: {
          name: 'External Dify KB',
          intro: 'Read-only Dify',
          type: DatasetTypeEnum.externalDataset,
          externalDatasetConfig: {
            pluginId: 'dify',
            remoteDatasetId: 'kb-remote-1',
            remoteDatasetName: 'Remote KB 1',
            secrets: {
              baseUrl: 'https://dify.example.com/v1',
              apiKey: 'sk-plain-secret'
            }
          }
        }
      }
    );

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    expect(events.indexOf('prepareExternalDataset')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('barrier:enter')).toBeGreaterThan(
      events.indexOf('prepareExternalDataset')
    );
    expect(events.indexOf('quota:enter')).toBeGreaterThan(events.indexOf('barrier:enter'));

    const created = await injectRepo(DatasetRepoToken).findById({ id: res.data });
    expect(created?.type).toBe(DatasetTypeEnum.externalDataset);
    expect(created?.avatar).toBe('https://example.com/dify.svg');
    expect(created?.vectorModel).toBeUndefined();
    expect(created?.agentModel).toBeUndefined();
    expect(created?.collectionPermissionEnabled).not.toBe(true);
    expect(created?.externalDatasetConfig?.pluginId).toBe('dify');
    expect(created?.externalDatasetConfig?.remoteDatasetId).toBe('kb-remote-1');
    expect(created?.externalDatasetConfig?.secrets?.apiKey).not.toBe('sk-plain-secret');

    const collaborators = await findResourcePermissionDocs({
      teamId: member.teamId,
      resourceType: PerResourceTypeEnum.dataset,
      resourceId: res.data
    });
    expect(collaborators.some((item) => String(item.tmbId) === member.tmbId)).toBe(true);
  });

  it('drains in-flight externalDataset creation on member leave and blocks late regular/external creation', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId,
      resourceId: null,
      tmbId: leaving.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    vi.spyOn(externalDatasetPluginProvider, 'getExternalDatasetPluginDetail').mockResolvedValue({
      pluginId: 'dify',
      type: 'externalDataset',
      version: '1.0.0',
      icon: 'https://example.com/dify.svg',
      supportedEvents: ['search', 'validate', 'listDatasets'],
      secretSchema: {
        type: 'object',
        required: ['baseUrl', 'apiKey'],
        properties: {
          baseUrl: { type: 'string' },
          apiKey: { type: 'string', isSecret: true }
        }
      }
    } as Awaited<ReturnType<typeof externalDatasetPluginProvider.getExternalDatasetPluginDetail>>);

    const origRunInTx = dalTransaction.runInTransaction;
    const enteredTx = Promise.withResolvers<void>();
    const releaseTx = Promise.withResolvers<void>();
    let pausedFirstCreate = false;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(async (fn, opts) => {
        if (!pausedFirstCreate && opts?.repos?.includes(DatasetRepoToken)) {
          pausedFirstCreate = true;
          return origRunInTx(async (tx) => {
            enteredTx.resolve();
            await releaseTx.promise;
            return fn(tx);
          }, opts);
        }
        return origRunInTx(fn, opts);
      });

    // 1. 离队成员在途创建外部库进入写屏障后暂停于落库前。
    const inFlightExternalPromise = Call<
      CreateDatasetBody,
      Record<string, never>,
      CreateDatasetResponse
    >(createHandler, {
      auth: leaving,
      body: {
        name: 'In-Flight External KB',
        intro: '',
        type: DatasetTypeEnum.externalDataset,
        externalDatasetConfig: {
          pluginId: 'dify',
          remoteDatasetId: 'kb-in-flight',
          secrets: {
            baseUrl: 'https://dify.example.com/v1',
            apiKey: 'sk-in-flight'
          }
        }
      }
    });
    await enteredTx.promise;

    // 2. 并发触发离队交接：等待在途外部库落库后接管，同时立即阻断后续迟到的普通库与外部库创建。
    const leavePromise = transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });

    await vi.waitFor(async () => {
      await expect(
        memberWriteBarrierService.withMemberResourceWriteBarrier({
          teamId,
          tmbId: leaving.tmbId,
          fn: async () => 'probe'
        })
      ).rejects.toBe(TeamErrEnum.userNotActive);
    });

    const lateRegularRes = await Call<
      CreateDatasetBody,
      Record<string, never>,
      CreateDatasetResponse
    >(createHandler, {
      auth: leaving,
      body: {
        name: 'Blocked Late Regular KB',
        intro: '',
        type: DatasetTypeEnum.dataset
      }
    });
    expect(lateRegularRes.error).toBe(TeamErrEnum.userNotActive);

    const lateExternalRes = await Call<
      CreateDatasetBody,
      Record<string, never>,
      CreateDatasetResponse
    >(createHandler, {
      auth: leaving,
      body: {
        name: 'Blocked Late External KB',
        intro: '',
        type: DatasetTypeEnum.externalDataset,
        externalDatasetConfig: {
          pluginId: 'dify',
          remoteDatasetId: 'kb-late',
          secrets: {
            baseUrl: 'https://dify.example.com/v1',
            apiKey: 'sk-late'
          }
        }
      }
    });
    expect(lateExternalRes.error).toBe(TeamErrEnum.userNotActive);

    // 3. 放行在途外部库创建并等待离队交接完成。
    releaseTx.resolve();
    const inFlightRes = await inFlightExternalPromise;
    await leavePromise;
    txSpy.mockRestore();

    expect(inFlightRes.code).toBe(200);
    const activeDatasets = await injectRepo(DatasetRepoToken).listActiveForList({
      teamId,
      access: { kind: 'all' },
      parentScope: { kind: 'any' }
    });
    expect(activeDatasets.map((item) => item.name)).toEqual(['In-Flight External KB']);

    const handedOver = await injectRepo(DatasetRepoToken).findById({ id: inFlightRes.data });
    expect(String(handedOver?.tmbId)).toBe(target.tmbId);
    expect(handedOver?.externalDatasetConfig?.remoteDatasetId).toBe('kb-in-flight');
  });
});

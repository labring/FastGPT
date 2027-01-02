import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { Types } from '@fastgpt/service/common/mongo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDisableApiDatasetSuperAdmin } from '@test/utils/serviceEnv';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ManageRoleVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  ReadPermissionVal,
  ReadRoleVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';

const {
  mockParseHeaderCert,
  mockGetCollectionWithDataset,
  mockFindDataset,
  mockGetTmbInfoByTmbId,
  mockGetTmbPermission,
  mockIsObjectExists,
  mockResolveCollectionPermission,
  mockFindDatasetDataById,
  mockCreateGetDatasetFileURL
} = vi.hoisted(() => ({
  mockParseHeaderCert: vi.fn(),
  mockGetCollectionWithDataset: vi.fn(),
  mockFindDataset: vi.fn(),
  mockGetTmbInfoByTmbId: vi.fn(),
  mockGetTmbPermission: vi.fn(),
  mockIsObjectExists: vi.fn(),
  mockResolveCollectionPermission: vi.fn(),
  mockFindDatasetDataById: vi.fn(),
  mockCreateGetDatasetFileURL: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: mockParseHeaderCert
}));

vi.mock('@fastgpt/service/core/dataset/controller', () => ({
  getCollectionWithDataset: mockGetCollectionWithDataset
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  const withDatasetMock = createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: {
      findById: mockFindDataset,
      findRebuildTask: vi.fn().mockResolvedValue(undefined)
    }
  });
  return createDalRepoContainerMock({
    actual: withDatasetMock,
    tokenName: 'DatasetDataRepository',
    overrides: {
      findById: mockFindDatasetDataById
    }
  });
});

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: mockGetTmbInfoByTmbId
}));

vi.mock('@fastgpt/service/support/permission/controller', () => ({
  getTmbPermission: mockGetTmbPermission
}));

vi.mock('@fastgpt/service/support/permission/collection/auth', () => ({
  resolveCollectionPermission: mockResolveCollectionPermission
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    isObjectExists: mockIsObjectExists,
    createGetDatasetFileURL: mockCreateGetDatasetFileURL
  })
}));

import {
  authDataset,
  authDatasetByTmbId,
  authDatasetCollection,
  authDatasetCollectionCreate,
  authDatasetData,
  type ParsedHeaderCert
} from '@fastgpt/service/support/permission/dataset/auth';
import { authCollectionFile } from '@fastgpt/service/support/permission/auth/file';
import type { NodeHttpRequest } from '@fastgpt/service/types/http';

/** parseHeaderCert 已被 mock，请求对象仅作占位；测试关注的是鉴权分支而非请求内容。 */
const mockReq: NodeHttpRequest = new IncomingMessage(new Socket());

const datasetId = '507f1f77bcf86cd799439011';
const collectionId = '507f1f77bcf86cd799439012';

const mockDatasetQuery = (dataset: Record<string, unknown>) => {
  mockFindDataset.mockResolvedValue(dataset);
};

afterEach(() => {
  setDisableApiDatasetSuperAdmin(false);
});

describe('authDatasetCollection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      userId: 'user-a',
      isRoot: false
    });
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: true }
    });
    mockGetTmbPermission.mockResolvedValue(0);
    mockResolveCollectionPermission.mockResolvedValue(0);
    mockIsObjectExists.mockResolvedValue(true);
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      inheritPermission: false
    });
  });

  it('authorizes a member from the dataset ACL and rejects a stronger permission', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-owner',
      inheritPermission: true
    });

    await expect(
      authDatasetByTmbId({
        tmbId: 'tmb-a',
        datasetId,
        per: ReadPermissionVal
      })
    ).resolves.toMatchObject({
      dataset: { permission: { hasReadPer: true, isOwner: false } }
    });
    await expect(
      authDatasetByTmbId({
        tmbId: 'tmb-a',
        datasetId,
        per: OwnerPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
  });

  it('rejects with unExist when dataset does not exist or is soft deleted', async () => {
    mockFindDataset.mockResolvedValue(null);

    await expect(
      authDatasetByTmbId({
        tmbId: 'tmb-a',
        datasetId,
        per: ReadPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unExist);
    expect(mockFindDataset).toHaveBeenCalledWith({ id: datasetId, activeOnly: true });
  });

  it('falls back to the parent ACL for an inherited dataset', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-owner',
      parentId: 'parent-id',
      inheritPermission: true
    });
    mockGetTmbPermission.mockResolvedValueOnce(ReadPermissionVal).mockResolvedValueOnce(0);

    await expect(
      authDatasetByTmbId({ tmbId: 'tmb-a', datasetId, per: ReadPermissionVal })
    ).resolves.toMatchObject({ dataset: { permission: { hasReadPer: true } } });
  });

  it('does not inherit owner from the parent folder ACL', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'dataset-owner',
      parentId: 'parent-id',
      inheritPermission: true
    });
    // 父目录上该用户是 owner，但子知识库属于其他成员：最多只能继承 manage
    mockGetTmbPermission.mockResolvedValueOnce(OwnerRoleVal).mockResolvedValueOnce(0);

    await expect(
      authDatasetByTmbId({ tmbId: 'folder-owner', datasetId, per: OwnerPermissionVal })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    mockGetTmbPermission.mockResolvedValueOnce(OwnerRoleVal).mockResolvedValueOnce(0);
    await expect(
      authDatasetByTmbId({ tmbId: 'folder-owner', datasetId, per: ManagePermissionVal })
    ).resolves.toMatchObject({
      dataset: { permission: { isOwner: false, hasManagePer: true } }
    });
  });

  it('allows root access without requiring the dataset team to match', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-b',
      tmbId: 'tmb-b',
      inheritPermission: false
    });

    await expect(
      authDatasetByTmbId({
        tmbId: 'root-tmb',
        datasetId,
        per: OwnerPermissionVal,
        isRoot: true
      })
    ).resolves.toMatchObject({ dataset: { permission: { isOwner: true } } });
    expect(mockGetTmbPermission).not.toHaveBeenCalled();
  });

  it('reuses provided tmbInfo without querying getTmbInfoByTmbId', async () => {
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);

    await expect(
      authDatasetByTmbId({
        tmbId: 'tmb-a',
        datasetId,
        per: ReadPermissionVal,
        tmbInfo: {
          teamId: 'team-a',
          permission: { isOwner: false } as any
        }
      })
    ).resolves.toMatchObject({ dataset: { permission: { isOwner: true } } });
    expect(mockGetTmbInfoByTmbId).not.toHaveBeenCalled();
  });

  it('reads the dataset while shared member info is pending and still checks its own ACL', async () => {
    const tmbInfo = { teamId: 'team-a', permission: new TeamPermission({ role: 0 }) };
    let complete!: (value: typeof tmbInfo) => void;
    const pending = new Promise<typeof tmbInfo>((resolve) => {
      complete = resolve;
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'dataset-owner',
      inheritPermission: false
    });
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);

    const result = authDatasetByTmbId({
      tmbId: 'tmb-a',
      datasetId,
      per: ReadPermissionVal,
      tmbInfo: pending
    });
    expect(mockFindDataset).toHaveBeenCalledExactlyOnceWith({ id: datasetId, activeOnly: true });
    expect(mockGetTmbInfoByTmbId).not.toHaveBeenCalled();
    expect(mockGetTmbPermission).not.toHaveBeenCalled();

    complete(tmbInfo);
    await expect(result).resolves.toMatchObject({
      dataset: { permission: { hasReadPer: true, isOwner: false } }
    });
    expect(mockGetTmbPermission).toHaveBeenCalledOnce();

    // 同一成员快照不复用知识库 ACL；下一次资源鉴权仍可被拒绝。
    mockGetTmbPermission.mockResolvedValue(0);
    await expect(
      authDatasetByTmbId({ tmbId: 'tmb-a', datasetId, per: ReadPermissionVal, tmbInfo: pending })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mockGetTmbPermission).toHaveBeenCalledTimes(2);
    expect(mockGetTmbInfoByTmbId).not.toHaveBeenCalled();
  });

  it('rejects a collection whose team does not match its dataset team', async () => {
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-b',
      datasetId
    });

    await expect(
      authDatasetCollection({
        req: mockReq,
        authToken: true,
        collectionId,
        per: ReadPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
  });

  it('allows a collection whose team matches its dataset team', async () => {
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId
    });

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: ReadPermissionVal
    });

    expect(result.collection._id).toBe(collectionId);
  });

  it('keeps owner for a dataset owner who also owns the collection in disabled mode', async () => {
    // 非团队 owner，走关闭态短路分支（collectionPermissionEnabled 非 true）
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    // 当前用户是 dataset owner（tmbId 匹配），且 dataset 处于关闭态
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      collectionPermissionEnabled: false
    });
    // 当前用户也是 collection owner
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-a'
    });
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: OwnerPermissionVal
    });

    // 短路分支必须与物化快照直读语义一致：collection owner 拿到 OwnerRoleVal 而非被 cap 为 manage
    expect(result.permission.role).toBe(OwnerRoleVal);
    expect(result.permission.checkPer(OwnerPermissionVal)).toBe(true);
    // 短路生效：未走物化快照解析
    expect(mockResolveCollectionPermission).not.toHaveBeenCalled();
  });

  it('does not grant collection manage to a team manager in enabled mode', async () => {
    // 团队管理员：团队级 manage 不覆盖业务资源，必须按 collection 物化快照解析。
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false, hasManagePer: true }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-other',
      collectionPermissionEnabled: true
    });
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-other'
    });
    // dataset read 门槛通过；collection 快照仅授予 read
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
    mockResolveCollectionPermission.mockResolvedValue(ReadRoleVal);

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: ReadPermissionVal
    });
    expect(result.permission.role).toBe(ReadRoleVal);

    await expect(
      authDatasetCollection({
        req: mockReq,
        authToken: true,
        collectionId,
        per: ManagePermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
    expect(mockResolveCollectionPermission).toHaveBeenCalled();
  });

  it('caps a dataset owner who does not own the collection to manage in disabled mode', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      collectionPermissionEnabled: false
    });
    // collection owner 是他人，dataset owner 仅从父级继承 manage
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-other'
    });
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: ReadPermissionVal
    });

    expect(result.permission.role).toBe(ManageRoleVal);
    expect(result.permission.checkPer(OwnerPermissionVal)).toBe(false);
    expect(mockResolveCollectionPermission).not.toHaveBeenCalled();
  });

  it('disableSuperAdmin applies to the dataset gate and the collection bypass alike', async () => {
    setDisableApiDatasetSuperAdmin(true);
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      userId: 'user-a',
      isRoot: true
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-other',
      collectionPermissionEnabled: true,
      apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
    });
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-other',
      dataset: {
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      }
    });
    mockResolveCollectionPermission.mockResolvedValue(ReadRoleVal);

    // 没有 dataset ACL：root 在 Dataset 读门槛就被拒，连 collection 层都到不了
    await expect(
      authDatasetCollection({
        req: mockReq,
        authToken: true,
        collectionId,
        per: ReadPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mockResolveCollectionPermission).not.toHaveBeenCalled();

    // 有 dataset ACL read：能进知识库，但 collection 维度仍只按文件 ACL，root 不短路
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: ReadPermissionVal
    });

    expect(result.permission.role).toBe(ReadRoleVal);
    expect(mockResolveCollectionPermission).toHaveBeenCalled();

    await expect(
      authDatasetCollection({
        req: mockReq,
        authToken: true,
        collectionId,
        per: ManagePermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
  });

  it('disableSuperAdmin also removes the team-owner bypass on the dataset', async () => {
    setDisableApiDatasetSuperAdmin(true);
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-other',
      apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
    });

    await expect(
      authDatasetByTmbId({ tmbId: 'tmb-a', datasetId, per: ReadPermissionVal })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);

    // 未开启时团队 owner 仍按 owner 处理
    setDisableApiDatasetSuperAdmin(false);
    mockDatasetQuery({ _id: datasetId, teamId: 'team-a', tmbId: 'tmb-other' });
    const result = await authDatasetByTmbId({ tmbId: 'tmb-a', datasetId, per: ReadPermissionVal });
    expect(result.dataset.permission.isOwner).toBe(true);
  });

  it('只收紧 API 文件库：普通知识库的团队 owner 仍旁路', async () => {
    setDisableApiDatasetSuperAdmin(true);
    mockDatasetQuery({ _id: datasetId, teamId: 'team-a', tmbId: 'tmb-other' });

    const result = await authDatasetByTmbId({ tmbId: 'tmb-a', datasetId, per: ReadPermissionVal });

    expect(result.dataset.permission.isOwner).toBe(true);
  });

  it('grants the team owner owner role on a collection owned by another member', async () => {
    // 团队 owner 短路为 owner：changeOwner 等 owner 专属操作不能因 cap 到 manage 被误拒
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: true }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-other',
      collectionPermissionEnabled: true
    });
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-other'
    });

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: OwnerPermissionVal
    });

    expect(result.permission.role).toBe(OwnerRoleVal);
    expect(result.permission.checkPer(OwnerPermissionVal)).toBe(true);
    // 短路生效：启用态下也不读物化快照
    expect(mockResolveCollectionPermission).not.toHaveBeenCalled();
  });

  it('does not treat the collection creator as owner under permission sync', async () => {
    const apiDatasetServer = {
      apiServer: { baseUrl: 'https://example.com' },
      permissionSync: true
    };
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-other',
      collectionPermissionEnabled: true,
      apiDatasetServer
    });
    // 创建者是当前用户，但外部 ACL 只给了 read
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-a',
      dataset: { apiDatasetServer }
    });
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
    mockResolveCollectionPermission.mockResolvedValue(ReadRoleVal);

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: ReadPermissionVal
    });
    expect(result.permission.role).toBe(ReadRoleVal);
    expect(result.permission.isOwner).toBe(false);

    await expect(
      authDatasetCollection({
        req: mockReq,
        authToken: true,
        collectionId,
        per: OwnerPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
  });

  it('keeps the creator owner when collection permissions are enabled manually', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-other',
      collectionPermissionEnabled: true
    });
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-a'
    });
    mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
    mockResolveCollectionPermission.mockResolvedValue(ReadRoleVal);

    const result = await authDatasetCollection({
      req: mockReq,
      authToken: true,
      collectionId,
      per: OwnerPermissionVal
    });
    // 非托管启用态保留「创建者即 owner」语义
    expect(result.permission.isOwner).toBe(true);
    expect(result.permission.checkPer(OwnerPermissionVal)).toBe(true);
  });
});

describe('authDataset isRoot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-b',
      tmbId: 'root-tmb',
      userId: 'root-user',
      isRoot: true
    });
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-b',
      permission: { isOwner: false }
    });
    mockGetTmbPermission.mockResolvedValue(ReadRoleVal);
  });

  it('返回有效 root 标记：disableSuperAdmin 关闭了 header 旁路', async () => {
    setDisableApiDatasetSuperAdmin(true);
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-b',
      tmbId: 'owner-tmb',
      inheritPermission: false,
      collectionPermissionEnabled: false,
      apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
    });

    const result = await authDataset({
      req: mockReq,
      authToken: true,
      datasetId,
      per: ReadPermissionVal
    });

    expect(result.isRoot).toBe(false);
    expect(result.permission.isOwner).toBe(false);
  });

  it('未开启 disableSuperAdmin 时 root 仍返回 true 并短路为 owner', async () => {
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-b',
      tmbId: 'owner-tmb',
      inheritPermission: false
    });

    const result = await authDataset({
      req: mockReq,
      authToken: true,
      datasetId,
      per: OwnerPermissionVal
    });

    expect(result.isRoot).toBe(true);
    expect(result.permission.isOwner).toBe(true);
  });
});

describe('authDatasetCollectionCreate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      userId: 'user-a',
      isRoot: false
    });
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-owner',
      inheritPermission: false
    });
  });

  it('requires dataset write permission when creating at the root', async () => {
    mockGetTmbPermission.mockResolvedValue(WritePermissionVal);

    await expect(
      authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        datasetId
      })
    ).resolves.toMatchObject({ dataset: { _id: datasetId } });
    expect(mockGetCollectionWithDataset).not.toHaveBeenCalled();
  });

  it('uses the parent collection write permission for nested creation', async () => {
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      type: DatasetCollectionTypeEnum.folder,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-owner'
    });
    mockGetTmbPermission.mockResolvedValue(WritePermissionVal);

    await expect(
      authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        datasetId,
        parentId: collectionId
      })
    ).resolves.toMatchObject({ collection: { _id: collectionId } });
  });

  it('rejects a writable non-folder parent', async () => {
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      type: DatasetCollectionTypeEnum.virtual,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-owner'
    });
    mockGetTmbPermission.mockResolvedValue(WritePermissionVal);
    await expect(
      authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        datasetId,
        parentId: collectionId
      })
    ).rejects.toBe(CommonErrEnum.invalidParams);
  });

  it('rejects a parent collection from another dataset', async () => {
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId: 'another-dataset',
      tmbId: 'tmb-owner'
    });
    mockGetTmbPermission.mockResolvedValue(WritePermissionVal);

    await expect(
      authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        datasetId,
        parentId: collectionId
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
  });

  const preParsedCert: ParsedHeaderCert = {
    userId: 'user-a',
    teamId: 'team-a',
    tmbId: 'tmb-a',
    appId: '',
    authType: AuthUserTypeEnum.apikey,
    sourceName: undefined,
    legacyAppId: '',
    parsedAppId: '',
    apiKeyAuthProxy: false,
    apiKeyId: undefined,
    apiKeyType: undefined,
    boundAppId: undefined,
    apikey: 'fastgpt-key',
    isRoot: false,
    sessionId: undefined,
    session: undefined
  };

  it.each([
    {
      scope: 'root dataset',
      parentId: undefined,
      withCert: true,
      permission: WritePermissionVal,
      expectedError: undefined
    },
    {
      scope: 'root dataset',
      parentId: undefined,
      withCert: true,
      permission: ReadPermissionVal,
      expectedError: DatasetErrEnum.unAuthDataset
    },
    {
      scope: 'root dataset',
      parentId: undefined,
      withCert: false,
      permission: WritePermissionVal,
      expectedError: undefined
    },
    {
      scope: 'root dataset',
      parentId: undefined,
      withCert: false,
      permission: ReadPermissionVal,
      expectedError: DatasetErrEnum.unAuthDataset
    },
    {
      scope: 'nested folder',
      parentId: collectionId,
      withCert: true,
      permission: WritePermissionVal,
      expectedError: undefined
    },
    {
      scope: 'nested folder',
      parentId: collectionId,
      withCert: true,
      permission: ReadPermissionVal,
      expectedError: DatasetErrEnum.unAuthDatasetCollection
    },
    {
      scope: 'nested folder',
      parentId: collectionId,
      withCert: false,
      permission: WritePermissionVal,
      expectedError: undefined
    },
    {
      scope: 'nested folder',
      parentId: collectionId,
      withCert: false,
      permission: ReadPermissionVal,
      expectedError: DatasetErrEnum.unAuthDatasetCollection
    }
  ])(
    'reuses pre-parsed cert ($withCert) and enforces write permission ($permission) on $scope',
    async ({ parentId, withCert, permission, expectedError }) => {
      mockGetTmbPermission.mockResolvedValue(permission);
      if (parentId) {
        mockGetCollectionWithDataset.mockResolvedValue({
          _id: parentId,
          type: DatasetCollectionTypeEnum.folder,
          teamId: 'team-a',
          datasetId,
          tmbId: 'tmb-owner'
        });
      }

      const call = authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        authApiKey: true,
        datasetId,
        ...(parentId ? { parentId } : {}),
        ...(withCert ? { cert: preParsedCert } : {})
      });

      if (expectedError) {
        await expect(call).rejects.toBe(expectedError);
      } else {
        await expect(call).resolves.toMatchObject({ dataset: { _id: datasetId } });
      }

      expect(mockParseHeaderCert).toHaveBeenCalledTimes(withCert ? 0 : 1);
    }
  );
});

describe('authCollectionFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      userId: 'user-a',
      isRoot: false
    });
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: true }
    });
    mockGetTmbPermission.mockResolvedValue(0);
    mockIsObjectExists.mockResolvedValue(true);
  });

  it('authorizes a dataset file through the dataset id embedded in the key', async () => {
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      inheritPermission: false
    });

    const result = await authCollectionFile({
      req: mockReq,
      authToken: true,
      fileId: `dataset/${datasetId}/demo.pdf`,
      per: OwnerPermissionVal
    });

    expect(result.teamId).toBe('team-a');
    expect(mockIsObjectExists).toHaveBeenCalledWith(`dataset/${datasetId}/demo.pdf`);
  });

  it('rejects a dataset file key that belongs to another team', async () => {
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-b',
      tmbId: 'tmb-b',
      inheritPermission: false
    });

    await expect(
      authCollectionFile({
        req: mockReq,
        authToken: true,
        fileId: `dataset/${datasetId}/secret.pdf`,
        per: OwnerPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);

    expect(mockIsObjectExists).not.toHaveBeenCalled();
  });
});

describe('authDatasetData imageId signing binding', () => {
  const dataId = '507f1f77bcf86cd799439013';

  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      userId: 'user-a',
      isRoot: false
    });
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: true }
    });
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      inheritPermission: false,
      collectionPermissionEnabled: false
    });
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      datasetId,
      tmbId: 'tmb-a'
    });
    mockCreateGetDatasetFileURL.mockResolvedValue({ url: 'https://files.test/signed' });
  });

  it('skips the preview url when imageId belongs to another dataset', async () => {
    mockFindDatasetDataById.mockResolvedValue({
      _id: dataId,
      teamId: 'team-a',
      collectionId,
      datasetId,
      q: 'q',
      a: 'a',
      imageId: 'dataset/507f1f77bcf86cd799439099/foreign.png',
      chunkIndex: 0,
      indexes: [],
      tmbId: 'tmb-a'
    });

    const result = await authDatasetData({
      req: mockReq,
      authToken: true,
      dataId,
      per: ReadPermissionVal
    });

    expect(result.datasetData.imagePreivewUrl).toBeUndefined();
    expect(mockCreateGetDatasetFileURL).not.toHaveBeenCalled();
  });

  it('signs the preview url when imageId belongs to the data dataset', async () => {
    mockFindDatasetDataById.mockResolvedValue({
      _id: dataId,
      teamId: 'team-a',
      collectionId,
      datasetId,
      q: 'q',
      a: 'a',
      imageId: `dataset/${datasetId}/own.png`,
      chunkIndex: 0,
      indexes: [],
      tmbId: 'tmb-a'
    });

    const result = await authDatasetData({
      req: mockReq,
      authToken: true,
      dataId,
      per: ReadPermissionVal
    });

    expect(mockCreateGetDatasetFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ key: `dataset/${datasetId}/own.png`, datasetId })
    );
    expect(result.datasetData.imagePreivewUrl).toBe('https://files.test/signed');
  });

  it('rejects when datasetData.datasetId does not match collection.datasetId', async () => {
    mockFindDatasetDataById.mockResolvedValue({
      _id: dataId,
      teamId: 'team-a',
      collectionId,
      datasetId: '507f1f77bcf86cd799439099', // foreign datasetId
      q: 'q',
      a: 'a',
      imageId: 'dataset/507f1f77bcf86cd799439099/img.png',
      chunkIndex: 0,
      indexes: [],
      tmbId: 'tmb-a'
    });

    await expect(
      authDatasetData({
        req: mockReq,
        authToken: true,
        dataId,
        per: ReadPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetData);

    expect(mockCreateGetDatasetFileURL).not.toHaveBeenCalled();
  });

  it('normalizes ObjectId teamId to string on datasetData', async () => {
    const teamObjectId = new Types.ObjectId('507f1f77bcf86cd799439014');
    mockFindDatasetDataById.mockResolvedValue({
      _id: new Types.ObjectId(dataId),
      teamId: teamObjectId,
      collectionId: new Types.ObjectId(collectionId),
      datasetId: new Types.ObjectId(datasetId),
      q: 'q',
      a: 'a',
      chunkIndex: 0,
      indexes: [],
      tmbId: 'tmb-a'
    });

    const result = await authDatasetData({
      req: mockReq,
      authToken: true,
      dataId,
      per: ReadPermissionVal
    });

    expect(result.datasetData.teamId).toBe(String(teamObjectId));
    expect(typeof result.datasetData.teamId).toBe('string');
    expect(result.datasetData.updateTime).toEqual(new Date(0));
  });

  it('falls back null updateTime to epoch Date(0) in authDatasetData', async () => {
    mockFindDatasetDataById.mockResolvedValue({
      _id: dataId,
      teamId: 'team-a',
      collectionId,
      datasetId,
      q: 'q',
      a: 'a',
      updateTime: null,
      chunkIndex: 0,
      indexes: [],
      tmbId: 'tmb-a'
    });

    const result = await authDatasetData({
      req: mockReq,
      authToken: true,
      dataId,
      per: ReadPermissionVal
    });

    expect(result.datasetData.updateTime).toEqual(new Date(0));
  });

  it('rejects with DatasetErrEnum.unExistData when datasetData does not exist', async () => {
    mockFindDatasetDataById.mockResolvedValue(null);

    await expect(
      authDatasetData({
        req: mockReq,
        authToken: true,
        dataId,
        per: ReadPermissionVal
      })
    ).rejects.toBe(DatasetErrEnum.unExistData);

    expect(mockParseHeaderCert).toHaveBeenCalledTimes(1);
    expect(mockFindDatasetDataById).toHaveBeenCalledWith({ id: dataId });
    expect(mockGetCollectionWithDataset).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests before querying datasetData', async () => {
    mockParseHeaderCert.mockRejectedValueOnce(ERROR_ENUM.unAuthorization);

    await expect(
      authDatasetData({
        req: mockReq,
        authToken: true,
        dataId,
        per: ReadPermissionVal
      })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);

    expect(mockFindDatasetDataById).not.toHaveBeenCalled();
  });
});

describe('authDatasetCollectionCreate externalDataset read-only guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      authType: 'token',
      isRoot: false
    });
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: new TeamPermission({ role: OwnerRoleVal })
    });
  });

  it('rejects collection creation on externalDataset immediately before rebuilding check or model/upload steps', async () => {
    mockDatasetQuery({
      _id: datasetId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      type: DatasetTypeEnum.externalDataset,
      inheritPermission: false
    });

    await expect(
      authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        datasetId
      })
    ).rejects.toMatchObject({
      name: UserConfigError.name,
      displayMessage: 'dataset:external_dataset_readonly'
    });
  });

  it('rejects nested collection creation under externalDataset parentId with read-only error', async () => {
    mockGetCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId: 'team-a',
      tmbId: 'tmb-a',
      datasetId,
      type: DatasetCollectionTypeEnum.folder,
      dataset: {
        _id: datasetId,
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetTypeEnum.externalDataset,
        inheritPermission: false
      }
    });
    mockResolveCollectionPermission.mockResolvedValue({
      permission: { hasWritePer: true, checkPer: () => true }
    });

    await expect(
      authDatasetCollectionCreate({
        req: mockReq,
        authToken: true,
        datasetId,
        parentId: collectionId
      })
    ).rejects.toMatchObject({
      name: UserConfigError.name,
      displayMessage: 'dataset:external_dataset_readonly'
    });
  });
});

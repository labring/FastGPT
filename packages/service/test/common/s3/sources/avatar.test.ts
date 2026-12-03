import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { s3TtlRepoOverrides } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<Pick<S3TtlRepository, 'deleteByKey' | 'extendExpirationUpsert'>>;
  } => ({ s3TtlRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'S3TtlRepository',
    overrides: s3TtlRepoOverrides
  });
});

vi.resetModules();

const { S3AvatarSource, SiteAvatarReferenceUnavailableError } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/sources/avatar')
>('@fastgpt/service/common/s3/sources/avatar');

describe('S3AvatarSource', () => {
  const createAvatarSource = () => {
    const source = Object.create(S3AvatarSource.prototype) as InstanceType<typeof S3AvatarSource>;
    const removeObject = vi.fn().mockResolvedValue(undefined);
    const isObjectExists = vi.fn().mockResolvedValue(true);
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.assign(source, { removeObject, isObjectExists, copy });
    Object.defineProperty(source, 'bucketName', { value: 'fastgpt-public' });
    return { source, removeObject, isObjectExists, copy };
  };

  beforeEach(() => {
    resetDalRepoOverrides(s3TtlRepoOverrides);
    vi.restoreAllMocks();
  });

  it('仅识别本服务 S3 托管头像路径，跳过内置图标、静态资源、外部 URL 和历史 Mongo 图片', () => {
    const { source } = createAvatarSource();

    expect(source.extractManagedKey('/api/system/img/avatar/team-1/abc.png')).toBe(
      'avatar/team-1/abc.png'
    );
    expect(source.extractManagedKey('/icon/logo.svg')).toBeNull();
    expect(source.extractManagedKey('/imgs/avatar/BlueAvatar.svg')).toBeNull();
    expect(source.extractManagedKey('common/skill')).toBeNull();
    expect(source.extractManagedKey('https://example.com/avatar/a.png')).toBeNull();
    expect(source.extractManagedKey('/api/system/img/65f0a1b2c3d4e5f60718293a.png')).toBeNull();
    expect(source.extractManagedKey('')).toBeNull();
    expect(source.extractManagedKey(undefined)).toBeNull();
  });

  it('旧头像为默认静态路径时 refreshAvatar 仅移除新头像 TTL，不触发空/脏 key 删除', async () => {
    const { source, removeObject } = createAvatarSource();
    const deleteTtl = vi.fn<S3TtlRepository['deleteByKey']>().mockResolvedValue(1);
    s3TtlRepoOverrides.deleteByKey = deleteTtl;

    await source.refreshAvatar('/api/system/img/avatar/team-1/new.png', '/icon/logo.svg');
    await source.refreshAvatar(
      '/api/system/img/avatar/team-1/new2.png',
      '/imgs/avatar/defaultTeamAvatar.svg'
    );

    expect(deleteTtl).toHaveBeenCalledTimes(2);
    expect(deleteTtl).toHaveBeenNthCalledWith(1, {
      minioKey: 'avatar/team-1/new.png',
      bucketName: 'fastgpt-public',
      tx: undefined
    });
    expect(deleteTtl).toHaveBeenNthCalledWith(2, {
      minioKey: 'avatar/team-1/new2.png',
      bucketName: 'fastgpt-public',
      tx: undefined
    });
    expect(removeObject).not.toHaveBeenCalled();
  });

  it('旧头像为 S3 托管对象时 refreshAvatar 仅通过 TTL 移除新图标记并预约旧图 60 秒后异步删除', async () => {
    const { source, removeObject } = createAvatarSource();
    const deleteTtl = vi.fn<S3TtlRepository['deleteByKey']>().mockResolvedValue(1);
    const extendTtl = vi
      .fn<S3TtlRepository['extendExpirationUpsert']>()
      .mockResolvedValue(undefined);
    s3TtlRepoOverrides.deleteByKey = deleteTtl;
    s3TtlRepoOverrides.extendExpirationUpsert = extendTtl;

    const before = Date.now();
    await source.refreshAvatar(
      '/api/system/img/avatar/team-1/new.png',
      '/api/system/img/avatar/team-1/old.png'
    );
    const after = Date.now();

    expect(deleteTtl).toHaveBeenCalledTimes(1);
    expect(deleteTtl).toHaveBeenCalledWith({
      minioKey: 'avatar/team-1/new.png',
      bucketName: 'fastgpt-public',
      tx: undefined
    });
    expect(extendTtl).toHaveBeenCalledTimes(1);
    const scheduled = extendTtl.mock.calls[0]?.[0];
    expect(scheduled?.minioKey).toBe('avatar/team-1/old.png');
    expect(scheduled?.bucketName).toBe('fastgpt-public');
    expect(scheduled?.tx).toBeUndefined();
    expect(scheduled?.expiredTime.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(scheduled?.expiredTime.getTime()).toBeLessThanOrEqual(after + 60_000);
    expect(removeObject).not.toHaveBeenCalled();
  });

  it('deleteAvatar 写入 60 秒延迟删除 TTL 且不直接调用 S3 removeObject', async () => {
    const { source, removeObject } = createAvatarSource();
    const extendTtl = vi
      .fn<S3TtlRepository['extendExpirationUpsert']>()
      .mockResolvedValue(undefined);
    s3TtlRepoOverrides.extendExpirationUpsert = extendTtl;

    const before = Date.now();
    await source.deleteAvatar('/api/system/img/avatar/team-1/drop.png');
    const after = Date.now();

    expect(extendTtl).toHaveBeenCalledTimes(1);
    const scheduled = extendTtl.mock.calls[0]?.[0];
    expect(scheduled?.minioKey).toBe('avatar/team-1/drop.png');
    expect(scheduled?.bucketName).toBe('fastgpt-public');
    expect(scheduled?.expiredTime.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(scheduled?.expiredTime.getTime()).toBeLessThanOrEqual(after + 60_000);
    expect(removeObject).not.toHaveBeenCalled();
  });

  it('非托管路径调用 scheduleAvatarDeletion 和 copyForSiteReference 时按边界处理', async () => {
    const { source, isObjectExists } = createAvatarSource();
    const updateTtl = vi
      .fn<S3TtlRepository['extendExpirationUpsert']>()
      .mockResolvedValue(undefined);
    s3TtlRepoOverrides.extendExpirationUpsert = updateTtl;

    await source.scheduleAvatarDeletion({ avatar: '/icon/logo.svg' });
    expect(updateTtl).not.toHaveBeenCalled();

    await expect(source.copyForSiteReference({ avatar: '/icon/logo.svg' })).rejects.toThrow(
      SiteAvatarReferenceUnavailableError
    );
    expect(isObjectExists).not.toHaveBeenCalled();
  });
});

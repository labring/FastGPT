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

  it('旧头像为 S3 托管对象时 refreshAvatar 删除新头像 TTL 并清理旧对象', async () => {
    const { source, removeObject } = createAvatarSource();
    const deleteTtl = vi.fn<S3TtlRepository['deleteByKey']>().mockResolvedValue(1);
    s3TtlRepoOverrides.deleteByKey = deleteTtl;

    await source.refreshAvatar(
      '/api/system/img/avatar/team-1/new.png',
      '/api/system/img/avatar/team-1/old.png'
    );

    expect(deleteTtl).toHaveBeenCalledWith({
      minioKey: 'avatar/team-1/new.png',
      bucketName: 'fastgpt-public',
      tx: undefined
    });
    expect(deleteTtl).toHaveBeenCalledWith({
      minioKey: 'avatar/team-1/old.png',
      bucketName: 'fastgpt-public',
      tx: undefined
    });
    expect(removeObject).toHaveBeenCalledWith('avatar/team-1/old.png');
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

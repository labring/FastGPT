import { beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/app/update';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import * as appAuth from '@fastgpt/service/support/permission/app/auth';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('app update avatar transaction consistency', () => {
  beforeEach(() => {
    vi.mocked(addAuditLog).mockClear();
  });

  it('updates app, mcpToolSet children, and avatar TTL atomically inside one transaction and skips audit on rollback', async () => {
    const { owner } = await getFakeUsers(1);
    const oldAvatar = `/api/system/img/avatar/${owner.teamId}/old-app.png`;
    const newAvatar = `/api/system/img/avatar/${owner.teamId}/new-app.png`;

    const toolSet = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.mcpToolSet,
      name: 'MCP ToolSet',
      avatar: oldAvatar
    });
    const childTool = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      parentId: toolSet._id,
      type: AppTypeEnum.mcpTool,
      name: 'Child Tool',
      avatar: oldAvatar
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn();
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      // 1. refreshAvatar 失败时回滚父应用与子工具写入，且不记录审计日志。
      refreshAvatarSpy.mockRejectedValueOnce(new Error('ttl tx failed'));
      const failed = await Call(handler, {
        auth: owner,
        query: { appId: String(toolSet._id) },
        body: { name: 'Renamed ToolSet', avatar: newAvatar }
      });

      expect(failed.code).toBe(500);
      expect(refreshAvatarSpy).toHaveBeenCalledWith(newAvatar, oldAvatar, expect.anything());
      expect((await findAppById(toolSet._id))?.avatar).toBe(oldAvatar);
      expect((await findAppById(toolSet._id))?.name).toBe('MCP ToolSet');
      expect((await findAppById(childTool._id))?.avatar).toBe(oldAvatar);
      expect(addAuditLog).not.toHaveBeenCalled();

      // 2. 重试成功时父子应用与 refreshAvatar 同事务提交，并补发审计日志。
      refreshAvatarSpy.mockResolvedValueOnce(undefined);
      const ok = await Call(handler, {
        auth: owner,
        query: { appId: String(toolSet._id) },
        body: { name: 'Renamed ToolSet', avatar: newAvatar }
      });

      expect(ok.code).toBe(200);
      expect((await findAppById(toolSet._id))?.avatar).toBe(newAvatar);
      expect((await findAppById(childTool._id))?.avatar).toBe(newAvatar);
      expect(addAuditLog).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });

  it.each([
    { label: 'explicit null', avatar: null },
    { label: 'empty string', avatar: '' },
    { label: 'omitted field', avatar: undefined }
  ])('preserves existing avatar and skips TTL scheduling for $label', async ({ avatar }) => {
    const { owner } = await getFakeUsers(1);
    const currentAvatar = `/api/system/img/avatar/${owner.teamId}/keep-app.png`;
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Keep Avatar App',
      avatar: currentAvatar
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      const res = await Call(handler, {
        auth: owner,
        query: { appId: String(app._id) },
        body: {
          name: 'Updated Name',
          ...(avatar !== undefined ? { avatar } : {})
        }
      });

      expect(res.code).toBe(200);
      expect((await findAppById(app._id))?.avatar).toBe(currentAvatar);
      expect(refreshAvatarSpy).not.toHaveBeenCalled();
    } finally {
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });

  it('persists explicit intro: null instead of ignoring nullable intro clears', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Nullable Intro App',
      intro: 'Initial Intro'
    });

    const res = await Call(handler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: {
        intro: null
      }
    });

    expect(res.code).toBe(200);
    expect((await findAppById(app._id))?.intro).toBeNull();
  });

  it('uses the in-transaction pre-update avatar instead of stale authApp avatar under concurrent updates', async () => {
    const { owner } = await getFakeUsers(1);
    const avatarA = `/api/system/img/avatar/${owner.teamId}/a.png`;
    const avatarB = `/api/system/img/avatar/${owner.teamId}/b.png`;
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Concurrent App',
      avatar: avatarA
    });

    const originalAuthApp = appAuth.authApp;
    const authSpy = vi.spyOn(appAuth, 'authApp').mockImplementationOnce(async (params) => {
      const authResult = await originalAuthApp(params);
      // 模拟鉴权后、当前事务执行前，另一笔并发保存已把头像 A 替换为 B。
      await updateOneAppDoc({ filter: { _id: app._id }, update: { $set: { avatar: avatarB } } });
      return authResult;
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      const res = await Call(handler, {
        auth: owner,
        query: { appId: String(app._id) },
        body: { avatar: avatarA }
      });

      expect(res.code).toBe(200);
      expect(refreshAvatarSpy).toHaveBeenCalledExactlyOnceWith(avatarA, avatarB, expect.anything());
      expect((await findAppById(app._id))?.avatar).toBe(avatarA);
    } finally {
      authSpy.mockRestore();
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });

  it('rejects with unExist and skips child update, TTL promotion, and audit when app is deleted after auth', async () => {
    const { owner } = await getFakeUsers(1);
    const oldAvatar = `/api/system/img/avatar/${owner.teamId}/del-old.png`;
    const newAvatar = `/api/system/img/avatar/${owner.teamId}/del-new.png`;
    const toolSet = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.mcpToolSet,
      name: 'Deleting ToolSet',
      avatar: oldAvatar
    });
    const childTool = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      parentId: toolSet._id,
      type: AppTypeEnum.mcpTool,
      name: 'Deleting Child',
      avatar: oldAvatar
    });

    const originalAuthApp = appAuth.authApp;
    const authSpy = vi.spyOn(appAuth, 'authApp').mockImplementationOnce(async (params) => {
      const authResult = await originalAuthApp(params);
      await updateOneAppDoc({
        filter: { _id: toolSet._id },
        update: { $set: { deleteTime: new Date() } }
      });
      return authResult;
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      const res = await Call(handler, {
        auth: owner,
        query: { appId: String(toolSet._id) },
        body: { name: 'Should Fail', avatar: newAvatar }
      });

      expect(res.code).toBe(500);
      expect(res.error).toBe(AppErrEnum.unExist);
      expect(refreshAvatarSpy).not.toHaveBeenCalled();
      expect(addAuditLog).not.toHaveBeenCalled();
      expect((await findAppById(toolSet._id))?.avatar).toBe(oldAvatar);
      expect((await findAppById(childTool._id))?.avatar).toBe(oldAvatar);
    } finally {
      authSpy.mockRestore();
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });
});

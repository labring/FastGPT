import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';
import deleteHandler from '@/pages/api/core/app/batch/delete';
import moveHandler from '@/pages/api/core/app/batch/move';
import updateHandler from '@/pages/api/core/app/update';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

vi.mock('@fastgpt/dal/redis/bullmq', () => {
  const bullMQ = {
    getQueue: vi.fn(),
    getWorker: vi.fn()
  };

  return {
    bullMQ,
    appDeleteMQService: {
      addJob: vi.fn().mockResolvedValue({ id: 'mock-job' })
    },
    QueueNames: {
      appDelete: 'appDelete'
    }
  };
});

describe('App Batch API Integration', () => {
  let rootUser: any;

  beforeEach(async () => {
    rootUser = await getRootUser();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Batch Delete', () => {
    it('should successfully delete multiple apps and handle partial failure', async () => {
      const appRepo = injectRepo(AppRepoToken);
      const app1 = await appRepo.create({
        data: {
          name: 'Batch Test App 1',
          teamId: rootUser.teamId,
          tmbId: rootUser.tmbId,
          type: AppTypeEnum.simple
        }
      });
      const app2 = await appRepo.create({
        data: {
          name: 'Batch Test App 2',
          teamId: rootUser.teamId,
          tmbId: rootUser.tmbId,
          type: AppTypeEnum.simple
        }
      });
      const fakeId = createEntityId();

      const response = await Call(deleteHandler, {
        auth: rootUser,
        body: {
          ids: [app1._id, app2._id, fakeId]
        }
      });

      expect(response.code).toBe(200);
      expect(response.data.successIds).toContain(app1._id);
      expect(response.data.successIds).toContain(app2._id);
      expect(response.data.failedIds).toContain(fakeId);
      expect(response.data.affectedIds).toContain(app1._id);
      expect(response.data.affectedIds).toContain(app2._id);

      const checkApp1 = await appRepo.findById({ id: app1._id });
      const checkApp2 = await appRepo.findById({ id: app2._id });
      expect(checkApp1?.deleteTime).not.toBeNull();
      expect(checkApp2?.deleteTime).not.toBeNull();

      await appRepo.deleteById({ id: app1._id });
      await appRepo.deleteById({ id: app2._id });
    });
  });

  describe('Batch Move', () => {
    it('should successfully move apps to a target folder and root', async () => {
      const appRepo = injectRepo(AppRepoToken);
      const targetFolder = await appRepo.create({
        data: {
          name: 'Batch Move Target Folder',
          teamId: rootUser.teamId,
          tmbId: rootUser.tmbId,
          type: AppTypeEnum.folder
        }
      });
      const app1 = await appRepo.create({
        data: {
          name: 'Move Test App 1',
          teamId: rootUser.teamId,
          tmbId: rootUser.tmbId,
          type: AppTypeEnum.simple
        }
      });
      const app2 = await appRepo.create({
        data: {
          name: 'Move Test App 2',
          teamId: rootUser.teamId,
          tmbId: rootUser.tmbId,
          type: AppTypeEnum.simple
        }
      });

      // Move to folder
      const moveResponse = await Call(moveHandler, {
        auth: rootUser,
        body: {
          ids: [app1._id, app2._id],
          parentId: targetFolder._id
        }
      });

      expect(moveResponse.code).toBe(200);
      expect(moveResponse.data.successIds).toEqual(expect.arrayContaining([app1._id, app2._id]));
      expect(moveResponse.data.failedIds).toEqual([]);

      const updatedApp1 = await appRepo.findById({ id: app1._id });
      expect(String(updatedApp1?.parentId)).toBe(targetFolder._id);

      // Move back to root
      const rootMoveResponse = await Call(moveHandler, {
        auth: rootUser,
        body: {
          ids: [app1._id],
          parentId: null
        }
      });

      expect(rootMoveResponse.code).toBe(200);
      expect(rootMoveResponse.data.successIds).toContain(app1._id);
      const rootApp1 = await appRepo.findById({ id: app1._id });
      expect(rootApp1?.parentId).toBeNull();

      // Test moving via updateHandler (backward compatibility)
      const updateMoveRes = await Call(updateHandler, {
        auth: rootUser,
        query: { appId: app2._id },
        body: { parentId: targetFolder._id }
      });
      expect(updateMoveRes.code).toBe(200);
      const updatedApp2 = await appRepo.findById({ id: app2._id });
      expect(String(updatedApp2?.parentId)).toBe(targetFolder._id);

      await appRepo.deleteById({ id: app1._id });
      await appRepo.deleteById({ id: app2._id });
      await appRepo.deleteById({ id: targetFolder._id });
    });
  });
});

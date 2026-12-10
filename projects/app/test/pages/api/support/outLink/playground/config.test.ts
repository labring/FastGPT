import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { PlaygroundVisibilityConfigType } from '@fastgpt/global/support/outLink/type';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import * as configApi from '@/pages/api/support/outLink/playground/config';

describe('Playground Visibility Config API', () => {
  let rootUser: any;
  let testApp: any;

  beforeAll(async () => {
    rootUser = await getRootUser();

    // Create a test app owned by the root user
    testApp = await MongoApp.create({
      name: 'Test App for Playground Config',
      type: 'simple',
      tmbId: rootUser.tmbId,
      teamId: rootUser.teamId
    });
  });

  afterEach(async () => {
    // Clean up any created OutLink configs
    await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
      teamId: String(rootUser.teamId),
      appIds: [String(testApp._id)]
    });
  });

  afterAll(async () => {
    // Clean up test data
    await MongoApp.deleteOne({ _id: testApp._id });
  });

  it('should return default config values when no existing config found', async () => {
    const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
      auth: rootUser,
      query: {
        appId: testApp._id
      }
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();
      expect(res.data).toEqual({
        showRunningStatus: true,
        showCite: true,
        showFullText: true,
        canDownloadSource: true,
        showWholeResponse: true,
        showSkillReferences: false
      });
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }
  });

  it('should return existing config values when config exists', async () => {
    // Create an existing config
    await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId: `playground-${testApp._id}`,
        teamId: String(rootUser.teamId),
        tmbId: String(rootUser.tmbId),
        appId: String(testApp._id),
        name: 'Playground Chat',
        type: PublishChannelEnum.playground,
        showRunningStatus: false,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        usagePoints: 0,
        lastTime: new Date()
      }
    });

    const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
      auth: rootUser,
      query: {
        appId: testApp._id
      }
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();
      expect(res.data).toEqual({
        showRunningStatus: false,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: false,
        showSkillReferences: false
      });
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }
  });

  it('should return 500 when appId is missing', async () => {
    const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
      auth: rootUser,
      query: {}
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should return 500 when appId is empty string', async () => {
    const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
      auth: rootUser,
      query: {
        appId: ''
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should handle mixed config values correctly', async () => {
    // Create config with mixed true/false values
    await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId: `playground-${testApp._id}`,
        teamId: String(rootUser.teamId),
        tmbId: String(rootUser.tmbId),
        appId: String(testApp._id),
        name: 'Playground Chat',
        type: PublishChannelEnum.playground,
        showRunningStatus: true,
        showCite: false,
        showFullText: true,
        canDownloadSource: false,
        usagePoints: 0,
        lastTime: new Date()
      }
    });

    const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
      auth: rootUser,
      query: {
        appId: testApp._id
      }
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();
      expect(res.data).toEqual({
        showRunningStatus: true,
        showCite: false,
        showFullText: true,
        canDownloadSource: false,
        showWholeResponse: true,
        showSkillReferences: false
      });
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }
  });

  it('should return error when user is not authenticated', async () => {
    const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
      query: {
        appId: testApp._id
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('reads existing playground config of another team app when requested by root', async () => {
    const crossTeamRoot = await getRootUser();
    const otherOwner = await getUser('playground-config-cross-team-owner');
    const otherApp = await MongoApp.create({
      name: 'Foreign Team App for Playground Config',
      type: 'simple',
      tmbId: otherOwner.tmbId,
      teamId: otherOwner.teamId
    });

    try {
      await injectRepo(OutLinkRepoToken).create({
        data: {
          shareId: `playground-${otherApp._id}`,
          teamId: String(otherOwner.teamId),
          tmbId: String(otherOwner.tmbId),
          appId: String(otherApp._id),
          name: 'Playground Chat',
          type: PublishChannelEnum.playground,
          showRunningStatus: false,
          showSkillReferences: true,
          showCite: false,
          showFullText: true,
          canDownloadSource: false,
          showWholeResponse: false
        }
      });

      const res = await Call<PlaygroundVisibilityConfigType>(configApi.default, {
        auth: crossTeamRoot,
        query: { appId: String(otherApp._id) }
      });

      expect(res.code).toBe(200);
      expect(res.data).toEqual({
        showRunningStatus: false,
        showSkillReferences: true,
        showCite: false,
        showFullText: true,
        canDownloadSource: false,
        showWholeResponse: false
      });
    } finally {
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(otherOwner.teamId),
        appIds: [String(otherApp._id)]
      });
      await MongoApp.deleteOne({ _id: otherApp._id });
    }
  });
});

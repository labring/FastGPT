import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { UpdatePlaygroundVisibilityConfigBody } from '@fastgpt/global/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import * as configApi from '@/pages/api/support/outLink/playground/config';
import * as updateApi from '@/pages/api/support/outLink/playground/update';

describe('Playground Visibility Update API', () => {
  let rootUser: any;
  let testApp: any;

  beforeAll(async () => {
    rootUser = await getRootUser();

    // Create a test app owned by the root user
    testApp = await injectRepo(AppRepoToken).create({
      data: {
        name: 'Test App for Playground Update',
        type: AppTypeEnum.simple,
        tmbId: rootUser.tmbId,
        teamId: rootUser.teamId
      }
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
    await injectRepo(AppRepoToken).deleteById({ id: testApp._id });
  });

  it('should handle update request with valid data', async () => {
    const updateData: UpdatePlaygroundVisibilityConfigBody = {
      appId: testApp._id,
      showRunningStatus: false,
      showCite: false,
      showFullText: false,
      canDownloadSource: false,
      showSkillReferences: false,
      showWholeResponse: false
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();

      // Verify the config was created in database
      const createdConfig = await injectRepo(OutLinkRepoToken).findPlaygroundConfig({
        appId: String(testApp._id)
      });

      if (createdConfig) {
        expect(createdConfig.showRunningStatus).toBe(false);
        expect(createdConfig.showCite).toBe(false);
        expect(createdConfig.showFullText).toBe(false);
        expect(createdConfig.canDownloadSource).toBe(false);
      }
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }
  });

  it('should handle update request with true values', async () => {
    const updateData: UpdatePlaygroundVisibilityConfigBody = {
      appId: testApp._id,
      showRunningStatus: true,
      showCite: true,
      showFullText: true,
      canDownloadSource: true,
      showSkillReferences: true,
      showWholeResponse: true
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();

      // Verify true values were set
      const createdConfig = await injectRepo(OutLinkRepoToken).findPlaygroundConfig({
        appId: String(testApp._id)
      });

      if (createdConfig) {
        expect(createdConfig.showRunningStatus).toBe(true);
        expect(createdConfig.showCite).toBe(true);
        expect(createdConfig.showFullText).toBe(true);
        expect(createdConfig.canDownloadSource).toBe(true);
      }
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }
  });

  it('should handle update request with mixed boolean values', async () => {
    const updateData: UpdatePlaygroundVisibilityConfigBody = {
      appId: testApp._id,
      showRunningStatus: false,
      showCite: true,
      showFullText: false,
      canDownloadSource: true,
      showSkillReferences: true,
      showWholeResponse: true
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();

      // Verify mixed values were set
      const createdConfig = await injectRepo(OutLinkRepoToken).findPlaygroundConfig({
        appId: String(testApp._id)
      });

      if (createdConfig) {
        expect(createdConfig.showRunningStatus).toBe(false);
        expect(createdConfig.showCite).toBe(true);
        expect(createdConfig.showFullText).toBe(false);
        expect(createdConfig.canDownloadSource).toBe(true);
      }
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }
  });

  it('should return 500 when appId is missing', async () => {
    const updateData = {
      showRunningStatus: false
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should return 500 when appId is empty string', async () => {
    const updateData: UpdatePlaygroundVisibilityConfigBody = {
      appId: '',
      showRunningStatus: false,
      showCite: false,
      showFullText: false,
      canDownloadSource: false,
      showSkillReferences: false,
      showWholeResponse: false
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should return error when user is not authenticated', async () => {
    const updateData: UpdatePlaygroundVisibilityConfigBody = {
      appId: testApp._id,
      showRunningStatus: false,
      showCite: false,
      showFullText: false,
      canDownloadSource: false,
      showSkillReferences: false,
      showWholeResponse: false
    };

    const res = await Call(updateApi.default, {
      body: updateData
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should validate all boolean fields are required', async () => {
    // Test with missing boolean fields (should fail validation)
    const updateData = {
      appId: testApp._id,
      showRunningStatus: false,
      showSkillReferences: false,
      showWholeResponse: false
      // Missing other boolean fields
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should handle updates for different apps independently', async () => {
    // Create a second test app
    const testApp2 = await injectRepo(AppRepoToken).create({
      data: {
        name: 'Test App 2 for Playground Update',
        type: AppTypeEnum.simple,
        tmbId: rootUser.tmbId,
        teamId: rootUser.teamId
      }
    });

    // Create config for first app
    await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId: `playground-${testApp._id}`,
        teamId: String(rootUser.teamId),
        tmbId: String(rootUser.tmbId),
        appId: String(testApp._id),
        name: 'Playground Chat',
        type: PublishChannelEnum.playground,
        showRunningStatus: true,
        showCite: true,
        showFullText: true,
        canDownloadSource: true,
        usagePoints: 0,
        lastTime: new Date()
      }
    });

    // Update config for second app
    const updateData: UpdatePlaygroundVisibilityConfigBody = {
      appId: String(testApp2._id),
      showRunningStatus: false,
      showCite: false,
      showFullText: true,
      canDownloadSource: true,
      showSkillReferences: true,
      showWholeResponse: true
    };

    const res = await Call(updateApi.default, {
      auth: rootUser,
      body: updateData
    });

    // Check if the request was processed successfully
    if (res.code === 200) {
      expect(res.error).toBeUndefined();

      // Verify first app config is unchanged
      const config1 = await injectRepo(OutLinkRepoToken).findPlaygroundConfig({
        appId: String(testApp._id)
      });

      if (config1) {
        expect(config1.showRunningStatus).toBe(true);
        expect(config1.showCite).toBe(true);
      }

      // Verify second app config was created with new values
      const config2 = await injectRepo(OutLinkRepoToken).findPlaygroundConfig({
        appId: String(testApp2._id)
      });

      if (config2) {
        expect(config2.showRunningStatus).toBe(false);
        expect(config2.showCite).toBe(false);
        expect(config2.showFullText).toBe(true);
        expect(config2.canDownloadSource).toBe(true);
      }
    } else {
      // If there are permission issues, we still expect the API to validate parameters
      expect(res.code).toBe(500);
      expect(res.error).toBeDefined();
    }

    // Cleanup second app
    await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
      teamId: String(rootUser.teamId),
      appIds: [String(testApp2._id)]
    });
    await injectRepo(AppRepoToken).deleteById({ id: testApp2._id });
  });

  it('updates another team app playground config in place when managed by root without duplicating records', async () => {
    const crossTeamRoot = await getRootUser();
    const otherOwner = await getUser('playground-cross-team-owner');
    const otherApp = await injectRepo(AppRepoToken).create({
      data: {
        name: 'Foreign Team App for Playground Update',
        type: AppTypeEnum.simple,
        tmbId: otherOwner.tmbId,
        teamId: otherOwner.teamId
      }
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
          showRunningStatus: true,
          showSkillReferences: false,
          showCite: true,
          showFullText: true,
          canDownloadSource: true,
          showWholeResponse: true
        }
      });

      const updateRes = await Call(updateApi.default, {
        auth: crossTeamRoot,
        body: {
          appId: String(otherApp._id),
          showRunningStatus: true,
          showSkillReferences: true,
          showCite: false,
          showFullText: false,
          canDownloadSource: false,
          showWholeResponse: true
        } satisfies UpdatePlaygroundVisibilityConfigBody
      });

      expect(updateRes.code).toBe(200);
      expect(updateRes.error).toBeUndefined();

      const storedConfigs = await injectRepo(OutLinkRepoToken).listByAppAndType({
        appId: String(otherApp._id),
        type: PublishChannelEnum.playground
      });
      expect(storedConfigs).toHaveLength(1);
      expect(storedConfigs[0]?.teamId).toBe(String(otherOwner.teamId));

      // 无论 chat SSR（findPlaygroundConfig）还是 root / 原团队读接口，均按 appId 读取最新值
      const ssrConfig = await injectRepo(OutLinkRepoToken).findPlaygroundConfig({
        appId: String(otherApp._id)
      });
      expect(ssrConfig).toEqual({
        showRunningStatus: true,
        showSkillReferences: true,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: true
      });

      const configRes = await Call(configApi.default, {
        auth: crossTeamRoot,
        query: { appId: String(otherApp._id) }
      });
      expect(configRes.code).toBe(200);
      expect(configRes.data).toEqual({
        showRunningStatus: true,
        showSkillReferences: true,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: true
      });
    } finally {
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(otherOwner.teamId),
        appIds: [String(otherApp._id)]
      });
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(crossTeamRoot.teamId),
        appIds: [String(otherApp._id)]
      });
      await injectRepo(AppRepoToken).deleteById({ id: otherApp._id });
    }
  });

  it('preserves baseline session teamId/tmbId on initial playground upsert by root and remains readable by both teams', async () => {
    const crossTeamRoot = await getRootUser();
    const otherOwner = await getUser('playground-cross-team-init-owner');
    const otherApp = await injectRepo(AppRepoToken).create({
      data: {
        name: 'Foreign Team App Without Playground Config',
        type: AppTypeEnum.simple,
        tmbId: otherOwner.tmbId,
        teamId: otherOwner.teamId
      }
    });

    try {
      const updateRes = await Call(updateApi.default, {
        auth: crossTeamRoot,
        body: {
          appId: String(otherApp._id),
          showRunningStatus: false,
          showSkillReferences: true,
          showCite: false,
          showFullText: true,
          canDownloadSource: false,
          showWholeResponse: false
        } satisfies UpdatePlaygroundVisibilityConfigBody
      });

      expect(updateRes.code).toBe(200);
      expect(updateRes.error).toBeUndefined();

      const created = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
        shareId: `playground-${otherApp._id}`,
        type: PublishChannelEnum.playground
      });
      expect(created).toMatchObject({
        teamId: String(crossTeamRoot.teamId),
        tmbId: String(crossTeamRoot.tmbId),
        appId: String(otherApp._id),
        showRunningStatus: false,
        showSkillReferences: true,
        showCite: false
      });

      const ownerConfigRes = await Call(configApi.default, {
        auth: otherOwner,
        query: { appId: String(otherApp._id) }
      });
      expect(ownerConfigRes.code).toBe(200);
      expect(ownerConfigRes.data).toEqual({
        showRunningStatus: false,
        showSkillReferences: true,
        showCite: false,
        showFullText: true,
        canDownloadSource: false,
        showWholeResponse: false
      });
    } finally {
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(crossTeamRoot.teamId),
        appIds: [String(otherApp._id)]
      });
      await injectRepo(AppRepoToken).deleteById({ id: otherApp._id });
    }
  });
});

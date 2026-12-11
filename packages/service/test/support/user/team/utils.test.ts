import { afterAll, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import {
  getRunningUserInfoByTmbId,
  getTeamMemberMap,
  getTeamNameMap,
  getUserChatInfo
} from '@fastgpt/service/support/user/team/utils';

describe('getTeamNameMap', () => {
  const createdTeamIds: string[] = [];

  afterAll(async () => {
    if (createdTeamIds.length > 0) {
      await connectionMongo.connection
        .collection('teams')
        .deleteMany({ _id: { $in: createdTeamIds.map((id) => new Types.ObjectId(id)) } });
    }
  });

  it('returns an empty map for empty or invalid ids', async () => {
    expect(await getTeamNameMap([])).toEqual(new Map());
    expect(await getTeamNameMap(['invalid-id', '123456789012'])).toEqual(new Map());
  });

  it('resolves team names by normalized ids and ignores missing or invalid entries', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const [teamA, teamB] = await Promise.all([
      teamRepo.create({
        data: {
          name: 'Alpha Team',
          ownerId: new Types.ObjectId().toHexString()
        }
      }),
      teamRepo.create({
        data: {
          name: 'Beta Team',
          ownerId: new Types.ObjectId().toHexString()
        }
      })
    ]);
    createdTeamIds.push(teamA._id, teamB._id);

    const idA = String(teamA._id);
    const idB = String(teamB._id);
    const missingId = new Types.ObjectId().toHexString();

    const result = await getTeamNameMap([
      idA.toUpperCase(),
      idA,
      idB,
      missingId,
      'not-an-object-id',
      'shareChat-12'
    ]);

    expect(result).toEqual(
      new Map([
        [idA, 'Alpha Team'],
        [idB, 'Beta Team']
      ])
    );
  });
});

describe('getUserChatInfo and getTeamMemberMap tolerant projections', () => {
  const createdTeamIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdTmbIds: Types.ObjectId[] = [];

  afterAll(async () => {
    if (createdTmbIds.length > 0) {
      await connectionMongo.connection
        .collection(TeamMemberCollectionName)
        .deleteMany({ _id: { $in: createdTmbIds } });
    }
    if (createdTeamIds.length > 0) {
      await connectionMongo.connection
        .collection('teams')
        .deleteMany({ _id: { $in: createdTeamIds.map((id) => new Types.ObjectId(id)) } });
    }
    if (createdUserIds.length > 0) {
      await connectionMongo.connection
        .collection('users')
        .deleteMany({ _id: { $in: createdUserIds.map((id) => new Types.ObjectId(id)) } });
    }
  });

  it('loads getUserChatInfo and _id-only getTeamMemberMap when display fields are malformed non-strings', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: `utils-chat-${new Types.ObjectId().toHexString()}`,
        timezone: 'Asia/Tokyo'
      }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Chat Info Team',
        ownerId: user._id,
        openaiAccount: { key: 'sk-test', baseUrl: 'https://api.example.com/v1' },
        externalWorkflowVariables: { env: 'prod' }
      }
    });
    const tmbId = new Types.ObjectId();
    createdUserIds.push(user._id);
    createdTeamIds.push(team._id);
    createdTmbIds.push(tmbId);

    await connectionMongo.connection.collection(TeamMemberCollectionName).insertOne({
      _id: tmbId,
      teamId: new Types.ObjectId(team._id),
      userId: new Types.ObjectId(user._id),
      name: 12345,
      avatar: { bad: true },
      role: 'owner',
      status: 'active',
      createTime: new Date(),
      updateTime: new Date()
    });

    const chatInfo = await getUserChatInfo(String(tmbId));
    expect(chatInfo.timezone).toBe('Asia/Tokyo');
    expect(chatInfo.externalProvider).toEqual({
      openaiAccount: expect.objectContaining({
        key: 'sk-test',
        baseUrl: 'https://api.example.com/v1'
      }),
      externalWorkflowVariables: { env: 'prod' }
    });

    const idOnlyByIds = await getTeamMemberMap({
      teamId: String(team._id),
      memberIds: [String(tmbId), new Types.ObjectId().toHexString()],
      fields: '_id'
    });
    expect(idOnlyByIds).toEqual(new Map([[String(tmbId), { _id: String(tmbId) }]]));

    const idOnlyByTeam = await getTeamMemberMap({
      teamId: String(team._id),
      fields: '_id'
    });
    expect(idOnlyByTeam).toEqual(new Map([[String(tmbId), { _id: String(tmbId) }]]));
  });

  it('loads getUserChatInfo and getRunningUserInfoByTmbId when teams.name is missing or non-string', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const [missingNameUser, nonStringNameUser] = await Promise.all([
      userRepo.create({
        data: {
          username: `utils-missing-name-${new Types.ObjectId().toHexString()}`,
          timezone: 'America/Los_Angeles'
        }
      }),
      userRepo.create({
        data: {
          username: `utils-dirty-name-${new Types.ObjectId().toHexString()}`,
          timezone: 'Europe/London'
        }
      })
    ]);
    const missingNameTeamId = new Types.ObjectId();
    const nonStringNameTeamId = new Types.ObjectId();
    const missingNameTmbId = new Types.ObjectId();
    const nonStringNameTmbId = new Types.ObjectId();

    createdUserIds.push(missingNameUser._id, nonStringNameUser._id);
    createdTeamIds.push(missingNameTeamId.toHexString(), nonStringNameTeamId.toHexString());
    createdTmbIds.push(missingNameTmbId, nonStringNameTmbId);

    const now = new Date();
    await connectionMongo.connection.collection('teams').insertMany([
      {
        _id: missingNameTeamId,
        ownerId: new Types.ObjectId(missingNameUser._id),
        openaiAccount: { key: 'sk-missing-name', baseUrl: 'https://missing.example.com/v1' },
        externalWorkflowVariables: { ENV: 'missing' }
      },
      {
        _id: nonStringNameTeamId,
        name: 98765,
        ownerId: new Types.ObjectId(nonStringNameUser._id),
        openaiAccount: { key: 'sk-dirty-name', baseUrl: 'https://dirty.example.com/v1' },
        externalWorkflowVariables: { ENV: 'dirty' }
      }
    ]);
    await connectionMongo.connection.collection(TeamMemberCollectionName).insertMany([
      {
        _id: missingNameTmbId,
        teamId: missingNameTeamId,
        userId: new Types.ObjectId(missingNameUser._id),
        name: 'Missing Team Member',
        role: 'owner',
        status: 'active',
        createTime: now,
        updateTime: now
      },
      {
        _id: nonStringNameTmbId,
        teamId: nonStringNameTeamId,
        userId: new Types.ObjectId(nonStringNameUser._id),
        name: 'Dirty Team Member',
        role: 'owner',
        status: 'active',
        createTime: now,
        updateTime: now
      }
    ]);

    expect(await getUserChatInfo(missingNameTmbId.toHexString())).toEqual({
      timezone: 'America/Los_Angeles',
      externalProvider: {
        openaiAccount: { key: 'sk-missing-name', baseUrl: 'https://missing.example.com/v1' },
        externalWorkflowVariables: { ENV: 'missing' }
      }
    });
    expect(await getUserChatInfo(nonStringNameTmbId.toHexString())).toEqual({
      timezone: 'Europe/London',
      externalProvider: {
        openaiAccount: { key: 'sk-dirty-name', baseUrl: 'https://dirty.example.com/v1' },
        externalWorkflowVariables: { ENV: 'dirty' }
      }
    });

    expect(await getRunningUserInfoByTmbId(missingNameTmbId.toHexString())).toEqual({
      username: missingNameUser.username,
      teamName: '',
      memberName: 'Missing Team Member',
      contact: '',
      teamId: missingNameTeamId.toHexString(),
      tmbId: missingNameTmbId.toHexString(),
      timezone: 'America/Los_Angeles',
      externalProvider: {
        openaiAccount: { key: 'sk-missing-name', baseUrl: 'https://missing.example.com/v1' },
        externalWorkflowVariables: { ENV: 'missing' }
      }
    });
    expect(await getRunningUserInfoByTmbId(nonStringNameTmbId.toHexString())).toEqual({
      username: nonStringNameUser.username,
      teamName: '',
      memberName: 'Dirty Team Member',
      contact: '',
      teamId: nonStringNameTeamId.toHexString(),
      tmbId: nonStringNameTmbId.toHexString(),
      timezone: 'Europe/London',
      externalProvider: {
        openaiAccount: { key: 'sk-dirty-name', baseUrl: 'https://dirty.example.com/v1' },
        externalWorkflowVariables: { ENV: 'dirty' }
      }
    });
  });
});

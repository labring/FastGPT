import { afterAll, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import {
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
});

import { afterAll, describe, expect, it } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { getTeamNameMap } from '@fastgpt/service/support/user/team/utils';

describe('getTeamNameMap', () => {
  const createdTeamIds: Types.ObjectId[] = [];

  afterAll(async () => {
    if (createdTeamIds.length > 0) {
      await MongoTeam.deleteMany({ _id: { $in: createdTeamIds } });
    }
  });

  it('returns an empty map for empty or invalid ids', async () => {
    expect(await getTeamNameMap([])).toEqual(new Map());
    expect(await getTeamNameMap(['invalid-id', '123456789012'])).toEqual(new Map());
  });

  it('resolves team names by normalized ids and ignores missing or invalid entries', async () => {
    const teamA = await MongoTeam.create({
      name: 'Alpha Team',
      ownerId: new Types.ObjectId()
    });
    const teamB = await MongoTeam.create({
      name: 'Beta Team',
      ownerId: new Types.ObjectId()
    });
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

import { defineRepoToken } from '../../container';
import { MongoTeamSubCouponRepository } from './mongo/repo';
import type { TeamSubCouponRepository } from './repo.type';

export const TeamSubCouponRepoToken = defineRepoToken<TeamSubCouponRepository>(
  'TeamSubCouponRepository',
  {
    mongo: (runtime) => new MongoTeamSubCouponRepository(runtime)
  }
);

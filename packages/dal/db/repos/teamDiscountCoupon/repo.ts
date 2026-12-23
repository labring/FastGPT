import { defineRepoToken } from '../../container';
import { MongoTeamDiscountCouponRepository } from './mongo/repo';
import { OceanBaseTeamDiscountCouponRepository } from './oceanbase/repo';
import type { TeamDiscountCouponRepository } from './repo.type';

export const TeamDiscountCouponRepoToken = defineRepoToken<TeamDiscountCouponRepository>(
  'TeamDiscountCouponRepository',
  {
    mongo: (runtime) => new MongoTeamDiscountCouponRepository(runtime),
    oceanbase: (runtime) => new OceanBaseTeamDiscountCouponRepository(runtime)
  }
);

import { defineRepoToken } from '../../container';
import { MongoTeamSubscriptionRepository } from './mongo/repo';
import type { TeamSubscriptionRepository } from './repo.type';

export const TeamSubscriptionRepoToken = defineRepoToken<TeamSubscriptionRepository>(
  'TeamSubscriptionRepository',
  {
    mongo: (runtime) => new MongoTeamSubscriptionRepository(runtime)
  }
);

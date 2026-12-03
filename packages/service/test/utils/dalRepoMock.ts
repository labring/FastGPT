import type { RepoToken } from '@fastgpt/dal/db/container';

type DalContainerModule = typeof import('@fastgpt/dal/db/container');

/** Clear all temporary method overrides on a repository override bag between tests. */
export const resetDalRepoOverrides = <TRepo extends object>(overrides: Partial<TRepo>): void => {
  for (const key of Object.keys(overrides)) {
    Reflect.deleteProperty(overrides, key);
  }
};

/** Wrap `injectRepo` for one DAL repository token while delegating all others untouched. */
export const createDalRepoContainerMock = <TOverrides extends object>({
  actual,
  tokenName,
  overrides
}: {
  actual: DalContainerModule;
  tokenName: string;
  overrides: TOverrides;
}): DalContainerModule => ({
  ...actual,
  injectRepo: <TRepo extends object>(token: RepoToken<TRepo>): TRepo => {
    const realRepo = actual.injectRepo(token);
    if (token.name !== tokenName) {
      return realRepo;
    }
    return new Proxy(realRepo, {
      get(target, prop, receiver) {
        for (const [key, value] of Object.entries(overrides)) {
          if (key === prop && value !== undefined) {
            return value;
          }
        }
        return Reflect.get(target, prop, receiver);
      }
    });
  }
});

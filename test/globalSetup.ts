import { basename } from 'node:path';
import type { DbDialect } from '@fastgpt/dal/db/types';
import { provisionOceanBaseTestRun, resolveTestDbDialectConfig } from '@fastgpt/dal/testing';
import type { TestProject } from 'vitest/node';
import { createTestMongoReplSet } from '../scripts/test/mongoReplSet.mjs';

const getWorkspaceMongoUri = (sharedUri: string) => {
  const url = new URL(sharedUri);
  const workspaceName = basename(process.cwd()).replace(/[^a-zA-Z0-9_-]/g, '_');
  url.pathname = `/fastgpt_test_${workspaceName}`;
  return url.toString();
};

export default async function setup(project: TestProject) {
  const config = resolveTestDbDialectConfig(process.env);
  project.provide('DB_DIALECT', config.dialect);
  project.provide('OCEANBASE_TEST_EAGER_DDL', config.eagerOceanBaseDdls);

  if (config.dialect === 'oceanbase') {
    const provisioned = await provisionOceanBaseTestRun({
      uri: config.oceanBaseUri,
      logUri: config.oceanBaseLogUri
    });
    project.provide('MONGODB_URI', '');
    project.provide('OCEANBASE_TEST_URI', config.oceanBaseUri);
    project.provide('OCEANBASE_TEST_LOG_URI', config.oceanBaseLogUri ?? '');
    project.provide('OCEANBASE_TEST_DB_PREFIX', provisioned.dbPrefix);
    return async () => {
      await provisioned.teardown();
    };
  }

  project.provide('OCEANBASE_TEST_URI', config.oceanBaseUri ?? '');
  project.provide('OCEANBASE_TEST_LOG_URI', config.oceanBaseLogUri ?? '');
  project.provide('OCEANBASE_TEST_DB_PREFIX', '');

  const sharedUri = process.env.FASTGPT_TEST_MONGODB_URI;
  if (sharedUri) {
    // Workspaces share one Mongo process, but cleanup must stay isolated per database.
    project.provide('MONGODB_URI', getWorkspaceMongoUri(sharedUri));
    return;
  }

  const managedReplSet = await createTestMongoReplSet();
  project.provide('MONGODB_URI', managedReplSet.uri);

  return async () => {
    await managedReplSet.stop();
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    DB_DIALECT: DbDialect;
    MONGODB_URI: string;
    OCEANBASE_TEST_URI: string;
    OCEANBASE_TEST_LOG_URI: string;
    OCEANBASE_TEST_DB_PREFIX: string;
    OCEANBASE_TEST_EAGER_DDL: boolean;
  }
}

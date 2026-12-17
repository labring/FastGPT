import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

const getWorkspaceMongoUri = (sharedUri: string) => {
  const url = new URL(sharedUri);
  const workspaceName = basename(process.cwd()).replace(/[^a-zA-Z0-9_-]/g, '_');
  url.pathname = `/fastgpt_test_${workspaceName}`;
  return url.toString();
};

const createTmpfsDbPath = () => {
  if (process.platform !== 'linux' || process.env.MONGOMS_DBPATH || !existsSync('/dev/shm')) {
    return undefined;
  }
  try {
    return mkdtempSync('/dev/shm/fastgpt-mongoms-');
  } catch {
    return undefined;
  }
};

export default async function setup(project: TestProject) {
  const sharedUri = process.env.FASTGPT_TEST_MONGODB_URI;
  if (sharedUri) {
    // Workspaces share one Mongo process, but cleanup must stay isolated per database.
    project.provide('MONGODB_URI', getWorkspaceMongoUri(sharedUri));
    return;
  }

  const tmpfsDbPath = createTmpfsDbPath();
  const replset = await MongoMemoryReplSet.create({
    ...(tmpfsDbPath ? { instanceOpts: [{ dbPath: tmpfsDbPath }] } : {}),
    replSet: {
      count: 1,
      args: ['--setParameter', 'diagnosticDataCollectionEnabled=false']
    }
  });
  const uri = replset.getUri();
  project.provide('MONGODB_URI', uri);

  return async () => {
    try {
      await replset.stop();
    } finally {
      if (tmpfsDbPath) {
        try {
          rmSync(tmpfsDbPath, { recursive: true, force: true });
        } catch {}
      }
    }
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    MONGODB_URI: string;
  }
}

import { describe, it, expect, vi } from 'vitest';
import type { Readable } from 'node:stream';
import JSZip from 'jszip';

const ideAgentMocks = vi.hoisted(() => ({
  extractToSandboxDirectory: vi.fn(
    async ({
      sandbox,
      targetDirectory,
      openBody
    }: {
      sandbox: {
        writeFiles: (
          entries: Array<{ path: string; data: Buffer }>
        ) => Promise<Array<{ error?: Error | null }>>;
      };
      targetDirectory: string;
      signal?: AbortSignal;
      openBody: () => Promise<Readable>;
    }) => {
      const { readTarZstEntries } = await import('@test/utils/tarZst');
      const fileEntries = (await readTarZstEntries(await openBody()))
        .filter((entry) => entry.type === 'file')
        .map((entry) => ({ path: `${targetDirectory}/${entry.path}`, data: entry.content }));

      if (fileEntries.length > 0) {
        const writeResults = await sandbox.writeFiles(fileEntries);
        const firstErr = writeResults.find((item) => item.error)?.error;
        if (firstErr) {
          throw new Error(`Failed to write extracted skill file: ${firstErr.message}`);
        }
      }
    }
  )
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  extractToSandboxDirectory: ideAgentMocks.extractToSandboxDirectory
}));

import {
  getAgentSkillInfos,
  injectAgentSkillFilesToSandbox
} from '@fastgpt/service/core/ai/sandbox/application/runtime/skill/core';
import * as pvcResizeService from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import {
  insertAgentSkillDoc,
  insertAgentSkillDocs,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import { uploadSkillPackage } from '@fastgpt/service/core/ai/skill/package/storage';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getNanoid } from '@fastgpt/global/common/string/tools';

import { getUser } from '@test/datas/users';
import { createTestOpenSandbox } from '../testFixtures';

const makePackage = async (entries: Array<{ path: string; name: string; description: string }>) => {
  const zip = new JSZip();
  for (const entry of entries) {
    zip.file(
      entry.path,
      `---
name: ${entry.name}
description: ${entry.description}
---

# ${entry.name}`
    );
  }
  return zip.generateAsync({ type: 'nodebuffer' });
};

const makeWriteResults = (entries: Array<{ path: string; data: unknown }>) =>
  entries.map((entry) => ({
    path: entry.path,
    bytesWritten: entry.data instanceof Buffer ? entry.data.length : 0,
    error: null
  }));

const createSkillFilesystemMocks = (directoryPaths: string[] = []) => ({
  readFiles: vi.fn(async () => []),
  getFileInfo: vi.fn(async () => new Map()),
  createDirectories: vi.fn(async (_paths: string[]) => undefined),
  listDirectory: vi.fn(async () =>
    directoryPaths.map((path) => ({
      name: path.split('/').pop() ?? path,
      path,
      isDirectory: true,
      isFile: false
    }))
  ),
  deleteDirectories: vi.fn(async (_paths: string[]) => undefined),
  deleteFiles: vi.fn(async (paths: string[]) =>
    paths.map((path) => ({ path, success: true, error: null }))
  ),
  moveFiles: vi.fn(async (_entries: Array<{ src: string; dest: string }>) => undefined)
});

const WORKSPACE_SKILL_INFO_FIND_COMMAND =
  'for d in \'/workspace\'; do [ -d "$d" ] && set -- "$@" "$d"; done';
describe('runtime skill deploy and scan integration', () => {
  it('scans every recursive skill.md from every selected version directory', async () => {
    const user = await getUser(`runtime-skill-scan-${getNanoid(6)}`);
    const { teamId, tmbId } = user;

    const [skill1, skill2] = await insertAgentSkillDocs([
      {
        name: 'Skill',
        description: '',
        teamId,
        tmbId,
        source: AgentSkillSourceEnum.personal
      },
      {
        name: 'Skill',
        description: '',
        teamId,
        tmbId,
        source: AgentSkillSourceEnum.personal
      }
    ]);
    const skill1VersionId = new Types.ObjectId();
    const skill2VersionId = new Types.ObjectId();
    const skill1TargetDir = `/workspace/projects/${String(skill1VersionId)}`;
    const skill2TargetDir = `/workspace/projects/${String(skill2VersionId)}`;

    const [skill1Package, skill2Package] = await Promise.all([
      makePackage([
        { path: 'skill1/skill.md', name: 'alpha', description: 'Alpha skill' },
        { path: 'skill2/1/skill.md', name: 'beta', description: 'Beta skill' },
        { path: 'skill2/2/skill.md', name: 'gamma', description: 'Gamma skill' }
      ]),
      makePackage([
        { path: 'skill1/skill.md', name: 'delta', description: 'Delta skill' },
        { path: 'skill2/1/skill.md', name: 'epsilon', description: 'Epsilon skill' },
        { path: 'skill2/2/skill.md', name: 'zeta', description: 'Zeta skill' }
      ])
    ]);

    const [skill1Storage, skill2Storage] = await Promise.all([
      uploadSkillPackage({
        teamId,
        skillId: String(skill1._id),
        packageObjectId: 'skill1-v0',
        packageBuffer: skill1Package,
        extension: 'zip'
      }),
      uploadSkillPackage({
        teamId,
        skillId: String(skill2._id),
        packageObjectId: 'skill2-v0',
        packageBuffer: skill2Package,
        extension: 'zip'
      })
    ]);

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
    await Promise.all([
      versionRepo.create({
        data: {
          id: String(skill1VersionId),
          skillId: String(skill1._id),
          tmbId,
          storageKey: skill1Storage.key
        }
      }),
      versionRepo.create({
        data: {
          id: String(skill2VersionId),
          skillId: String(skill2._id),
          tmbId,
          storageKey: skill2Storage.key
        }
      })
    ]);
    await Promise.all([
      updateOneAgentSkillDoc({
        filter: { _id: skill1._id },
        update: { $set: { currentVersionId: skill1VersionId } }
      }),
      updateOneAgentSkillDoc({
        filter: { _id: skill2._id },
        update: { $set: { currentVersionId: skill2VersionId } }
      })
    ]);

    const contentByPath = new Map([
      [
        `${skill1TargetDir}/skill1/skill.md`,
        `---
name: alpha
description: Alpha skill
---`
      ],
      [
        `${skill1TargetDir}/skill2/1/skill.md`,
        `---
name: beta
description: Beta skill
---`
      ],
      [
        `${skill1TargetDir}/skill2/2/skill.md`,
        `---
name: gamma
description: Gamma skill
---`
      ],
      [
        `${skill2TargetDir}/skill1/skill.md`,
        `---
name: delta
description: Delta skill
---`
      ],
      [
        `${skill2TargetDir}/skill2/1/skill.md`,
        `---
name: epsilon
description: Epsilon skill
---`
      ],
      [
        `${skill2TargetDir}/skill2/2/skill.md`,
        `---
name: zeta
description: Zeta skill
---`
      ]
    ]);
    const skillMdPaths = Array.from(contentByPath.keys());
    const sandbox = {
      ...createSkillFilesystemMocks(),
      writeFiles: vi.fn(async (entries: Array<{ path: string; data: Buffer }>) =>
        makeWriteResults(entries)
      ),
      execute: vi.fn(async (command: string) => {
        if (command.includes('-iname "SKILL.md"')) {
          const matchedPaths = skillMdPaths.filter((path) => {
            return command.includes(path.split('/')[3]);
          });
          return {
            exitCode: 0,
            stdout: `${matchedPaths.join('\0')}\0`,
            stderr: ''
          };
        }

        throw new Error(`Unexpected command: ${command}`);
      }),
      readFiles: vi.fn(async (paths: string[]) =>
        paths.map((path) => ({
          path,
          content: contentByPath.get(path) || ''
        }))
      )
    };

    const deployedSkillVersions = await injectAgentSkillFilesToSandbox({
      sandbox: sandbox as any,
      workDirectory: '/workspace',
      skills: (
        await injectRepo(AgentSkillRepoToken).listActive({
          ids: [String(skill1._id), String(skill2._id)]
        })
      ).list
    });
    const result = await getAgentSkillInfos({
      sandbox: sandbox as any,
      skillDirectories: deployedSkillVersions.map(({ targetDir }) => targetDir)
    });

    expect(sandbox.writeFiles).toHaveBeenCalledTimes(2);
    expect(skill1TargetDir).not.toBe(skill2TargetDir);
    const writeEntries = sandbox.writeFiles.mock.calls.flatMap(([entries]) => entries);
    const writtenFilePaths = writeEntries.map((entry: { path: string }) => entry.path);
    expect(writeEntries.every((entry: { data: unknown }) => Buffer.isBuffer(entry.data))).toBe(
      true
    );
    expect(writtenFilePaths).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          new RegExp(`^/workspace/projects/\\.tmp-${String(skill1VersionId)}-.*/skill1/skill\\.md$`)
        ),
        expect.stringMatching(
          new RegExp(`^/workspace/projects/\\.tmp-${String(skill2VersionId)}-.*/skill1/skill\\.md$`)
        )
      ])
    );
    expect(sandbox.execute.mock.calls.some(([command]) => String(command).includes('unzip'))).toBe(
      false
    );
    expect(sandbox.deleteFiles).not.toHaveBeenCalled();
    const [moveEntries] = sandbox.moveFiles.mock.calls[0];
    expect(moveEntries).toHaveLength(2);
    expect(moveEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          src: expect.stringContaining(`/workspace/projects/.tmp-${String(skill1VersionId)}`),
          dest: skill1TargetDir
        }),
        expect.objectContaining({
          src: expect.stringContaining(`/workspace/projects/.tmp-${String(skill2VersionId)}`),
          dest: skill2TargetDir
        })
      ])
    );

    const findSkillCommands = sandbox.execute.mock.calls
      .map(([command]) => command)
      .filter((command) => command.includes('-iname "SKILL.md"'));
    expect(findSkillCommands.some((c) => c.includes(`'${skill1TargetDir}'`))).toBe(true);
    expect(findSkillCommands.some((c) => c.includes(`'${skill2TargetDir}'`))).toBe(true);
    expect(findSkillCommands.some((c) => c.includes(WORKSPACE_SKILL_INFO_FIND_COMMAND))).toBe(
      false
    );
    expect(
      findSkillCommands.every((command) => command.includes('-prune -o -type f -iname "SKILL.md"'))
    ).toBe(true);
    expect(
      findSkillCommands.every(
        (command) =>
          command.includes("-name 'node_modules'") &&
          command.includes("-name '.venv'") &&
          command.includes("-name 'venv'")
      )
    ).toBe(true);
    expect(result).toHaveLength(6);
    expect(result.map((item) => item.name)).toEqual(
      expect.arrayContaining(['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'])
    );
    expect(result.map((item) => item.skillMdPath)).toEqual(
      expect.arrayContaining([
        `${skill1TargetDir}/skill1/skill.md`,
        `${skill1TargetDir}/skill2/1/skill.md`,
        `${skill1TargetDir}/skill2/2/skill.md`,
        `${skill2TargetDir}/skill1/skill.md`,
        `${skill2TargetDir}/skill2/1/skill.md`,
        `${skill2TargetDir}/skill2/2/skill.md`
      ])
    );
  });
});

describe('injectAgentSkillFilesToSandbox', () => {
  it('stops when deployed skill directory enumeration fails', async () => {
    const sandbox = {
      ...createSkillFilesystemMocks(),
      listDirectory: vi.fn().mockRejectedValue(new Error('list failed')),
      writeFiles: vi.fn(),
      execute: vi.fn()
    };

    await expect(
      injectAgentSkillFilesToSandbox({
        sandbox: sandbox as any,
        workDirectory: '/workspace',
        skills: (await injectRepo(AgentSkillRepoToken).listActive({ ids: [] })).list
      })
    ).rejects.toThrow('list failed');

    expect(sandbox.createDirectories).toHaveBeenCalledWith(['/workspace/projects']);
    expect(sandbox.deleteDirectories).not.toHaveBeenCalled();
    expect(sandbox.writeFiles).not.toHaveBeenCalled();
    expect(sandbox.execute).not.toHaveBeenCalled();
  });

  it('uses the version pointed to by skill.currentVersionId', async () => {
    const user = await getUser(`runtime-skill-current-version-${getNanoid(6)}`);
    const { teamId, tmbId } = user;

    const skill = await insertAgentSkillDoc({
      name: 'MultiActive',
      description: '',
      teamId,
      tmbId,
      source: AgentSkillSourceEnum.personal
    });
    const oldVersionId = new Types.ObjectId();
    const latestVersionId = new Types.ObjectId();
    const [oldPackage, latestPackage] = await Promise.all([
      makePackage([{ path: 'skill.md', name: 'old', description: 'Old current skill' }]),
      makePackage([{ path: 'skill.md', name: 'latest', description: 'Latest current skill' }])
    ]);
    const [oldStorage, latestStorage] = await Promise.all([
      uploadSkillPackage({
        teamId,
        skillId: String(skill._id),
        packageObjectId: 'old-current-version',
        packageBuffer: oldPackage,
        extension: 'zip'
      }),
      uploadSkillPackage({
        teamId,
        skillId: String(skill._id),
        packageObjectId: 'latest-current-version',
        packageBuffer: latestPackage,
        extension: 'zip'
      })
    ]);

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
    await Promise.all([
      versionRepo.create({
        data: {
          id: String(oldVersionId),
          skillId: String(skill._id),
          tmbId,
          storageKey: oldStorage.key
        }
      }),
      versionRepo.create({
        data: {
          id: String(latestVersionId),
          skillId: String(skill._id),
          tmbId,
          storageKey: latestStorage.key
        }
      })
    ]);
    await updateOneAgentSkillDoc({
      filter: { _id: skill._id },
      update: { $set: { currentVersionId: latestVersionId } }
    });

    const oldTargetDir = `/workspace/projects/${String(oldVersionId)}`;
    const latestTargetDir = `/workspace/projects/${String(latestVersionId)}`;
    const latestSkillMdPath = `${latestTargetDir}/skill.md`;
    const sandbox = {
      ...createSkillFilesystemMocks(),
      writeFiles: vi.fn(async (entries: Array<{ path: string; data: Buffer }>) =>
        makeWriteResults(entries)
      ),
      execute: vi.fn(async (command: string) => {
        if (command.includes('-iname "SKILL.md"')) {
          return {
            exitCode: 0,
            stdout: `${latestSkillMdPath}\0`,
            stderr: ''
          };
        }

        throw new Error(`Unexpected command: ${command}`);
      }),
      readFiles: vi.fn(async (paths: string[]) =>
        paths[0].endsWith('/state.json')
          ? []
          : [
              {
                path: latestSkillMdPath,
                content: `---
name: latest
description: Latest current skill
---`
              }
            ]
      )
    };

    const deployedSkillVersions = await injectAgentSkillFilesToSandbox({
      sandbox: sandbox as any,
      workDirectory: '/workspace',
      skills: (
        await injectRepo(AgentSkillRepoToken).listActive({
          ids: [String(skill._id)]
        })
      ).list
    });
    const result = await getAgentSkillInfos({
      sandbox: sandbox as any,
      skillDirectories: deployedSkillVersions.map(({ targetDir }) => targetDir)
    });

    expect(
      sandbox.writeFiles.mock.calls[0][0].map((entry: { path: string }) => entry.path)
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`/workspace/projects/.tmp-${String(latestVersionId)}`)
      ])
    );
    expect(sandbox.moveFiles).toHaveBeenCalledWith([
      expect.objectContaining({ dest: latestTargetDir })
    ]);
    const movedDestinations = sandbox.moveFiles.mock.calls.flatMap(([entries]) =>
      entries.map(({ dest }) => dest)
    );
    expect(movedDestinations).not.toContain(oldTargetDir);
    expect(result).toEqual([
      {
        id: latestSkillMdPath,
        name: 'latest',
        description: 'Latest current skill',
        directory: latestTargetDir,
        skillMdPath: latestSkillMdPath
      }
    ]);
  });

  it('injects an authorized global system skill', async () => {
    const user = await getUser(`runtime-system-skill-${getNanoid(6)}`);
    const { teamId, tmbId } = user;
    const skill = await insertAgentSkillDoc({
      name: 'GlobalSystemSkill',
      description: '',
      source: AgentSkillSourceEnum.system
    });
    const versionId = new Types.ObjectId();
    const skillPackage = await makePackage([
      { path: 'skill.md', name: 'system', description: 'Global system skill' }
    ]);
    const storage = await uploadSkillPackage({
      teamId,
      skillId: String(skill._id),
      packageObjectId: 'runtime-system-version',
      packageBuffer: skillPackage,
      extension: 'zip'
    });
    await injectRepo(AgentSkillsVersionRepoToken).create({
      data: {
        id: String(versionId),
        skillId: String(skill._id),
        tmbId,
        storageKey: storage.key
      }
    });
    await updateOneAgentSkillDoc({
      filter: { _id: skill._id },
      update: { $set: { currentVersionId: versionId } }
    });

    const targetDir = `/workspace/projects/${String(versionId)}`;
    const sandbox = {
      ...createSkillFilesystemMocks(),
      writeFiles: vi.fn(async (entries: Array<{ path: string; data: Buffer }>) =>
        makeWriteResults(entries)
      )
    };

    const staticVersions = await injectAgentSkillFilesToSandbox({
      sandbox: sandbox as any,
      workDirectory: '/workspace',
      skills: (
        await injectRepo(AgentSkillRepoToken).listActive({
          ids: [String(skill._id)]
        })
      ).list
    });

    expect(staticVersions).toEqual([
      {
        skillId: String(skill._id),
        name: 'GlobalSystemSkill',
        description: '',
        avatar: undefined,
        source: AgentSkillSourceEnum.system,
        versionId: String(versionId),
        targetDir
      }
    ]);
  });

  it('reuses current versions and preserves versions selected by other nodes', async () => {
    const user = await getUser(`runtime-skill-cached-${getNanoid(6)}`);
    const { teamId, tmbId } = user;

    const skill = await insertAgentSkillDoc({
      name: 'CachedVersion',
      description: '',
      teamId,
      tmbId,
      source: AgentSkillSourceEnum.personal
    });
    const currentVersionId = new Types.ObjectId();
    const staleVersionId = new Types.ObjectId();
    const skillPackage = await makePackage([
      { path: 'skill.md', name: 'cached', description: 'Cached current skill' }
    ]);
    const storage = await uploadSkillPackage({
      teamId,
      skillId: String(skill._id),
      packageObjectId: 'cached-current-version',
      packageBuffer: skillPackage,
      extension: 'zip'
    });

    await injectRepo(AgentSkillsVersionRepoToken).create({
      data: {
        id: String(currentVersionId),
        skillId: String(skill._id),
        tmbId,
        storageKey: storage.key
      }
    });
    await updateOneAgentSkillDoc({
      filter: { _id: skill._id },
      update: { $set: { currentVersionId: currentVersionId } }
    });

    const currentTargetDir = `/workspace/projects/${String(currentVersionId)}`;
    const staleTargetDir = `/workspace/projects/${String(staleVersionId)}`;
    const userProjectDir = `/workspace/projects/demo`;
    const sandbox = {
      ...createSkillFilesystemMocks([currentTargetDir, staleTargetDir, userProjectDir]),
      writeFiles: vi.fn(),
      execute: vi.fn()
    };

    const deployedSkillVersions = await injectAgentSkillFilesToSandbox({
      sandbox: sandbox as any,
      workDirectory: '/workspace',
      skills: (
        await injectRepo(AgentSkillRepoToken).listActive({
          ids: [String(skill._id)]
        })
      ).list
    });

    expect(deployedSkillVersions).toEqual([
      {
        skillId: String(skill._id),
        name: 'CachedVersion',
        description: '',
        avatar: undefined,
        source: AgentSkillSourceEnum.personal,
        versionId: String(currentVersionId),
        targetDir: currentTargetDir
      }
    ]);
    await expect(
      injectAgentSkillFilesToSandbox({
        sandbox: sandbox as any,
        workDirectory: '/workspace',
        skills: []
      })
    ).resolves.toEqual([]);
    expect(sandbox.writeFiles).not.toHaveBeenCalled();
    expect(sandbox.deleteDirectories).not.toHaveBeenCalled();
    expect(sandbox.deleteDirectories).not.toHaveBeenCalledWith([userProjectDir]);
    expect(sandbox.execute).not.toHaveBeenCalled();
  });

  it('clears the previous entrypoint marker when reinstalling a missing skill version directory', async () => {
    const { teamId, tmbId } = await getUser(`runtime-skill-rebuild-${getNanoid(6)}`);
    const skill = await insertAgentSkillDoc({
      name: 'Rebuilt',
      teamId,
      tmbId,
      source: AgentSkillSourceEnum.personal
    });
    const versionId = new Types.ObjectId();
    const storage = await uploadSkillPackage({
      teamId,
      skillId: String(skill._id),
      packageObjectId: 'rebuild',
      packageBuffer: await makePackage([{ path: 'SKILL.md', name: 'Rebuilt', description: '' }]),
      extension: 'zip'
    });
    await injectRepo(AgentSkillsVersionRepoToken).create({
      data: {
        id: String(versionId),
        skillId: String(skill._id),
        tmbId,
        storageKey: storage.key
      }
    });
    await updateOneAgentSkillDoc({
      filter: { _id: skill._id },
      update: { $set: { currentVersionId: versionId } }
    });
    const skills = (
      await injectRepo(AgentSkillRepoToken).listActive({
        ids: [String(skill._id)]
      })
    ).list;

    let state = { values: { skillEntrypoints: [String(versionId), 'another-version'] } };
    const sandbox = {
      ...createSkillFilesystemMocks(['/workspace/projects/0123456789abcdef01234567']),
      readFiles: vi.fn(async () => [
        { path: 'state.json', content: Buffer.from(JSON.stringify(state)), error: null }
      ]),
      writeFiles: vi.fn(async (files: Array<{ path: string; data: unknown }>) => {
        if (files[0].path.endsWith('/state.json')) {
          state = JSON.parse(String(files[0].data));
        }
        return makeWriteResults(files);
      }),
      execute: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
    };

    await expect(
      injectAgentSkillFilesToSandbox({
        sandbox: sandbox as any,
        workDirectory: '/workspace',
        skills
      })
    ).resolves.toEqual([expect.objectContaining({ versionId: String(versionId) })]);
    expect(state.values.skillEntrypoints).toEqual(['another-version']);
    expect(sandbox.moveFiles).toHaveBeenCalledTimes(1);
    expect(sandbox.deleteDirectories).not.toHaveBeenCalled();
  });

  it('throws when a skill package file fails to write', async () => {
    const user = await getUser(`runtime-skill-write-fail-${getNanoid(6)}`);
    const { teamId, tmbId } = user;

    const skill = await insertAgentSkillDoc({
      name: 'Broken',
      description: '',
      teamId,
      tmbId,
      source: AgentSkillSourceEnum.personal
    });
    const skillPackage = await makePackage([
      { path: 'skill.md', name: 'broken', description: 'Broken skill' }
    ]);
    const skillStorage = await uploadSkillPackage({
      teamId,
      skillId: String(skill._id),
      packageObjectId: 'broken-v0',
      packageBuffer: skillPackage,
      extension: 'zip'
    });

    const skillVersionId = new Types.ObjectId();
    await injectRepo(AgentSkillsVersionRepoToken).create({
      data: {
        id: String(skillVersionId),
        skillId: String(skill._id),
        tmbId,
        storageKey: skillStorage.key
      }
    });
    await updateOneAgentSkillDoc({
      filter: { _id: skill._id },
      update: { $set: { currentVersionId: skillVersionId } }
    });

    const writeError = new Error('write failed');
    const sandbox = {
      ...createSkillFilesystemMocks(),
      writeFiles: vi.fn(async (entries: Array<{ path: string; data: Buffer }>) =>
        entries.map((entry) => ({
          path: entry.path,
          bytesWritten: 0,
          error: writeError
        }))
      ),
      execute: vi.fn()
    };

    await expect(
      injectAgentSkillFilesToSandbox({
        sandbox: sandbox as any,
        workDirectory: '/workspace',
        skills: (
          await injectRepo(AgentSkillRepoToken).listActive({
            ids: [String(skill._id)]
          })
        ).list
      })
    ).rejects.toThrow('Failed to write extracted skill file: write failed');
    expect(sandbox.deleteDirectories).toHaveBeenCalledWith([
      expect.stringContaining(`/workspace/projects/.tmp-${String(skillVersionId)}`)
    ]);
    expect(sandbox.execute).not.toHaveBeenCalled();
    expect(sandbox.readFiles).not.toHaveBeenCalled();
  });

  it('returns empty array when skills are invalid/deleted or missing current version', async () => {
    const user = await getUser(`runtime-skill-empty-${getNanoid(6)}`);
    const { teamId, tmbId } = user;

    const sandbox = {
      ...createSkillFilesystemMocks(),
      writeFiles: vi.fn(),
      execute: vi.fn()
    };

    // 1. Test when skill is invalid or deleted (skills.length === 0)
    const resultNoSkills = await injectAgentSkillFilesToSandbox({
      sandbox: sandbox as any,
      workDirectory: '/workspace',
      skills: (
        await injectRepo(AgentSkillRepoToken).listActive({
          ids: [new Types.ObjectId().toHexString()]
        })
      ).list
    });
    expect(resultNoSkills).toEqual([]);

    // 2. Test when skill exists but has no current version (deployableSkills.length === 0)
    const skill = await insertAgentSkillDoc({
      name: 'NoVersionSkill',
      description: '',
      teamId,
      tmbId,
      source: AgentSkillSourceEnum.personal
    });
    const resultNoVersion = await injectAgentSkillFilesToSandbox({
      sandbox: sandbox as any,
      workDirectory: '/workspace',
      skills: (
        await injectRepo(AgentSkillRepoToken).listActive({
          ids: [String(skill._id)]
        })
      ).list
    });
    expect(resultNoVersion).toEqual([]);
  });

  it('skips unknown source, unknown type, and unknown creationStatus on both first deploy and cache hit', async () => {
    const { teamId, tmbId } = await getUser(`runtime-skill-unknown-enums-${getNanoid(6)}`);
    const createReadySkillWithVersion = async (name: string) => {
      const skill = await insertAgentSkillDoc({
        name,
        description: `${name} desc`,
        teamId,
        tmbId,
        source: AgentSkillSourceEnum.personal
      });
      const versionId = new Types.ObjectId();
      const storage = await uploadSkillPackage({
        teamId,
        skillId: String(skill._id),
        packageObjectId: `${name}-${getNanoid(4)}`,
        packageBuffer: await makePackage([{ path: 'SKILL.md', name, description: name }]),
        extension: 'zip'
      });
      await injectRepo(AgentSkillsVersionRepoToken).create({
        data: {
          id: String(versionId),
          skillId: String(skill._id),
          tmbId,
          storageKey: storage.key
        }
      });
      await updateOneAgentSkillDoc({
        filter: { _id: skill._id },
        update: { $set: { currentVersionId: versionId } }
      });
      return { skill, versionId };
    };

    const normal = await createReadySkillWithVersion('NormalSkill');
    const unknownSource = await createReadySkillWithVersion('UnknownSourceSkill');
    const unknownType = await createReadySkillWithVersion('UnknownTypeSkill');
    const unknownCreationStatus = await createReadySkillWithVersion('UnknownStatusSkill');

    const rawCollection = connectionMongo.connection.db!.collection('agent_skills');
    await Promise.all([
      rawCollection.updateOne(
        { _id: unknownSource.skill._id },
        { $set: { source: 'marketplace_v2' } }
      ),
      rawCollection.updateOne({ _id: unknownType.skill._id }, { $set: { type: 'bundle_v2' } }),
      rawCollection.updateOne(
        { _id: unknownCreationStatus.skill._id },
        { $set: { creationStatus: 'archiving' } }
      )
    ]);

    const loadedSkills = (
      await injectRepo(AgentSkillRepoToken).listActive({
        ids: [
          String(normal.skill._id),
          String(unknownSource.skill._id),
          String(unknownType.skill._id),
          String(unknownCreationStatus.skill._id)
        ]
      })
    ).list;
    expect(loadedSkills).toHaveLength(4);

    // 1. 首次部署：仅解压并移动正常 ready skill，跳过未知 source/type/creationStatus
    const { client: coldSandbox } = createTestOpenSandbox('pod-cold-enum');
    vi.spyOn(coldSandbox, 'createDirectories').mockResolvedValue(undefined);
    vi.spyOn(coldSandbox, 'listDirectory').mockResolvedValue([]);
    vi.spyOn(coldSandbox, 'deleteDirectories').mockResolvedValue(undefined);
    const coldMoveFiles = vi.spyOn(coldSandbox, 'moveFiles').mockResolvedValue(undefined);
    vi.spyOn(coldSandbox, 'writeFiles').mockImplementation(async (entries) =>
      entries.map((entry) => ({
        path: entry.path,
        bytesWritten: Buffer.isBuffer(entry.data)
          ? entry.data.length
          : Buffer.byteLength(String(entry.data)),
        error: null
      }))
    );
    vi.spyOn(coldSandbox, 'readFiles').mockResolvedValue([]);
    vi.spyOn(coldSandbox, 'execute').mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

    const coldDeployed = await injectAgentSkillFilesToSandbox({
      sandbox: coldSandbox,
      workDirectory: '/workspace',
      skills: loadedSkills
    });
    expect(coldDeployed.map((item) => item.skillId)).toEqual([String(normal.skill._id)]);
    expect(coldMoveFiles).toHaveBeenCalledTimes(1);
    expect(coldMoveFiles).toHaveBeenCalledWith([
      expect.objectContaining({ dest: `/workspace/projects/${String(normal.versionId)}` })
    ]);

    // 2. 目录缓存命中：即使 4 个版本目录均已存在，也绝不把未知枚举技能返回给入口脚本执行器
    const cachedDirs = [
      `/workspace/projects/${String(normal.versionId)}`,
      `/workspace/projects/${String(unknownSource.versionId)}`,
      `/workspace/projects/${String(unknownType.versionId)}`,
      `/workspace/projects/${String(unknownCreationStatus.versionId)}`
    ];
    const { client: warmSandbox } = createTestOpenSandbox('pod-warm-enum');
    vi.spyOn(warmSandbox, 'createDirectories').mockResolvedValue(undefined);
    vi.spyOn(warmSandbox, 'listDirectory').mockResolvedValue(
      cachedDirs.map((path) => ({
        name: path.split('/').pop() || path,
        path,
        isDirectory: true,
        isFile: false
      }))
    );
    vi.spyOn(warmSandbox, 'deleteDirectories').mockResolvedValue(undefined);
    const warmMoveFiles = vi.spyOn(warmSandbox, 'moveFiles').mockResolvedValue(undefined);
    const warmWriteFiles = vi.spyOn(warmSandbox, 'writeFiles').mockResolvedValue([]);
    vi.spyOn(warmSandbox, 'execute').mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

    const warmDeployed = await injectAgentSkillFilesToSandbox({
      sandbox: warmSandbox,
      workDirectory: '/workspace',
      skills: loadedSkills
    });
    expect(warmDeployed.map((item) => item.skillId)).toEqual([String(normal.skill._id)]);
    expect(warmWriteFiles).not.toHaveBeenCalled();
    expect(warmMoveFiles).not.toHaveBeenCalled();
  });
});

describe('getAgentSkillInfos', () => {
  it('uses the injected sandbox instance to load sandbox-workspace skill infos', async () => {
    const sandbox = {
      execute: vi.fn(async (_cmd?: string) => ({
        exitCode: 0,
        stdout: '/workspace/Report/SKILL.md\0',
        stderr: ''
      })),
      readFiles: vi.fn(async () => [
        {
          path: '/workspace/Report/SKILL.md',
          content: `---
name: Report
description: Write reports
---

# Report`
        }
      ])
    };
    const skillInfos = await getAgentSkillInfos({
      workDirectory: '/workspace',
      sandbox: sandbox as any
    });

    expect(sandbox.execute).toHaveBeenCalledTimes(1);
    const executedFindCommand = String(sandbox.execute.mock.calls[0][0]);
    expect(executedFindCommand).toContain("'/workspace'");
    expect(executedFindCommand).toContain('-iname "SKILL.md"');
    expect(executedFindCommand).toContain("-name '.fastgpt'");
    expect(executedFindCommand).toContain("-name 'lost+found'");
    expect(executedFindCommand).toContain("-name 'node_modules'");
    expect(sandbox.readFiles).toHaveBeenCalledWith(['/workspace/Report/SKILL.md']);
    expect(skillInfos).toEqual([
      {
        id: '/workspace/Report/SKILL.md',
        name: 'Report',
        description: 'Write reports',
        directory: '/workspace/Report',
        skillMdPath: '/workspace/Report/SKILL.md'
      }
    ]);
  });

  it('attaches parent skill app metadata by deployed version directory', async () => {
    const sandbox = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        stdout: '/workspace/.skills/version_1/fetch-webpage/SKILL.md\0',
        stderr: ''
      })),
      readFiles: vi.fn(async () => [
        {
          path: '/workspace/.skills/version_1/fetch-webpage/SKILL.md',
          content: `---
name: fetch-webpage
description: Read webpages
---

# Fetch webpage`
        }
      ])
    };

    const skillInfos = await getAgentSkillInfos({
      skillDirectories: ['/workspace/.skills/version_1'],
      deployedSkillVersions: [
        {
          skillId: 'skill_app_1',
          name: 'Web Research App',
          description: 'Contains webpage fetch and summary skills',
          versionId: 'version_1',
          targetDir: '/workspace/.skills/version_1'
        }
      ],
      sandbox: sandbox as any
    });

    expect(skillInfos).toEqual([
      {
        id: '/workspace/.skills/version_1/fetch-webpage/SKILL.md',
        appId: 'skill_app_1',
        appName: 'Web Research App',
        appDescription: 'Contains webpage fetch and summary skills',
        name: 'fetch-webpage',
        description: 'Read webpages',
        directory: '/workspace/.skills/version_1/fetch-webpage',
        skillMdPath: '/workspace/.skills/version_1/fetch-webpage/SKILL.md'
      }
    ]);
  });

  it('returns empty skill list for whitespace-only directories and prefixes leading dash directories', async () => {
    const emptySandbox = {
      execute: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
      readFiles: vi.fn(async () => [])
    };

    await expect(
      getAgentSkillInfos({
        skillDirectories: ['   ', '\t'],
        sandbox: emptySandbox as any
      })
    ).resolves.toEqual([]);
    expect(emptySandbox.execute).toHaveBeenCalledWith('true', { idempotent: true });

    const dashSandbox = {
      execute: vi.fn(async (_cmd?: string) => ({ stdout: '', stderr: '', exitCode: 0 })),
      readFiles: vi.fn(async () => [])
    };
    await getAgentSkillInfos({
      skillDirectories: ['-dash-dir'],
      sandbox: dashSandbox as any
    });
    const cmd = dashSandbox.execute.mock.calls[0][0] as string;
    expect(cmd).toContain("'./-dash-dir'");
    expect(cmd).not.toContain("'-dash-dir'");
  });
});

describe('getAgentSkillInfos recursive scan', () => {
  it('keeps valid skills across depths including duplicate names and skips invalid or unnamed SKILL.md', async () => {
    const root = '/workspace/projects/version-mixed';
    const contentByPath: Record<string, string> = {
      [`${root}/SKILL.md`]: '---\nname: root-skill\ndescription: Root skill\n---\n',
      [`${root}/skills/a/SKILL.md`]: '---\nname: same\ndescription: First\n---\n',
      [`${root}/skills/b/SKILL.md`]: '---\nname: same\ndescription: Second\n---\n',
      [`${root}/skills/writer/helpers/review/SKILL.md`]:
        '---\nname: reviewer\ndescription: Review helper\n---\n',
      [`${root}/examples/template/SKILL.md`]: '# Missing frontmatter',
      [`${root}/drafts/SKILL.md`]: '---\ndescription: Missing name\n---\n'
    };

    const sandbox = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        stdout: Object.keys(contentByPath)
          .map((path) => `${path}\0`)
          .join(''),
        stderr: ''
      })),
      readFiles: vi.fn(async (paths: string[]) =>
        paths.map((path) => ({ path, content: contentByPath[path] ?? '', error: null }))
      )
    };

    const skillInfos = await getAgentSkillInfos({
      skillDirectories: [root],
      sandbox: sandbox as any
    });

    expect(
      skillInfos.map(({ id, name, description, skillMdPath }) => ({
        id,
        name,
        description,
        skillMdPath
      }))
    ).toEqual([
      {
        id: `${root}/SKILL.md`,
        name: 'root-skill',
        description: 'Root skill',
        skillMdPath: `${root}/SKILL.md`
      },
      {
        id: `${root}/skills/a/SKILL.md`,
        name: 'same',
        description: 'First',
        skillMdPath: `${root}/skills/a/SKILL.md`
      },
      {
        id: `${root}/skills/b/SKILL.md`,
        name: 'same',
        description: 'Second',
        skillMdPath: `${root}/skills/b/SKILL.md`
      },
      {
        id: `${root}/skills/writer/helpers/review/SKILL.md`,
        name: 'reviewer',
        description: 'Review helper',
        skillMdPath: `${root}/skills/writer/helpers/review/SKILL.md`
      }
    ]);
  });
  it('cleans temp dirs and retries sequentially on ENOSPC via runWithSandboxPvcDiskFullRetry', async () => {
    const user = await getUser(`runtime-skill-enospc-${getNanoid(6)}`);
    const { teamId, tmbId } = user;
    const versionId = new Types.ObjectId();
    const skill = await insertAgentSkillDoc({
      name: 'LargeSkill',
      description: '',
      teamId,
      tmbId,
      source: AgentSkillSourceEnum.personal,
      currentVersionId: versionId
    });
    await injectRepo(AgentSkillsVersionRepoToken).create({
      data: {
        id: String(versionId),
        skillId: String(skill._id),
        tmbId,
        storageKey: 'skills/large.tar.zst'
      }
    });

    const events: string[] = [];
    const defaultExtractImpl = ideAgentMocks.extractToSandboxDirectory.getMockImplementation();
    const retrySpy = vi
      .spyOn(pvcResizeService, 'runWithSandboxPvcDiskFullRetry')
      .mockImplementationOnce(async ({ strategy, beforeRetry, run }) => {
        expect(strategy).toBe('max');
        try {
          return await run();
        } catch (error) {
          expect((error as Error).message).toContain('No space left on device');
          events.push('resize');
          await beforeRetry?.();
          return await run();
        }
      });

    let attempts = 0;
    ideAgentMocks.extractToSandboxDirectory.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        events.push('extract-1-enospc');
        throw new Error('No space left on device (os error 28)');
      }
      events.push('extract-2-ok');
    });

    const sandbox = {
      ...createSkillFilesystemMocks(),
      deleteDirectories: vi.fn(async () => {
        events.push('cleanup');
      })
    };

    try {
      await injectAgentSkillFilesToSandbox({
        sandbox: sandbox as any,
        workDirectory: '/workspace',
        skills: [
          {
            _id: String(skill._id),
            name: skill.name,
            description: skill.description,
            avatar: skill.avatar,
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.skill,
            creationStatus: AgentSkillCreationStatusEnum.ready,
            currentVersionId: String(versionId)
          }
        ]
      });
      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['extract-1-enospc', 'resize', 'cleanup', 'extract-2-ok']);
      expect(sandbox.moveFiles).toHaveBeenCalledTimes(1);
    } finally {
      retrySpy.mockRestore();
      if (defaultExtractImpl) {
        ideAgentMocks.extractToSandboxDirectory.mockImplementation(defaultExtractImpl);
      }
    }
  });
});

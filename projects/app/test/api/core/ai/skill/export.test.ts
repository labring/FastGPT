import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';
import { withDownloadTicket } from '@test/utils/exportDownload';
import signExport from '@/pages/api/core/ai/skill/export/getDownloadTicket';
import downloadExport from '@/pages/api/core/ai/skill/export';
import { deleteAgentSkillDocs, insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { getRootUser, getUser } from '@test/datas/users';
import { getSkillEditRuntimeContext } from '@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime';
import { jsonRes } from '@fastgpt/service/common/response';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

const handler = withDownloadTicket(signExport, downloadExport);

const skillExportMocks = vi.hoisted(() => ({
  streamSkillEditWorkspaceZipMock: vi.fn()
}));

vi.mock(
  '@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime')
      >();
    return {
      ...actual,
      getSkillEditRuntimeContext: vi.fn(),
      streamSkillEditWorkspaceZip: skillExportMocks.streamSkillEditWorkspaceZipMock
    };
  }
);

const mockJsonRes = vi.mocked(jsonRes);

function makeMockRes() {
  const headers: Record<string, any> = {};
  const chunks: Buffer[] = [];
  let statusCode = 200;

  const stream = new PassThrough();
  stream.on('data', (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  const res: any = Object.defineProperties(
    Object.assign(stream, {
      removeHeader: vi.fn(),
      setHeader: vi.fn((key: string, value: any) => {
        headers[key] = value;
      }),
      status: vi.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      json: vi.fn()
    }),
    {
      headers: {
        enumerable: true,
        get: () => headers
      },
      bodyBuffer: {
        enumerable: true,
        get: () => Buffer.concat(chunks)
      },
      statusCode: {
        enumerable: true,
        get: () => statusCode
      }
    }
  );
  return res;
}

function makeMockReq(opts: { method?: string; query?: Record<string, any>; auth?: any } = {}) {
  return {
    method: opts.method ?? 'GET',
    query: opts.query ?? {},
    auth: opts.auth
  } as any;
}

describe('GET /api/core/ai/skill/export', () => {
  const createdSkillIds: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (createdSkillIds.length === 0) return;

    await deleteAgentSkillDocs({ _id: { $in: createdSkillIds } });
    createdSkillIds.length = 0;
  });

  const createPersonalSkill = async ({
    user,
    name
  }: {
    user: Awaited<ReturnType<typeof getRootUser>>;
    name: string;
  }) => {
    const skill = await insertAgentSkillDoc({
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      name,
      description: '',
      category: [],
      teamId: user.teamId,
      tmbId: user.tmbId
    });
    createdSkillIds.push(String(skill._id));

    return skill;
  };

  it('同 team 用户可流式将 edit sandbox 工作区导出为 .zip', async () => {
    const user = await getRootUser();
    const skill = await createPersonalSkill({ user, name: 'workspace-skill' });
    const skillId = String(skill._id);

    skillExportMocks.streamSkillEditWorkspaceZipMock.mockImplementationOnce(
      async ({ createArchive, onHeadersReady, outputStream, onLeaseAcquired }) => {
        await onLeaseAcquired();
        onHeadersReady();
        const archive = createArchive();
        const task = pipeline(archive, outputStream);
        archive.append(Buffer.alloc(0), { name: 'skills/' });
        archive.append(Buffer.alloc(0), { name: 'skills/demo/' });
        archive.append(Buffer.from('---\nname: demo\n---\n# Demo'), {
          name: 'skills/demo/SKILL.md',
          mode: 0o644
        });
        archive.append(Buffer.alloc(0), { name: 'skills/demo/empty.txt', mode: 0o644 });
        await archive.finalize();
        await task;
      }
    );

    const res = makeMockRes();
    const req = makeMockReq({ auth: user, query: { skillId } });

    await handler(req, res);

    expect(mockJsonRes).not.toHaveBeenCalled();
    expect(skillExportMocks.streamSkillEditWorkspaceZipMock).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId,
        teamId: user.teamId,
        outputStream: res,
        createArchive: expect.any(Function),
        onHeadersReady: expect.any(Function)
      })
    );
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/zip');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      expect.stringContaining("filename*=UTF-8''")
    );
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store, no-transform');
    expect(res.status).toHaveBeenCalledWith(200);
    const exportedZip = await JSZip.loadAsync(res.bodyBuffer);
    expect(await exportedZip.file('skills/demo/SKILL.md')?.async('string')).toBe(
      '---\nname: demo\n---\n# Demo'
    );
    expect((await exportedZip.file('skills/demo/empty.txt')?.async('nodebuffer'))?.length).toBe(0);
    expect(addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: AuditEventEnum.EXPORT_SKILL,
        resources: [
          expect.objectContaining({
            type: 'skill',
            id: skillId,
            name: 'workspace-skill'
          })
        ],
        params: expect.objectContaining({ skillName: 'workspace-skill' })
      })
    );
  });

  it('跨团队 root 按技能所属团队检查和读取工作区，保留操作者审计', async () => {
    const root = await getRootUser();
    const owner = await getUser('workspace-owner');
    const skill = await createPersonalSkill({ user: owner, name: 'cross-team' });
    const skillId = String(skill._id);
    skillExportMocks.streamSkillEditWorkspaceZipMock.mockImplementationOnce(
      async ({ onLeaseAcquired }) => onLeaseAcquired()
    );
    await handler(makeMockReq({ auth: root, query: { skillId } }), makeMockRes());
    expect(vi.mocked(getSkillEditRuntimeContext).mock.calls).toEqual(
      Array(3).fill([{ skillId, teamId: owner.teamId }])
    );
    expect(skillExportMocks.streamSkillEditWorkspaceZipMock).toHaveBeenCalledWith(
      expect.objectContaining({ skillId, teamId: owner.teamId })
    );
    expect(addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: root.teamId, tmbId: root.tmbId })
    );
  });

  it('无团队工作区的系统技能在签票时拒绝导出', async () => {
    const user = await getRootUser();
    const skill = await insertAgentSkillDoc({
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.system,
      name: 'system-without-workspace',
      description: '',
      category: []
    });
    createdSkillIds.push(String(skill._id));

    await expect(
      handler(makeMockReq({ auth: user, query: { skillId: String(skill._id) } }), makeMockRes())
    ).resolves.toMatchObject({ error: { statusCode: 400, message: SkillErrEnum.noStorage } });
    expect(getSkillEditRuntimeContext).not.toHaveBeenCalled();
    expect(skillExportMocks.streamSkillEditWorkspaceZipMock).not.toHaveBeenCalled();
    expect(addAuditLog).not.toHaveBeenCalled();
  });

  it('工作区打包失败时应透传原始错误交由 NextAPI 处理', async () => {
    const user = await getRootUser();
    const skill = await createPersonalSkill({ user, name: 'workspace-package-error' });
    const packageError = new UserError(SkillErrEnum.editSandboxNotRunning);

    skillExportMocks.streamSkillEditWorkspaceZipMock.mockRejectedValueOnce(packageError);

    const res = makeMockRes();
    const req = makeMockReq({ auth: user, query: { skillId: String(skill._id) } });

    await expect(handler(req, res)).resolves.toMatchObject({
      code: 500,
      error: packageError
    });
    expect(mockJsonRes).not.toHaveBeenCalled();
  });

  it('工作区打包缺少 SKILL.md 时应向上抛出错误', async () => {
    const user = await getRootUser();
    const skill = await createPersonalSkill({ user, name: 'workspace-missing-skill-md' });

    skillExportMocks.streamSkillEditWorkspaceZipMock.mockRejectedValueOnce(
      new Error(
        'Missing required file: SKILL.md (expected at root or inside a top-level directory)'
      )
    );

    const res = makeMockRes();
    const req = makeMockReq({ auth: user, query: { skillId: String(skill._id) } });

    await expect(handler(req, res)).resolves.toMatchObject({
      code: 500,
      error: expect.objectContaining({
        message: expect.stringContaining('Missing required file: SKILL.md')
      })
    });
  });

  it('rejects exporting skills with unknown node type fail-closed (HTTP 400)', async () => {
    const user = await getRootUser();
    const skill = await createPersonalSkill({ user, name: 'unknown-type-export' });
    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne({ _id: skill._id }, { $set: { type: 'future_skill_type' } });

    const res = makeMockRes();
    const req = makeMockReq({ auth: user, query: { skillId: String(skill._id) } });

    await expect(handler(req, res)).resolves.toMatchObject({
      error: { statusCode: 400, message: 'common:api_error.validation_error' }
    });
    expect(skillExportMocks.streamSkillEditWorkspaceZipMock).not.toHaveBeenCalled();
  });

  it('rejects exporting skills with unknown creationStatus fail-closed (HTTP 400)', async () => {
    const user = await getRootUser();
    const skill = await createPersonalSkill({ user, name: 'archiving-export' });
    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne({ _id: skill._id }, { $set: { creationStatus: 'archiving' } });

    const res = makeMockRes();
    const req = makeMockReq({ auth: user, query: { skillId: String(skill._id) } });

    await expect(handler(req, res)).resolves.toMatchObject({
      error: { statusCode: 400, message: SkillErrEnum.noStorage }
    });
    expect(skillExportMocks.streamSkillEditWorkspaceZipMock).not.toHaveBeenCalled();
  });
});

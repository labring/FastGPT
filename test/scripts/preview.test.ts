import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import { computeAffectedTestPlan, formatActionOutputs } from '../../scripts/test/affected.mjs';

const workflow = (name: string) =>
  load(readFileSync(new URL('../../' + name, import.meta.url), 'utf8'));
const build = workflow('.github/workflows/preview-fastgpt-build.yml');
const push = workflow('.github/workflows/preview-fastgpt-push.yml');
const pro = workflow('.github/workflows/preview-pro.yml');
const sha = 'a'.repeat(40);
const metaName = 'preview-build-meta-7-' + sha;
const head = { sha, ref: 'feature', repo: { id: 99, full_name: 'fork/FastGPT' } };
const command = {
  id: 8,
  body: '/preview',
  issue_url: 'https://api.github.com/repos/org/FastGPT/issues/7',
  author_association: 'MEMBER',
  user: { login: 'member', type: 'User' }
};
const run = (id: number, event = 'issue_comment') => ({
  id,
  event,
  workflow_id: 5,
  path: '.github/workflows/preview-fastgpt-build.yml',
  conclusion: 'success',
  head_branch: event === 'pull_request' ? head.ref : 'main',
  head_sha: event === 'pull_request' ? sha : 'b'.repeat(40),
  head_repository: head.repo
});

/** 执行工作流内的实际脚本，只替换 Actions API 和 runner 文件系统。 */
function preview(files = ['projects/app/a.ts'], event = 'issue_comment') {
  const comment = { ...command };
  const pr = {
    number: 7,
    state: 'open',
    labels: [{ name: 'qa:wait' }],
    head: { ...head },
    author_association: 'NONE',
    user: { login: 'external' }
  };
  const runs = [run(30, event), run(20), run(10, 'pull_request')];
  const artifacts = new Map<number, string[]>();
  const expired = new Set<string>();
  const comments: { user: { login: string }; body: string }[] = [];
  const listWorkflowRunArtifacts = ({ run_id }: { run_id: number }) => ({
    data: {
      artifacts: artifacts.get(run_id)?.map((name) => ({ name, expired: expired.has(name) })) ?? []
    }
  });
  const listWorkflowRuns = ({ event }: { event: string }) => ({
    data: { workflow_runs: runs.filter((item) => item.event === event && item.id !== 30) }
  });
  const github = {
    rest: {
      actions: {
        listWorkflowRunArtifacts,
        listWorkflowRuns,
        listArtifactsForRepo: () =>
          [...artifacts].flatMap(([id, names]) =>
            names.map((name) => ({ name, workflow_run: { id } }))
          ),
        getWorkflowRun: ({ run_id }: { run_id: number }) => ({
          data: runs.find((r) => r.id === run_id)
        })
      },
      pulls: {
        get: () => ({ data: pr }),
        listFiles: () => files.map((filename) => ({ filename }))
      },
      issues: {
        getComment: () => ({ data: comment }),
        listComments: () => ({ data: comments }),
        createComment: vi.fn()
      },
      repos: { getCollaboratorPermissionLevel: () => ({ data: { permission: 'read' } }) }
    },
    paginate: (fn: Function, params: object) => {
      const result = fn(params);
      return result.data?.artifacts ?? result.data?.workflow_runs ?? result.data ?? result;
    }
  };
  let metadata = '';
  const fs = {
    writeFileSync: (_: string, data: string) => {
      metadata = data;
    },
    existsSync: () => !!metadata,
    readFileSync: () => metadata
  };
  const execute = async (
    job: { steps: { id?: string; with?: { script?: string } }[] },
    { id, env = {} }: { id: string; env?: Record<string, string> }
  ) => {
    const output: Record<string, string> = {};
    const context = {
      repo: { owner: 'org', repo: 'FastGPT' },
      runId: 30,
      actor: 'member',
      eventName: id === 'preview_matrix' ? event : 'workflow_run',
      payload: {
        action: 'labeled',
        label: { name: 'qa:wait' },
        pull_request: pr,
        comment,
        issue: { number: 7, pull_request: {} },
        repository: { default_branch: 'main' },
        workflow_run: runs[0]
      }
    };
    const script = job.steps.find((step) => step.id === id)?.with?.script;
    if (!script) throw new Error('Missing workflow step ' + id);
    const invoke = new Function(
      'github',
      'context',
      'core',
      'require',
      'process',
      'return (async()=>{' + script + '})()'
    );
    await invoke(
      github,
      context,
      {
        setOutput: (key: string, value: string) => {
          output[key] = value;
        },
        info: vi.fn(),
        warning: vi.fn()
      },
      (name: string) => (name === 'fs' ? fs : { join: () => '/meta' }),
      { env: { RUNNER_TEMP_DIR: '/tmp', META_ARTIFACT_NAME: metaName, ...env } }
    );
    return output;
  };
  return {
    pr,
    expired,
    comment,
    comments,
    artifacts,
    runs,
    buildPlan: async () => {
      const output = await execute(build.jobs.detect_changes, { id: 'preview_matrix' });
      artifacts.set(30, metadata ? [metaName] : []);
      return output;
    },
    prepare: () => execute(push.jobs.prepare, { id: 'prepare' }),
    guard: () =>
      execute(push.jobs.push, {
        id: 'guard',
        env: { PR_NUMBER: '7', PREVIEW_IMAGE: 'fastgpt', PREVIEW_SHA: sha }
      })
  };
}

// 在事件样例上直接求值工作流中的分组、取消与启动条件。仅适配这两个工作流使用的表达式。
function route(spec: typeof build, event: Record<string, unknown>) {
  const github = {
    event_name: event.comment
      ? 'issue_comment'
      : spec.on.pull_request
        ? 'pull_request'
        : 'pull_request_target',
    event,
    run_id: 42
  };
  const evaluate = (expression: string) => {
    const source = expression
      .replace(/^\$\{\{|\}\}$/g, '')
      .replaceAll('labels.*.name', 'labels.map(label => label.name)');
    return new Function('github', 'contains', 'fromJSON', 'format', 'return (' + source + ')')(
      github,
      (values: string[], value: string) => values.includes(value),
      JSON.parse,
      (template: string, id: number) => template.replace('{0}', String(id))
    );
  };
  return {
    group: evaluate(spec.concurrency.group),
    cancel: evaluate(spec.concurrency['cancel-in-progress']),
    detect: Boolean(evaluate(spec.jobs.detect_changes.if))
  };
}

describe('preview event routing', () => {
  const issue = { number: 7, pull_request: {} };
  const comment = (body: string) => ({ action: 'created', issue, comment: { ...command, body } });
  const pull_request = { number: 7, author_association: 'MEMBER', labels: [] };
  const label = { name: 'qa:wait' };
  it.each([build, pro])('cancels a manual build on an unlabeled update in $name', (spec) => {
    const manual = route(spec, comment('/preview'));
    const { group } = manual;
    expect(manual).toMatchObject({ cancel: false, detect: true });
    expect((spec.on.pull_request ?? spec.on.pull_request_target).paths).toBeUndefined();
    expect(route(spec, { action: 'synchronize', pull_request })).toEqual({
      group,
      cancel: true,
      detect: false
    });
    expect(
      route(spec, { action: 'synchronize', pull_request: { ...pull_request, labels: [label] } })
    ).toEqual({ group, cancel: true, detect: true });
    expect(
      route(spec, { action: 'closed', pull_request: { ...pull_request, merged: true } })
    ).toEqual({ group, cancel: true, detect: false });
    expect(route(spec, { action: 'labeled', label, pull_request })).toEqual({
      group,
      cancel: false,
      detect: true
    });
    const unrelated = route(spec, comment('/preview status'));
    expect(unrelated.group).not.toBe(group);
    expect(unrelated.detect).toBe(false);
  });
  it('queues a manual push behind QA only for FastGPT', () => {
    const qa = route(build, { action: 'labeled', label, pull_request });
    expect(route(build, comment('/preview push'))).toEqual(qa);
    expect(route(pro, comment('/preview push')).group).not.toBe(
      route(pro, comment('/preview')).group
    );
  });
});

describe('preview image handoff', () => {
  it('builds on first request and publishes the new image', async () => {
    const flow = preview();
    expect((await flow.buildPlan()).should_build).toBe('true');
    flow.artifacts.get(30)?.push('preview-fastgpt-image');
    expect(JSON.parse((await flow.prepare()).matrix).include).toMatchObject([
      { image: 'fastgpt', run_id: 30 }
    ]);
  });
  it('retries a failed publish and picks up a QA build completed while the command queued', async () => {
    const flow = preview(['projects/app/a.ts', 'projects/code-sandbox/a.ts']);
    flow.artifacts.set(10, ['preview-code-sandbox-image']);
    flow.artifacts.set(20, [metaName, 'preview-fastgpt-image']);
    expect(await flow.buildPlan()).toMatchObject({ should_build: 'false', has_plan: 'true' });
    expect(
      build.jobs.detect_changes.steps.find(
        (step: { name: string }) => step.name === 'Upload preview build metadata'
      ).if
    ).toContain("steps.preview_matrix.outputs.has_plan == 'true'");
    const plan = await flow.prepare();
    expect(plan.should_publish).toBe('true');
    expect(JSON.parse(plan.matrix).include).toMatchObject([
      { image: 'fastgpt', run_id: 20 },
      { image: 'code-sandbox', run_id: 10 }
    ]);
    expect(
      push.jobs.push.steps.find((s: { name: string }) => s.name === 'Download build artifact').with[
        'run-id'
      ]
    ).toContain('matrix.run_id');
  });
  it.each([false, true])(
    'publishes all QA sources and rebuilds only expired artifacts (expired=%s)',
    async (expired) => {
      const flow = preview(['projects/app/a.ts', 'projects/code-sandbox/a.ts'], 'pull_request');
      flow.pr.author_association = 'MEMBER';
      flow.artifacts.set(10, ['preview-code-sandbox-image']);
      flow.artifacts.set(20, [metaName, 'preview-fastgpt-image']);
      if (expired) flow.expired.add('preview-code-sandbox-image');
      const plan = await flow.buildPlan();
      expect(plan.should_build).toBe(String(expired));
      if (expired) {
        expect(JSON.parse(plan.matrix).include).toMatchObject([{ image: 'code-sandbox' }]);
        flow.expired.clear();
        flow.artifacts.get(30)?.push('preview-code-sandbox-image');
      }
      expect(JSON.parse((await flow.prepare()).matrix).include).toMatchObject([
        { image: 'fastgpt', run_id: 20 },
        { image: 'code-sandbox', run_id: expired ? 30 : 10 }
      ]);
    }
  );
  it.each(['issue_comment', 'pull_request'])(
    'publishes once for an external PR when %s arrives first',
    async (first) => {
      const second = first === 'pull_request' ? 'issue_comment' : 'pull_request';
      const initial = preview(undefined, first);
      const queued = preview(undefined, second);
      expect((await initial.buildPlan()).should_build).toBe('true');
      initial.artifacts.get(30)?.push('preview-fastgpt-image');
      queued.artifacts.set(first === 'pull_request' ? 10 : 20, [metaName, 'preview-fastgpt-image']);
      expect(await queued.buildPlan()).toMatchObject({ should_build: 'false', has_plan: 'true' });
      const plans = await Promise.all([initial.prepare(), queued.prepare()]);
      expect(plans.map((plan) => plan.should_publish)).toEqual(
        first === 'pull_request' ? ['false', 'true'] : ['true', 'false']
      );
    }
  );
  it('accepts a case-insensitive manual push without rebuilding', async () => {
    const manual = preview();
    manual.comment.body = '/Preview Push';
    manual.artifacts.set(20, [metaName, 'preview-fastgpt-image']);
    expect((await manual.buildPlan()).should_build).toBe('false');
    expect(await manual.prepare()).toMatchObject({ manual: 'true', should_publish: 'true' });
  });
  it('rechecks the source workflow before using a previous comment artifact', async () => {
    const flow = preview();
    flow.artifacts.set(20, [metaName, 'preview-fastgpt-image']);
    await flow.buildPlan();
    flow.runs[1].workflow_id = 6;
    expect((await flow.prepare()).should_publish).toBe('false');
  });
  it('rejects stale commits and skips a second publish after acquiring the lock', async () => {
    const flow = preview();
    await flow.buildPlan();
    flow.artifacts.get(30)?.push('preview-fastgpt-image');
    expect((await flow.guard()).publish).toBe('true');
    flow.comments.push({
      user: { login: 'github-actions[bot]' },
      body: '<!-- fastgpt-preview-fastgpt --> ghcr.io/org/fastgpt-pr:fastgpt_' + sha
    });
    expect((await flow.guard()).publish).toBe('false');
    flow.comments.length = 0;
    flow.pr.head.sha = 'c'.repeat(40);
    expect((await flow.guard()).publish).toBe('false');
    expect((await flow.prepare()).should_publish).toBe('false');
    expect(push.jobs.push.concurrency['cancel-in-progress']).toBe(false);
    for (const step of push.jobs.push.steps.slice(1))
      expect(step.if).toContain("steps.guard.outputs.publish == 'true'");
  });
  it('excludes unrelated commands before enqueueing', async () => {
    expect(push.on.issue_comment).toBeUndefined();
    const flow = preview();
    flow.comment.body = '/preview status';
    expect((await flow.buildPlan()).should_build).toBe('false');
  });
  it('triggers both typecheck workflows for a package-only configuration change', () => {
    const file = 'packages/next/package.json';
    for (const platform of ['.github', '.forgejo']) {
      const spec = workflow(platform + '/workflows/test-fastgpt.yaml');
      expect(spec.on.pull_request.paths.some((pattern: string) => matchesGlob(file, pattern))).toBe(
        true
      );
    }
    expect(
      formatActionOutputs(
        computeAffectedTestPlan({ repoRoot: process.cwd(), changedFiles: [file] })
      ).run_typecheck_app
    ).toBe('true');
  });
});

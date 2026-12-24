import { createWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { VariableItemTypeSchema } from '@fastgpt/global/core/app/variable/type';
import { WorkflowDocumentSchema } from '@fastgpt/global/core/workflow/type/document';
import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import type { CanonicalWorkflowData } from '@fastgpt/global/core/workflow/migration/schema';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowPlanSchema } from '@fastgpt/workflow-core/command/type';
import { checkExecutionConnection } from '@fastgpt/workflow-core/edge/validation';
import { decompileStoreWorkflow } from '@fastgpt/workflow-core/store/decompile';
import { createWorkflowTemplateBundle } from '@fastgpt/workflow-core/template/bundle';
import { createWorkflowLocalService } from '../../src/domain/workflow/workflow-local-service';
import {
  serializeWorkflowDocument,
  WORKFLOW_FILE_NAME
} from '../../src/domain/workflow/workflow-workspace';
import { createNodeFileIoAdapter } from '../../src/infra/fs/file-io';
import { createNonTtyPrompter } from '../../src/infra/ui/prompter';
import {
  WORKFLOW_TEMPLATE_BUNDLE_ENV,
  createWorkflowTemplateLoader
} from '../../src/infra/workflow/template-loader';
import { CliArgumentError } from '../../src/shared/errors';

const tempDirs: string[] = [];

async function makeDir() {
  const dir = await mkdtemp(join(tmpdir(), 'fastgpt-wf-local-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createLocalService(
  dir: string,
  overrides?: {
    env?: NodeJS.ProcessEnv;
    isTTY?: boolean;
    confirmed?: boolean;
    stdin?: string;
  }
) {
  const fileIo = createNodeFileIoAdapter({ cwd: dir });
  const templateLoader = createWorkflowTemplateLoader({ fileIo });
  const prompter = overrides?.isTTY
    ? {
        ...createNonTtyPrompter(),
        isInteractive: true,
        confirm: async () => overrides.confirmed ?? true
      }
    : createNonTtyPrompter();
  return createWorkflowLocalService({
    fileIo,
    templateLoader,
    env: overrides?.env ?? {},
    prompter,
    readStdin: async () => overrides?.stdin ?? ''
  });
}

describe('WorkflowLocalService', () => {
  it('supports init, meta, config, variable, template, node, edge, input, output, tool, container, build, import, and inspect', async () => {
    const dir = await makeDir();
    const service = createLocalService(dir);

    const initDry = await service.init({ dir, locale: 'en', name: 'Dry Flow', dryRun: true });
    expect(initDry.changed).toBe(false);
    expect((initDry.data as { dryRun: boolean }).dryRun).toBe(true);

    const initRes = await service.init({ dir, locale: 'en', name: 'Support Bot' });
    expect(initRes.changed).toBe(true);
    await expect(service.init({ dir, locale: 'en' })).rejects.toBeInstanceOf(CliArgumentError);

    const metaSet = await service.metaSet({
      dir,
      locale: 'en',
      name: 'Support Bot v2',
      intro: 'Answers support tickets'
    });
    expect(metaSet.changed).toBe(true);
    const metaShow = await service.metaShow({ dir });
    expect((metaShow.data as { name: string }).name).toBe('Support Bot v2');

    const cfgList = await service.configList({ dir, locale: 'en' });
    expect(Array.isArray(cfgList.data)).toBe(true);
    await service.configSet({
      dir,
      locale: 'en',
      path: 'welcomeText',
      valueInput: { value: 'Welcome!' }
    });
    const cfgGet = await service.configGet({ dir, locale: 'en', path: 'welcomeText' });
    expect((cfgGet.data as { value: unknown }).value).toBe('Welcome!');
    await service.configUnset({ dir, locale: 'en', path: 'welcomeText' });

    await service.variableAdd({
      dir,
      locale: 'en',
      key: 'city',
      valueType: WorkflowIOValueTypeEnum.string,
      required: true,
      valueInput: { value: 'Shanghai' }
    });
    await service.variableUpdate({
      dir,
      locale: 'en',
      key: 'city',
      label: 'City Name',
      optional: true
    });
    const varList = await service.variableList({ dir });
    expect((varList.data as Array<{ key: string; label: string }>)[0].label).toBe('City Name');
    await service.variableRemove({ dir, locale: 'en', key: 'city' });

    await service.variableAdd({
      dir,
      locale: 'en',
      label: 'Auto Key Var',
      valueType: WorkflowIOValueTypeEnum.string
    });
    const autoVarList = (await service.variableList({ dir })).data as Array<{
      key: string;
      label: string;
    }>;
    expect(autoVarList).toHaveLength(1);
    expect(autoVarList[0].key).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(autoVarList[0].label).toBe('Auto Key Var');
    await service.variableRemove({ dir, locale: 'en', key: autoVarList[0].key });

    const templates = await service.templateList({ locale: 'en', kind: 'builtin' });
    expect((templates.data as { total: number }).total).toBeGreaterThan(5);
    const aiTpl = await service.templateShow({ locale: 'en', template: 'builtin:ai-chat' });
    expect((aiTpl.data as { flowNodeType: string }).flowNodeType).toBe('chatNode');

    await service.nodeAdd({
      dir,
      locale: 'en',
      nodeId: 'chat1',
      template: 'builtin:ai-chat',
      after: 'start@next',
      position: '900,120'
    });
    await service.nodeUpdate({
      dir,
      locale: 'en',
      nodeId: 'chat1',
      name: 'Main Chat',
      catchError: true
    });
    await service.nodeClone({
      dir,
      locale: 'en',
      sourceNodeId: 'chat1',
      id: 'chat2',
      offset: '0,200'
    });
    await service.edgeConnect({
      dir,
      locale: 'en',
      from: 'chat1@next',
      to: 'chat2@target'
    });
    await service.edgeReconnect({
      dir,
      locale: 'en',
      from: 'start@next',
      oldTo: 'chat1@target',
      to: 'chat2@target'
    });
    await service.edgeDisconnect({
      dir,
      locale: 'en',
      from: 'start@next',
      to: 'chat2@target'
    });
    await service.edgeConnect({
      dir,
      locale: 'en',
      from: 'start@next',
      to: 'chat1@target'
    });

    await service.inputSet({
      dir,
      locale: 'en',
      nodeId: 'chat1',
      key: 'systemPrompt',
      valueInput: { value: 'Be concise' }
    });
    await service.inputRef({
      dir,
      locale: 'en',
      nodeId: 'chat1',
      key: 'userChatInput',
      from: 'start.userChatInput'
    });
    const availRefs = await service.inputAvailable({ dir, nodeId: 'chat1', key: 'userChatInput' });
    expect(Array.isArray(availRefs.data)).toBe(true);
    await service.inputUnset({ dir, locale: 'en', nodeId: 'chat1', key: 'systemPrompt' });

    await service.nodeAdd({
      dir,
      locale: 'en',
      nodeId: 'code1',
      template: 'builtin:code',
      after: 'chat1@next',
      position: '1300,120'
    });
    await service.inputRef({
      dir,
      locale: 'en',
      nodeId: 'code1',
      key: 'data1',
      from: 'start.userChatInput'
    });
    await service.inputRef({
      dir,
      locale: 'en',
      nodeId: 'code1',
      key: 'data2',
      from: 'start.userChatInput'
    });
    await service.inputAdd({
      dir,
      locale: 'en',
      nodeId: 'code1',
      key: 'payload',
      valueType: WorkflowIOValueTypeEnum.string,
      mode: 'both'
    });
    await service.outputAdd({
      dir,
      locale: 'en',
      nodeId: 'code1',
      key: 'summary',
      valueType: WorkflowIOValueTypeEnum.string
    });
    const outputs = await service.outputList({ dir, nodeId: 'code1' });
    expect((outputs.data as Array<{ key: string }>).some((o) => o.key === 'summary')).toBe(true);
    await service.outputRemove({ dir, locale: 'en', nodeId: 'code1', key: 'summary' });
    await service.inputRemove({ dir, locale: 'en', nodeId: 'code1', key: 'payload' });

    await service.nodeAdd({
      dir,
      locale: 'en',
      nodeId: 'tools1',
      template: 'builtin:tool-call',
      after: 'code1@next',
      position: '1650,120'
    });
    await service.toolAttach({
      dir,
      locale: 'en',
      toolCallNodeId: 'tools1',
      template: 'builtin:dataset-search',
      id: 'kb1'
    });
    const attached = await service.toolList({ dir, toolCallNodeId: 'tools1' });
    expect((attached.data as Array<{ nodeId: string }>).map((n) => n.nodeId)).toEqual(['kb1']);
    await service.toolDetach({ dir, locale: 'en', toolCallNodeId: 'tools1', toolNodeId: 'kb1' });

    await service.nodeAdd({
      dir,
      locale: 'en',
      nodeId: 'loop1',
      template: 'builtin:loop-run',
      after: 'tools1@next',
      position: '2000,120'
    });
    const children = await service.containerChildren({ dir, nodeId: 'loop1' });
    expect(Array.isArray(children.data)).toBe(true);
    await service.nodeRemove({ dir, locale: 'en', nodeId: 'chat2' });
    await service.nodeRemove({ dir, locale: 'en', nodeId: 'kb1' });
    await service.nodeRemove({ dir, locale: 'en', nodeId: 'loop1' });
    await service.nodeRemove({ dir, locale: 'en', nodeId: 'tools1' });

    const inspectRes = await service.inspect({ dir });
    expect((inspectRes.data as { nodes: unknown[] }).nodes.length).toBeGreaterThanOrEqual(3);

    const validateRes = await service.validate({ dir });
    expect((validateRes.data as { valid: boolean }).valid).toBe(true);

    const storePath = join(dir, 'store.json');
    const buildRes = await service.build({ dir, output: storePath });
    expect((buildRes.data as { output: string }).output).toBe(storePath);

    const dir2 = await makeDir();
    const service2 = createLocalService(dir2);
    const imported = await service2.importWorkflow({
      dir: dir2,
      inputPath: storePath
    });
    expect(imported.changed).toBe(true);
    const importedNodes = await service2.nodeList({ dir: dir2 });
    expect((importedNodes.data as unknown[]).length).toBeGreaterThanOrEqual(3);
  });

  it('plans and applies changesets with checksum verification and loads custom template bundle env', async () => {
    const dir = await makeDir();
    const bundlePath = join(dir, 'bundle.json');
    await writeFile(bundlePath, JSON.stringify(createWorkflowTemplateBundle({ locale: 'zh-CN' })));
    const service = createLocalService(dir, {
      env: { [WORKFLOW_TEMPLATE_BUNDLE_ENV]: bundlePath }
    });

    await service.init({ dir, locale: 'zh-CN', name: 'Plan Test' });
    const inspected = await service.inspect({ dir });
    const baseChecksum = (inspected.data as { checksum: string }).checksum;

    const changeSetPath = join(dir, 'changeset.json');
    await writeFile(
      changeSetPath,
      JSON.stringify({
        schemaVersion: 'fastgpt-workflow-changeset/v1',
        baseChecksum,
        commands: [
          {
            type: 'node.add',
            nodeId: 'chat1',
            template: { kind: 'builtin', templateId: 'ai-chat' },
            connectFrom: { kind: 'next', nodeId: 'start' }
          },
          {
            type: 'variable.add',
            variable: {
              label: 'Planned Auto Var',
              description: '',
              type: 'input',
              valueType: WorkflowIOValueTypeEnum.string,
              required: false
            }
          }
        ]
      })
    );

    const planPath = join(dir, 'plan.json');
    const planRes = await service.changesetPlan({
      dir,
      locale: 'zh-CN',
      inputSource: changeSetPath,
      output: planPath
    });
    const plan = WorkflowPlanSchema.parse(JSON.parse(await readFile(planPath, 'utf8')));
    expect(planRes.meta?.checksum).toBe(plan.targetChecksum);

    // 非 TTY 缺少 --confirm 必须被拦截
    await expect(
      service.changesetApply({ dir, locale: 'zh-CN', planSource: planPath })
    ).rejects.toBeInstanceOf(CliArgumentError);

    // 错误 --confirm 必须被拦截
    await expect(
      service.changesetApply({
        dir,
        locale: 'zh-CN',
        planSource: planPath,
        confirm: 'sha256:0000'
      })
    ).rejects.toBeInstanceOf(CliArgumentError);

    const applyRes = await service.changesetApply({
      dir,
      locale: 'zh-CN',
      planSource: planPath,
      confirm: plan.targetChecksum
    });
    expect(applyRes.changed).toBe(true);
    expect((applyRes.data as { targetChecksum: string }).targetChecksum).toBe(plan.targetChecksum);

    const nodesAfter = await service.nodeList({ dir });
    expect((nodesAfter.data as Array<{ nodeId: string }>).some((n) => n.nodeId === 'chat1')).toBe(
      true
    );
    const varsAfter = (await service.variableList({ dir })).data as Array<{
      key: string;
      label: string;
    }>;
    expect(varsAfter).toHaveLength(1);
    expect(varsAfter[0].label).toBe('Planned Auto Var');
    expect(varsAfter[0].key).toMatch(/^[A-Za-z0-9]{8}$/);
  });

  it.each([
    { branchState: 'current', branchKey: 'continue', configuredKey: 'continue' },
    { branchState: 'removed', branchKey: 'continue', configuredKey: 'replacement' },
    { branchState: 'legacy manual', branchKey: 'right', configuredKey: 'option1' }
  ])(
    'keeps Web and CLI reference candidates in sync through a $branchState branch',
    async ({ branchState, branchKey, configuredKey }) => {
      const dir = await makeDir();
      const service = createLocalService(dir);
      const reachable = branchState !== 'removed';
      const legacyManual = branchState === 'legacy manual';
      const input = { dir, nodeId: 'target', key: 'parameter' };
      const workflow: CanonicalWorkflowData = {
        nodes: [
          {
            nodeId: 'source',
            name: 'Source',
            flowNodeType: FlowNodeTypeEnum.code,
            catchError: true,
            inputs: [],
            outputs: [
              {
                id: 'result-id',
                key: 'result',
                type: FlowNodeOutputTypeEnum.static,
                valueType: WorkflowIOValueTypeEnum.string
              },
              {
                id: 'error-id',
                key: 'error',
                type: FlowNodeOutputTypeEnum.error,
                valueType: WorkflowIOValueTypeEnum.string
              }
            ]
          },
          {
            nodeId: 'branch',
            name: 'Branch',
            flowNodeType: legacyManual
              ? FlowNodeTypeEnum.userSelect
              : FlowNodeTypeEnum.classifyQuestion,
            inputs: [
              {
                key: legacyManual ? NodeInputKeyEnum.userSelectOptions : NodeInputKeyEnum.agents,
                label: 'Branches',
                renderTypeList: [],
                value: [{ key: configuredKey, value: 'Continue' }]
              }
            ],
            outputs: []
          },
          {
            nodeId: input.nodeId,
            name: 'Target',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            inputs: [
              {
                key: input.key,
                label: 'Parameter',
                valueType: WorkflowIOValueTypeEnum.string,
                renderTypeList: [FlowNodeInputTypeEnum.reference]
              }
            ],
            outputs: []
          }
        ],
        edges: [
          {
            source: 'source',
            target: 'branch',
            sourceHandle: getHandleId({ nodeId: 'source', type: 'source_catch', key: 'right' }),
            targetHandle: getHandleId({ nodeId: 'branch', type: 'target', key: 'left' })
          },
          {
            source: 'branch',
            target: input.nodeId,
            sourceHandle: getHandleId({ nodeId: 'branch', type: 'source', key: branchKey }),
            targetHandle: getHandleId({ nodeId: input.nodeId, type: 'target', key: 'left' })
          }
        ],
        chatConfig: {},
        referenceSnapshots: []
      };
      const editor = createWorkflowEditor(workflow);
      const webRefs = editor
        .getReferenceOptions({ nodeId: input.nodeId })
        .map(({ reference }) => reference);
      editor.dispose();

      const document = decompileStoreWorkflow({ workflow });
      if (legacyManual) {
        expect(
          checkExecutionConnection({
            connection: workflow.edges[1],
            edges: [],
            getNodeById: (nodeId) => document.nodes.find((node) => node.nodeId === nodeId)
          })
        ).toMatchObject({
          allowed: false,
          reason: { code: WorkflowDiagnosticCodeEnum.branchKeyNotFound }
        });
      }
      await writeFile(join(dir, WORKFLOW_FILE_NAME), serializeWorkflowDocument(document));
      const { data: cliRefs } = await service.inputAvailable(input);
      for (const output of workflow.nodes[0].outputs) {
        const ref = { nodeId: 'source', outputKey: output.key };
        const setReference = () =>
          service.inputRef({ ...input, locale: 'en', from: `source.${output.key}` });
        if (reachable) {
          expect(webRefs).toContainEqual(['source', output.id]);
          expect(cliRefs).toContainEqual(expect.objectContaining({ ref }));
          await expect(setReference()).resolves.toMatchObject({ changed: true });
        } else {
          expect(webRefs).not.toContainEqual(['source', output.id]);
          expect(cliRefs).not.toContainEqual(expect.objectContaining({ ref }));
          await expect(setReference()).rejects.toMatchObject({
            details: {
              diagnostics: [
                expect.objectContaining({
                  code: WorkflowDiagnosticCodeEnum.referenceSourceNotUpstream
                })
              ]
            }
          });
        }
      }
    }
  );

  it('loads the template bundle once per template list', async () => {
    const dir = await makeDir();
    const fileIo = createNodeFileIoAdapter({ cwd: dir });
    const baseLoader = createWorkflowTemplateLoader({ fileIo });
    const loadBundleSpy = vi.fn(baseLoader.loadBundle);
    const service = createWorkflowLocalService({
      fileIo,
      templateLoader: { loadBundle: loadBundleSpy },
      env: {},
      prompter: createNonTtyPrompter(),
      readStdin: async () => ''
    });

    const res = await service.templateList({ locale: 'en' });
    expect((res.data as { total: number }).total).toBeGreaterThan(1);
    expect(loadBundleSpy).toHaveBeenCalledTimes(1);
  });

  it('normalizes textarea to input for CLI variable commands and ChangeSets while preserving legacy textarea on metadata updates', async () => {
    const dir = await makeDir();
    const service = createLocalService(dir);
    await service.init({ dir, locale: 'zh-CN', name: 'Variable Test' });
    await service.nodeAdd({
      dir,
      locale: 'zh-CN',
      nodeId: 'reply1',
      template: 'builtin:assigned-answer',
      after: 'start@next'
    });
    await service.inputSet({
      dir,
      locale: 'zh-CN',
      nodeId: 'reply1',
      key: 'text',
      valueInput: { value: 'OK' }
    });

    // 1. CLI 直接新增 --type textarea -> 自动转为 input
    await service.variableAdd({
      dir,
      locale: 'zh-CN',
      key: 'cliAdded',
      label: 'CLI 新增多行',
      type: VariableInputEnum.textarea,
      valueType: WorkflowIOValueTypeEnum.string
    });

    // 2. CLI 直接显式修改类型为 textarea -> 自动转为 input
    await service.variableAdd({
      dir,
      locale: 'zh-CN',
      key: 'cliUpdated',
      label: 'CLI 显式改类型',
      type: VariableInputEnum.select,
      valueType: WorkflowIOValueTypeEnum.string
    });
    await service.variableUpdate({
      dir,
      locale: 'zh-CN',
      key: 'cliUpdated',
      type: VariableInputEnum.textarea
    });

    // 3. 在 workflow.json 中写入历史 textarea 变量，验证仅改名称/描述时保留 textarea
    const workflowPath = join(dir, WORKFLOW_FILE_NAME);
    const rawDoc = WorkflowDocumentSchema.parse(JSON.parse(await readFile(workflowPath, 'utf8')));
    rawDoc.chatConfig.variables = [
      ...(rawDoc.chatConfig.variables ?? []),
      {
        key: 'legacyMemo',
        label: '历史备注',
        description: '旧描述',
        type: VariableInputEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string,
        required: false,
        defaultValue: '默认备注',
        maxLength: 500
      },
      {
        key: 'numCount',
        label: '数量',
        description: '',
        type: VariableInputEnum.numberInput,
        valueType: WorkflowIOValueTypeEnum.number,
        required: false
      },
      {
        key: 'objInput',
        label: '对象输入',
        description: '',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.object,
        required: false
      }
    ];
    await writeFile(workflowPath, `${JSON.stringify(rawDoc, null, 2)}\n`);

    await service.variableUpdate({
      dir,
      locale: 'zh-CN',
      key: 'legacyMemo',
      label: '历史备注-新',
      description: '新描述'
    });

    // 4. 对 numberInput/number 与 input/object 仅切换 type 为 textarea：直接 CLI 与 ChangeSet 均拒绝
    const InspectChecksumSchema = z.object({ checksum: z.string().min(1) });
    const inspected = await service.inspect({ dir });
    const { checksum: baseChecksum } = InspectChecksumSchema.parse(inspected.data);
    for (const key of ['numCount', 'objInput']) {
      await expect(
        service.variableUpdate({
          dir,
          locale: 'zh-CN',
          key,
          type: VariableInputEnum.textarea
        })
      ).rejects.toThrow(CliArgumentError);

      const conflictChangeSetPath = join(dir, `conflict-${key}-changeset.json`);
      await writeFile(
        conflictChangeSetPath,
        JSON.stringify({
          schemaVersion: 'fastgpt-workflow-changeset/v1',
          baseChecksum,
          commands: [
            {
              type: 'variable.update',
              key,
              patch: { type: VariableInputEnum.textarea }
            }
          ]
        })
      );
      await expect(
        service.changesetPlan({
          dir,
          locale: 'zh-CN',
          inputSource: conflictChangeSetPath
        })
      ).rejects.toThrow(CliArgumentError);
    }

    // 5. ChangeSet 新增（省略 valueType）与显式修改为 textarea -> plan 与实际落盘均为 input/string
    const changeSetPath = join(dir, 'textarea-changeset.json');
    const planPath = join(dir, 'textarea-plan.json');
    await writeFile(
      changeSetPath,
      JSON.stringify({
        schemaVersion: 'fastgpt-workflow-changeset/v1',
        baseChecksum,
        commands: [
          {
            type: 'variable.add',
            variable: {
              key: 'csAdded',
              label: '测试变量',
              description: '',
              type: VariableInputEnum.textarea,
              required: false
            }
          },
          {
            type: 'variable.update',
            key: 'legacyMemo',
            patch: { description: 'ChangeSet 仅改描述' }
          },
          {
            type: 'variable.update',
            key: 'cliAdded',
            patch: { type: VariableInputEnum.textarea }
          },
          {
            type: 'variable.update',
            key: 'numCount',
            patch: {
              type: VariableInputEnum.textarea,
              valueType: WorkflowIOValueTypeEnum.string
            }
          }
        ]
      })
    );

    await service.changesetPlan({
      dir,
      locale: 'zh-CN',
      inputSource: changeSetPath,
      output: planPath
    });
    const plan = WorkflowPlanSchema.parse(JSON.parse(await readFile(planPath, 'utf8')));
    expect(plan.changeSet.commands[0]).toMatchObject({
      type: 'variable.add',
      variable: {
        key: 'csAdded',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.string
      }
    });
    expect(plan.changeSet.commands[2]).toMatchObject({
      type: 'variable.update',
      key: 'cliAdded',
      patch: { type: VariableInputEnum.input }
    });
    expect(plan.changeSet.commands[3]).toMatchObject({
      type: 'variable.update',
      key: 'numCount',
      patch: {
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.string
      }
    });

    await service.changesetApply({
      dir,
      locale: 'zh-CN',
      planSource: planPath,
      confirm: plan.targetChecksum
    });

    const variables = VariableItemTypeSchema.array().parse(
      (await service.variableList({ dir })).data
    );
    expect(variables.find((v) => v.key === 'cliAdded')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(variables.find((v) => v.key === 'cliUpdated')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(variables.find((v) => v.key === 'csAdded')).toMatchObject({
      label: '测试变量',
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(variables.find((v) => v.key === 'numCount')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(variables.find((v) => v.key === 'objInput')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.object
    });
    expect(variables.find((v) => v.key === 'legacyMemo')).toMatchObject({
      label: '历史备注-新',
      description: 'ChangeSet 仅改描述',
      type: VariableInputEnum.textarea,
      valueType: WorkflowIOValueTypeEnum.string,
      defaultValue: '默认备注',
      maxLength: 500
    });
  });
});

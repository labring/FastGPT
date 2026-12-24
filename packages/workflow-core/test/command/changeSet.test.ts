import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import staticWorkflowFixture from '../fixtures/basic-static/workflow.json';
import { WORKFLOW_CHANGESET_SCHEMA_VERSION, type WorkflowChangeSet } from '../../src/command/type';
import { WorkflowDocumentSchema } from '@fastgpt/global/core/workflow/type/document';
import { applyWorkflowChangeSet, planWorkflowChangeSet } from '../../src/command/applyChangeSet';
import { applyWorkflowCommand } from '../../src/command/apply';
import { builtinTemplateProvider } from '../template/provider';
import { getWorkflowChecksum, normalizeWorkflowDocument } from '../../src/domain/checksum';
import { parseNodeTemplateRef } from '../../src/template/type';
import { describe, expect, it } from 'vitest';

const dependencies = { templateProvider: builtinTemplateProvider };

const createChangeSet = async (
  commands: WorkflowChangeSet['commands'],
  document = WorkflowDocumentSchema.parse(staticWorkflowFixture)
): Promise<WorkflowChangeSet> => ({
  schemaVersion: WORKFLOW_CHANGESET_SCHEMA_VERSION,
  baseChecksum: await getWorkflowChecksum(document),
  commands
});

describe('WorkflowChangeSet', () => {
  it('keeps a one-command ChangeSet equivalent to the command dispatcher', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const command = { type: 'meta.update', name: 'Changed' } as const;
    const changeSetResult = await applyWorkflowChangeSet({
      document,
      changeSet: await createChangeSet([command], document),
      dependencies
    });
    const commandResult = await applyWorkflowCommand({ document, command, dependencies });
    expect(normalizeWorkflowDocument(changeSetResult.document)).toEqual(
      normalizeWorkflowDocument(commandResult.document)
    );
  });

  it('applies multiple commands in memory and returns a versioned plan', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        { type: 'meta.update', name: 'Batch changed' },
        {
          type: 'input.set',
          nodeId: 'text',
          inputKey: 'system_textareaInput',
          value: 'Changed by ChangeSet'
        }
      ],
      document
    );
    const result = await planWorkflowChangeSet({ document, changeSet, dependencies });
    expect(result.plan).toMatchObject({
      schemaVersion: 'fastgpt-workflow-plan/v1',
      baseChecksum: changeSet.baseChecksum,
      targetChecksum: result.plan.targetChecksum,
      changes: [{ type: 'meta.update' }, { type: 'input.set', nodeId: 'text' }]
    });
    expect(result.document.app.name).toBe('Batch changed');
    expect(document.app.name).not.toBe('Batch changed');
  });

  it('rejects a stale base checksum before executing commands', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet([{ type: 'meta.update', name: 'Changed' }], document);
    changeSet.baseChecksum = `sha256:${'0'.repeat(64)}`;
    await expect(
      applyWorkflowChangeSet({ document, changeSet, dependencies })
    ).rejects.toMatchObject({
      diagnostics: [
        expect.objectContaining({ code: WorkflowDiagnosticCodeEnum.baseChecksumMismatch })
      ]
    });
    expect(document.app.name).not.toBe('Changed');
  });

  it('does not expose a partially changed document when a later command fails', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        { type: 'meta.update', name: 'Should roll back' },
        { type: 'node.remove', nodeId: 'missing-node' }
      ],
      document
    );
    await expect(
      applyWorkflowChangeSet({ document, changeSet, dependencies })
    ).rejects.toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: WorkflowDiagnosticCodeEnum.nodeNotFound,
          path: ['commands', 1],
          params: expect.objectContaining({
            commandIndex: 1,
            commandType: 'node.remove'
          })
        })
      ]
    });
    expect(document.app.name).not.toBe('Should roll back');
  });

  it('preserves clone before removing its source node', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        {
          type: 'node.clone',
          sourceNodeId: 'text',
          nodeId: 'text-copy'
        },
        { type: 'node.remove', nodeId: 'text' }
      ],
      document
    );

    const result = await applyWorkflowChangeSet({ document, changeSet, dependencies });
    expect(result.document.nodes.some((node) => node.nodeId === 'text')).toBe(false);
    expect(
      result.document.nodes
        .find((node) => node.nodeId === 'text-copy')
        ?.inputs.find((input) => input.key === 'system_textareaInput')?.value
    ).toBe('Static response');
  });

  it('clones the source state produced by earlier commands', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        {
          type: 'input.set',
          nodeId: 'text',
          inputKey: 'system_textareaInput',
          value: 'Changed before clone'
        },
        { type: 'node.clone', sourceNodeId: 'text', nodeId: 'text-copy' }
      ],
      document
    );

    const result = await applyWorkflowChangeSet({ document, changeSet, dependencies });
    expect(
      result.document.nodes
        .find((node) => node.nodeId === 'text-copy')
        ?.inputs.find((input) => input.key === 'system_textareaInput')?.value
    ).toBe('Changed before clone');
  });

  it('preserves remove before adding a replacement with the same nodeId', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        { type: 'node.remove', nodeId: 'text' },
        {
          type: 'node.add',
          nodeId: 'text',
          template: parseNodeTemplateRef('builtin:assigned-answer')
        }
      ],
      document
    );

    const result = await applyWorkflowChangeSet({ document, changeSet, dependencies });
    expect(result.changes.map((change) => change.type)).toEqual(['node.remove', 'node.add']);
    expect(result.document.nodes.filter((node) => node.nodeId === 'text')).toHaveLength(1);
  });

  it('rejects invalid command order without silently reordering it', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        {
          type: 'input.ref',
          nodeId: 'extra',
          inputKey: 'text',
          ref: { nodeId: 'text', outputKey: 'system_text' }
        },
        {
          type: 'edge.connect',
          edge: {
            source: { kind: 'next', nodeId: 'text' },
            target: { kind: 'target', nodeId: 'extra' }
          }
        },
        {
          type: 'node.add',
          nodeId: 'extra',
          template: parseNodeTemplateRef('builtin:assigned-answer')
        }
      ],
      document
    );

    await expect(
      applyWorkflowChangeSet({ document, changeSet, dependencies })
    ).rejects.toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: WorkflowDiagnosticCodeEnum.nodeNotFound,
          path: ['commands', 0],
          params: expect.objectContaining({
            commandIndex: 0,
            commandType: 'input.ref'
          })
        })
      ]
    });
    expect(document.nodes.some((node) => node.nodeId === 'extra')).toBe(false);
  });

  it('provides remediation guidance in WORKFLOW_REFERENCE_SOURCE_NOT_UPSTREAM when an edge is missing', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    // 添加孤立节点（未连线）
    const withNode = await applyWorkflowCommand({
      document,
      command: {
        type: 'node.add',
        nodeId: 'isolated',
        template: parseNodeTemplateRef('builtin:assigned-answer')
      },
      dependencies
    });

    // 尝试直接引用上游输出，此时由于缺乏 execution edge，应报错并提供清晰的修复指引
    await expect(
      applyWorkflowCommand({
        document: withNode.document,
        command: {
          type: 'input.ref',
          nodeId: 'isolated',
          inputKey: 'text',
          ref: { nodeId: 'text', outputKey: 'system_text' }
        },
        dependencies
      })
    ).rejects.toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: WorkflowDiagnosticCodeEnum.referenceSourceNotUpstream,
          params: expect.objectContaining({
            nodeId: 'text',
            outputKey: 'system_text',
            targetNodeId: 'isolated',
            remediation: expect.stringContaining("using 'edge.connect'")
          })
        })
      ]
    });

    // 按指引补齐同作用域执行边后，原引用应可以正常设置。
    const connected = await applyWorkflowCommand({
      document: withNode.document,
      command: {
        type: 'edge.connect',
        edge: {
          source: { kind: 'next', nodeId: 'text' },
          target: { kind: 'target', nodeId: 'isolated' }
        }
      },
      dependencies
    });
    const referenced = await applyWorkflowCommand({
      document: connected.document,
      command: {
        type: 'input.ref',
        nodeId: 'isolated',
        inputKey: 'text',
        ref: { nodeId: 'text', outputKey: 'system_text' }
      },
      dependencies
    });
    expect(
      referenced.document.nodes
        .find((node) => node.nodeId === 'isolated')!
        .inputs.find((input) => input.key === 'text')?.value
    ).toEqual(['text', 'system_text']);
  });

  it('preserves changeSet.commands in plans and produces an identical recomputed plan', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const changeSet = await createChangeSet(
      [
        {
          type: 'input.set',
          nodeId: 'text',
          inputKey: 'system_textareaInput',
          value: 'Changed before clone'
        },
        {
          type: 'node.clone',
          sourceNodeId: 'text',
          nodeId: 'text-copy'
        },
        { type: 'node.remove', nodeId: 'text' }
      ],
      document
    );
    const { plan } = await planWorkflowChangeSet({
      document,
      changeSet,
      dependencies
    });
    expect(plan.changeSet.commands).toEqual(changeSet.commands);
    const recomputed = await planWorkflowChangeSet({
      document,
      changeSet: plan.changeSet,
      dependencies
    });
    expect(JSON.stringify(recomputed.plan)).toBe(JSON.stringify(plan));
  });

  it('replays a plan with generated variable keys and preserves explicit keys', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    const variable = {
      label: 'GitHub Org',
      description: '',
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string,
      required: true
    };
    const changeSet = await createChangeSet(
      [
        { type: 'variable.add', variable },
        { type: 'variable.add', variable: { ...variable, key: ' explicit ' } },
        { type: 'meta.update', name: 'Updated' },
        { type: 'variable.add', variable: { ...variable, key: ' ' } }
      ],
      document
    );

    const { plan } = await planWorkflowChangeSet({ document, changeSet, dependencies });
    expect(
      plan.changeSet.commands.map((command) =>
        command.type === 'variable.add' ? command.variable.key : command.type
      )
    ).toEqual([
      expect.stringMatching(/^[A-Za-z0-9]{8}$/),
      'explicit',
      'meta.update',
      expect.stringMatching(/^[A-Za-z0-9]{8}$/)
    ]);

    const recomputed = await planWorkflowChangeSet({
      document,
      changeSet: plan.changeSet,
      dependencies
    });
    expect(JSON.stringify(recomputed.plan)).toBe(JSON.stringify(plan));
  });

  it('normalizes textarea to input/string in planned ChangeSet commands, rejects conflicting valueTypes, and replays identically', async () => {
    const document = WorkflowDocumentSchema.parse(staticWorkflowFixture);
    document.chatConfig.variables = [
      {
        key: 'legacyKeep',
        label: '历史保留',
        description: '',
        type: VariableInputEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string,
        required: false,
        defaultValue: 'keep-me',
        maxLength: 300
      },
      {
        key: 'legacyConvert',
        label: '历史显式改类型',
        description: '',
        type: VariableInputEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string,
        required: false
      },
      {
        key: 'legacyNoVt',
        label: '历史缺失值类型',
        description: '',
        type: VariableInputEnum.textarea,
        required: false
      },
      {
        key: 'countNum',
        label: '数字变量',
        description: '',
        type: VariableInputEnum.numberInput,
        valueType: WorkflowIOValueTypeEnum.number,
        required: false
      },
      {
        key: 'jsonObj',
        label: '对象变量',
        description: '',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.object,
        required: false
      }
    ];

    // 冲突组合（未显式切换为 string）在 ChangeSet 计划阶段即被拒绝
    for (const key of ['countNum', 'jsonObj']) {
      await expect(
        planWorkflowChangeSet({
          document,
          changeSet: await createChangeSet(
            [
              {
                type: 'variable.update',
                key,
                patch: { type: VariableInputEnum.textarea }
              }
            ],
            document
          ),
          dependencies
        })
      ).rejects.toMatchObject({
        diagnostics: [
          expect.objectContaining({
            code: WorkflowDiagnosticCodeEnum.variableTypeChangeIncompatible,
            params: expect.objectContaining({
              key,
              type: VariableInputEnum.textarea,
              expectedValueType: WorkflowIOValueTypeEnum.string
            })
          })
        ]
      });
    }

    const changeSet = await createChangeSet(
      [
        {
          type: 'variable.add',
          variable: {
            label: '测试变量',
            description: '',
            type: VariableInputEnum.textarea,
            required: false
          }
        },
        {
          type: 'variable.update',
          key: 'legacyKeep',
          patch: { label: '历史保留-新名称', description: '仅改描述' }
        },
        {
          type: 'variable.update',
          key: 'legacyConvert',
          patch: { type: VariableInputEnum.textarea }
        },
        {
          type: 'variable.update',
          key: 'legacyNoVt',
          patch: { type: VariableInputEnum.textarea }
        },
        {
          type: 'variable.update',
          key: 'countNum',
          patch: { type: VariableInputEnum.textarea, valueType: WorkflowIOValueTypeEnum.string }
        }
      ],
      document
    );

    const { plan, document: plannedDoc } = await planWorkflowChangeSet({
      document,
      changeSet,
      dependencies
    });

    expect(plan.changeSet.commands[0]).toMatchObject({
      type: 'variable.add',
      variable: {
        label: '测试变量',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.string
      }
    });
    expect(plan.changeSet.commands[1]).toEqual({
      type: 'variable.update',
      key: 'legacyKeep',
      patch: { label: '历史保留-新名称', description: '仅改描述' }
    });
    expect(plan.changeSet.commands[2]).toEqual({
      type: 'variable.update',
      key: 'legacyConvert',
      patch: { type: VariableInputEnum.input }
    });
    expect(plan.changeSet.commands[3]).toEqual({
      type: 'variable.update',
      key: 'legacyNoVt',
      patch: { type: VariableInputEnum.input, valueType: WorkflowIOValueTypeEnum.string }
    });
    expect(plan.changeSet.commands[4]).toEqual({
      type: 'variable.update',
      key: 'countNum',
      patch: { type: VariableInputEnum.input, valueType: WorkflowIOValueTypeEnum.string }
    });

    expect(plannedDoc.chatConfig.variables?.find((v) => v.label === '测试变量')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(plannedDoc.chatConfig.variables?.find((v) => v.key === 'legacyKeep')).toMatchObject({
      label: '历史保留-新名称',
      description: '仅改描述',
      type: VariableInputEnum.textarea,
      defaultValue: 'keep-me',
      maxLength: 300
    });
    expect(plannedDoc.chatConfig.variables?.find((v) => v.key === 'legacyConvert')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(plannedDoc.chatConfig.variables?.find((v) => v.key === 'legacyNoVt')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(plannedDoc.chatConfig.variables?.find((v) => v.key === 'countNum')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string
    });
    expect(plannedDoc.chatConfig.variables?.find((v) => v.key === 'jsonObj')).toMatchObject({
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.object
    });

    const recomputed = await planWorkflowChangeSet({
      document,
      changeSet: plan.changeSet,
      dependencies
    });
    expect(JSON.stringify(recomputed.plan)).toBe(JSON.stringify(plan));
  });
});

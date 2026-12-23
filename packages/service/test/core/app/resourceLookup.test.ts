import { beforeEach, describe, expect, it } from 'vitest';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { extractAppResources } from '@fastgpt/service/core/app/resource/utils';
import { APP_COLLECTION_NAME, deleteAppDocs } from '@test/utils/appFixture';
import { deleteAppVersionDocs, getAppVersionCollection } from '@test/utils/appVersionFixture';
import {
  countTeamAppsByPublishedResourceGroups,
  findPublishedAppVersionNames,
  findPublishedVersionModelResources,
  findTeamAppsByPublishedResource,
  getAppPublishedResourceType,
  iteratePublishedVersionModelResources
} from '@fastgpt/service/core/app/resourceLookup';

const teamId = new Types.ObjectId('65f000000000000000000071');
const otherTeamId = new Types.ObjectId('65f000000000000000000072');
const tmbId = new Types.ObjectId('65f000000000000000000073');
const appId = new Types.ObjectId('65f000000000000000000074');
const otherAppId = new Types.ObjectId('65f000000000000000000075');
const publishedVersionId = new Types.ObjectId('65f000000000000000000076');
const oldVersionId = new Types.ObjectId('65f000000000000000000077');
const otherTeamVersionId = new Types.ObjectId('65f000000000000000000078');

describe('getAppPublishedResourceType', () => {
  it('maps tool and agent app types to published resource types', () => {
    expect(getAppPublishedResourceType(AppTypeEnum.tool)).toBe('tool');
    expect(getAppPublishedResourceType(AppTypeEnum.workflowTool)).toBe('tool');
    expect(getAppPublishedResourceType(AppTypeEnum.workflow)).toBe('agent');
  });

  it('returns undefined for unsupported app types', () => {
    expect(getAppPublishedResourceType('unknown')).toBeUndefined();
  });
});

describe('findTeamAppsByPublishedResource', () => {
  beforeEach(async () => {
    await Promise.all([deleteAppDocs({}), deleteAppVersionDocs({})]);
  });

  it('only counts resources from the current published version in the same team', async () => {
    const publishedTime = new Date('2026-08-20T00:00:00.000Z');
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany([
      {
        _id: appId,
        teamId,
        tmbId,
        name: 'Current app',
        type: 'workflow',
        publishedVersionId,
        deleteTime: null
      },
      {
        _id: otherAppId,
        teamId: otherTeamId,
        tmbId,
        name: 'Other team app',
        type: 'workflow',
        publishedVersionId: otherTeamVersionId,
        deleteTime: null
      }
    ]);
    await getAppVersionCollection().insertMany([
      {
        _id: oldVersionId,
        appId,
        tmbId,
        time: new Date('2026-08-01T00:00:00.000Z'),
        versionName: 'Old version',
        isPublish: true,
        resources: [{ type: 'skill', id: 'removed-skill' }]
      },
      {
        _id: publishedVersionId,
        appId,
        tmbId,
        time: publishedTime,
        versionName: '',
        isPublish: true,
        resources: [
          { type: 'skill', id: 'skill-1' },
          { type: 'skill', id: 'skill-1' }
        ]
      },
      {
        _id: otherTeamVersionId,
        appId: otherAppId,
        tmbId,
        time: new Date('2026-08-20T00:00:00.000Z'),
        isPublish: true,
        resources: [{ type: 'skill', id: 'skill-1' }]
      }
    ]);

    const { apps, counts } = await findTeamAppsByPublishedResource({
      teamId: String(teamId),
      type: 'skill',
      ids: 'skill-1'
    });

    expect(apps.map((app) => String(app._id))).toEqual([String(appId)]);
    expect(apps[0]).toMatchObject({ name: 'Current app' });
    const publishedVersionNames = await findPublishedAppVersionNames(apps);
    expect(publishedVersionNames.get(String(appId))).toBe(formatTime2YMDHM(publishedTime));
    expect(counts.get('skill-1')).toBe(1);
    const removed = await findTeamAppsByPublishedResource({
      teamId: String(teamId),
      type: 'skill',
      ids: 'removed-skill'
    });
    expect(removed.apps).toHaveLength(0);
  });

  it('counts each app once per resource group and omits empty or non-owner groups', async () => {
    const secondAppId = new Types.ObjectId('65f000000000000000000079');
    const secondVersionId = new Types.ObjectId('65f000000000000000000080');
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany([
      {
        _id: appId,
        teamId,
        tmbId,
        name: 'App using two datasets',
        type: 'workflow',
        publishedVersionId,
        deleteTime: null
      },
      {
        _id: secondAppId,
        teamId,
        tmbId,
        name: 'App using one dataset',
        type: 'workflow',
        publishedVersionId: secondVersionId,
        deleteTime: null
      }
    ]);
    await getAppVersionCollection().insertMany([
      {
        _id: publishedVersionId,
        appId,
        tmbId,
        time: new Date(),
        isPublish: true,
        resources: [
          { type: 'dataset', id: 'dataset-1' },
          { type: 'dataset', id: 'dataset-2' }
        ]
      },
      {
        _id: secondVersionId,
        appId: secondAppId,
        tmbId,
        time: new Date(),
        isPublish: true,
        resources: [{ type: 'dataset', id: 'dataset-2' }]
      }
    ]);

    const counts = await countTeamAppsByPublishedResourceGroups({
      teamId: String(teamId),
      resourceGroups: [
        { id: 'empty-group', isOwner: true, resources: [] },
        {
          id: 'dataset-group',
          isOwner: true,
          resources: [
            { type: 'dataset', id: 'dataset-1' },
            { type: 'dataset', id: 'dataset-2' }
          ]
        },
        { id: 'non-owner', isOwner: false, resources: [{ type: 'dataset', id: 'dataset-2' }] }
      ]
    });

    expect(counts.get('empty-group')).toBeUndefined();
    expect(counts.get('non-owner')).toBeUndefined();
    expect(counts.get('dataset-group')).toBe(2);
  });

  it('counts an app once when its published version references multiple resource types in a group', async () => {
    const agentOnlyAppId = new Types.ObjectId('65f000000000000000000081');
    const agentOnlyVersionId = new Types.ObjectId('65f000000000000000000082');
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany([
      {
        _id: appId,
        teamId,
        tmbId,
        name: 'App using an app and a tool',
        type: 'workflow',
        publishedVersionId,
        deleteTime: null
      },
      {
        _id: agentOnlyAppId,
        teamId,
        tmbId,
        name: 'App using an app',
        type: 'workflow',
        publishedVersionId: agentOnlyVersionId,
        deleteTime: null
      }
    ]);
    await getAppVersionCollection().insertMany([
      {
        _id: publishedVersionId,
        appId,
        tmbId,
        time: new Date(),
        isPublish: true,
        resources: [
          { type: 'agent', id: 'app-child' },
          { type: 'tool', id: 'tool-child' }
        ]
      },
      {
        _id: agentOnlyVersionId,
        appId: agentOnlyAppId,
        tmbId,
        time: new Date(),
        isPublish: true,
        resources: [{ type: 'agent', id: 'app-child' }]
      }
    ]);

    const counts = await countTeamAppsByPublishedResourceGroups({
      teamId: String(teamId),
      resourceGroups: [
        {
          id: 'mixed-resources',
          isOwner: true,
          resources: [
            { type: 'agent', id: 'app-child' },
            { type: 'tool', id: 'tool-child' }
          ]
        },
        { id: 'app-child', isOwner: true, resources: [{ type: 'agent', id: 'app-child' }] }
      ]
    });

    expect(counts.get('mixed-resources')).toBe(2);
    expect(counts.get('app-child')).toBe(2);
  });
  it('counts all 101 published references independently of the detail cap', async () => {
    const appRecords = Array.from({ length: 101 }, () => ({
      appId: new Types.ObjectId(),
      versionId: new Types.ObjectId()
    }));
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany(
      appRecords.map(({ appId, versionId }, index) => ({
        _id: appId,
        teamId,
        tmbId,
        name: `Referencing app ${index}`,
        type: 'workflow',
        publishedVersionId: versionId,
        deleteTime: null
      }))
    );
    await getAppVersionCollection().insertMany(
      appRecords.map(({ appId, versionId }) => ({
        _id: versionId,
        appId,
        tmbId,
        time: new Date(),
        isPublish: true,
        resources: [{ type: 'dataset', id: 'dataset-1' }]
      }))
    );

    const counts = await countTeamAppsByPublishedResourceGroups({
      teamId: String(teamId),
      resourceGroups: [
        {
          id: 'dataset-1',
          isOwner: true,
          resources: [{ type: 'dataset', id: 'dataset-1' }]
        }
      ]
    });

    expect(counts.get('dataset-1')).toBe(101);
  });

  it('retains published tool references whose stored toolNames array contains historical null entries', async () => {
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne({
      _id: appId,
      teamId,
      tmbId,
      name: 'App with legacy toolNames',
      type: 'workflow',
      publishedVersionId,
      deleteTime: null
    });
    await getAppVersionCollection().insertOne({
      _id: publishedVersionId,
      appId,
      tmbId,
      time: new Date('2026-08-21T00:00:00.000Z'),
      isPublish: true,
      resources: [
        { type: 'tool', id: 'tool-with-null-name', data: { toolNames: ['search', null] } }
      ]
    });

    const { apps, counts } = await findTeamAppsByPublishedResource({
      teamId: String(teamId),
      type: 'tool',
      ids: 'tool-with-null-name'
    });

    expect(apps.map((app) => String(app._id))).toEqual([String(appId)]);
    expect(counts.get('tool-with-null-name')).toBe(1);
  });

  it('normalizes uppercase and mixed-case dataset IDs in persisted snapshots so reverse lookup hits regardless of order', async () => {
    const cases = [
      { label: 'upper-only', order: (id: string) => [id.toUpperCase()] },
      { label: 'upper-then-lower', order: (id: string) => [id.toUpperCase(), id] },
      { label: 'lower-then-upper', order: (id: string) => [id, id.toUpperCase()] }
    ];

    for (const item of cases) {
      const dsId = new Types.ObjectId().toHexString();
      const targetAppId = new Types.ObjectId();
      const targetVersionId = new Types.ObjectId();
      const rawDatasets = item.order(dsId).map((datasetId) => ({ datasetId }));
      const nodes = [
        {
          nodeId: `ds-${item.label}`,
          name: 'Dataset Search',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          inputs: [{ key: NodeInputKeyEnum.datasetSelectList, value: rawDatasets }],
          outputs: []
        }
      ];

      const resources = extractAppResources({ nodes });
      expect(resources).toEqual([{ type: 'dataset', id: dsId }]);
      // 保留节点原始输入，仅在持久化资源快照中归一 ID
      expect(nodes[0].inputs[0].value).toEqual(rawDatasets);

      await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne({
        _id: targetAppId,
        teamId,
        tmbId,
        name: `App ${item.label}`,
        type: 'workflow',
        publishedVersionId: targetVersionId,
        deleteTime: null
      });
      await getAppVersionCollection().insertOne({
        _id: targetVersionId,
        appId: targetAppId,
        tmbId,
        time: new Date(),
        isPublish: true,
        resources
      });

      const { apps, counts } = await findTeamAppsByPublishedResource({
        teamId: String(teamId),
        type: 'dataset',
        ids: dsId
      });
      expect(apps.map((app) => String(app._id))).toEqual([String(targetAppId)]);
      expect(counts.get(dsId)).toBe(1);

      const upperQuery = await findTeamAppsByPublishedResource({
        teamId: String(teamId).toUpperCase(),
        type: 'dataset',
        ids: dsId.toUpperCase()
      });
      expect(upperQuery.apps.map((app) => String(app._id))).toEqual([String(targetAppId)]);
      expect(upperQuery.counts.get(dsId.toUpperCase())).toBe(1);

      const groupCounts = await countTeamAppsByPublishedResourceGroups({
        teamId: String(teamId),
        resourceGroups: [{ id: dsId, isOwner: true, resources: [{ type: 'dataset', id: dsId }] }]
      });
      expect(groupCounts.get(dsId)).toBe(1);

      const upperGroupCounts = await countTeamAppsByPublishedResourceGroups({
        teamId: String(teamId).toUpperCase(),
        resourceGroups: [
          {
            id: dsId.toUpperCase(),
            isOwner: true,
            resources: [{ type: 'dataset', id: dsId.toUpperCase() }]
          }
        ]
      });
      expect(upperGroupCounts.get(dsId.toUpperCase())).toBe(1);
    }
  });

  it('matches published model resources across hex and non-hex modelIds while preserving non-hex case sensitivity', async () => {
    const modelId = new Types.ObjectId().toHexString();
    const secondAppId = new Types.ObjectId();
    const secondVersionId = new Types.ObjectId();
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany([
      {
        _id: appId,
        teamId,
        tmbId,
        name: 'App using hex model',
        type: 'workflow',
        publishedVersionId,
        deleteTime: null
      },
      {
        _id: secondAppId,
        teamId,
        tmbId,
        name: 'App using non-hex model',
        type: 'workflow',
        publishedVersionId: secondVersionId,
        deleteTime: null
      }
    ]);
    await getAppVersionCollection().insertMany([
      {
        _id: publishedVersionId,
        appId,
        tmbId,
        time: new Date('2026-08-22T00:00:00.000Z'),
        isPublish: true,
        resources: [
          { type: 'model', id: modelId },
          { type: 'skill', id: 'Skill-Exact' }
        ]
      },
      {
        _id: secondVersionId,
        appId: secondAppId,
        tmbId,
        time: new Date('2026-08-22T00:00:00.000Z'),
        isPublish: true,
        resources: [{ type: 'model', id: 'GPT-4o' }]
      }
    ]);

    const versionIds = [String(publishedVersionId), String(secondVersionId)];
    const collectIterated = async (modelIds: string[]) => {
      const items: unknown[] = [];
      for await (const resources of iteratePublishedVersionModelResources({
        versionIds,
        modelIds
      })) {
        items.push(resources);
      }
      return items;
    };

    const nonHexOnly = await findPublishedVersionModelResources({
      versionIds,
      modelIds: ['GPT-4o']
    });
    expect([...nonHexOnly.keys()]).toEqual([String(secondVersionId)]);
    expect(await collectIterated(['GPT-4o'])).toHaveLength(1);

    const mixedFound = await findPublishedVersionModelResources({
      versionIds,
      modelIds: [modelId.toUpperCase(), 'GPT-4o']
    });
    expect([...mixedFound.keys()].sort()).toEqual([...versionIds].sort());
    expect(await collectIterated([modelId.toUpperCase(), 'GPT-4o'])).toHaveLength(2);

    // 非 24-hex 资源 ID 保持大小写敏感
    const nonHexMismatch = await findTeamAppsByPublishedResource({
      teamId: String(teamId),
      type: 'skill',
      ids: 'skill-exact'
    });
    expect(nonHexMismatch.apps).toHaveLength(0);
  });

  it('matches legacy uppercase and mixed-case 24-hex published snapshots in both list and group lookups while keeping non-hex exact', async () => {
    const dsId = new Types.ObjectId().toHexString();
    const mixedDsId = `${dsId.slice(0, 12).toUpperCase()}${dsId.slice(12)}`;
    const upperAppId = new Types.ObjectId();
    const upperVersionId = new Types.ObjectId();
    const mixedAppId = new Types.ObjectId();
    const mixedVersionId = new Types.ObjectId();
    const skillAppId = new Types.ObjectId();
    const skillVersionId = new Types.ObjectId();

    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany([
      {
        _id: upperAppId,
        teamId,
        tmbId,
        name: 'Legacy upper snapshot app',
        type: 'workflow',
        publishedVersionId: upperVersionId,
        deleteTime: null
      },
      {
        _id: mixedAppId,
        teamId,
        tmbId,
        name: 'Legacy mixed snapshot app',
        type: 'workflow',
        publishedVersionId: mixedVersionId,
        deleteTime: null
      },
      {
        _id: skillAppId,
        teamId,
        tmbId,
        name: 'Exact skill app',
        type: 'workflow',
        publishedVersionId: skillVersionId,
        deleteTime: null
      }
    ]);
    await getAppVersionCollection().insertMany([
      {
        _id: upperVersionId,
        appId: upperAppId,
        tmbId,
        time: new Date('2026-08-23T00:00:00.000Z'),
        isPublish: true,
        resources: [{ type: 'dataset', id: dsId.toUpperCase() }]
      },
      {
        _id: mixedVersionId,
        appId: mixedAppId,
        tmbId,
        time: new Date('2026-08-23T00:00:00.000Z'),
        isPublish: true,
        resources: [{ type: 'dataset', id: mixedDsId }]
      },
      {
        _id: skillVersionId,
        appId: skillAppId,
        tmbId,
        time: new Date('2026-08-23T00:00:00.000Z'),
        isPublish: true,
        resources: [{ type: 'skill', id: 'Skill-Exact' }]
      }
    ]);

    const expectedAppIds = [String(upperAppId), String(mixedAppId)].sort();
    for (const queryId of [dsId, dsId.toUpperCase(), mixedDsId]) {
      const res = await findTeamAppsByPublishedResource({
        teamId: String(teamId),
        type: 'dataset',
        ids: queryId
      });
      expect(res.apps.map((app) => String(app._id)).sort()).toEqual(expectedAppIds);
      expect(res.counts.get(queryId)).toBe(2);
    }

    const groupCounts = await countTeamAppsByPublishedResourceGroups({
      teamId: String(teamId),
      resourceGroups: [
        { id: dsId, isOwner: true, resources: [{ type: 'dataset', id: dsId }] },
        {
          id: dsId.toUpperCase(),
          isOwner: true,
          resources: [{ type: 'dataset', id: dsId.toUpperCase() }]
        },
        {
          id: 'non-hex-mismatch',
          isOwner: true,
          resources: [{ type: 'skill', id: 'skill-exact' }]
        }
      ]
    });
    expect(groupCounts.get(dsId)).toBe(2);
    expect(groupCounts.get(dsId.toUpperCase())).toBe(2);
    expect(groupCounts.get('non-hex-mismatch')).toBe(0);
  });
});

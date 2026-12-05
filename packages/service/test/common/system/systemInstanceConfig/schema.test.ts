import { describe, expect, it } from 'vitest';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { validateSystemInstanceConfigOverrides } from '../../../../common/system/systemInstanceConfig/validation';

const systemInstanceConfigCollection = coreMongoCollections.find(
  (collection) => collection.name === 'system_instance_configs'
);

if (!systemInstanceConfigCollection) {
  throw new Error('system_instance_configs collection missing from coreMongoCollections');
}

const SystemInstanceConfigSchemaTestModel =
  connectionMongo.models.SystemInstanceConfigSchemaValidationTest ??
  connectionMongo.model(
    'SystemInstanceConfigSchemaValidationTest',
    systemInstanceConfigCollection.schema,
    systemInstanceConfigCollection.name
  );

describe('systemInstanceConfig DAL schema & service overrides validation', () => {
  it('uses the system instance config collection', () => {
    expect(systemInstanceConfigCollection.name).toBe('system_instance_configs');
  });

  it('uses domain-keyed documents with sparse overrides', () => {
    expect(systemInstanceConfigCollection.schema.path('domain')?.options.immutable).toBe(true);
    expect(systemInstanceConfigCollection.schema.path('overrides')).toBeDefined();
    expect(systemInstanceConfigCollection.schema.path('revision')).toBeDefined();
  });

  it('validates a valid sparse overrides payload for a domain', () => {
    const document = new SystemInstanceConfigSchemaTestModel({
      domain: 'site',
      overrides: {
        name: 'FastGPT'
      }
    });

    expect(document.validateSync()).toBeUndefined();
    expect(() =>
      validateSystemInstanceConfigOverrides({
        domain: 'site',
        overrides: { name: 'FastGPT' }
      })
    ).not.toThrow();
  });

  it('rejects overrides containing unknown fields for the domain', () => {
    expect(() =>
      validateSystemInstanceConfigOverrides({
        domain: 'site',
        overrides: {
          unknownSiteField: 'invalid'
        }
      })
    ).toThrow('unknownSiteField');
  });

  it('rejects overrides that violate cross-field constraints on effective config', () => {
    expect(() =>
      validateSystemInstanceConfigOverrides({
        domain: 'performance',
        overrides: {
          workflow: {
            maxLoopTimes: 5 // parallelMaxConcurrency default is 10 > 5!
          }
        }
      })
    ).toThrow('parallelMaxConcurrency cannot exceed maxLoopTimes');
  });

  it('rejects a document with a non-domain identifier', () => {
    const document = new SystemInstanceConfigSchemaTestModel({
      domain: 'not-a-valid-domain',
      overrides: {}
    });

    expect(document.validateSync()?.errors.domain).toBeDefined();
  });
});

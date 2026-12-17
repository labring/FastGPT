import { describe, expect, it } from 'vitest';
import { Schema } from '@fastgpt/service/common/mongo';
import { defineIndex } from '@fastgpt/service/common/mongo/schemaIndexes';

describe('defineIndex', () => {
  it('delegates declared indexes to the Mongoose Schema', () => {
    const schema = new Schema();
    defineIndex(schema, {
      key: { current: 1 },
      options: { unique: true, name: 'current_unique' }
    });

    expect(schema.indexes()).toEqual([
      [{ current: 1 }, { unique: true, name: 'current_unique', background: true }]
    ]);
  });

  it('declares partial folder ancestor indexes without implicit array defaults', () => {
    const schema = new Schema({
      teamId: Schema.Types.ObjectId,
      ancestorIds: {
        type: [Schema.Types.ObjectId],
        default: undefined
      }
    });
    defineIndex(schema, {
      key: { teamId: 1, ancestorIds: 1 },
      options: { partialFilterExpression: { ancestorIds: { $exists: true } } }
    });

    expect(schema.indexes()).toContainEqual([
      { teamId: 1, ancestorIds: 1 },
      { partialFilterExpression: { ancestorIds: { $exists: true } }, background: true }
    ]);
    expect(schema.path('ancestorIds')?.options.default).toBeUndefined();
  });
});

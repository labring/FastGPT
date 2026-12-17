import { describe, expect, it } from 'vitest';
import { createSchema } from 'zod-openapi';
import {
  FolderAccessModeSchema,
  FolderPathTypeWriteSchema,
  GetPathPropsSchema,
  ParentTreePathItemSchema
} from '@fastgpt/global/common/parentFolder/type';
import { openApiDocumentOptions } from '@fastgpt/global/openapi/generation';

describe('parentFolder enum contracts', () => {
  it('degrades unknown folderAccessMode to navigate without fabricating default for omitted values or OpenAPI', () => {
    expect(FolderAccessModeSchema.parse('read')).toBe('read');
    expect(FolderAccessModeSchema.parse('navigate')).toBe('navigate');
    expect(FolderAccessModeSchema.parse('future_mode')).toBe('navigate');

    expect(
      ParentTreePathItemSchema.parse({ parentId: null, parentName: 'Root' }).folderAccessMode
    ).toBeUndefined();
    expect(
      ParentTreePathItemSchema.parse({
        parentId: null,
        parentName: 'Restricted',
        folderAccessMode: 'future_mode'
      }).folderAccessMode
    ).toBe('navigate');

    const { schema: outputDoc } = createSchema(ParentTreePathItemSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    });
    expect(outputDoc).toMatchObject({
      properties: {
        folderAccessMode: {
          type: 'string',
          enum: ['read', 'navigate']
        }
      }
    });
    expect(outputDoc).not.toHaveProperty('properties.folderAccessMode.default');
  });

  it('strictly validates FolderPathTypeWriteSchema and GetPathPropsSchema.type', () => {
    expect(FolderPathTypeWriteSchema.parse('current')).toBe('current');
    expect(FolderPathTypeWriteSchema.parse('parent')).toBe('parent');
    expect(FolderPathTypeWriteSchema.safeParse('root').success).toBe(false);

    expect(GetPathPropsSchema.parse({}).type).toBeUndefined();
    expect(GetPathPropsSchema.parse({ type: 'parent' }).type).toBe('parent');
    expect(GetPathPropsSchema.safeParse({ type: 'invalid' }).success).toBe(false);
  });
});

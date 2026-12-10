import { describe, expect, it, vi } from 'vitest';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createDatasetResourceTreePermissionAdapter } from '@fastgpt/service/core/dataset/service';

describe('createDatasetResourceTreePermissionAdapter', () => {
  it('delegates findDirectChildren with stringified IDs and forwarded tx', async () => {
    const listDirectTreeChildren = vi.fn().mockResolvedValue([
      { _id: 'child-1', inheritPermission: true },
      { _id: 'child-2', inheritPermission: false }
    ]);
    const setInheritPermission = vi.fn().mockResolvedValue(true);
    const adapter = createDatasetResourceTreePermissionAdapter(() => ({
      listDirectTreeChildren,
      setInheritPermission
    }));
    const { session: tx } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    const result = await adapter.findDirectChildren({
      teamId: '507f1f77bcf86cd799439011',
      parentIds: ['507f1f77bcf86cd799439012', '507f1f77bcf86cd799439013'],
      tx
    });

    expect(listDirectTreeChildren).toHaveBeenCalledTimes(1);
    expect(listDirectTreeChildren).toHaveBeenCalledWith({
      teamId: '507f1f77bcf86cd799439011',
      parentIds: ['507f1f77bcf86cd799439012', '507f1f77bcf86cd799439013'],
      tx
    });
    expect(result).toEqual([
      { _id: 'child-1', inheritPermission: true },
      { _id: 'child-2', inheritPermission: false }
    ]);
  });

  it('delegates setInheritPermission with stringified IDs and forwarded tx', async () => {
    const listDirectTreeChildren = vi.fn().mockResolvedValue([]);
    const setInheritPermission = vi.fn().mockResolvedValue(true);
    const adapter = createDatasetResourceTreePermissionAdapter(() => ({
      listDirectTreeChildren,
      setInheritPermission
    }));
    const { session: tx } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    await adapter.setInheritPermission({
      teamId: '507f1f77bcf86cd799439011',
      resourceId: '507f1f77bcf86cd799439014',
      inheritPermission: false,
      tx
    });

    expect(setInheritPermission).toHaveBeenCalledTimes(1);
    expect(setInheritPermission).toHaveBeenCalledWith({
      id: '507f1f77bcf86cd799439014',
      teamId: '507f1f77bcf86cd799439011',
      inheritPermission: false,
      tx
    });
  });
});

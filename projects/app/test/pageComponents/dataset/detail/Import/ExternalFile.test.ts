import { describe, expect, it } from 'vitest';
import { extractFilenameFromExternalUrl } from '@/pageComponents/dataset/detail/Import/diffSource/ExternalFile';

describe('extractFilenameFromExternalUrl', () => {
  it('extracts decoded filename from standard and signed URLs', () => {
    expect(extractFilenameFromExternalUrl('https://example.invalid/docs/overwrite_row1.pdf')).toBe(
      'overwrite_row1.pdf'
    );
    expect(
      extractFilenameFromExternalUrl(
        'https://example.com/files/%E6%B5%8B%E8%AF%95%E6%96%87%E6%A1%A3.pdf?token=abc#page=2'
      )
    ).toBe('测试文档.pdf');
  });

  it('handles malformed percent encoding, trailing slash, and extensionless paths safely', () => {
    expect(extractFilenameFromExternalUrl('https://example.com/files/100%.pdf')).toBe('100%.pdf');
    expect(extractFilenameFromExternalUrl('https://example.com/docs/')).toBe('');
    expect(extractFilenameFromExternalUrl('https://example.com/api/doc/123')).toBe('');
    expect(extractFilenameFromExternalUrl('   ')).toBe('');
  });
});

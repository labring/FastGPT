import { describe, expect, it } from 'vitest';
import { normalizeZipEntryFileName } from '@fastgpt/service/common/file/zipEntryPath';

describe('normalizeZipEntryFileName', () => {
  it.each([
    ['word/document.xml', 'word/document.xml'],
    ['word\\theme/', 'word/theme/'],
    ['word\\theme\\', 'word/theme/'],
    ['xl\\theme/', 'xl/theme/'],
    ['xl\\worksheets\\sheet1.xml', 'xl/worksheets/sheet1.xml'],
    ['ppt\\slides\\slide1.xml', 'ppt/slides/slide1.xml'],
    ['Doc_0\\Document.xml', 'Doc_0/Document.xml'],
    ['./word/document.xml', './word/document.xml'],
    ['.\\word\\document.xml', './word/document.xml'],
    ['./', './'],
    ['word/./document.xml', 'word/./document.xml'],
    ['中文/my file (1).xml', '中文/my file (1).xml'],
    ['word/v1..2.xml', 'word/v1..2.xml']
  ])('normalizes valid relative ZIP entry path %j -> %j', (input, expected) => {
    expect(normalizeZipEntryFileName(input)).toBe(expected);
  });

  it.each([
    '',
    '/',
    '\\',
    '/etc/passwd',
    '\\etc\\passwd',
    '\\\\server\\share',
    'C:/foo',
    'C:\\foo',
    'c:\\foo',
    'Z:relative.xml',
    '..',
    '../evil.xml',
    '..\\evil.xml',
    'word/../../evil.xml',
    'word\\..\\..\\evil.xml',
    'word/..',
    'word//theme/',
    'word\\\\theme/',
    'word/theme//',
    'word\\theme\\/',
    'word/a\0b.xml',
    'word/a\nb.xml',
    'word/a\rb.xml',
    'word/a\tb.xml',
    'word/a\x1fb.xml',
    'word/a\x7fb.xml'
  ])('rejects unsafe or malformed ZIP entry path %j', (input) => {
    expect(normalizeZipEntryFileName(input)).toBeUndefined();
  });
});

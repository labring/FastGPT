import { expect, it } from 'vitest';
import { buildWebsiteConfigUpdate } from '@/pageComponents/dataset/detail/CollectionCard/websiteConfigForm';

const fields = { url: 'https://docs.example.com', selector: 'article.main' };
const prefix = `${fields.url}/hap`;

it.each([undefined, prefix])('仅编辑选择器时省略未改动的入库路径 %s', (initialPrefix) => {
  const update = buildWebsiteConfigUpdate(
    { ...fields, saveUrlPrefix: initialPrefix ?? '' },
    { limitPath: !!initialPrefix, initialPrefix }
  );
  expect(update).toStrictEqual(fields);
});

it.each([
  { initialPrefix: undefined, limitPath: true, expected: prefix },
  { initialPrefix: `${prefix}/v1`, limitPath: true, expected: prefix },
  { initialPrefix: prefix, limitPath: false, expected: null }
])('主动修改限制时提交 $expected', ({ initialPrefix, limitPath, expected }) => {
  const update = buildWebsiteConfigUpdate(
    { ...fields, saveUrlPrefix: ` ${prefix} ` },
    { limitPath, initialPrefix }
  );
  expect(update).toStrictEqual({ ...fields, saveUrlPrefix: expected });
});

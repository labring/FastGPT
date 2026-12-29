export * from 'domutils';
// domutils 4 移除了这些转导出，cheerio-select 2 和 css-select 5 仍通过 domutils.isTag 判断节点。
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from 'domhandler';

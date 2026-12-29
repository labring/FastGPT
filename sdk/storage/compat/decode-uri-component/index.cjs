// MinIO 间接依赖的 query-string 7 直接调用 require 的返回值，解码器 0.5 只提供 ESM 默认导出。
module.exports = require('decode-uri-component').default;

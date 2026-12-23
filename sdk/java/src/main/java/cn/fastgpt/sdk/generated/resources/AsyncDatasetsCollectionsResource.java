package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.*;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;

/** Generated asynchronous resource client for {@code datasets.collections}. */
public class AsyncDatasetsCollectionsResource {
  protected final FastGPTTransport transport;

  public AsyncDatasetsCollectionsResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 下载知识库集合归档文件
   * 使用短效凭证将预检后的集合原始文件流式归档为 ZIP 文件
   */
  public CompletableFuture<BinaryStream> batchDownload(DatasetsCollectionsBatchDownloadParams params) {
    return batchDownload(params, RequestOptions.none());
  }

  /**
   * 下载知识库集合归档文件
   * 使用短效凭证将预检后的集合原始文件流式归档为 ZIP 文件
   */
  public CompletableFuture<BinaryStream> batchDownload(DatasetsCollectionsBatchDownloadParams params, RequestOptions options) {
    return transport.executeBinaryAsync(OperationSpecs.DATASETS_COLLECTIONS_BATCH_DOWNLOAD, params, options);
  }

  /**
   * 创建空集合/目录
   * 创建空数据集合或者目录
   */
  public CompletableFuture<String> create(DatasetsCollectionsCreateParams params) {
    return create(params, RequestOptions.none());
  }

  /**
   * 创建空集合/目录
   * 创建空数据集合或者目录
   */
  public CompletableFuture<String> create(DatasetsCollectionsCreateParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_CREATE, params, String.class, options);
  }

  /**
   * 通过链接创建集合
   * 抓取指定 URL 内容创建集合并触发训练
   */
  public CompletableFuture<DatasetsCollectionsCreateByLinkRes> createByLink(DatasetsCollectionsCreateByLinkParams params) {
    return createByLink(params, RequestOptions.none());
  }

  /**
   * 通过链接创建集合
   * 抓取指定 URL 内容创建集合并触发训练
   */
  public CompletableFuture<DatasetsCollectionsCreateByLinkRes> createByLink(DatasetsCollectionsCreateByLinkParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_CREATE_BY_LINK, params, DatasetsCollectionsCreateByLinkRes.class, options);
  }

  /**
   * 上传本地文件创建集合
   * 通过 multipart/form-data 上传文件，自动存储至 S3 后创建集合并触发训练。`file` 字段为二进制文件，`data` 字段为 JSON 序列化的集合参数对象
   */
  public CompletableFuture<DatasetsCollectionsCreateByLocalFileRes> createByLocalFile(DatasetsCollectionsCreateByLocalFileParams params) {
    return createByLocalFile(params, RequestOptions.none());
  }

  /**
   * 上传本地文件创建集合
   * 通过 multipart/form-data 上传文件，自动存储至 S3 后创建集合并触发训练。`file` 字段为二进制文件，`data` 字段为 JSON 序列化的集合参数对象
   */
  public CompletableFuture<DatasetsCollectionsCreateByLocalFileRes> createByLocalFile(DatasetsCollectionsCreateByLocalFileParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_CREATE_BY_LOCAL_FILE, params, DatasetsCollectionsCreateByLocalFileRes.class, options);
  }

  /**
   * 通过文本创建集合
   * 将文本内容存储为文件后创建集合并触发训练
   */
  public CompletableFuture<DatasetsCollectionsCreateByTextRes> createByText(DatasetsCollectionsCreateByTextParams params) {
    return createByText(params, RequestOptions.none());
  }

  /**
   * 通过文本创建集合
   * 将文本内容存储为文件后创建集合并触发训练
   */
  public CompletableFuture<DatasetsCollectionsCreateByTextRes> createByText(DatasetsCollectionsCreateByTextParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_CREATE_BY_TEXT, params, DatasetsCollectionsCreateByTextRes.class, options);
  }

  /**
   * 删除集合
   * 删除一个或多个集合及其子集合。成功返回时集合已标记删除并从列表和检索中隐藏，分块、向量和文件由后台分批清理。请求体三选一：body.id（单个集合）、body.collectionIds（集合列表）、body.datasetId + body.apiFileIds（API 文件库外部文件或目录 ID）。仅集合所有者（owner）可删除；持有 manage/write 权限的协作者不可删除。按 apiFileIds 定位时全部未命中会返回集合不存在错误。旧版 query.id 仍兼容但已弃用，请改用 body.id；使用 query.id 时请求体可缺失或为 {}，同时提供合法请求体时 query.id 优先，非法请求体仍会被拒绝。未提供任何定位参数时拒绝请求
   */
  public CompletableFuture<Void> delete(DatasetsCollectionsDeleteParams params) {
    return delete(params, RequestOptions.none());
  }

  /**
   * 删除集合
   * 删除一个或多个集合及其子集合。成功返回时集合已标记删除并从列表和检索中隐藏，分块、向量和文件由后台分批清理。请求体三选一：body.id（单个集合）、body.collectionIds（集合列表）、body.datasetId + body.apiFileIds（API 文件库外部文件或目录 ID）。仅集合所有者（owner）可删除；持有 manage/write 权限的协作者不可删除。按 apiFileIds 定位时全部未命中会返回集合不存在错误。旧版 query.id 仍兼容但已弃用，请改用 body.id；使用 query.id 时请求体可缺失或为 {}，同时提供合法请求体时 query.id 优先，非法请求体仍会被拒绝。未提供任何定位参数时拒绝请求
   */
  public CompletableFuture<Void> delete(DatasetsCollectionsDeleteParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.DATASETS_COLLECTIONS_DELETE, params, options);
  }

  /**
   * 获取集合详情
   * 获取集合详细信息，包括索引数量、错误数量、文件信息等。需要所属数据集读权限与集合读权限
   */
  public CompletableFuture<DatasetsCollectionsDetailRes> detail(DatasetsCollectionsDetailParams params) {
    return detail(params, RequestOptions.none());
  }

  /**
   * 获取集合详情
   * 获取集合详细信息，包括索引数量、错误数量、文件信息等。需要所属数据集读权限与集合读权限
   */
  public CompletableFuture<DatasetsCollectionsDetailRes> detail(DatasetsCollectionsDetailParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_DETAIL, params, DatasetsCollectionsDetailRes.class, options);
  }

  /**
   * 申请知识库集合批量下载凭证
   * 校验并准备通用知识库集合批量下载所需的短效一次性凭证
   */
  public CompletableFuture<DatasetsCollectionsGetDownloadTicketRes> getDownloadTicket(DatasetsCollectionsGetDownloadTicketParams params) {
    return getDownloadTicket(params, RequestOptions.none());
  }

  /**
   * 申请知识库集合批量下载凭证
   * 校验并准备通用知识库集合批量下载所需的短效一次性凭证
   */
  public CompletableFuture<DatasetsCollectionsGetDownloadTicketRes> getDownloadTicket(DatasetsCollectionsGetDownloadTicketParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_GET_DOWNLOAD_TICKET, params, DatasetsCollectionsGetDownloadTicketRes.class, options);
  }

  /**
   * 获取集合列表（分页）
   * 获取数据集集合列表，支持分页、搜索、标签过滤。需要数据集读权限；传入 parentId 时同时校验该文件夹读权限。知识库开启文件级权限后，列表按当前成员逐条可读的集合过滤，并返回每个集合的有效权限
   */
  public CompletableFuture<DatasetsCollectionsListRes> list(DatasetsCollectionsListParams params) {
    return list(params, RequestOptions.none());
  }

  /**
   * 获取集合列表（分页）
   * 获取数据集集合列表，支持分页、搜索、标签过滤。需要数据集读权限；传入 parentId 时同时校验该文件夹读权限。知识库开启文件级权限后，列表按当前成员逐条可读的集合过滤，并返回每个集合的有效权限
   */
  public CompletableFuture<DatasetsCollectionsListRes> list(DatasetsCollectionsListParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_COLLECTIONS_LIST, params, DatasetsCollectionsListRes.class, options);
  }

  /**
   * 更新数据集集合信息
   * 更新数据集集合信息，支持通过集合ID或数据集ID+外部文件ID定位集合。需要集合写权限；变更 parentId 视为移动，源父级与目标父级均需管理权限（根目录与文件夹之间移动还需团队知识库创建权限），且不接受 inheritPermission，独立态保持独立、继承态保持继承
   */
  public CompletableFuture<Void> update(DatasetsCollectionsUpdateParams params) {
    return update(params, RequestOptions.none());
  }

  /**
   * 更新数据集集合信息
   * 更新数据集集合信息，支持通过集合ID或数据集ID+外部文件ID定位集合。需要集合写权限；变更 parentId 视为移动，源父级与目标父级均需管理权限（根目录与文件夹之间移动还需团队知识库创建权限），且不接受 inheritPermission，独立态保持独立、继承态保持继承
   */
  public CompletableFuture<Void> update(DatasetsCollectionsUpdateParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.DATASETS_COLLECTIONS_UPDATE, params, options);
  }
}

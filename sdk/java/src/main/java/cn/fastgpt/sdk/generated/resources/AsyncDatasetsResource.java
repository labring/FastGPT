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

/** Generated asynchronous resource client for {@code datasets}. */
public class AsyncDatasetsResource {
  protected final FastGPTTransport transport;
  private final AsyncDatasetsCollectionsResource collections;
  private final AsyncDatasetsDataResource data;

  public AsyncDatasetsResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
    this.collections = new AsyncDatasetsCollectionsResource(transport);
    this.data = new AsyncDatasetsDataResource(transport);
  }

  public AsyncDatasetsCollectionsResource collections() {
    return collections;
  }

  public AsyncDatasetsDataResource data() {
    return data;
  }

  /**
   * 批量删除知识库
   * 批量删除知识库或文件夹，具体子树处理和异步清理由知识库模块负责
   */
  public CompletableFuture<DatasetsBatchDeleteRes> batchDelete(DatasetsBatchDeleteParams params) {
    return batchDelete(params, RequestOptions.none());
  }

  /**
   * 批量删除知识库
   * 批量删除知识库或文件夹，具体子树处理和异步清理由知识库模块负责
   */
  public CompletableFuture<DatasetsBatchDeleteRes> batchDelete(DatasetsBatchDeleteParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_BATCH_DELETE, params, DatasetsBatchDeleteRes.class, options);
  }

  /**
   * 批量移动知识库
   * 批量移动知识库或文件夹，具体权限、目录深度和继承权限由知识库模块校验
   */
  public CompletableFuture<DatasetsBatchMoveRes> batchMove(DatasetsBatchMoveParams params) {
    return batchMove(params, RequestOptions.none());
  }

  /**
   * 批量移动知识库
   * 批量移动知识库或文件夹，具体权限、目录深度和继承权限由知识库模块校验
   */
  public CompletableFuture<DatasetsBatchMoveRes> batchMove(DatasetsBatchMoveParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_BATCH_MOVE, params, DatasetsBatchMoveRes.class, options);
  }

  /**
   * 创建知识库
   * 创建新的知识库,支持多种类型(普通知识库、文件夹、网站知识库等)
   */
  public CompletableFuture<String> create(DatasetsCreateParams params) {
    return create(params, RequestOptions.none());
  }

  /**
   * 创建知识库
   * 创建新的知识库,支持多种类型(普通知识库、文件夹、网站知识库等)
   */
  public CompletableFuture<String> create(DatasetsCreateParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_CREATE, params, String.class, options);
  }

  /**
   * 删除知识库
   * 删除知识库及其所有子知识库,需要所有者权限
   */
  public CompletableFuture<Void> delete(DatasetsDeleteParams params) {
    return delete(params, RequestOptions.none());
  }

  /**
   * 删除知识库
   * 删除知识库及其所有子知识库,需要所有者权限
   */
  public CompletableFuture<Void> delete(DatasetsDeleteParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.DATASETS_DELETE, params, options);
  }

  /**
   * 获取知识库详情
   * 获取知识库详细信息,包括模型配置、权限和同步状态
   */
  public CompletableFuture<DatasetsDetailRes> detail(DatasetsDetailParams params) {
    return detail(params, RequestOptions.none());
  }

  /**
   * 获取知识库详情
   * 获取知识库详细信息,包括模型配置、权限和同步状态
   */
  public CompletableFuture<DatasetsDetailRes> detail(DatasetsDetailParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_DETAIL, params, DatasetsDetailRes.class, options);
  }

  /**
   * 获取知识库列表 V2
   * 分页获取或按 datasetIds 精确查询当前用户有权限访问的知识库；提供 datasetIds 时优先按 ID 查询，解析时过滤 parentId 和分页参数，保留公共筛选字段
   */
  public CompletableFuture<DatasetsListRes> list(DatasetsListParams params) {
    return list(params, RequestOptions.none());
  }

  /**
   * 获取知识库列表 V2
   * 分页获取或按 datasetIds 精确查询当前用户有权限访问的知识库；提供 datasetIds 时优先按 ID 查询，解析时过滤 parentId 和分页参数，保留公共筛选字段
   */
  public CompletableFuture<DatasetsListRes> list(DatasetsListParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_LIST, params, DatasetsListRes.class, options);
  }

  /**
   * 知识库搜索
   * 使用 API Key 或登录态联合检索多个可读知识库，支持不同 embedding 模型的知识库联合检索（单次检索最多支持 10 种不同的索引模型）；结果按集合权限过滤。跨多索引模型联合检索（非全文检索且含文本查询）在省略 rerank 时自动使用有权调用的默认重排模型融合（无可用默认模型或无权限时优雅降级为 RRF），显式传入 rerank.enabled=false 时关闭自动重排仅走 RRF 融合且不产生重排计费。result.topk 与 result.maxTokens 二选一；都不传时默认 topk=20，不设置 token 预算。topk 返回排序后的前 1–100 条，不做 token 过滤；maxTokens 按完整数据块 token 预算截断，无业务上限。为兼容同时传入两种预算的请求，HTTP 入口优先保留 topk 并忽略 maxTokens。响应 meta 只包含实际执行信息。
   */
  public CompletableFuture<DatasetsSearchRes> search(DatasetsSearchParams params) {
    return search(params, RequestOptions.none());
  }

  /**
   * 知识库搜索
   * 使用 API Key 或登录态联合检索多个可读知识库，支持不同 embedding 模型的知识库联合检索（单次检索最多支持 10 种不同的索引模型）；结果按集合权限过滤。跨多索引模型联合检索（非全文检索且含文本查询）在省略 rerank 时自动使用有权调用的默认重排模型融合（无可用默认模型或无权限时优雅降级为 RRF），显式传入 rerank.enabled=false 时关闭自动重排仅走 RRF 融合且不产生重排计费。result.topk 与 result.maxTokens 二选一；都不传时默认 topk=20，不设置 token 预算。topk 返回排序后的前 1–100 条，不做 token 过滤；maxTokens 按完整数据块 token 预算截断，无业务上限。为兼容同时传入两种预算的请求，HTTP 入口优先保留 topk 并忽略 maxTokens。响应 meta 只包含实际执行信息。
   */
  public CompletableFuture<DatasetsSearchRes> search(DatasetsSearchParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_SEARCH, params, DatasetsSearchRes.class, options);
  }

  /**
   * 更新知识库
   * 更新知识库信息、配置或移动知识库到其他目录
   */
  public CompletableFuture<Void> update(DatasetsUpdateParams params) {
    return update(params, RequestOptions.none());
  }

  /**
   * 更新知识库
   * 更新知识库信息、配置或移动知识库到其他目录
   */
  public CompletableFuture<Void> update(DatasetsUpdateParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.DATASETS_UPDATE, params, options);
  }
}

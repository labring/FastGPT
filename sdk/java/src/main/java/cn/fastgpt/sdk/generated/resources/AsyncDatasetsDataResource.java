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

/** Generated asynchronous resource client for {@code datasets.data}. */
public class AsyncDatasetsDataResource {
  protected final FastGPTTransport transport;

  public AsyncDatasetsDataResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 删除数据
   * 删除指定数据集数据，需要写权限
   */
  public CompletableFuture<Void> delete(DatasetsDataDeleteParams params) {
    return delete(params, RequestOptions.none());
  }

  /**
   * 删除数据
   * 删除指定数据集数据，需要写权限
   */
  public CompletableFuture<Void> delete(DatasetsDataDeleteParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.DATASETS_DATA_DELETE, params, options);
  }

  /**
   * 获取数据详情
   * 获取单条数据集数据的详细信息，包括向量索引
   */
  public CompletableFuture<DatasetsDataDetailRes> detail(DatasetsDataDetailParams params) {
    return detail(params, RequestOptions.none());
  }

  /**
   * 获取数据详情
   * 获取单条数据集数据的详细信息，包括向量索引
   */
  public CompletableFuture<DatasetsDataDetailRes> detail(DatasetsDataDetailParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_DATA_DETAIL, params, DatasetsDataDetailRes.class, options);
  }

  /**
   * 获取数据列表
   * 分页查询集合内的数据列表，支持关键词搜索，包含图片预览 URL
   */
  public CompletableFuture<DatasetsDataListRes> list(DatasetsDataListParams params) {
    return list(params, RequestOptions.none());
  }

  /**
   * 获取数据列表
   * 分页查询集合内的数据列表，支持关键词搜索，包含图片预览 URL
   */
  public CompletableFuture<DatasetsDataListRes> list(DatasetsDataListParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_DATA_LIST, params, DatasetsDataListRes.class, options);
  }

  /**
   * 推送数据到训练队列
   * 批量推送数据到训练队列，最多 200 条
   */
  public CompletableFuture<DatasetsDataPushBatchRes> pushBatch(DatasetsDataPushBatchParams params) {
    return pushBatch(params, RequestOptions.none());
  }

  /**
   * 推送数据到训练队列
   * 批量推送数据到训练队列，最多 200 条
   */
  public CompletableFuture<DatasetsDataPushBatchRes> pushBatch(DatasetsDataPushBatchParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_DATA_PUSH_BATCH, params, DatasetsDataPushBatchRes.class, options);
  }

  /**
   * 更新数据
   * 更新数据集数据的 q、a 和向量索引，触发重新向量化
   */
  public CompletableFuture<DatasetsDataUpdateRes> update(DatasetsDataUpdateParams params) {
    return update(params, RequestOptions.none());
  }

  /**
   * 更新数据
   * 更新数据集数据的 q、a 和向量索引，触发重新向量化
   */
  public CompletableFuture<DatasetsDataUpdateRes> update(DatasetsDataUpdateParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.DATASETS_DATA_UPDATE, params, DatasetsDataUpdateRes.class, options);
  }
}

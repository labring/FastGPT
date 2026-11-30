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

/** Generated asynchronous resource client for {@code models}. */
public class AsyncModelsResource {
  protected final FastGPTTransport transport;

  public AsyncModelsResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 获取当前成员可用模型清单
   * 通过登录态或外链身份一次返回对应成员完整可用模型、Provider 和有效默认模型 ID；支持内容版本协商。orderBy=custom 时按自己的团队模型、共享给我的团队模型、系统模型依次展示，各组按自定义 rank 排列；省略时保留运行时顺序，默认模型不受展示排序影响。成员展示页可通过 includeSourceMember=true 补充创建人资料，此时始终返回完整目录；外链忽略该参数
   */
  public CompletableFuture<ModelsCatalogRes> catalog(ModelsCatalogParams params) {
    return catalog(params, RequestOptions.none());
  }

  /**
   * 获取当前成员可用模型清单
   * 通过登录态或外链身份一次返回对应成员完整可用模型、Provider 和有效默认模型 ID；支持内容版本协商。orderBy=custom 时按自己的团队模型、共享给我的团队模型、系统模型依次展示，各组按自定义 rank 排列；省略时保留运行时顺序，默认模型不受展示排序影响。成员展示页可通过 includeSourceMember=true 补充创建人资料，此时始终返回完整目录；外链忽略该参数
   */
  public CompletableFuture<ModelsCatalogRes> catalog(ModelsCatalogParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.MODELS_CATALOG, params, ModelsCatalogRes.class, options);
  }

  /**
   * 获取公开系统模型
   * 返回价格页展示所需的最小化 active 系统模型与价格信息，无需鉴权
   */
  public CompletableFuture<ModelsListRes> list() {
    return list(RequestOptions.none());
  }

  /**
   * 获取公开系统模型
   * 返回价格页展示所需的最小化 active 系统模型与价格信息，无需鉴权
   */
  public CompletableFuture<ModelsListRes> list(RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.MODELS_LIST, null, ModelsListRes.class, options);
  }

  /**
   * 批量获取模型展示详情
   * 返回模型名称、图标、类型及当前身份或应用基线内的可用状态，不返回执行配置
   */
  public CompletableFuture<ModelsSummaryRes> summary(ModelsSummaryParams params) {
    return summary(params, RequestOptions.none());
  }

  /**
   * 批量获取模型展示详情
   * 返回模型名称、图标、类型及当前身份或应用基线内的可用状态，不返回执行配置
   */
  public CompletableFuture<ModelsSummaryRes> summary(ModelsSummaryParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.MODELS_SUMMARY, params, ModelsSummaryRes.class, options);
  }
}

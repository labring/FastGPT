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

/** Generated asynchronous resource client for {@code apps.logs}. */
public class AsyncAppsLogsResource {
  protected final FastGPTTransport transport;

  public AsyncAppsLogsResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 获取应用图表数据
   * 严格按起止绝对时间查询，不扩展查询窗口；用户、对话及应用数据统一按开始时间自带的固定偏移分组，无偏移时使用服务器时区，不接收独立时区参数。
   */
  public CompletableFuture<AppsLogsGetChartDataRes> getChartData(AppsLogsGetChartDataParams params) {
    return getChartData(params, RequestOptions.none());
  }

  /**
   * 获取应用图表数据
   * 严格按起止绝对时间查询，不扩展查询窗口；用户、对话及应用数据统一按开始时间自带的固定偏移分组，无偏移时使用服务器时区，不接收独立时区参数。
   */
  public CompletableFuture<AppsLogsGetChartDataRes> getChartData(AppsLogsGetChartDataParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.APPS_LOGS_GET_CHART_DATA, params, AppsLogsGetChartDataRes.class, options);
  }

  /**
   * 获取应用总体数据统计
   * 获取应用的总体数据统计，包括总用户数、总对话数、总积分消耗
   */
  public CompletableFuture<AppsLogsGetTotalDataRes> getTotalData(AppsLogsGetTotalDataParams params) {
    return getTotalData(params, RequestOptions.none());
  }

  /**
   * 获取应用总体数据统计
   * 获取应用的总体数据统计，包括总用户数、总对话数、总积分消耗
   */
  public CompletableFuture<AppsLogsGetTotalDataRes> getTotalData(AppsLogsGetTotalDataParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.APPS_LOGS_GET_TOTAL_DATA, params, AppsLogsGetTotalDataRes.class, options);
  }

  /**
   * 获取日志用户列表
   * 获取应用日志中的用户列表，包括外链用户和团队成员，按对话数量排序，支持搜索和分页
   */
  public CompletableFuture<AppsLogsListUsersRes> listUsers(AppsLogsListUsersParams params) {
    return listUsers(params, RequestOptions.none());
  }

  /**
   * 获取日志用户列表
   * 获取应用日志中的用户列表，包括外链用户和团队成员，按对话数量排序，支持搜索和分页
   */
  public CompletableFuture<AppsLogsListUsersRes> listUsers(AppsLogsListUsersParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.APPS_LOGS_LIST_USERS, params, AppsLogsListUsersRes.class, options);
  }

  /**
   * 搜索应用日志列表
   * 按游标搜索应用的对话日志列表，每页固定 50 条且不查询总数
   */
  public CompletableFuture<AppsLogsSearchRes> search(AppsLogsSearchParams params) {
    return search(params, RequestOptions.none());
  }

  /**
   * 搜索应用日志列表
   * 按游标搜索应用的对话日志列表，每页固定 50 条且不查询总数
   */
  public CompletableFuture<AppsLogsSearchRes> search(AppsLogsSearchParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.APPS_LOGS_SEARCH, params, AppsLogsSearchRes.class, options);
  }
}

package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.AppsLogsListUsersParams;
import cn.fastgpt.sdk.generated.models.AppsLogsListUsersRes;
import cn.fastgpt.sdk.generated.models.AppsLogsSearchParams;
import cn.fastgpt.sdk.generated.models.AppsLogsSearchRes;
import cn.fastgpt.sdk.generated.resources.AsyncAppsLogsResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous application logs service adding cursor and offset auto-pagination helpers. */
public final class AsyncAppsLogsService extends AsyncAppsLogsResource {
  public AsyncAppsLogsService(FastGPTTransport transport) {
    super(transport);
  }

  public AutoPager<AppsLogsSearchRes.AppsLogsSearchResListItem> searchAutoPaging(
      AppsLogsSearchParams params) {
    return searchAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<AppsLogsSearchRes.AppsLogsSearchResListItem> searchAutoPaging(
      AppsLogsSearchParams params, PagerOptions options) {
    PagerOptions cfg = PaginationSupport.safeOptions(options);
    RequestOptions reqOpts = PaginationSupport.requestOptionsOrNone(cfg);
    AppsLogsSearchParams.AppsLogsSearchParamsCursor initialCursor =
        params.cursor().isPresent() ? params.cursor().getNullable() : null;
    AppsLogsSearchParams baseParams = params.toBuilder().omitCursor().build();

    return AutoPager.cursor(
        initialCursor,
        cfg,
        cursor -> {
          AppsLogsSearchParams pageParams =
              cursor == null ? baseParams : baseParams.toBuilder().cursor(cursor).build();
          AppsLogsSearchRes res = search(pageParams, reqOpts).join();
          AppsLogsSearchParams.AppsLogsSearchParamsCursor nextCursor =
              res.nextCursor() == null
                  ? null
                  : AppsLogsSearchParams.AppsLogsSearchParamsCursor.builder()
                      .timestamp(res.nextCursor().timestamp())
                      .id(res.nextCursor().id())
                      .build();
          return new AutoPager.CursorSlice<>(res.list(), nextCursor);
        });
  }

  public AutoPager<AppsLogsListUsersRes.AppsLogsListUsersResListItem> listUsersAutoPaging(
      AppsLogsListUsersParams params) {
    return listUsersAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<AppsLogsListUsersRes.AppsLogsListUsersResListItem> listUsersAutoPaging(
      AppsLogsListUsersParams params, PagerOptions options) {
    PagerOptions cfg = PaginationSupport.safeOptions(options);
    RequestOptions reqOpts = PaginationSupport.requestOptionsOrNone(cfg);

    return PaginationSupport.offsetOrPageNum(
        params.offset(),
        params.pageNum(),
        params.pageSize(),
        cfg,
        (offset, pageSize) -> {
          AppsLogsListUsersParams pageParams =
              params.toBuilder().omitPageNum().offset(offset).pageSize(pageSize).build();
          AppsLogsListUsersRes res = listUsers(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        },
        (pageNum, pageSize) -> {
          AppsLogsListUsersParams pageParams =
              params.toBuilder().omitOffset().pageNum(pageNum).pageSize(pageSize).build();
          AppsLogsListUsersRes res = listUsers(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}

package cn.fastgpt.sdk.pagination;

import cn.fastgpt.sdk.RequestOptions;

/**
 * Pagination bounds and per-page request options for {@code *AutoPaging} calls.
 */
public final class PagerOptions {
  public static final int DEFAULT_PAGE_SIZE = 20;

  private final Integer pageSize;
  private final Integer maxPages;
  private final Integer maxItems;
  private final RequestOptions requestOptions;

  private PagerOptions(Builder builder) {
    this.pageSize = builder.pageSize;
    this.maxPages = builder.maxPages;
    this.maxItems = builder.maxItems;
    this.requestOptions = builder.requestOptions != null ? builder.requestOptions : RequestOptions.none();
  }

  public static PagerOptions defaults() {
    return new Builder().build();
  }

  public static Builder builder() {
    return new Builder();
  }

  public Integer pageSize() {
    return pageSize;
  }

  public int effectivePageSize(int defaultSize) {
    if (pageSize != null && pageSize > 0) {
      return pageSize;
    }
    return defaultSize > 0 ? defaultSize : DEFAULT_PAGE_SIZE;
  }

  public Integer maxPages() {
    return maxPages;
  }

  public Integer maxItems() {
    return maxItems;
  }

  public RequestOptions requestOptions() {
    return requestOptions;
  }

  /** Fluent builder for {@link PagerOptions}. */
  public static final class Builder {
    private Integer pageSize;
    private Integer maxPages;
    private Integer maxItems;
    private RequestOptions requestOptions;

    public Builder pageSize(int pageSize) {
      if (pageSize > 0) {
        this.pageSize = pageSize;
      }
      return this;
    }

    public Builder maxPages(int maxPages) {
      if (maxPages >= 0) {
        this.maxPages = maxPages;
      }
      return this;
    }

    public Builder maxItems(int maxItems) {
      if (maxItems >= 0) {
        this.maxItems = maxItems;
      }
      return this;
    }

    public Builder requestOptions(RequestOptions requestOptions) {
      this.requestOptions = requestOptions;
      return this;
    }

    public PagerOptions build() {
      return new PagerOptions(this);
    }
  }
}

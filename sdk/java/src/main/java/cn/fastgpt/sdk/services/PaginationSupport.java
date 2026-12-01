package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.JsonField;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import java.util.function.BiFunction;

final class PaginationSupport {
  private PaginationSupport() {}

  static PagerOptions safeOptions(PagerOptions options) {
    return options != null ? options : PagerOptions.defaults();
  }

  static RequestOptions requestOptionsOrNone(PagerOptions cfg) {
    return cfg != null && cfg.requestOptions() != null ? cfg.requestOptions() : RequestOptions.none();
  }

  static Integer toIntOrNull(JsonField<Long> field) {
    if (field == null || !field.isPresent() || field.getNullable() == null) {
      return null;
    }
    return Math.toIntExact(field.getNullable());
  }

  static int defaultSize(JsonField<Long> field) {
    if (field == null || !field.isPresent() || field.getNullable() == null) {
      return 0;
    }
    return Math.max(0, field.getNullable().intValue());
  }

  static Integer toTotalInt(Number total) {
    return total == null ? null : total.intValue();
  }

  static <T> AutoPager<T> offsetOrPageNum(
      JsonField<Long> offset,
      JsonField<Long> pageNum,
      JsonField<Long> pageSize,
      PagerOptions cfg,
      BiFunction<Integer, Integer, AutoPager.PageSlice<T>> fetchByOffset,
      BiFunction<Integer, Integer, AutoPager.PageSlice<T>> fetchByPageNum) {
    Integer resolvedOffset = toIntOrNull(offset);
    Integer resolvedPageNum = toIntOrNull(pageNum);
    int defaultSize = defaultSize(pageSize);
    if (resolvedOffset == null && resolvedPageNum != null) {
      return AutoPager.pageNum(Math.max(1, resolvedPageNum), defaultSize, cfg, fetchByPageNum);
    }
    return AutoPager.offset(
        resolvedOffset != null ? Math.max(0, resolvedOffset) : 0,
        defaultSize,
        cfg,
        fetchByOffset);
  }
}

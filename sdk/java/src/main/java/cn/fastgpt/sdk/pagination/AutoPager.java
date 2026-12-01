package cn.fastgpt.sdk.pagination;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.NoSuchElementException;
import java.util.Spliterator;
import java.util.Spliterators;
import java.util.function.BiFunction;
import java.util.function.Function;
import java.util.stream.Stream;
import java.util.stream.StreamSupport;

/**
 * Lazy automatic paginator supporting item iteration ({@link Iterable}), batch page iteration
 * ({@link #pages()}), Java {@link Stream} ({@link #stream()}), and eager {@link #collect()}.
 *
 * @param <T> page item type
 */
public final class AutoPager<T> implements Iterable<T> {
  /** Single page slice for offset and page-number pagination. */
  public record PageSlice<T>(List<T> items, Integer total) {}

  /** Single page slice for cursor pagination. */
  public record CursorSlice<T, C>(List<T> items, C nextCursor) {}

  private final PageFetcher<T> pageFetcher;
  private final PagerOptions options;

  private AutoPager(PageFetcher<T> pageFetcher, PagerOptions options) {
    this.pageFetcher = pageFetcher;
    this.options = options != null ? options : PagerOptions.defaults();
  }

  /**
   * Resolves initial offset from {@code offset} (which takes precedence when non-null) or
   * {@code pageNum} ({@code (max(1, pageNum) - 1) * pageSize}).
   */
  public static int resolveInitialOffset(Integer offset, Integer pageNum, int effectivePageSize) {
    if (offset != null) {
      return Math.max(0, offset);
    }
    if (pageNum != null) {
      return Math.max(0, (Math.max(1, pageNum) - 1) * Math.max(1, effectivePageSize));
    }
    return 0;
  }

  /** Creates an offset-based {@link AutoPager}. */
  public static <T> AutoPager<T> offset(
      int initialOffset,
      int defaultPageSize,
      PagerOptions options,
      BiFunction<Integer, Integer, PageSlice<T>> fetchPage) {
    PagerOptions cfg = options != null ? options : PagerOptions.defaults();
    int size = cfg.effectivePageSize(defaultPageSize);
    int startOffset = Math.max(0, initialOffset);

    PageFetcher<T> fetcher =
        () ->
            new Iterator<>() {
              private int nextOffset = startOffset;
              private boolean exhausted = false;

              @Override
              public boolean hasNext() {
                return !exhausted;
              }

              @Override
              public List<T> next() {
                if (exhausted) {
                  throw new NoSuchElementException();
                }
                PageSlice<T> slice = fetchPage.apply(nextOffset, size);
                List<T> items =
                    slice != null && slice.items() != null ? slice.items() : List.of();
                nextOffset += items.size();
                if (items.isEmpty()) {
                  exhausted = true;
                } else if (slice.total() != null) {
                  exhausted = nextOffset >= slice.total();
                } else if (items.size() < size) {
                  exhausted = true;
                }
                return items;
              }
            };
    return new AutoPager<>(fetcher, cfg);
  }

  /** Creates a 1-based page-number {@link AutoPager}. */
  public static <T> AutoPager<T> pageNum(
      int initialPageNum,
      int defaultPageSize,
      PagerOptions options,
      BiFunction<Integer, Integer, PageSlice<T>> fetchPage) {
    PagerOptions cfg = options != null ? options : PagerOptions.defaults();
    int size = cfg.effectivePageSize(defaultPageSize);
    int startPage = Math.max(1, initialPageNum);

    PageFetcher<T> fetcher =
        () ->
            new Iterator<>() {
              private int currentPage = startPage;
              private int delivered = 0;
              private int maxObservedPageSize = 0;
              private boolean exhausted = false;

              @Override
              public boolean hasNext() {
                return !exhausted;
              }

              @Override
              public List<T> next() {
                if (exhausted) {
                  throw new NoSuchElementException();
                }
                PageSlice<T> slice = fetchPage.apply(currentPage, size);
                List<T> items =
                    slice != null && slice.items() != null ? slice.items() : List.of();
                delivered += items.size();
                if (items.size() > maxObservedPageSize) {
                  maxObservedPageSize = items.size();
                }
                currentPage++;
                if (items.isEmpty()) {
                  exhausted = true;
                } else if (slice.total() != null) {
                  long minReached = (long) (startPage - 1) * maxObservedPageSize + delivered;
                  exhausted = minReached >= slice.total();
                } else if (items.size() < size) {
                  exhausted = true;
                }
                return items;
              }
            };
    return new AutoPager<>(fetcher, cfg);
  }

  /** Creates a cursor-based {@link AutoPager}. */
  public static <T, C> AutoPager<T> cursor(
      C initialCursor,
      PagerOptions options,
      Function<C, CursorSlice<T, C>> fetchPage) {
    PagerOptions cfg = options != null ? options : PagerOptions.defaults();

    PageFetcher<T> fetcher =
        () ->
            new Iterator<>() {
              private C nextCursor = initialCursor;
              private boolean exhausted = false;

              @Override
              public boolean hasNext() {
                return !exhausted;
              }

              @Override
              public List<T> next() {
                if (exhausted) {
                  throw new NoSuchElementException();
                }
                CursorSlice<T, C> slice = fetchPage.apply(nextCursor);
                List<T> items =
                    slice != null && slice.items() != null ? slice.items() : List.of();
                C cursorOut = slice != null ? slice.nextCursor() : null;
                if (cursorOut == null) {
                  exhausted = true;
                } else {
                  nextCursor = cursorOut;
                }
                return items;
              }
            };
    return new AutoPager<>(fetcher, cfg);
  }

  /** Iterates over bounded page batches respecting {@code maxPages} and {@code maxItems}. */
  public Iterable<List<T>> pages() {
    return () ->
        new Iterator<>() {
          private final Iterator<List<T>> rawPages = pageFetcher.open();
          private int pagesDelivered = 0;
          private int itemsDelivered = 0;
          private List<T> prepared = null;
          private boolean finished = false;

          @Override
          public boolean hasNext() {
            if (prepared != null) {
              return true;
            }
            if (finished) {
              return false;
            }
            Integer maxPages = options.maxPages();
            Integer maxItems = options.maxItems();
            while (true) {
              if (maxPages != null && pagesDelivered >= maxPages) {
                finished = true;
                return false;
              }
              if (maxItems != null && itemsDelivered >= maxItems) {
                finished = true;
                return false;
              }
              if (!rawPages.hasNext()) {
                finished = true;
                return false;
              }
              List<T> nextBatch = rawPages.next();
              pagesDelivered++;
              if (nextBatch == null || nextBatch.isEmpty()) {
                if (!rawPages.hasNext()) {
                  finished = true;
                  return false;
                }
                continue;
              }
              if (maxItems != null) {
                int remaining = maxItems - itemsDelivered;
                if (nextBatch.size() > remaining) {
                  nextBatch = nextBatch.subList(0, remaining);
                }
              }
              itemsDelivered += nextBatch.size();
              prepared = Collections.unmodifiableList(new ArrayList<>(nextBatch));
              return true;
            }
          }

          @Override
          public List<T> next() {
            if (!hasNext()) {
              throw new NoSuchElementException();
            }
            List<T> out = prepared;
            prepared = null;
            return out;
          }
        };
  }

  @Override
  public Iterator<T> iterator() {
    Iterator<List<T>> pageIt = pages().iterator();
    return new Iterator<>() {
      private Iterator<T> currentIt = Collections.emptyIterator();

      @Override
      public boolean hasNext() {
        while (!currentIt.hasNext() && pageIt.hasNext()) {
          currentIt = pageIt.next().iterator();
        }
        return currentIt.hasNext();
      }

      @Override
      public T next() {
        if (!hasNext()) {
          throw new NoSuchElementException();
        }
        return currentIt.next();
      }
    };
  }

  /** Returns a sequential {@link Stream} of all items within configured pager bounds. */
  public Stream<T> stream() {
    return StreamSupport.stream(
        Spliterators.spliteratorUnknownSize(iterator(), Spliterator.ORDERED | Spliterator.NONNULL),
        false);
  }

  /** Eagerly collects all items within configured pager bounds into a list. */
  public List<T> collect() {
    List<T> out = new ArrayList<>();
    for (T item : this) {
      out.add(item);
    }
    return Collections.unmodifiableList(out);
  }

  @FunctionalInterface
  private interface PageFetcher<T> {
    Iterator<List<T>> open();
  }
}

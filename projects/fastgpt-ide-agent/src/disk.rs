use std::collections::HashSet;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::Query,
    http::{
        HeaderValue, StatusCode,
        header::{CACHE_CONTROL, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::workspace::get_home_root;

pub const DISK_SOFT_LIMIT_ENV: &str = "FASTGPT_DISK_SOFT_LIMIT_BYTES";
const DISK_USAGE_CACHE_TTL: Duration = Duration::from_secs(15);
const OVER_QUOTA_DEBOUNCE: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DiskQuotaExceeded {
    pub used: u64,
    pub limit: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemUsage {
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub used_bytes: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsageSnapshot {
    pub used_bytes: u64,
    pub limit_bytes: Option<u64>,
}

#[derive(Debug, Deserialize, Default)]
pub struct DiskUsageQuery {
    #[serde(default)]
    refresh: Option<String>,
}

struct CacheState {
    entry: Option<(u64, Instant)>,
    generation: u64,
}

struct UsageCache {
    state: Mutex<CacheState>,
    scan_lock: tokio::sync::Mutex<()>,
}

impl UsageCache {
    const fn new() -> Self {
        Self {
            state: Mutex::new(CacheState {
                entry: None,
                generation: 0,
            }),
            scan_lock: tokio::sync::Mutex::const_new(()),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, CacheState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn get_usable(&self, limit: Option<u64>) -> Option<u64> {
        let guard = self.lock_state();
        let (used, at) = guard.entry?;
        let ttl = if limit.is_some_and(|l| used >= l) {
            OVER_QUOTA_DEBOUNCE
        } else {
            DISK_USAGE_CACHE_TTL
        };
        (at.elapsed() < ttl).then_some(used)
    }

    fn generation(&self) -> u64 {
        self.lock_state().generation
    }

    fn set_if_generation(&self, used: u64, expected_generation: u64) {
        let mut guard = self.lock_state();
        if guard.generation == expected_generation {
            guard.entry = Some((used, Instant::now()));
        }
    }

    fn invalidate(&self) {
        let mut guard = self.lock_state();
        guard.generation = guard.generation.wrapping_add(1);
        guard.entry = None;
    }
}

static DISK_USAGE_CACHE: UsageCache = UsageCache::new();

/// 解析 Docker 注入的卷容量软限制字节数；未设置或非正整数（如 K8s 交由原生 PVC 控制）时返回 `None`。
pub fn disk_soft_limit_bytes() -> Option<u64> {
    env::var(DISK_SOFT_LIMIT_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
}

/// 通过 O(1) `statvfs` 查询挂载点所在文件系统的真实容量与非特权用户可用空间（用于 K8s PVC 动态扩容水位判断与生效确认）。
#[cfg(unix)]
pub fn measure_filesystem_usage(root: &Path) -> io::Result<FilesystemUsage> {
    let stat = rustix::fs::statvfs(root)?;
    let block_size = if stat.f_frsize > 0 {
        stat.f_frsize
    } else {
        stat.f_bsize
    };
    let total_bytes = stat.f_blocks.saturating_mul(block_size);
    let free_bytes = stat.f_bfree.saturating_mul(block_size);
    let available_bytes = stat.f_bavail.saturating_mul(block_size);
    let used_bytes = total_bytes.saturating_sub(free_bytes);

    Ok(FilesystemUsage {
        total_bytes,
        available_bytes,
        used_bytes,
    })
}

#[cfg(not(unix))]
pub fn measure_filesystem_usage(_root: &Path) -> io::Result<FilesystemUsage> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "filesystem statvfs is only supported on Unix",
    ))
}

/// 递归统计单个挂载卷根目录的实际占盘字节数（`lstat` 不跟随软链，Unix 下按 `blocks * 512` 计量并对硬链接去重）。
pub fn measure_directory_bytes(root: &Path) -> io::Result<u64> {
    if let Err(err) = fs::symlink_metadata(root) {
        return if err.kind() == io::ErrorKind::NotFound {
            Ok(0)
        } else {
            Err(err)
        };
    }

    let mut total = 0_u64;
    #[cfg(unix)]
    let mut seen_inodes = HashSet::<(u64, u64)>::new();
    let mut stack = vec![root.to_path_buf()];

    while let Some(path) = stack.pop() {
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if !meta.file_type().is_dir()
                && meta.nlink() > 1
                && !seen_inodes.insert((meta.dev(), meta.ino()))
            {
                continue;
            }
            total = total.saturating_add(meta.blocks().saturating_mul(512));
        }
        #[cfg(not(unix))]
        {
            total = total.saturating_add(meta.len());
        }

        if meta.file_type().is_dir()
            && let Ok(entries) = fs::read_dir(&path)
        {
            for entry in entries.flatten() {
                stack.push(entry.path());
            }
        }
    }

    Ok(total)
}

/// 统一读取持久卷占盘字节数：正常态命中 15s 缓存零盘扫描；超限态使用短防抖兼顾单飞合并，
/// 显式 `refresh` 或删除/解压失效缓存后立即穿透重扫并带上 generation 栅栏，避免并发回填旧值。
async fn measure_cached_usage(
    root: PathBuf,
    cache: &UsageCache,
    limit: Option<u64>,
    refresh: bool,
) -> io::Result<u64> {
    if !refresh && let Some(cached) = cache.get_usable(limit) {
        return Ok(cached);
    }

    let _scan_guard = cache.scan_lock.lock().await;
    if !refresh && let Some(cached) = cache.get_usable(limit) {
        return Ok(cached);
    }

    let generation = cache.generation();
    let used = tokio::task::spawn_blocking(move || measure_directory_bytes(&root))
        .await
        .map_err(|err| io::Error::other(format!("disk usage scan task failed: {err}")))??;
    cache.set_if_generation(used, generation);
    Ok(used)
}

/// 在文件删除后立即失效本地缓存。
pub fn invalidate_disk_usage_cache() {
    DISK_USAGE_CACHE.invalidate();
}

async fn check_writable_at(
    root: PathBuf,
    cache: &UsageCache,
    limit: Option<u64>,
) -> Result<(), DiskQuotaExceeded> {
    let Some(limit) = limit else {
        return Ok(());
    };
    match measure_cached_usage(root, cache, Some(limit), false).await {
        Ok(used) if used >= limit => Err(DiskQuotaExceeded { used, limit }),
        Ok(_) => Ok(()),
        Err(err) => {
            warn!("Failed to inspect volume disk usage, failing open: {err}");
            Ok(())
        }
    }
}

/// 检查当前持久卷是否允许写入；未配置 `FASTGPT_DISK_SOFT_LIMIT_BYTES`（如 K8s）时直接放行。
pub async fn check_workspace_writable() -> Result<(), DiskQuotaExceeded> {
    check_workspace_writable_with_limit(disk_soft_limit_bytes()).await
}

/// 按显式配额上限检查当前持久卷是否允许写入（便于单测在不修改全局环境变量的情况下并发验证配额行为）。
pub async fn check_workspace_writable_with_limit(
    limit: Option<u64>,
) -> Result<(), DiskQuotaExceeded> {
    check_writable_at(get_home_root().to_path_buf(), &DISK_USAGE_CACHE, limit).await
}

fn json_no_store_response<T: Serialize>(
    result: io::Result<T>,
    error_prefix: &str,
) -> Response<Body> {
    match result.and_then(|value| serde_json::to_string(&value).map_err(io::Error::other)) {
        Ok(payload) => (
            StatusCode::OK,
            [
                (
                    CONTENT_TYPE,
                    HeaderValue::from_static("application/json; charset=utf-8"),
                ),
                (CACHE_CONTROL, HeaderValue::from_static("no-store")),
            ],
            payload,
        )
            .into_response(),
        Err(err) if err.kind() == io::ErrorKind::Unsupported => (
            StatusCode::NOT_IMPLEMENTED,
            format!("{error_prefix}: {err}"),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("{error_prefix}: {err}"),
        )
            .into_response(),
    }
}

/// `GET /disk-usage`（1319 HTTP，受 `x-fastgpt-agent-token` 保护），支持 `?refresh=1`，返回 Docker 卷目录扫描用量快照。
pub async fn disk_usage_handler(Query(query): Query<DiskUsageQuery>) -> Response<Body> {
    let limit = disk_soft_limit_bytes();
    let home_root = get_home_root().to_path_buf();
    let refresh = matches!(query.refresh.as_deref(), Some("1" | "true"));
    let snapshot_result = measure_cached_usage(home_root, &DISK_USAGE_CACHE, limit, refresh)
        .await
        .map(|used_bytes| DiskUsageSnapshot {
            used_bytes,
            limit_bytes: limit,
        });

    json_no_store_response(snapshot_result, "Failed to measure disk usage")
}

/// `GET /filesystem-usage`（1319 HTTP，受 `x-fastgpt-agent-token` 保护），通过 O(1) `statvfs` 返回 `$HOME` 挂载点文件系统容量。
pub async fn filesystem_usage_handler() -> Response<Body> {
    let home_root = get_home_root().to_path_buf();
    // `statvfs` 在慢 CSI/NFS 挂载点下可能阻塞，放入 blocking 线程池避免拖住 async worker。
    let usage_result =
        match tokio::task::spawn_blocking(move || measure_filesystem_usage(&home_root)).await {
            Ok(res) => res,
            Err(err) => Err(io::Error::other(format!(
                "filesystem usage task failed: {err}"
            ))),
        };

    json_no_store_response(usage_result, "Failed to measure filesystem usage")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;

    fn write_sized_file(path: &Path, len: usize) {
        let mut file = File::create(path).unwrap();
        file.write_all(&vec![b'a'; len]).unwrap();
        file.sync_all().unwrap();
    }

    #[test]
    fn measures_nested_files_without_following_symlinks_and_dedups_hardlinks() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write_sized_file(&outside.path().join("huge.bin"), 256 * 1024);

        let nested = dir.path().join("workspace/sub");
        fs::create_dir_all(&nested).unwrap();
        let target = nested.join("data.bin");
        write_sized_file(&target, 64 * 1024);
        fs::hard_link(&target, nested.join("data-hardlink.bin")).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(outside.path(), dir.path().join("outside-link")).unwrap();
            symlink(dir.path(), nested.join("loop-link")).unwrap();
        }

        let measured = measure_directory_bytes(dir.path()).unwrap();
        assert!((64 * 1024..160 * 1024).contains(&measured));
    }

    #[tokio::test]
    async fn check_writable_allows_when_disabled_and_refreshes_on_exceeded() {
        let cache = UsageCache::new();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("big.bin");
        write_sized_file(&file, 64 * 1024);

        assert!(
            check_writable_at(dir.path().to_path_buf(), &cache, None)
                .await
                .is_ok()
        );

        let exceeded = check_writable_at(dir.path().to_path_buf(), &cache, Some(16 * 1024))
            .await
            .unwrap_err();
        assert!(exceeded.used >= 64 * 1024);
        assert_eq!(exceeded.limit, 16 * 1024);

        // 超限后 1s 内连续探测走防抖缓存，避免扫描风暴。
        fs::remove_file(&file).unwrap();
        assert!(
            check_writable_at(dir.path().to_path_buf(), &cache, Some(16 * 1024))
                .await
                .is_err()
        );

        // `?refresh=1` 绕过防抖并回填最新用量，使后续写入立即恢复放行。
        let refreshed =
            measure_cached_usage(dir.path().to_path_buf(), &cache, Some(16 * 1024), true)
                .await
                .unwrap();
        assert!(refreshed < 16 * 1024);
        assert!(
            check_writable_at(dir.path().to_path_buf(), &cache, Some(16 * 1024))
                .await
                .is_ok()
        );

        // 模拟并发扫描进行中触发 invalidate：generation 不匹配时不得写入过期结果。
        write_sized_file(&file, 64 * 1024);
        let stale_gen = cache.generation();
        cache.invalidate();
        cache.set_if_generation(64 * 1024, stale_gen);
        assert!(cache.get_usable(Some(16 * 1024)).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn measures_filesystem_statvfs_capacity_and_availability() {
        let dir = tempfile::tempdir().unwrap();
        let fs_usage = measure_filesystem_usage(dir.path()).unwrap();
        assert!(fs_usage.total_bytes > 0);
        assert!(fs_usage.available_bytes <= fs_usage.total_bytes);
        assert!(fs_usage.used_bytes <= fs_usage.total_bytes);
    }
}

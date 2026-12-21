import React, { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { createContext } from 'use-context-selector';
import { useRouter } from 'next/router';
import { getDatasetById, getDatasetPaths, putDatasetById } from '../api';
import { getAllTags, getDatasetCollectionPathById } from '../api/collection';
import { getDatasetTrainingQueue } from '../api/training';
import { defaultDatasetDetail } from '../constants';
import { type UpdateDatasetBody } from '@fastgpt/global/openapi/core/dataset/api';
import { type DatasetItemType, type DatasetTagType } from '@fastgpt/global/core/dataset/type';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  type FolderAccessMode,
  type ParentTreePathItemType
} from '@fastgpt/global/common/parentFolder/type';
import { ToastHandledError } from '@fastgpt/global/common/error/utils';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import {
  DATASET_STATUS_POLLING_INTERVAL,
  useDatasetStatusPolling
} from '../hooks/useDatasetStatusPolling';
import { filterApiDatasetServerPublicData } from '@fastgpt/global/core/dataset/apiDataset/utils';

type DatasetPageContextType = {
  datasetId: string;
  datasetDetail: DatasetItemType;
  permissionSwitch?: DatasetItemType['collectionPermissionTask'] & {
    phase: 'submitting' | 'background' | 'checking';
  };
  runPermissionSwitch: (
    operation: 'enable' | 'disable' | 'sync',
    action: () => Promise<unknown>
  ) => Promise<void>;
  loadDatasetDetail: (id: string) => Promise<DatasetItemType>;
  patchDatasetDetail: (patch: Partial<DatasetItemType>) => void;
  updateDataset: (data: UpdateDatasetBody) => Promise<void>;
  refreshCollectionList: () => void;
  registerCollectionListRefresh: (refresh: () => void) => () => void;

  allDatasetTags: DatasetTagType[];
  isLoadingAllDatasetTags: boolean;
  loadAllDatasetTags: () => Promise<DatasetTagType[]>;
  paths: ParentTreePathItemType[];
  refetchPaths: () => void;
  /** 当前所在子目录（URL parentId）的面包屑路径；根目录为空数组。 */
  collectionPaths: ParentTreePathItemType[];
  /**
   * 当前子目录的访问方式。根目录恒为 read；navigate 表示仅能浏览可读后代；
   * undefined 表示路径尚未加载完成，调用方不应在此时请求目录详情。
   */
  collectionFolderAccessMode?: FolderAccessMode;

  hasTrainingTask: boolean;
  rebuild?: Awaited<ReturnType<typeof getDatasetTrainingQueue>>['rebuild'];
  isRefreshingStatus: boolean;
  refetchDatasetTraining: () => void;
};

export const DatasetPageContext = createContext<DatasetPageContextType>({
  hasTrainingTask: false,
  isRefreshingStatus: false,
  refetchDatasetTraining: function (): void {
    throw new Error('Function not implemented.');
  },
  datasetId: '',
  datasetDetail: defaultDatasetDetail,
  runPermissionSwitch: async () => {},
  loadDatasetDetail: function (_id: string): Promise<DatasetItemType> {
    throw new Error('Function not implemented.');
  },
  patchDatasetDetail: () => {},
  updateDataset: function (_data: UpdateDatasetBody): Promise<void> {
    throw new Error('Function not implemented.');
  },
  refreshCollectionList: () => {},
  registerCollectionListRefresh: () => () => {},
  allDatasetTags: [],
  isLoadingAllDatasetTags: false,
  loadAllDatasetTags: function (): Promise<DatasetTagType[]> {
    throw new Error('Function not implemented.');
  },
  paths: [],
  refetchPaths: () => {},
  collectionPaths: [],
  collectionFolderAccessMode: 'read'
});

export const DatasetPageContextProvider = ({
  children,
  datasetId
}: {
  children: ReactNode;
  datasetId: string;
}) => {
  const { feConfigs } = useSystemStore();
  const router = useRouter();
  const { toast } = useToast();
  const { t } = useSafeTranslation();
  const queryParentId = router.query.parentId;
  const collectionParentId = typeof queryParentId === 'string' ? queryParentId : '';

  const collectionListRefreshRef = useRef<() => void>();
  // 侧栏与集合列表属于不同子树，通过注册回调仅刷新当前挂载列表，不触发初始化请求。
  const registerCollectionListRefresh = useCallback((refresh: () => void) => {
    collectionListRefreshRef.current = refresh;
    return () => {
      if (collectionListRefreshRef.current === refresh) {
        collectionListRefreshRef.current = undefined;
      }
    };
  }, []);
  const refreshCollectionList = useCallback(() => collectionListRefreshRef.current?.(), []);

  // dataset detail
  const [datasetDetail, setDatasetDetail] = useState(defaultDatasetDetail);
  const requestVersion = useRef(0);
  const preparingDataset = useRef<string | undefined>(undefined);
  const [pendingSwitch, setPendingSwitch] = useState<DatasetPageContextType['permissionSwitch']>();
  const loadDatasetDetail = async (id: string) => {
    const version = ++requestVersion.current;
    const data = await getDatasetById(id);
    if (version === requestVersion.current) setDatasetDetail(data);
    return data;
  };
  // 开关变化已由 useCollectionList 的查询条件触发列表刷新，不再额外请求一次。
  const notifyPermissionResult = (enabled: boolean) =>
    toast({
      status: 'success',
      title: enabled
        ? t('common:permission.collection_enabled')
        : t('common:permission.collection_disabled')
    });

  // 正常请求在最后一批提交后才返回，直接刷新，不等定时轮询。断线只重查，不重发写操作。
  const runPermissionSwitch: DatasetPageContextType['runPermissionSwitch'] = async (
    operation,
    action
  ) => {
    const enable = operation !== 'disable';
    requestVersion.current++;
    setPendingSwitch({ enable, phase: 'submitting' });
    const result = await Promise.resolve()
      .then(action)
      .then(
        () => ({ ok: true }) as const,
        (error: unknown) => ({ ok: false, error }) as const
      );
    const detail = await loadDatasetDetail(datasetId).catch(() => undefined);
    if (!detail) {
      setPendingSwitch({ enable, phase: 'checking' });
      throw new ToastHandledError('Permission switch status pending');
    }
    setPendingSwitch(undefined);
    if (detail.collectionPermissionTask) {
      // 已登记时显示后台进度，避免通用错误提示、弹出权限配置窗或误报同步成功。
      throw new ToastHandledError('Permission switch in progress');
    }
    // 托管还有外部同步操作，不能仅凭文档权限开关判断同步成功。
    if (
      !result.ok &&
      (operation === 'sync' || Boolean(detail.collectionPermissionEnabled) !== enable)
    )
      throw result.error;
    if (Boolean(detail.collectionPermissionEnabled) !== enable)
      throw new Error(t('common:permission.collection_unchanged'));
    if (!enable) notifyPermissionResult(false);
  };
  const patchDatasetDetail = useCallback((patch: Partial<DatasetItemType>) => {
    setDatasetDetail((prev) => ({ ...prev, ...patch }));
  }, []);
  const updateDataset = async (data: UpdateDatasetBody) => {
    await putDatasetById(data);

    if (datasetId === data.id) {
      const detail = await getDatasetById(datasetId);
      setDatasetDetail({
        ...detail,
        apiDatasetServer: filterApiDatasetServerPublicData(detail.apiDatasetServer)
      });
    }
  };

  // dataset tags
  const {
    runAsync: loadAllDatasetTags,
    data: allDatasetTags = [],
    loading: isLoadingAllDatasetTags
  } = useRequest(
    async () => {
      if (!feConfigs?.isPlus || !datasetDetail._id) return [];

      const { list } = await getAllTags(datasetDetail._id);
      return list;
    },
    {
      manual: false,
      refreshDeps: [datasetDetail._id]
    }
  );

  // 页面重载或请求中断后，前 10 秒每秒查一次。长任务退回常规频率，文件列表不加速。
  const checking = pendingSwitch?.phase === 'checking';
  const watchedSwitch =
    pendingSwitch?.phase === 'submitting'
      ? undefined
      : (pendingSwitch ?? datasetDetail.collectionPermissionTask);
  const [slowSwitch, setSlowSwitch] = useState<typeof watchedSwitch>();
  const fastPolling = !!watchedSwitch && watchedSwitch !== slowSwitch;
  useEffect(() => {
    if (!watchedSwitch) return;
    const timer = setTimeout(() => setSlowSwitch(watchedSwitch), DATASET_STATUS_POLLING_INTERVAL);
    return () => clearTimeout(timer);
  }, [watchedSwitch]);

  // 复用训练状态轮询，其他页面触发的权限切换也能被发现。仅在切换状态变化时刷新详情。
  const {
    data: { hasTrainingTask = datasetDetail.hasTrainingTask, rebuild } = {},
    error: statusError,
    loading: isRefreshingStatus,
    run: refetchDatasetTraining
  } = useDatasetStatusPolling(
    async () => {
      const version = requestVersion.current;
      const status = await getDatasetTrainingQueue(datasetId);
      if (
        version === requestVersion.current &&
        pendingSwitch?.phase !== 'submitting' &&
        datasetDetail._id === datasetId &&
        (checking ||
          (preparingDataset.current === datasetId) !== Boolean(status.rebuild) ||
          status.collectionPermissionTask?.enable !==
            datasetDetail.collectionPermissionTask?.enable ||
          Boolean(status.collectionPermissionEnabled) !==
            Boolean(datasetDetail.collectionPermissionEnabled))
      ) {
        const detail = await loadDatasetDetail(datasetId);
        if (checking) setPendingSwitch(undefined);
        if (watchedSwitch && !detail.collectionPermissionTask) {
          if (watchedSwitch.enable === Boolean(detail.collectionPermissionEnabled)) {
            notifyPermissionResult(watchedSwitch.enable);
          } else {
            toast({ status: 'error', title: t('common:permission.collection_unchanged') });
          }
        }
      }
      // 首次轮询可能先于详情返回。即使此时跳过详情刷新，也必须记住已看到的准备态。
      preparingDataset.current = status.rebuild ? datasetId : undefined;
      return status;
    },
    {
      ready: !!datasetId,
      // 间隔缩短时立即替换上轮已排好的 10 秒定时器。
      refreshDeps: [datasetId, fastPolling],
      pollingInterval: fastPolling ? 1000 : undefined,
      errorToast: ''
    }
  );

  const isDetailLoaded = !!datasetId && datasetDetail._id === datasetId;
  const { data: paths = [], runAsync: refetchPaths } = useRequest(
    () =>
      getDatasetPaths({
        sourceId: datasetDetail._id,
        type: 'parent'
      }),
    {
      manual: false,
      ready: isDetailLoaded,
      refreshDeps: [datasetDetail._id, datasetDetail.parentId]
    }
  );

  // 子目录路径与访问方式由同一次请求提供，供面包屑和右侧栏共用。
  const { data: collectionPaths = [] } = useRequest(
    () =>
      collectionParentId
        ? getDatasetCollectionPathById(collectionParentId)
        : Promise.resolve([] as ParentTreePathItemType[]),
    {
      manual: false,
      refreshDeps: [collectionParentId]
    }
  );
  const collectionFolderAccessMode: FolderAccessMode | undefined = (() => {
    if (!collectionParentId) return 'read';
    // 切换目录时 data 会保留上一次结果，只采用末级为当前 parentId 的路径。
    const current = collectionPaths.find((path) => path.parentId === collectionParentId);
    return current ? (current.folderAccessMode ?? 'read') : undefined;
  })();

  const contextValue: DatasetPageContextType = {
    datasetId,
    datasetDetail,
    permissionSwitch:
      pendingSwitch ??
      (datasetDetail.collectionPermissionTask && {
        ...datasetDetail.collectionPermissionTask,
        phase: statusError ? 'checking' : 'background'
      }),
    runPermissionSwitch,
    loadDatasetDetail,
    patchDatasetDetail,
    updateDataset,
    refreshCollectionList,
    registerCollectionListRefresh,
    paths,
    refetchPaths,
    collectionPaths,
    collectionFolderAccessMode,

    hasTrainingTask,
    rebuild,
    isRefreshingStatus,
    refetchDatasetTraining,

    allDatasetTags,
    isLoadingAllDatasetTags,
    loadAllDatasetTags
  };

  return <DatasetPageContext.Provider value={contextValue}>{children}</DatasetPageContext.Provider>;
};

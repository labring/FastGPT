import { createElement, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { useSelectFile } from '@/web/common/file/hooks/useSelectFile';
import { readCsvRawText } from '@fastgpt/web/common/file/utils';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import {
  delAllChatInputGuide,
  delChatInputGuide,
  getChatInputGuideList,
  postChatInputGuides,
  putChatInputGuide
} from '@/web/core/chat/inputGuide/api';

const normalizeGuideTextList = (textList: string[]) =>
  textList.map((text) => text.trim()).filter(Boolean);

/**
 * 封装输入引导词库弹窗的数据加载和写操作。
 * 增删成功后重读首屏，编辑采用本地乐观更新，批量导入读取 CSV 第一列并去空白。
 */
export const useInputGuideLexicon = ({ appId }: { appId: string }) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { File: SelectFile, onOpen: onOpenSelectFile } = useSelectFile({
    fileType: '.csv'
  });
  const [newData, setNewData] = useState<string>();
  const [selectedRows, setSelectedRows] = useState<string[]>([]);
  const [editDataId, setEditDataId] = useState<string>();
  const [searchKey, setSearchKey] = useState('');

  const {
    data: dataList,
    scrollProps,
    setData,
    refreshList
  } = useScrollPagination(getChatInputGuideList, {
    params: {
      appId,
      searchKey
    },
    EmptyTip: createElement(EmptyTip, { text: t('app:chat_input_guide_lexicon_is_empty') })
  });
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scroll2Top = useCallback(() => {
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
  }, []);

  const { run: createNewData, loading: isCreating } = useRequest(
    async (textList: string[]) => {
      const normalizedTextList = normalizeGuideTextList(textList);

      if (normalizedTextList.length === 0) {
        return Promise.resolve();
      }

      scroll2Top();
      return postChatInputGuides({
        appId,
        textList: normalizedTextList
      }).then((res) => {
        if (res.insertLength < normalizedTextList.length) {
          toast({
            status: 'warning',
            title: t('app:insert_input_guide,_some_data_already_exists', { len: res.insertLength })
          });
        } else {
          toast({
            status: 'success',
            title: t('common:add_success')
          });
        }
        void refreshList();
      });
    },
    {
      onSuccess() {
        setNewData(undefined);
      },
      errorToast: t('common:create_failed')
    }
  );

  const onUpdateData = useCallback(
    ({ text, dataId }: { text: string; dataId: string }) => {
      const trimmedText = text.trim();

      // 空文本不落库，也不把本地列表乐观更新成空值。
      if (!trimmedText) {
        setEditDataId(undefined);
        return;
      }

      setData((state) =>
        state.map((item) => {
          if (item._id === dataId) {
            return {
              ...item,
              text: trimmedText
            };
          }
          return item;
        })
      );

      void putChatInputGuide({
        appId,
        text: trimmedText,
        dataId
      });

      setEditDataId(undefined);
    },
    [appId, setData]
  );

  const { run: remove } = useRequest(
    async (dataIdList?: string[]) => {
      if (dataIdList) await delChatInputGuide({ appId, dataIdList });
      else await delAllChatInputGuide({ appId });
      setSelectedRows([]);
      await refreshList();
    },
    { errorToast: t('common:delete_failed') }
  );
  const onDeleteData = (ids: string[]) => {
    if (ids.length) remove(ids);
  };
  const onDeleteAllData = () => remove();

  const onStartCreateData = useCallback(() => {
    setNewData('');
  }, []);

  const onStartEditData = useCallback((dataId: string) => {
    setEditDataId(dataId);
  }, []);

  const clearSelectedRows = useCallback(() => {
    setSelectedRows([]);
  }, []);

  const onSelectRow = useCallback((dataId: string, checked: boolean) => {
    setSelectedRows((state) => {
      if (checked) {
        return state.includes(dataId) ? state : [...state, dataId];
      }

      return state.filter((id) => id !== dataId);
    });
  }, []);

  const { run: onSelectFile } = useRequest(
    async (files: File[]) => {
      const [file] = files;
      if (!file) return;
      if (!/\.csv$/i.test(file.name)) {
        throw new Error(t('app:csv_input_lexicon_tip'));
      }
      const rows = await readCsvRawText({ file });
      createNewData(rows.map(([value]) => value ?? ''));
    },
    { errorToast: t('common:import_failed') }
  );

  return {
    SelectFile,
    scrollProps,
    scrollContainerRef,
    clearSelectedRows,
    createNewData,
    editDataId,
    isCreatingNewData: newData !== undefined,
    // 分页请求由虚拟列表静默处理，弹窗 loading 只反馈新增或导入操作。
    isLoading: isCreating,
    onDeleteAllData,
    onDeleteData,
    onOpenSelectFile,
    onSelectRow,
    onSelectFile,
    onStartCreateData,
    onStartEditData,
    onUpdateData,
    dataList,
    searchKey,
    selectedRows,
    setSearchKey
  };
};

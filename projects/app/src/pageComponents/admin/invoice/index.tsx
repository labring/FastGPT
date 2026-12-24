'use client';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import BoxPageRoot from '@/components/admin/BoxContainer/PageRoot';
import {
  finishInvoice,
  getInvoiceDownloadUrl,
  getInvoiceList
} from '@/web/admin/wallet/bill/invoice/api';
import {
  Table,
  Thead,
  Tbody,
  Tr,
  Th,
  Td,
  Flex,
  Box,
  HStack,
  Button,
  FormLabel
} from '@chakra-ui/react';
import AdminCompositeSearch, {
  useAdminCompositeSearch,
  useAdminTeamSearchOptions
} from '@/components/admin/CompositeSearch';
import type { InvoiceItemType } from '@fastgpt/global/openapi/admin/wallet/bill/invoice/api';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { formatStorePrice2Read } from '@fastgpt/global/support/wallet/usage/tools';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { toOffsetParams } from '@/web/common/api/pagination';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import dayjs from 'dayjs';
import { useCallback, useRef, useState } from 'react';
import { useSelectFile } from '@fastgpt/web/common/file/hooks/useSelectFile';
import { InvoiceStatusEnum } from '@fastgpt/global/support/wallet/bill/invoice/constants';
import { accountTitleTextStyles } from '@/pageComponents/account/styles';
import { downloadFetch } from '@/web/common/system/utils';

const getAdminInvoiceStatusMeta = (
  status: InvoiceStatusEnum | undefined,
  t: ReturnType<typeof useSafeTranslation>['t']
) => {
  if (status === InvoiceStatusEnum.submitted) {
    return { color: 'red.600', label: t('admin:invoice_status_submitted') };
  }
  if (status === InvoiceStatusEnum.completed) {
    return { color: 'primary.600', label: t('admin:invoice_status_completed') };
  }
  return { color: 'myGray.500', label: t('common:UnKnow') };
};

const InvoiceManageTable = () => {
  const { t } = useSafeTranslation();
  const invoiceSearchOptions = useAdminTeamSearchOptions();
  // 保存选中记录的快照，避免列表刷新、排序或翻页后查找不到弹窗数据。
  const [uploadInvoiceData, setUploadInvoiceData] = useState<InvoiceItemType>();
  const [invoiceDetailData, setInvoiceDetailData] = useState<InvoiceItemType>();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const { searchField, inputValue, isInvalid, searchParams, onFieldChange, onInputChange } =
    useAdminCompositeSearch({ options: invoiceSearchOptions });

  const {
    data: invoices,
    isLoading,
    Pagination,
    total,
    pageSize,
    getData
  } = usePagination((params) => getInvoiceList(toOffsetParams(params)), {
    defaultPageSize: 20,
    pageSizeCacheKey: 'users-invoice-list',
    params: searchParams,
    refreshDeps: [searchParams],
    scrollContainerRef
  });

  return (
    <BoxPageRoot display={'flex'} flexDirection={'column'} h={'100%'} p={0}>
      <Flex
        h={'64px'}
        flexShrink={0}
        px={6}
        alignItems={'center'}
        gap={2}
        borderBottom={'1px solid'}
        borderColor={'myGray.200'}
      >
        <Box as={'h1'} {...accountTitleTextStyles}>
          {t('admin:invoice_management')}
        </Box>
        <Box flexGrow={1}></Box>
        <AdminCompositeSearch
          options={invoiceSearchOptions}
          field={searchField}
          value={inputValue}
          isInvalid={isInvalid}
          onFieldChange={onFieldChange}
          onValueChange={onInputChange}
        />
      </Flex>

      <FixedTableContainer
        ref={scrollContainerRef}
        position={'relative'}
        h={'100%'}
        maxH={'none'}
        px={[4, 6]}
        py={6}
        footer={
          total > pageSize ? (
            <Flex mt={3} justifyContent={'center'}>
              <Pagination />
            </Flex>
          ) : undefined
        }
      >
        <Table>
          <Thead>
            <Tr>
              <Th>{t('admin:submission_status')}</Th>
              <Th>{t('admin:submitted_completed')}</Th>
              <Th>{t('admin:amount')}</Th>
              <Th>{t('admin:invoice_title_2')}</Th>
              <Th>{t('admin:contact_info')}</Th>
              <Th>{t('admin:actions')}</Th>
              <Th>Team Id</Th>
            </Tr>
          </Thead>
          <Tbody fontSize={'sm'}>
            {invoices.map((item) => {
              const statusMeta = getAdminInvoiceStatusMeta(item.status, t);
              return (
                <Tr key={item._id}>
                  <Td color={statusMeta.color}>{statusMeta.label}</Td>
                  <Td>
                    {item.createTime ? dayjs(item.createTime).format('YYYY/MM/DD HH:mm:ss') : '-'}
                    <br />
                    {item.finishTime ? dayjs(item.finishTime).format('YYYY/MM/DD HH:mm:ss') : '-'}
                  </Td>
                  <Td>{formatStorePrice2Read(item.amount)}元</Td>
                  <Td>{item.teamName}</Td>
                  <Td>{item.contactPhone || '-'}</Td>
                  <Td>
                    {item.status === InvoiceStatusEnum.submitted ? (
                      <Button
                        variant={'whiteBase'}
                        onClick={() => setUploadInvoiceData(item)}
                        size={'sm'}
                      >
                        {'确认开票'}
                      </Button>
                    ) : item.status === InvoiceStatusEnum.completed ? (
                      <Button
                        variant={'whiteBase'}
                        size={'sm'}
                        onClick={() => setInvoiceDetailData(item)}
                      >
                        {t('admin:details')}
                      </Button>
                    ) : (
                      '-'
                    )}
                  </Td>
                  <Td>{item.teamId}</Td>
                </Tr>
              );
            })}
          </Tbody>
        </Table>
        {!isLoading && invoices.length === 0 && (
          <Flex
            mt={'20vh'}
            flexDirection={'column'}
            alignItems={'center'}
            justifyContent={'center'}
          >
            <MyIcon name="empty" w={'48px'} h={'48px'} color={'transparent'} />
            <Box mt={2} color={'myGray.500'}>
              {t('admin:no_invoices')}
            </Box>
          </Flex>
        )}
        {!!invoiceDetailData && (
          <InvoiceDetailModal
            invoice={invoiceDetailData}
            onClose={() => setInvoiceDetailData(undefined)}
            flashData={() => getData(1)}
          />
        )}
        {uploadInvoiceData && (
          <InvoiceFinishModal
            invoice={uploadInvoiceData}
            onClose={() => setUploadInvoiceData(undefined)}
            flashData={() => getData(1)}
          />
        )}
      </FixedTableContainer>
    </BoxPageRoot>
  );
};
export default InvoiceManageTable;

function InvoiceDetailModal({
  invoice,
  onClose,
  flashData
}: {
  invoice: InvoiceItemType;
  onClose: () => void;
  flashData: () => void;
}) {
  const { t } = useSafeTranslation();
  const { File, onOpen: onOpenSelectFile } = useSelectFile({});

  const { loading, run: uploadInvoice } = useRequest(
    (metadata: Record<string, any>, file: File) => {
      const formData = new FormData();
      formData.append('file', file, encodeURIComponent(file.name));
      formData.append('data', JSON.stringify(metadata));
      return finishInvoice(formData);
    },
    {
      manual: true,
      successToast: '修改成功',
      errorToast: '修改失败',
      onSuccess: () => {
        flashData();
      }
    }
  );

  const { loading: isDownloading, run: downloadInvoice } = useRequest(
    async () => {
      await downloadFetch({
        url: getInvoiceDownloadUrl(invoice._id),
        filename: `${invoice.teamName}.pdf`
      });
    },
    { manual: true, errorToast: '发票下载失败' }
  );

  const onSelectFile = useCallback(
    (e: File[]) => {
      const file = e[0];
      if (!file) return;
      uploadInvoice({ invoiceId: invoice._id }, file);
    },
    [invoice._id, uploadInvoice]
  );

  return (
    <MyModal
      maxW={['90vw', '700px']}
      isOpen={true}
      onClose={onClose}
      isLoading={loading}
      title={
        <Flex align={'center'}>
          <MyIcon name="paragraph" w={'20px'} h={'20px'} color={'blue.600'} />
          <Box ml={'0.62rem'}>{'发票详情'}</Box>
        </Flex>
      }
    >
      <Flex w={'100%'} h={'100%'} flexDir={'column'} gap={'1rem'}>
        <LabelItem label={'开票金额'} value={formatStorePrice2Read(invoice?.amount) + '元'} />
        <LabelItem label={'组织名称'} value={invoice?.teamName} />
        <LabelItem label={'统一信用代码'} value={invoice?.unifiedCreditCode} />
        <LabelItem label={'公司地址'} value={invoice?.companyAddress} />
        <LabelItem label={'公司电话'} value={invoice?.companyPhone} />
        <LabelItem label={'开户银行'} value={invoice?.bankName} />
        <LabelItem label={'开户账号'} value={invoice?.bankAccount} />
        <LabelItem label={'是否需要专票'} value={invoice?.needSpecialInvoice ? '是' : '否'} />
        <LabelItem label={'邮箱地址'} value={invoice?.emailAddress} />
        <Flex alignItems={'center'} justify={'space-between'}>
          <FormLabel flex={'0 0 120px'}>{t('admin:invoice_file')}</FormLabel>
          <HStack spacing={4}>
            <Button variant={'whiteBase'} size={'sm'} onClick={onOpenSelectFile}>
              {t('admin:edit_invoice')}
            </Button>
            <Button
              variant={'primary'}
              size={'sm'}
              isLoading={isDownloading}
              onClick={() => downloadInvoice()}
            >
              {t('admin:click_to_download')}
            </Button>
          </HStack>
        </Flex>
      </Flex>

      <File onSelect={onSelectFile} />
    </MyModal>
  );
}

function LabelItem({ label, value }: { label: string; value?: string }) {
  return (
    <Flex alignItems={'center'} justify={'space-between'}>
      <FormLabel flex={'0 0 120px'}>{label}</FormLabel>
      <Box>{value}</Box>
    </Flex>
  );
}

/** 使用选中发票的快照提交文件，成功后先关闭弹窗，再刷新列表。 */
function InvoiceFinishModal({
  onClose,
  flashData,
  invoice
}: {
  onClose: () => void;
  flashData: () => void;
  invoice: InvoiceItemType;
}) {
  const { t } = useSafeTranslation();
  const [selectedFile, setSelectedFile] = useState<File>();
  const { File, onOpen: onOpenSelectFile } = useSelectFile({});
  const { loading, run: uploadInvoice } = useRequest(
    (file: File) => {
      const formData = new FormData();
      formData.append('file', file, encodeURIComponent(file.name));
      formData.append('data', JSON.stringify({ invoiceId: invoice._id }));
      return finishInvoice(formData);
    },
    {
      manual: true,
      successToast: '操作成功',
      errorToast: '操作失败',
      onSuccess: () => {
        onClose();
        flashData();
      }
    }
  );
  const onSelectFile = useCallback((e: File[]) => {
    const file = e[0];
    if (!file) return;
    setSelectedFile(file);
  }, []);

  return (
    <MyModal
      isCentered
      title={'确认开票'}
      isOpen
      footer={
        <Flex justify={'space-between'} gap={'1rem'} w={'100%'}>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('admin:close')}
          </Button>
          <Button
            isDisabled={!selectedFile}
            isLoading={loading}
            onClick={() => {
              if (!selectedFile) return;
              uploadInvoice(selectedFile);
            }}
          >
            {t('admin:confirm_submit')}
          </Button>
        </Flex>
      }
    >
      <Box fontWeight={'600'} fontSize={'1rem'}>
        {t('admin:please_upload_the_invoice_pdf_file')}
      </Box>
      <Flex flexDir={'column'} gap={'4'} w={'100%'}>
        <LabelItem label={'开票金额'} value={formatStorePrice2Read(invoice?.amount) + '元'} />
        <LabelItem label={'组织名称'} value={invoice?.teamName} />
        <LabelItem label={'统一信用代码'} value={invoice?.unifiedCreditCode} />
        <LabelItem label={'公司地址'} value={invoice?.companyAddress} />
        <LabelItem label={'公司电话'} value={invoice?.companyPhone} />
        <LabelItem label={'开户银行'} value={invoice?.bankName} />
        <LabelItem label={'开户账号'} value={invoice?.bankAccount} />
        <LabelItem label={'是否需要专票'} value={invoice?.needSpecialInvoice ? '是' : '否'} />
        <LabelItem label={'邮箱地址'} value={invoice?.emailAddress} />
      </Flex>

      <Flex w={'100%'} mt={4}>
        <FormLabel flex={'0 0 120px'}>{t('admin:invoice_file')}</FormLabel>
        <Box
          textAlign={'end'}
          flex={'1 0 0'}
          onClick={onOpenSelectFile}
          fontWeight={'bold'}
          cursor={'pointer'}
          {...(selectedFile
            ? {}
            : {
                color: 'red.600'
              })}
        >
          {selectedFile ? selectedFile.name : '选择发票文件'}
        </Box>
      </Flex>

      <File onSelect={onSelectFile} />
    </MyModal>
  );
}

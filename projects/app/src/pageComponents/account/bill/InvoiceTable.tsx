import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { getInvoiceRecords } from '@/web/support/wallet/bill/invoice/api';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRef, useState } from 'react';
import { Box, Button, Flex, FormLabel, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { type InvoiceRecordType } from '@fastgpt/global/openapi/support/wallet/bill/invoice/api';
import { InvoiceStatusEnum } from '@fastgpt/global/support/wallet/bill/invoice/constants';
import MyIcon from '@fastgpt/web/components/common/Icon';
import dayjs from 'dayjs';
import { formatStorePrice2Read } from '@fastgpt/global/support/wallet/usage/tools';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { downloadFetch } from '@/web/common/system/utils';
import { accountContentScrollStyles, accountPageRootStyles } from '@/pageComponents/account/styles';

const InvoiceTable = () => {
  const { t } = useSafeTranslation();
  const [invoiceDetailData, setInvoiceDetailData] = useState<InvoiceRecordType | ''>('');
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const {
    data: invoices,
    isLoading,
    Pagination,
    total,
    pageSize
  } = usePagination(getInvoiceRecords, {
    defaultPageSize: 20,
    pageSizeCacheKey: 'account-bill-invoices',
    scrollContainerRef
  });

  return (
    <MyBox
      {...accountPageRootStyles}
      isLoading={isLoading}
      position={'relative'}
      display={'flex'}
      flexDirection={'column'}
    >
      <FixedTableContainer
        maxH="none"
        ref={scrollContainerRef}
        {...accountContentScrollStyles}
        px={[2, 4]}
        footer={
          <>
            {total >= pageSize && (
              <Flex mt={3} justifyContent={'center'}>
                <Pagination />
              </Flex>
            )}
          </>
        }
        h={['60dvh', 0]}
      >
        <Table>
          <Thead h="3rem">
            <Tr>
              <Th w={'20%'}>#</Th>
              <Th w={'20%'}>{t('account_bill:time')}</Th>
              <Th w={'20%'}>{t('account_bill:support_wallet_amount')}</Th>
              <Th w={'20%'} minW={'160px'}>
                {t('account_bill:status')}
              </Th>
              <Th w={'20%'}></Th>
            </Tr>
          </Thead>
          <Tbody fontSize={'sm'}>
            {invoices.map((item, i) => (
              <Tr key={item._id}>
                <Td>{i + 1}</Td>
                <Td>
                  {item.createTime ? dayjs(item.createTime).format('YYYY/MM/DD HH:mm:ss') : '-'}
                </Td>
                <Td>{t('account_bill:yuan', { amount: formatStorePrice2Read(item.amount) })}</Td>
                <Td minW={'160px'}>
                  <Flex
                    px={'0.75rem'}
                    py={'0.38rem'}
                    w={'fit-content'}
                    whiteSpace={'nowrap'}
                    h={'1.75rem'}
                    bg={
                      item.status === InvoiceStatusEnum.submitted
                        ? 'blue.50'
                        : item.status === InvoiceStatusEnum.completed
                          ? 'green.50'
                          : 'myGray.100'
                    }
                    rounded={'md'}
                    justify={'center'}
                    align={'center'}
                    color={
                      item.status === InvoiceStatusEnum.submitted
                        ? 'blue.600'
                        : item.status === InvoiceStatusEnum.completed
                          ? 'green.600'
                          : 'myGray.600'
                    }
                  >
                    <MyIcon name="point" w={'6px'} h={'6px'} flexShrink={0} />
                    <Box ml={'0.25rem'}>
                      {item.status === InvoiceStatusEnum.submitted
                        ? t('account_bill:submitted')
                        : item.status === InvoiceStatusEnum.completed
                          ? t('account_bill:completed')
                          : t('common:UnKnow')}
                    </Box>
                  </Flex>
                </Td>
                <Td>
                  <Button
                    onClick={() => setInvoiceDetailData(item)}
                    h={'2rem'}
                    w={'4.5rem'}
                    variant={'whiteBase'}
                    size={'sm'}
                    py={'0.5rem'}
                    px={'0.75rem'}
                    _hover={{
                      color: 'blue.600'
                    }}
                  >
                    <Flex>
                      <MyIcon name="paragraph" w={'16px'} h={'16px'} />
                      <Box ml={'0.38rem'}>{t('account_bill:detail')}</Box>
                    </Flex>
                  </Button>
                </Td>
              </Tr>
            ))}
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
              {t('account_bill:no_invoice_record_tip')}
            </Box>
          </Flex>
        )}
      </FixedTableContainer>

      {!!invoiceDetailData && (
        <InvoiceDetailModal invoice={invoiceDetailData} onClose={() => setInvoiceDetailData('')} />
      )}
    </MyBox>
  );
};

export default InvoiceTable;

function InvoiceDetailModal({
  invoice,
  onClose
}: {
  invoice: InvoiceRecordType;
  onClose: () => void;
}) {
  const { t } = useSafeTranslation();

  const { runAsync: handleDownloadInvoice } = useRequest(async (id: string) => {
    await downloadFetch({
      url: `/api/proApi/support/wallet/bill/invoice/downloadFile?id=${id}`,
      filename: `${invoice.teamName}.pdf`
    });
  });

  return (
    <MyModal
      w={'700px'}
      isOpen={true}
      onClose={onClose}
      title={t('account_bill:invoice_detail')}
      bodyStyles={{ gap: '1rem' }}
    >
      <LabelItem
        label={t('account_bill:invoice_amount')}
        value={t('account_bill:yuan', { amount: formatStorePrice2Read(invoice.amount) })}
      />
      <LabelItem label={t('account_bill:organization_name')} value={invoice.teamName} />
      <LabelItem label={t('account_bill:unit_code')} value={invoice.unifiedCreditCode} />
      <LabelItem label={t('account_bill:company_address')} value={invoice.companyAddress} />
      <LabelItem label={t('account_bill:company_phone')} value={invoice.companyPhone} />
      <LabelItem label={t('account_bill:bank_name')} value={invoice.bankName} />
      <LabelItem label={t('account_bill:bank_account')} value={invoice.bankAccount} />
      <LabelItem
        label={t('account_bill:need_special_invoice')}
        value={invoice.needSpecialInvoice ? t('account_bill:yes') : t('account_bill:no')}
      />
      <LabelItem label={t('account_bill:contact_phone')} value={invoice.contactPhone} />
      <LabelItem label={t('account_bill:email_address')} value={invoice.emailAddress} />
      {invoice.status === InvoiceStatusEnum.completed && (
        <Flex alignItems={'center'} justify={'space-between'}>
          <FormLabel flex={'0 0 120px'}>{t('account_bill:Invoice_document')}</FormLabel>
          <Box cursor={'pointer'} onClick={() => handleDownloadInvoice(invoice._id)}>
            {t('account_bill:click_to_download')}
          </Box>
        </Flex>
      )}
    </MyModal>
  );
}

function LabelItem({ label, value }: { label: string; value?: string }) {
  return (
    <Flex alignItems={'center'} justify={'space-between'}>
      <FormLabel flex={'0 0 120px'}>{label}</FormLabel>
      <Box>{value || '-'}</Box>
    </Flex>
  );
}

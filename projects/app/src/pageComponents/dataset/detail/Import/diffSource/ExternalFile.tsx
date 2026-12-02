import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import React, { useEffect } from 'react';
import dynamic from 'next/dynamic';
import { useTranslation } from 'next-i18next';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import { Box, Button, Flex, Table, Thead, Tbody, Tr, Th, Td, Input } from '@chakra-ui/react';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import MyIcon from '@fastgpt/web/components/common/Icon';
import Loading from '@fastgpt/web/components/common/MyLoading';
import { useContextSelector } from 'use-context-selector';
import { DatasetImportContext } from '../Context';
import { getFileIcon } from '@fastgpt/global/common/file/icon';
import { SmallAddIcon } from '@chakra-ui/icons';

const DataProcess = dynamic(() => import('../commonProgress/DataProcess'), {
  loading: () => <Loading fixed={false} />
});
const Upload = dynamic(() => import('../commonProgress/Upload'));
const PreviewData = dynamic(() => import('../commonProgress/PreviewData'));

const ExternalFileCollection = () => {
  const activeStep = useContextSelector(DatasetImportContext, (v) => v.activeStep);

  return (
    <>
      {activeStep === 0 && <CustomLinkInput />}
      {activeStep === 1 && <DataProcess />}
      {activeStep === 2 && <PreviewData />}
      {activeStep === 3 && <Upload />}
    </>
  );
};

export default React.memo(ExternalFileCollection);

/**
 * 从外部文件 URL 提取默认文件名（剥离 query/hash，并容错非法百分号编码）。
 * 仅当路径末段包含扩展名分隔符 `.` 时返回提取结果，避免把域名或无扩展名路径段误判为文件名。
 */
export const extractFilenameFromExternalUrl = (rawUrl: string): string => {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  const pathname = (() => {
    try {
      return new URL(trimmed).pathname;
    } catch {
      return trimmed.split(/[?#]/)[0] || '';
    }
  })();

  const lastSegment = pathname.split('/').pop() || '';
  if (!lastSegment || !lastSegment.includes('.')) return '';

  try {
    return decodeURIComponent(lastSegment);
  } catch {
    return lastSegment;
  }
};

const CustomLinkInput = () => {
  const { t } = useTranslation();
  const { goToNext, sources, setSources } = useContextSelector(DatasetImportContext, (v) => v);
  const { register, reset, handleSubmit, control, getValues, setValue } = useForm<{
    list: {
      sourceName: string;
      externalFileUrl: string;
      externalFileId: string;
    }[];
  }>({
    defaultValues: {
      list: [
        {
          sourceName: '',
          externalFileUrl: '',
          externalFileId: ''
        }
      ]
    }
  });

  const {
    fields: list,
    append,
    remove
  } = useFieldArray({
    control,
    name: 'list'
  });
  const watchedList = useWatch({
    control,
    name: 'list'
  });

  useEffect(() => {
    if (sources.length > 0) {
      reset({
        list: sources.map((item) => ({
          sourceName: item.sourceName,
          externalFileUrl: item.externalFileUrl || '',
          externalFileId: item.externalFileId || ''
        }))
      });
    }
  }, []);

  return (
    <Box>
      <FixedTableContainer>
        <Table bg={'white'}>
          <Thead>
            <Tr bg={'myGray.50'}>
              <Th>{t('dataset:external_url')}</Th>
              <Th>{t('dataset:external_id')}</Th>
              <Th>{t('dataset:filename')}</Th>
              <Th></Th>
            </Tr>
          </Thead>
          <Tbody>
            {list.map((item, index) => (
              <Tr key={item.id}>
                <Td>
                  <Input
                    {...register(`list.${index}.externalFileUrl`, {
                      required: index !== list.length - 1,
                      onBlur(e) {
                        const val = ((e.target.value || '') as string).trim();
                        // 读取实时表单值，避免非受控输入未刷新 useFieldArray 快照时覆盖手填文件名，
                        // 并通过 setValue 精准更新单字段，避免整行 update 清空同行的 externalFileId。
                        const currentSourceName = getValues(`list.${index}.sourceName`) || '';
                        if (val && !currentSourceName.trim()) {
                          const extractedName = extractFilenameFromExternalUrl(val);
                          if (extractedName) {
                            setValue(`list.${index}.sourceName`, extractedName, {
                              shouldDirty: true
                            });
                          }
                        }
                        if (val && index === list.length - 1) {
                          append({
                            sourceName: '',
                            externalFileUrl: '',
                            externalFileId: ''
                          });
                        }
                      }
                    })}
                  />
                </Td>
                <Td>
                  <Input {...register(`list.${index}.externalFileId`)} />
                </Td>
                <Td>
                  <Input {...register(`list.${index}.sourceName`)} />
                </Td>
                <Td>
                  <MyIcon
                    name={'delete'}
                    w={'16px'}
                    cursor={'pointer'}
                    _hover={{ color: 'red.600' }}
                    onClick={() => remove(index)}
                  />
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
      </FixedTableContainer>
      <Flex mt={5} justifyContent={'space-between'}>
        <Button
          variant={'whitePrimary'}
          leftIcon={<SmallAddIcon />}
          onClick={() => {
            append({
              sourceName: '',
              externalFileUrl: '',
              externalFileId: ''
            });
          }}
        >
          {t('common:add_new')}
        </Button>
        <Button
          isDisabled={!watchedList?.some((item) => !!item?.externalFileUrl?.trim())}
          onClick={handleSubmit((data) => {
            setSources(
              data.list
                .filter((item) => !!item.externalFileUrl?.trim())
                .map((item) => {
                  const externalFileUrl = item.externalFileUrl.trim();
                  return {
                    id: getNanoid(32),
                    createStatus: 'waiting',
                    sourceName: item.sourceName?.trim() || externalFileUrl,
                    icon: getFileIcon(externalFileUrl),
                    externalFileId: item.externalFileId,
                    externalFileUrl
                  };
                })
            );

            goToNext();
          })}
        >
          {t('common:next_step')}
        </Button>
      </Flex>
    </Box>
  );
};

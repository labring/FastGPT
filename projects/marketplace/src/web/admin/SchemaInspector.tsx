import React, { useMemo, useState } from 'react';
import { useTranslation } from 'next-i18next';
import {
  Box,
  Button,
  Code,
  Flex,
  Table,
  TableContainer,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr
} from '@chakra-ui/react';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { extractJsonSchemaFields, hasMeaningfulSchema } from './utils';

type SchemaInspectorProps = {
  label: string;
  schema: unknown;
  emptyText?: string;
  accentTagColor?: 'blue' | 'purple' | 'yellow' | 'gray';
  onCopy?: (text: string, label: string) => void;
};

/**
 * 渲染插件的 JSON Schema（入参/出参/密钥），支持结构化字段表与原始 JSON 切换查看。
 */
const SchemaInspector = ({
  label,
  schema,
  emptyText,
  accentTagColor = 'blue',
  onCopy
}: SchemaInspectorProps) => {
  const { t, i18n } = useTranslation();
  // 绑定当前展开原始视图的 schema 引用，切换插件或版本导致 schema 变更时自动回到字段视图。
  const [rawViewSchema, setRawViewSchema] = useState<unknown>(null);
  const showRaw = rawViewSchema !== null && rawViewSchema === schema;

  const fields = useMemo(
    () => extractJsonSchemaFields(schema, i18n.language),
    [i18n.language, schema]
  );
  const hasSchema = hasMeaningfulSchema(schema);
  const rawJson = useMemo(
    () => (hasSchema ? JSON.stringify(schema, null, 2) : ''),
    [hasSchema, schema]
  );

  return (
    <Box
      border={'1px solid'}
      borderColor={'myGray.200'}
      borderRadius={'md'}
      bg={'white'}
      overflow={'hidden'}
    >
      <Flex
        px={3.5}
        py={2.5}
        bg={'myGray.50'}
        borderBottom={hasSchema ? '1px solid' : 'none'}
        borderColor={'myGray.200'}
        alignItems={'center'}
        justifyContent={'space-between'}
        gap={2}
      >
        <Flex alignItems={'center'} gap={2}>
          <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'}>
            {label}
          </Text>
          {hasSchema ? (
            <MyTag colorSchema={accentTagColor} type={'borderFill'}>
              {fields.length > 0
                ? t('marketplace:admin_schema_fields_count', { count: fields.length })
                : 'JSON'}
            </MyTag>
          ) : (
            <MyTag colorSchema={'gray'} type={'borderFill'}>
              {emptyText ?? t('marketplace:admin_schema_undefined')}
            </MyTag>
          )}
        </Flex>

        {hasSchema && (
          <Flex alignItems={'center'} gap={1.5}>
            {fields.length > 0 && (
              <Button
                size={'xs'}
                variant={'whiteBase'}
                onClick={() => setRawViewSchema(showRaw ? null : schema)}
              >
                {showRaw
                  ? t('marketplace:admin_schema_field_view')
                  : t('marketplace:admin_schema_raw_json')}
              </Button>
            )}
            {onCopy && (
              <Button
                size={'xs'}
                variant={'whiteBase'}
                leftIcon={<MyIcon name={'copy'} w={'12px'} />}
                onClick={() => onCopy(rawJson, label)}
              >
                {t('marketplace:admin_copy')}
              </Button>
            )}
          </Flex>
        )}
      </Flex>

      {hasSchema && (
        <Box p={showRaw || fields.length === 0 ? 3 : 0}>
          {!showRaw && fields.length > 0 ? (
            <TableContainer>
              <Table size={'sm'} variant={'simple'}>
                <Thead bg={'#FAFBFC'}>
                  <Tr>
                    <Th fontSize={'11px'} color={'myGray.600'} textTransform={'none'}>
                      {t('marketplace:admin_schema_field_name_col')}
                    </Th>
                    <Th fontSize={'11px'} color={'myGray.600'} textTransform={'none'}>
                      {t('marketplace:admin_schema_field_type_col')}
                    </Th>
                    <Th fontSize={'11px'} color={'myGray.600'} textTransform={'none'}>
                      {t('marketplace:admin_schema_field_required_col')}
                    </Th>
                    <Th fontSize={'11px'} color={'myGray.600'} textTransform={'none'}>
                      {t('marketplace:admin_schema_field_desc_col')}
                    </Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {fields.map((field) => (
                    <Tr key={field.key}>
                      <Td verticalAlign={'top'}>
                        <Code fontSize={'xs'} colorScheme={'blue'} px={1.5} py={0.5}>
                          {field.key}
                        </Code>
                      </Td>
                      <Td
                        verticalAlign={'top'}
                        fontFamily={'mono'}
                        fontSize={'xs'}
                        color={'myGray.700'}
                      >
                        {field.type}
                      </Td>
                      <Td verticalAlign={'top'}>
                        {field.required ? (
                          <MyTag colorSchema={'red'} type={'borderFill'}>
                            {t('marketplace:admin_schema_required')}
                          </MyTag>
                        ) : (
                          <Text fontSize={'xs'} color={'myGray.400'}>
                            {t('marketplace:admin_schema_optional')}
                          </Text>
                        )}
                      </Td>
                      <Td verticalAlign={'top'} whiteSpace={'normal'} maxW={'360px'}>
                        {field.description && (
                          <Text
                            fontSize={'xs'}
                            color={'myGray.700'}
                            mb={
                              field.enumValues?.length || field.defaultValue !== undefined ? 1 : 0
                            }
                          >
                            {field.description}
                          </Text>
                        )}
                        {field.enumValues && field.enumValues.length > 0 && (
                          <Text fontSize={'11px'} color={'myGray.500'} fontFamily={'mono'}>
                            {t('marketplace:admin_schema_enum', {
                              values: field.enumValues.join(' | ')
                            })}
                          </Text>
                        )}
                        {field.defaultValue !== undefined && (
                          <Text fontSize={'11px'} color={'myGray.500'} fontFamily={'mono'}>
                            {t('marketplace:admin_schema_default', {
                              value: field.defaultValue
                            })}
                          </Text>
                        )}
                        {!field.description &&
                          !field.enumValues?.length &&
                          field.defaultValue === undefined && (
                            <Text fontSize={'xs'} color={'myGray.400'}>
                              -
                            </Text>
                          )}
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            </TableContainer>
          ) : (
            <Box
              as={'pre'}
              m={0}
              p={3}
              bg={'#0F172A'}
              color={'#E2E8F0'}
              borderRadius={'sm'}
              fontSize={'12px'}
              fontFamily={'mono'}
              overflowX={'auto'}
              maxH={'300px'}
            >
              {rawJson}
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
};

export default SchemaInspector;

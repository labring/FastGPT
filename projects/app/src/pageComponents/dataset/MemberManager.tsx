import { Box, Flex } from '@chakra-ui/react';
import React from 'react';
import CollaboratorContextProvider, {
  type MemberManagerInputPropsType
} from '@/components/support/permission/MemberManager/context';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useTranslation } from 'next-i18next';

function MemberManager({
  managePer,
  disabled
}: {
  managePer: MemberManagerInputPropsType;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Box>
      <CollaboratorContextProvider {...managePer}>
        {({ MemberListCard, onOpenManageModal }) => {
          return (
            <>
              <Flex alignItems="center" flexDirection="row" justifyContent="space-between" w="full">
                <Box color={'myGray.900'} fontSize={'mini'} fontWeight={'bold'}>
                  {t('common:permission.Collaborator')}
                </Box>
                <Flex gap={2}>
                  <Box>
                    <MyIcon
                      onClick={disabled ? undefined : onOpenManageModal}
                      aria-disabled={disabled}
                      opacity={disabled ? 0.5 : 1}
                      name="common/setting"
                      w={'1rem'}
                      h={'1rem'}
                      color={'myGray.600'}
                      cursor={disabled ? 'not-allowed' : 'pointer'}
                      _hover={{ color: 'primary.500' }}
                    />
                  </Box>
                </Flex>
              </Flex>
              <MemberListCard mt={2} p={1.5} bg="myGray.100" borderRadius="md" />
            </>
          );
        }}
      </CollaboratorContextProvider>
    </Box>
  );
}

export default MemberManager;

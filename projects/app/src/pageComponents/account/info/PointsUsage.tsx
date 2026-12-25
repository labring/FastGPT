import { RemainingPoints, PointAmount, UsageBar } from '@/components/support/wallet/ResourceAmount';
import { putUpdateTeam } from '@/web/support/user/team/api';
import { useUserStore } from '@/web/support/user/useUserStore';
import {
  Box,
  Button,
  Flex,
  Input,
  Radio,
  RadioGroup,
  Stack,
  useDisclosure
} from '@chakra-ui/react';
import { formatTime2YMD } from '@fastgpt/global/common/string/time';
import type {
  ClientTeamPlanStatusType,
  PointReminder
} from '@fastgpt/global/support/wallet/sub/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useState } from 'react';

const ReminderModal = ({
  value,
  threshold,
  onClose
}: {
  value: PointReminder;
  threshold: number;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const { initTeamPlanStatus } = useUserStore();
  const [mode, setMode] = useState<string>(typeof value === 'number' ? 'custom' : value);
  const [input, setInput] = useState(String(typeof value === 'number' ? value : threshold));
  const invalid =
    mode === 'custom' && (!/^[0-9]+$/.test(input) || Number(input) < 1 || Number(input) > 100000);
  const { run, loading } = useRequest(
    async () => {
      const pointReminder = mode === 'default' || mode === 'off' ? mode : Number(input);
      await putUpdateTeam({ pointReminder });
      await initTeamPlanStatus();
    },
    { manual: true, onSuccess: onClose, successToast: t('common:Success') }
  );
  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={t('account_info:point_settings')}
      isCentered
      w="400px"
      footer={
        <>
          <Button variant="whiteBase" onClick={onClose}>
            {t('account_info:cancel')}
          </Button>
          <Button isDisabled={invalid} isLoading={loading} onClick={() => run()}>
            {t('account_info:confirm')}
          </Button>
        </>
      }
    >
      <Box color="myGray.600" mb={5}>
        {t('account_info:point_settings_tip')}
      </Box>
      <RadioGroup value={mode} onChange={setMode}>
        <Stack spacing={4}>
          <Flex align="center" justify="space-between">
            <Radio value="default">{t('account_info:point_default')}</Radio>
            <Box color="myGray.600">{t('common:n_ai_points', { amount: threshold })}</Box>
          </Flex>
          <Box>
            <Flex align="center" justify="space-between" gap={2} wrap="wrap">
              <Radio value="custom">{t('account_info:point_custom')}</Radio>
              <Input
                aria-label={t('account_info:point_custom')}
                type="number"
                inputMode="numeric"
                min={1}
                max={100000}
                step={1}
                w="150px"
                placeholder="1 – 100000"
                value={input}
                isInvalid={invalid}
                onFocus={() => setMode('custom')}
                onChange={(e) => setInput(e.target.value)}
              />
            </Flex>
            {invalid && (
              <Box role="alert" textAlign="end" mt={1} color="red.600" fontSize="xs">
                {t('account_info:point_range')}
              </Box>
            )}
          </Box>
          <Radio value="off">{t('account_info:point_off')}</Radio>
        </Stack>
      </RadioGroup>
    </MyModal>
  );
};

const PointsUsage = ({ status }: { status: ClientTeamPlanStatusType }) => {
  const { t } = useSafeTranslation();
  const { isTeamAdmin, userInfo } = useUserStore();
  const modal = useDisclosure();
  const [expanded, setExpanded] = useState(false);
  const { pointSources: sources = [], defaultPointThreshold, pointReminder } = status;
  const standardIndex = sources.findIndex((source) => source.standard);
  const canConfigure =
    (isTeamAdmin || userInfo?.team.permission.isOwner) &&
    typeof status.remainingPoints === 'number' &&
    defaultPointThreshold !== undefined &&
    pointReminder !== undefined;
  return (
    <Flex my={6} gap={5} direction={['column', 'row']} align="start">
      <Box minW="30%">
        <Box color="myGray.600">{t('account_info:remaining_points')}</Box>
        <Box my={2} fontSize="24px" fontWeight="medium">
          <RemainingPoints status={status} />
        </Box>
        {canConfigure && (
          <Button
            size="xs"
            variant="whiteBase"
            leftIcon={<MyIcon name="common/settingLight" w={3} />}
            onClick={modal.onOpen}
          >
            {t('account_info:point_settings')}
          </Button>
        )}
      </Box>
      {sources.length > 0 && (
        <Stack flex={1} w="full" spacing={4}>
          {sources.slice(0, expanded ? sources.length : 2).map((source, index) => (
            <Box key={source.id}>
              <Flex gap={2} align="center" wrap="wrap" mb={2}>
                <Box color="myGray.600">
                  {source.standard
                    ? t('account_info:base_plan')
                    : t('account_info:points_pack', {
                        number: index + 1 - (standardIndex >= 0 && standardIndex < index ? 1 : 0)
                      })}
                </Box>
                {source.expiresAt && (
                  <Box fontSize="xs" color="myGray.500">
                    {t('account_info:points_expiry', { date: formatTime2YMD(source.expiresAt) })}
                  </Box>
                )}
                <Box ms="auto" fontWeight="medium">
                  <PointAmount value={source.remaining} total={source.total} />
                </Box>
              </Flex>
              <UsageBar value={source.remaining} total={source.total} remaining />
            </Box>
          ))}
          {sources.length > 2 && (
            <Button
              variant="link"
              color="primary.600"
              alignSelf="start"
              size="sm"
              aria-expanded={expanded}
              rightIcon={
                <MyIcon
                  name="common/rightArrowLight"
                  w={3}
                  transform={expanded ? 'rotate(-90deg)' : undefined}
                />
              }
              onClick={() => setExpanded(!expanded)}
            >
              {expanded
                ? t('account_info:collapse_usage')
                : t('account_info:more_points', { number: sources.length - 2 })}
            </Button>
          )}
        </Stack>
      )}
      {canConfigure && modal.isOpen && (
        <ReminderModal
          threshold={defaultPointThreshold}
          value={pointReminder}
          onClose={modal.onClose}
        />
      )}
    </Flex>
  );
};
export default PointsUsage;

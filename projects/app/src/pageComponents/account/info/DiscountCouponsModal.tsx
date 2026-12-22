import React, { useState } from 'react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { Box, Flex, Button, ModalBody } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useUserStore } from '@/web/support/user/useUserStore';
import dayjs from 'dayjs';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getDiscountCouponList } from '@/web/support/wallet/sub/discountCoupon/api';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { useRouter } from 'next/router';
import MyImage from '@fastgpt/web/components/common/Image/MyImage';
import MyIcon from '@fastgpt/web/components/common/Icon';
import BillDetailModal from '@/pageComponents/account/bill/BillDetailModal';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DiscountCouponStatusEnum } from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';
import type {
  DiscountCouponStatusRead,
  DiscountCouponTypeRead
} from '@fastgpt/global/support/wallet/sub/discountCoupon/type';

/** 仅状态为可用且券类型已知的折扣券允许发起“去使用”操作，跨版本未知类型保持只读降级。 */
export const isDiscountCouponUsable = (coupon: {
  status: DiscountCouponStatusRead;
  type: DiscountCouponTypeRead;
}) => coupon.status === DiscountCouponStatusEnum.active && coupon.type !== UNKNOWN_ENUM_VALUE;

/** 获取折扣券标题前缀状态文案；可用态不加前缀，未知状态降级为通用未知文案。 */
export const getDiscountCouponStatusText = (
  status: DiscountCouponStatusRead,
  t: ReturnType<typeof useSafeTranslation>['t']
) => {
  if (status === UNKNOWN_ENUM_VALUE) {
    return `(${t('common:UnKnow')})`;
  }
  const statusTextMap = {
    [DiscountCouponStatusEnum.active]: '',
    [DiscountCouponStatusEnum.expired]: `(${t('discount_coupon:expired')})`,
    [DiscountCouponStatusEnum.notStart]: `(${t('discount_coupon:not_started_tips')})`,
    [DiscountCouponStatusEnum.used]: `(${t('discount_coupon:used_tips')})`
  };

  return statusTextMap[status];
};

const DiscountCouponsModal = ({ onClose }: { onClose: () => void }) => {
  const { t, i18n } = useSafeTranslation();
  const { userInfo } = useUserStore();
  const router = useRouter();
  const isZh = i18n.language === 'zh-CN';
  const [billId, setBillId] = useState<string>();
  const teamId = userInfo?.team?.teamId;

  const { data: coupons = [], loading } = useRequest(
    async () => {
      if (!teamId) return [];
      return getDiscountCouponList(teamId);
    },
    {
      manual: !teamId,
      refreshDeps: [teamId]
    }
  );

  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={t('discount_coupon:discount_coupon')}
      isLoading={loading}
      maxW={'900px'}
    >
      <ModalBody minH={'200px'} px={6} py={4}>
        {coupons.length > 0 ? (
          <Flex flexDirection={'column'} gap={6}>
            {coupons.map((coupon) => {
              const isUsable = isDiscountCouponUsable(coupon);
              const iconSrc = isZh ? coupon.iconZh : coupon.iconEn;

              return (
                <Box
                  key={coupon._id}
                  position={'relative'}
                  filter={'drop-shadow(0 4px 20.2px rgba(14, 66, 187, 0.12))'}
                >
                  <Flex alignItems={'stretch'} position={'relative'} minH={'96px'}>
                    <Flex
                      px={2}
                      bg={'white'}
                      flex={1}
                      alignItems={'center'}
                      borderRight={'1px dashed'}
                      borderColor={'myGray.300'}
                      sx={{
                        WebkitMask: `
                          radial-gradient(circle at 0 0, transparent 8px, white 8px) top left,
                          radial-gradient(circle at 100% 0, transparent 4px, white 4px) top right,
                          radial-gradient(circle at 0 100%, transparent 8px, white 8px) bottom left,
                          radial-gradient(circle at 100% 100%, transparent 4px, white 4px) bottom right
                        `,
                        WebkitMaskSize: '51% 51%',
                        WebkitMaskRepeat: 'no-repeat',
                        mask: `
                          radial-gradient(circle at 0 0, transparent 8px, white 8px) top left,
                          radial-gradient(circle at 100% 0, transparent 4px, white 4px) top right,
                          radial-gradient(circle at 0 100%, transparent 8px, white 8px) bottom left,
                          radial-gradient(circle at 100% 100%, transparent 4px, white 4px) bottom right
                        `,
                        maskSize: '51% 51%',
                        maskRepeat: 'no-repeat'
                      }}
                    >
                      <Flex
                        w={20}
                        h={20}
                        bg={'#F9FAFE'}
                        mr={2}
                        alignItems={'center'}
                        justifyContent={'center'}
                        opacity={isUsable ? 1 : 0.6}
                      >
                        {iconSrc ? (
                          <MyImage src={iconSrc} alt={coupon.name} />
                        ) : (
                          <MyIcon name={'common/info'} w={6} color={'myGray.400'} />
                        )}
                      </Flex>

                      <Box flex={1} pr={4}>
                        <Box
                          fontSize={'18px'}
                          fontWeight={'600'}
                          color={isUsable ? 'primary.600' : 'myGray.500'}
                          mb={1}
                        >
                          {`${getDiscountCouponStatusText(coupon.status, t)}
                            ${t(coupon.name)}`}
                        </Box>
                        <Box fontSize={'mini'} color={'myGray.500'}>
                          {t(coupon.description)}
                        </Box>
                      </Box>
                    </Flex>

                    <Flex
                      flexDir={'column'}
                      justifyContent={'center'}
                      w={'141px'}
                      px={'15px'}
                      bg={'white'}
                      sx={{
                        WebkitMask: `
                          radial-gradient(circle at 0 0, transparent 4px, white 4px) top left,
                          radial-gradient(circle at 100% 0, transparent 8px, white 8px) top right,
                          radial-gradient(circle at 0 100%, transparent 4px, white 4px) bottom left,
                          radial-gradient(circle at 100% 100%, transparent 8px, white 8px) bottom right
                        `,
                        WebkitMaskSize: '51% 51%',
                        WebkitMaskRepeat: 'no-repeat',
                        mask: `
                          radial-gradient(circle at 0 0, transparent 4px, white 4px) top left,
                          radial-gradient(circle at 100% 0, transparent 8px, white 8px) top right,
                          radial-gradient(circle at 0 100%, transparent 4px, white 4px) bottom left,
                          radial-gradient(circle at 100% 100%, transparent 8px, white 8px) bottom right
                        `,
                        maskSize: '51% 51%',
                        maskRepeat: 'no-repeat'
                      }}
                    >
                      {coupon.usedAt ? (
                        <Box
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          color={'myGray.500'}
                          mb={1}
                          mx={'auto'}
                        >
                          {`${t('discount_coupon:used_time')}: `}
                          {dayjs(coupon.usedAt).format('YYYY-MM-DD')}
                        </Box>
                      ) : (
                        <Box
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          color={'myGray.500'}
                          mb={1}
                          mx={'auto'}
                        >
                          {`${t('discount_coupon:expiration_time')}: `}
                          {dayjs(coupon.expiredTime).format('YYYY-MM-DD')}
                        </Box>
                      )}
                      {isUsable ? (
                        <Button
                          variant={'primary'}
                          size={'md'}
                          onClick={() => router.push('/price')}
                          leftIcon={<MyIcon name={'common/arrowRight'} w={4} />}
                        >
                          {t('discount_coupon:use')}
                        </Button>
                      ) : coupon.status === DiscountCouponStatusEnum.active ? (
                        <Box
                          mx={'auto'}
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          color={'myGray.500'}
                        >
                          {t('common:coupon_unavailable')}
                        </Box>
                      ) : coupon.status === DiscountCouponStatusEnum.expired ? (
                        <Box
                          mx={'auto'}
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          color={'myGray.500'}
                        >
                          {t('discount_coupon:expired_tips')}
                        </Box>
                      ) : coupon.status === DiscountCouponStatusEnum.notStart ? (
                        <Box
                          mx={'auto'}
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          color={'myGray.500'}
                        >
                          {t('discount_coupon:not_started_tips')}
                        </Box>
                      ) : coupon.status === DiscountCouponStatusEnum.used ? (
                        <Box
                          mx={'auto'}
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          cursor={coupon.billId ? 'pointer' : 'not-allowed'}
                          color={coupon.billId ? 'primary.600' : 'myGray.500'}
                          onClick={() => {
                            router.push('/account/bill');
                          }}
                        >
                          {t('discount_coupon:check_purchase_history')}
                        </Box>
                      ) : (
                        <Box
                          mx={'auto'}
                          fontSize={'10px'}
                          fontWeight={'medium'}
                          color={'myGray.500'}
                        >
                          {t('common:UnKnow')}
                        </Box>
                      )}
                    </Flex>
                  </Flex>
                </Box>
              );
            })}
          </Flex>
        ) : (
          <EmptyTip py={4} />
        )}
        <Flex justifyContent={'flex-end'} mt={6}>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Close')}
          </Button>
        </Flex>
      </ModalBody>
      {!!billId && <BillDetailModal billId={billId} onClose={() => setBillId(undefined)} />}
    </MyModal>
  );
};

export default DiscountCouponsModal;

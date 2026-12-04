import { STT_PRICE_UNITS } from '@fastgpt/global/core/ai/audio/constants';
import React from 'react';
import { Box, Flex, Grid, Link } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import ModelTable from '@/components/core/ai/ModelTable';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getPublicModelList } from '@/web/core/ai/model/catalogApi';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import PriceTiersLabel from '@/components/core/ai/PriceTiersLabel';
import {
  roundModelPrice,
  resolveSTTPricing,
  resolveTTSPricing
} from '@fastgpt/global/core/ai/model/pricing';

const Points = () => {
  const { t } = useSafeTranslation();

  return (
    <Flex
      mt={['40px', '100px']}
      flexDirection={'column'}
      alignItems={'center'}
      position={'relative'}
    >
      <Box id="point-card" fontWeight={'bold'} fontSize={['24px', '36px']} color={'myGray.900'}>
        {t('common:support.wallet.subscription.Ai points')}
      </Box>
      <Link href="https://tiktokenizer.vercel.app/" target="_blank" mb={['30px', 10]}>
        {t('price:support.wallet.subscription.token_compute')}
      </Link>
      <Box
        p={[3, 5]}
        w={'100%'}
        h={'666px'}
        bg={'white'}
        borderRadius={'lg'}
        boxShadow={'md'}
        overflow={'hidden'}
      >
        <ModelTable />
      </Box>
    </Flex>
  );
};

export default React.memo(Points);

export const AiPointsTable = () => {
  const { t } = useSafeTranslation();
  const { data: modelList = [] } = useRequest(getPublicModelList, {
    manual: false,
    errorToast: ''
  });
  const llmModelList = modelList.filter((model) => model.type === ModelTypeEnum.llm);
  const embeddingModelList = modelList.filter((model) => model.type === ModelTypeEnum.embedding);
  const ttsModelList = modelList
    .filter((model) => model.type === ModelTypeEnum.tts)
    .map((model) => ({ ...model, ttsPricing: resolveTTSPricing(model.pricing) }));
  const sttModelList = modelList
    .filter((model) => model.type === ModelTypeEnum.stt)
    .map((model) => ({ ...model, sttPricing: resolveSTTPricing(model.pricing) }));

  return (
    <Grid gap={6} w={'100%'} color={'myGray.900'}>
      <Box
        display={['block', 'flex']}
        borderRadius={'xl'}
        borderWidth={'1px'}
        borderColor={'myGray.150'}
        bg={'rgba(255,255,255,0.9)'}
        overflow={'hidden'}
      >
        <Box
          flex={1}
          borderRightWidth={'1px'}
          borderRightColor={'myGray.150'}
          py={8}
          pl={10}
          fontSize={'md'}
          fontWeight={'bold'}
          color={'myGray.900'}
        >
          {t('price:support.wallet.subscription.ai_model')}
        </Box>
        <Box flex={4} textAlign={'center'}>
          {llmModelList?.map((item, i) => (
            <Flex key={`${item.provider}-${item.name}`} py={4} bg={i % 2 !== 0 ? 'myGray.100' : ''}>
              <Box flex={'1 0 0'}>{item.name}</Box>
              <Box flex={'1 0 0'}>
                <PriceTiersLabel
                  config={item}
                  unitLabel={`${t('common:support.wallet.subscription.point')} / M Tokens`}
                />
              </Box>
            </Flex>
          ))}
        </Box>
      </Box>
      <Box
        display={['block', 'flex']}
        borderRadius={'xl'}
        borderWidth={'1px'}
        borderColor={'myGray.150'}
        bg={'rgba(255,255,255,0.9)'}
        overflow={'hidden'}
      >
        <Box flex={1} borderRightWidth={'1px'} borderRightColor={'myGray.150'} py={8} pl={10}>
          <Box fontSize={'md'} fontWeight={'bold'}>
            {t('common:core.ai.model.Vector Model')}
          </Box>
          <Box fontSize={'sm'} mt={1} color={'myGray.600'}>
            {t('price:core.ai.model.doc_index_and_dialog')}
          </Box>
        </Box>
        <Box flex={4} textAlign={'center'}>
          {embeddingModelList?.map((item, i) => (
            <Flex key={`${item.provider}-${item.name}`} py={4} bg={i % 2 !== 0 ? 'myGray.100' : ''}>
              <Box flex={'1 0 0'}>{item.name}</Box>
              <Box flex={'1 0 0'}>
                {roundModelPrice(item.pricing?.unitPrice) +
                  t('common:support.wallet.subscription.point') +
                  ' / M Tokens'}
              </Box>
            </Flex>
          ))}
        </Box>
      </Box>
      <Box
        display={['block', 'flex']}
        borderRadius={'xl'}
        borderWidth={'1px'}
        borderColor={'myGray.150'}
        bg={'rgba(255,255,255,0.9)'}
        overflow={'hidden'}
      >
        <Box flex={1} borderRightWidth={'1px'} borderRightColor={'myGray.150'} py={8} pl={10}>
          <Box fontSize={'md'} fontWeight={'bold'}>
            {t('common:core.app.TTS')}
          </Box>
        </Box>
        <Box flex={4} textAlign={'center'}>
          {ttsModelList.map((item, i) => (
            <Flex key={`${item.provider}-${item.name}`} py={4} bg={i % 2 !== 0 ? 'myGray.50' : ''}>
              <Box flex={'1 0 0'}>{item.name}</Box>
              <Box flex={'1 0 0'}>
                {item.ttsPricing.type === 'tokens' ? (
                  <>
                    <Box>{`${t('common:Input')}: ${roundModelPrice(item.ttsPricing.inputPrice)} ${t('common:support.wallet.subscription.point')} / 1M Tokens`}</Box>
                    <Box>{`${t('common:Output')}: ${roundModelPrice(item.ttsPricing.outputPrice)} ${t('common:support.wallet.subscription.point')} / 1M Tokens`}</Box>
                  </>
                ) : (
                  roundModelPrice(item.ttsPricing.unitPrice) +
                  t('common:support.wallet.subscription.point') +
                  ' / 1M ' +
                  t('common:unit.character')
                )}
              </Box>
            </Flex>
          ))}
        </Box>
      </Box>
      <Box
        display={['block', 'flex']}
        borderRadius={'xl'}
        borderWidth={'1px'}
        borderColor={'myGray.150'}
        bg={'rgba(255,255,255,0.9)'}
        overflow={'hidden'}
      >
        <Box flex={1} borderRightWidth={'1px'} borderRightColor={'myGray.150'} py={4} pl={10}>
          <Box fontSize={'md'} fontWeight={'bold'}>
            {t('common:core.app.Whisper')}
          </Box>
        </Box>
        <Box flex={4} textAlign={'center'} h={'100%'}>
          {sttModelList.map((item) => (
            <Flex key={`${item.provider}-${item.name}`} py={4}>
              <Box flex={'1 0 0'}>{item.name}</Box>
              <Box flex={'1 0 0'}>
                {item.sttPricing.type === 'tokens' ? (
                  <>
                    <Box>{`${t('common:Input')}: ${roundModelPrice(item.sttPricing.inputPrice)} ${t('common:support.wallet.subscription.point')} / 1M Tokens`}</Box>
                    <Box>{`${t('common:Output')}: ${roundModelPrice(item.sttPricing.outputPrice)} ${t('common:support.wallet.subscription.point')} / 1M Tokens`}</Box>
                  </>
                ) : (
                  roundModelPrice(item.sttPricing.unitPrice) +
                  t('common:support.wallet.subscription.point') +
                  ' / ' +
                  STT_PRICE_UNITS.duration +
                  t('common:unit.seconds')
                )}
              </Box>
            </Flex>
          ))}
        </Box>
      </Box>
    </Grid>
  );
};

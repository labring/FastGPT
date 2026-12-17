import MyMenu from '@fastgpt/web/components/common/MyMenu';
import { useTranslation } from 'next-i18next';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';

const menuItemStyles = {
  px: '4px',
  py: '6px'
};

const menuIconStyles = {
  w: '16px',
  h: '16px'
};

const DownloadButton = ({
  onDownload,
  onRead,
  onRouteToDataset
}: {
  onDownload?: () => void;
  onRead?: () => void;
  onRouteToDataset?: () => void;
}) => {
  const { t } = useTranslation();
  const menuChildren = [
    ...(onDownload
      ? [
          {
            icon: 'core/chat/fileDownload',
            label: t('chat:download_chunks'),
            type: 'grayBg' as const,
            menuItemStyles,
            iconStyles: menuIconStyles,
            onClick: onDownload
          }
        ]
      : []),
    ...(onRead
      ? [
          {
            icon: 'common/link',
            label: t('chat:read_raw_source'),
            type: 'grayBg' as const,
            menuItemStyles,
            iconStyles: menuIconStyles,
            onClick: onRead
          }
        ]
      : []),
    ...(onRouteToDataset
      ? [
          {
            icon: 'core/dataset/datasetLightSmall',
            label: t('chat:go_to_dataset'),
            type: 'grayBg' as const,
            menuItemStyles,
            iconStyles: menuIconStyles,
            onClick: onRouteToDataset
          }
        ]
      : [])
  ];

  if (menuChildren.length === 0) return null;

  return (
    <MyMenu
      size={'xs'}
      Button={
        <MyIconButton
          icon="core/chat/dotsHorizontal"
          size={'1rem'}
          color={'myGray.600'}
          hoverBg={'myGray.100'}
        />
      }
      menuList={[
        {
          children: menuChildren
        }
      ]}
    />
  );
};

export default DownloadButton;

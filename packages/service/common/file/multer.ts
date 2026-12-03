import { getSystemInstanceConfig } from '../system/systemInstanceConfig/runtime';
import { createMulter } from './multerCore';

export const multer = createMulter({
  getMaxFileAmount: () => getSystemInstanceConfig().resource.uploadFileMaxAmount
});

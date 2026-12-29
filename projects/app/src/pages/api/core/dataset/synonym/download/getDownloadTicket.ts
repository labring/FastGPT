import { NextAPI } from '@/service/middleware/entry';
import { getDownloadTicket } from '../download';

export default NextAPI(getDownloadTicket);

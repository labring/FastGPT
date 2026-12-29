import { NextAPI } from '@/service/middleware/entry';
import { getDownloadTicket } from '../export';

export default NextAPI(getDownloadTicket);

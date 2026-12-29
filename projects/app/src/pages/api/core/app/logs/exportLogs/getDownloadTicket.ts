import { NextAPI } from '@/service/middleware/entry';
import { getDownloadTicket } from '../exportLogs';

export default NextAPI(getDownloadTicket);

import { NextAPI } from '@/service/middleware/entry';
import { getDownloadTicket } from '../exportAll';

export default NextAPI(getDownloadTicket);

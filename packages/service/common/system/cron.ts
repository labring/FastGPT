import nodeCron, { type TaskOptions } from 'node-cron';

export const setCron = ({
  time,
  cb,
  options
}: {
  time: string;
  cb: () => void;
  options?: TaskOptions;
}) => {
  // second minute hour day month week
  return nodeCron.schedule(time, cb, options);
};

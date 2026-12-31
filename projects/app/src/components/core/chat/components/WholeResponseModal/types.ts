export type SideTabItemType = {
  moduleLogo?: string;
  moduleName: string;
  moduleNameArgs?: Record<string, any>;
  runningTime?: number;
  moduleType: string;
  id: string;
  key?: string;
  hasError?: boolean;
  children: SideTabItemType[];
};

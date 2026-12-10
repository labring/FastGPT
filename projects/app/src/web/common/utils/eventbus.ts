export enum EventNameEnum {
  sendQuestion = 'sendQuestion',
  editQuestion = 'editQuestion',
  openQuoteReader = 'openQuoteReader',
  refreshFeedback = 'refreshFeedback'
}

type EventHandler = (data: Record<string, unknown>) => void;

export const eventBus = {
  list: new Map<EventNameEnum, EventHandler>(),
  on: function (name: EventNameEnum, fn: EventHandler) {
    this.list.set(name, fn);
  },
  emit: function (name: EventNameEnum, data: Record<string, unknown> = {}) {
    this.list.get(name)?.(data);
  },
  off: function (name: EventNameEnum) {
    this.list.delete(name);
  }
};

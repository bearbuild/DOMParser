// Nodes are EventTargets in the DOM Standard, and code written for browsers attaches listeners
// in passing. These documents are not interactive and nothing ever fires an event at them, so
// attaching a listener is accepted and does nothing, and there is no dispatchEvent.

export class EventTarget {
  addEventListener(_type: string, _callback: unknown, _options?: unknown): void {}

  removeEventListener(_type: string, _callback: unknown, _options?: unknown): void {}
}

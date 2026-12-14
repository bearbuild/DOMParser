// A minimal EventTarget for nodes. Listeners fire on the target they were added to; there is
// no capture or bubble phase through the tree, because nothing in a parsed document dispatches.

type Listener = ((event: Event) => void) | { handleEvent(event: Event): void } | null;
interface Entry {
  type: string;
  callback: Exclude<Listener, null>;
  capture: boolean;
  once: boolean;
}

const listeners = new WeakMap<object, Entry[]>();

function captureOf(options: unknown): boolean {
  return typeof options === "boolean" ? options : !!(options as { capture?: boolean } | undefined)?.capture;
}

export class EventTarget {
  addEventListener(type: string, callback: Listener, options?: boolean | { capture?: boolean; once?: boolean }): void {
    if (callback === null || callback === undefined) return;
    const capture = captureOf(options);
    let list = listeners.get(this);
    if (list === undefined) listeners.set(this, (list = []));
    if (list.some((e) => e.type === type && e.callback === callback && e.capture === capture)) return;
    list.push({ type: `${type}`, callback, capture, once: typeof options === "object" && options !== null && !!options.once });
  }

  removeEventListener(type: string, callback: Listener, options?: boolean | { capture?: boolean }): void {
    const list = listeners.get(this);
    if (list === undefined) return;
    const capture = captureOf(options);
    const i = list.findIndex((e) => e.type === type && e.callback === callback && e.capture === capture);
    if (i >= 0) list.splice(i, 1);
  }

  dispatchEvent(event: Event): boolean {
    const list = listeners.get(this);
    if (list !== undefined) {
      for (const entry of list.slice()) {
        if (entry.type !== event.type || !list.includes(entry)) continue;
        if (entry.once) list.splice(list.indexOf(entry), 1);
        if (typeof entry.callback === "function") entry.callback.call(this, event);
        else entry.callback.handleEvent(event);
      }
    }
    return !event.defaultPrevented;
  }
}

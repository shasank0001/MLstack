import { JSDOM } from 'jsdom';

export function installDom(options: { url?: string; width?: number } = {}) {
  const url = options.url ?? 'http://127.0.0.1:4173/';
  const width = options.width ?? 1280;
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url });
  const prev: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'Node',
    'NodeFilter',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'HTMLDialogElement',
    'MutationObserver',
    'ResizeObserver',
    'getComputedStyle',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'FocusEvent',
    'CustomEvent',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'EventSource',
    'fetch',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const key of keys) prev[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  Object.defineProperty(dom.window, 'innerWidth', { value: width, writable: true, configurable: true });
  dom.window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width: 759px') ? width < 760 : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof dom.window.matchMedia;

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    CustomEvent: dom.window.CustomEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };

  return {
    dom,
    host: dom.window.document.querySelector('main')!,
    restore() {
      dom.window.close();
      for (const key of keys) {
        if (prev[key]) Object.defineProperty(globalThis, key, prev[key]!);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

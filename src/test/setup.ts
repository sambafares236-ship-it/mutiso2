import '@testing-library/jest-dom/vitest';

// Node 25+ ships its own experimental Web Storage. Without --localstorage-file
// its global `localStorage` is undefined, and it shadows jsdom's, so any test
// touching localStorage throws. Point both storage globals back at jsdom's
// own implementation. A no-op on older Node, where jsdom's already wins.
declare const jsdom: { window: Window } | undefined;

if (typeof jsdom !== 'undefined') {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    if (globalThis[name] !== jsdom.window[name]) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get: () => jsdom!.window[name],
      });
    }
  }
}

// Installs every interface as a global, for code written against the browser's globals:
//
//   import "domparser-native/register";
//   const doc = new DOMParser().parseFromString(svg, "image/svg+xml");

import { globals } from "./index.ts";

for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
}

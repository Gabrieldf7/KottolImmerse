import { TextScanner } from "./textScanner";

declare global {
  interface Window {
    __kotoTextScanner?: TextScanner;
  }
}

if (!window.__kotoTextScanner) {
  const scanner = new TextScanner();
  window.__kotoTextScanner = scanner;
  void scanner.start();
}

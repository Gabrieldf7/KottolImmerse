import { h, render } from "preact";
import overlayCss from "../styles/overlay.css?inline";
import { TextScanPopup, type TextScanPopupProps } from "./TextScanPopup";

export const TEXT_SCANNER_HOST_ID = "kotoimmerse-text-scanner-host";

const SCANNER_CSS = `
.koto-scan-highlight {
  position: absolute;
  border-radius: 3px;
  background: rgba(157, 180, 255, 0.26);
  box-shadow: 0 0 0 1px rgba(157, 180, 255, 0.55);
  pointer-events: none;
}
`;

// Viewport-sized, page-CSS-isolated layer for the hover dictionary popup and word highlight
export class TextScanPopupHost {
  readonly element: HTMLDivElement;
  private readonly shadowRoot: ShadowRoot;
  private readonly mountNode: HTMLDivElement;

  constructor() {
    document.getElementById(TEXT_SCANNER_HOST_ID)?.remove();
    this.element = document.createElement("div");
    this.element.id = TEXT_SCANNER_HOST_ID;
    const style = this.element.style;
    for (const [prop, value] of Object.entries({
      position: "fixed",
      top: "0",
      left: "0",
      right: "0",
      bottom: "0",
      width: "auto",
      height: "auto",
      display: "block",
      margin: "0",
      padding: "0",
      border: "0",
      background: "transparent",
      transform: "none",
      opacity: "1",
      visibility: "visible",
      overflow: "visible",
      "pointer-events": "none",
      "z-index": "2147483647",
    })) {
      style.setProperty(prop, value, "important");
    }

    this.shadowRoot = this.element.attachShadow({ mode: "open" });
    const css = `${overlayCss}\n${SCANNER_CSS}`;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      this.shadowRoot.adoptedStyleSheets = [sheet];
    } catch {
      const styleEl = document.createElement("style");
      styleEl.textContent = css;
      this.shadowRoot.appendChild(styleEl);
    }

    this.mountNode = document.createElement("div");
    this.mountNode.style.cssText =
      "position:absolute;inset:0;pointer-events:none;margin:0;padding:0;border:0;";
    this.shadowRoot.appendChild(this.mountNode);
  }

  render(props: TextScanPopupProps): void {
    if (!this.element.isConnected) {
      document.documentElement.appendChild(this.element);
    }
    render(h(TextScanPopup, props), this.mountNode);
  }

  destroy(): void {
    render(null, this.mountNode);
    this.element.remove();
  }
}

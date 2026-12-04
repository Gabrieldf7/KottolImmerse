export interface CapturedFrame {
  base64: string;
  ext: "webp" | "jpg";
  mimeType: string;
}

const TEMP_CAPTURE_STYLE_ID = "kotoimmerse-temp-clean-capture";
const CAPTURE_KEEP_ATTR = "data-koto-capture-keep";

function encodeCanvasFrame(canvas: HTMLCanvasElement): CapturedFrame | null {
  try {
    const webpDataUrl = canvas.toDataURL("image/webp", 0.88);
    if (webpDataUrl.startsWith("data:image/webp;base64,")) {
      return {
        base64: webpDataUrl.slice("data:image/webp;base64,".length),
        ext: "webp",
        mimeType: "image/webp",
      };
    }

    const jpgDataUrl = canvas.toDataURL("image/jpeg", 0.90);
    if (jpgDataUrl.startsWith("data:image/jpeg;base64,")) {
      return {
        base64: jpgDataUrl.slice("data:image/jpeg;base64,".length),
        ext: "jpg",
        mimeType: "image/jpeg",
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isCanvasDrmBlackOrBlank(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): boolean {
  if (width <= 0 || height <= 0) return true;

  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, width, height).data;
  } catch {
    // Tainted canvas
    return true;
  }

  const cols = 40;
  const rows = 30;
  const xStart = Math.floor(width * 0.05);
  const xEnd = Math.max(xStart + 1, Math.ceil(width * 0.95));
  const yStart = Math.floor(height * 0.05);
  const yEnd = Math.max(yStart + 1, Math.ceil(height * 0.95));
  const xSpan = Math.max(1, xEnd - xStart - 1);
  const ySpan = Math.max(1, yEnd - yStart - 1);

  let opaquePixels = 0;
  let nonZeroPixels = 0;
  let detailPixels = 0;
  let minLum = 255;
  let maxLum = 0;

  for (let rIdx = 0; rIdx < rows; rIdx++) {
    const y = Math.min(
      height - 1,
      yStart + Math.floor((rIdx * ySpan) / Math.max(1, rows - 1))
    );
    for (let cIdx = 0; cIdx < cols; cIdx++) {
      const x = Math.min(
        width - 1,
        xStart + Math.floor((cIdx * xSpan) / Math.max(1, cols - 1))
      );
      const off = (y * width + x) * 4;
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      const a = data[off + 3];

      if (a > 10) opaquePixels++;
      if (r > 2 || g > 2 || b > 2) nonZeroPixels++;
      if (r > 12 || g > 12 || b > 12) detailPixels++;

      const lum = (r * 2 + g * 5 + b) >> 3;
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
    }
  }

  if (opaquePixels === 0 || nonZeroPixels === 0) {
    return true;
  }
  if (detailPixels === 0 && maxLum - minLum <= 3) {
    return true;
  }
  return false;
}

export function captureVideoFrame(
  video: HTMLVideoElement | null,
  maxWidth = 1280
): CapturedFrame | null {
  if (!video || video.readyState < 2) return null;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  const scale = vw > maxWidth ? maxWidth / vw : 1;
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(video, 0, 0, width, height);
    if (isCanvasDrmBlackOrBlank(ctx, width, height)) {
      return null;
    }
    return encodeCanvasFrame(canvas);
  } catch {
    return null;
  }
}

function captureTabFrameViaWorker(): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: "CAPTURE_TAB_VISIBLE_FRAME" },
        (response: { ok: boolean; dataUrl?: string } | undefined) => {
          if (chrome.runtime.lastError || !response?.ok || !response.dataUrl) {
            resolve(null);
            return;
          }
          resolve(response.dataUrl);
        }
      );
    } catch {
      resolve(null);
    }
  });
}

function loadImage(dataUrl: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function waitNextCompositedFrame(): Promise<void> {
  return new Promise((resolve) => {
    try {
      void document.documentElement?.clientHeight;
    } catch {
      // Ignore layout flush error
    }
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const fallbackTimer = window.setTimeout(finish, 240);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        window.setTimeout(() => {
          window.clearTimeout(fallbackTimer);
          finish();
        }, 40);
      });
    });
  });
}

function buildCleanCaptureCss(includeBodyScope: boolean): string {
  const hideScope = includeBodyScope
    ? `#kotoimmerse-shadow-host, body *:not([${CAPTURE_KEEP_ATTR}="1"])`
    : `*:not([${CAPTURE_KEEP_ATTR}="1"])`;
  return [
    `${hideScope} { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; transition: none !important; animation: none !important; }`,
    `[${CAPTURE_KEEP_ATTR}="1"], video[${CAPTURE_KEEP_ATTR}="1"] { opacity: 1 !important; visibility: visible !important; filter: none !important; }`,
    `[${CAPTURE_KEEP_ATTR}="1"]::before, [${CAPTURE_KEEP_ATTR}="1"]::after { opacity: 0 !important; visibility: hidden !important; background: transparent !important; }`,
  ].join("\n");
}

export function prepareCleanVideoCapture(
  video: HTMLVideoElement | null
): () => void {
  const markedElements: Element[] = [];
  const injectedStyles: Element[] = [];
  const visitedRoots = new Set<Node>();

  const markElement = (el: Element) => {
    try {
      if (typeof el.setAttribute === "function") {
        el.setAttribute(CAPTURE_KEEP_ATTR, "1");
        markedElements.push(el);
      }
    } catch {
      // Ignore immutable/exotic element attributes
    }
  };

  if (video) {
    let cur: Element | null = video;
    while (cur) {
      markElement(cur);
      const nextParent: Element | null = cur.parentElement;
      if (nextParent) {
        cur = nextParent;
        continue;
      }
      const rootNode: Node | null =
        typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      if (
        rootNode &&
        typeof ShadowRoot !== "undefined" &&
        rootNode instanceof ShadowRoot &&
        !visitedRoots.has(rootNode)
      ) {
        visitedRoots.add(rootNode);
        try {
          const shadowStyle = document.createElement("style");
          shadowStyle.setAttribute("data-koto-capture-style", "1");
          shadowStyle.textContent = buildCleanCaptureCss(false);
          rootNode.appendChild(shadowStyle);
          injectedStyles.push(shadowStyle);
        } catch {
          // Ignore ShadowRoot style injection failures
        }
        cur = rootNode.host;
      } else {
        cur = null;
      }
    }
  }

  if (!document.getElementById(TEMP_CAPTURE_STYLE_ID)) {
    const docStyle = document.createElement("style");
    docStyle.id = TEMP_CAPTURE_STYLE_ID;
    docStyle.textContent = buildCleanCaptureCss(true);
    (document.head || document.documentElement).appendChild(docStyle);
    injectedStyles.push(docStyle);
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    for (const styleEl of injectedStyles) {
      try {
        styleEl.remove();
      } catch {
        // Ignore removal error
      }
    }
    document.getElementById(TEMP_CAPTURE_STYLE_ID)?.remove();
    for (const el of markedElements) {
      try {
        el.removeAttribute(CAPTURE_KEEP_ATTR);
      } catch {
        // Ignore attribute cleanup error
      }
    }
  };
}

export async function captureVideoFrameWithFallback(
  video: HTMLVideoElement | null,
  maxWidth = 1280,
  setOverlayHidden?: (hidden: boolean) => void
): Promise<CapturedFrame | null> {
  const direct = captureVideoFrame(video, maxWidth);
  if (direct) return direct;
  if (!video) return null;

  const rect = video.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20) return null;

  let dataUrl: string | null = null;
  let restoreCleanDom: (() => void) | null = null;
  try {
    setOverlayHidden?.(true);
    restoreCleanDom = prepareCleanVideoCapture(video);
    await waitNextCompositedFrame();
    dataUrl = await captureTabFrameViaWorker();
  } finally {
    restoreCleanDom?.();
    setOverlayHidden?.(false);
  }
  if (!dataUrl) return null;

  const img = await loadImage(dataUrl);
  if (!img || !img.naturalWidth || !img.naturalHeight) return null;

  const scaleX = img.naturalWidth / Math.max(1, window.innerWidth);
  const scaleY = img.naturalHeight / Math.max(1, window.innerHeight);

  const rawLeft = Math.max(0, rect.left);
  const rawTop = Math.max(0, rect.top);
  const rawRight = Math.min(window.innerWidth, rect.right);
  const rawBottom = Math.min(window.innerHeight, rect.bottom);

  const sx = Math.max(0, Math.min(img.naturalWidth - 1, Math.round(rawLeft * scaleX)));
  const sy = Math.max(0, Math.min(img.naturalHeight - 1, Math.round(rawTop * scaleY)));
  const sw = Math.min(
    img.naturalWidth - sx,
    Math.max(1, Math.round((rawRight - rawLeft) * scaleX))
  );
  const sh = Math.min(
    img.naturalHeight - sy,
    Math.max(1, Math.round((rawBottom - rawTop) * scaleY))
  );
  if (sw <= 1 || sh <= 1) return null;

  const outScale = sw > maxWidth ? maxWidth / sw : 1;
  const dw = Math.max(1, Math.round(sw * outScale));
  const dh = Math.max(1, Math.round(sh * outScale));

  const canvas = document.createElement("canvas");
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  if (isCanvasDrmBlackOrBlank(ctx, dw, dh)) {
    return null;
  }
  return encodeCanvasFrame(canvas);
}

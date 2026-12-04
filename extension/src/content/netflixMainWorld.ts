(() => {
  const win = window as unknown as Record<string, unknown>;
  if (win.__kotoNetflixMainActive) {
    return;
  }
  win.__kotoNetflixMainActive = true;

  const MAIN_SOURCE = "kotoimmerse-netflix-main";
  const ISOLATED_SOURCE = "kotoimmerse-netflix-isolated";
  const MAX_PAYLOAD_BYTES = 8_000_000;
  const MAX_URL_META = 500;
  const MAX_CAPTURED = 20;
  const PROFILE_PRIORITY = [
    "imsc1.1",
    "dfxp-ls-sdh",
    "webvtt-lssdh-ios8",
    "simplesdh",
  ];

  interface UrlMeta {
    movieId: string | null;
    lang: string;
    isForced: boolean;
  }

  interface CapturedPayload {
    key: string;
    url: string;
    body: string;
    movieId: string | null;
    capturedOnWatchId: string | null;
    lang: string | null;
    isForced: boolean;
    timestamp: number;
  }

  const urlMetaMap = new Map<string, UrlMeta>();
  const jaDownloadUrlByMovieId = new Map<string, string>();
  const proactiveFetchedMovies = new Set<string>();
  const pokedMovies = new Set<string>();
  const capturedPayloads: CapturedPayload[] = [];
  const xhrUrlMap = new WeakMap<XMLHttpRequest, string>();
  const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

  function postTimedTextToIsolated(payload: CapturedPayload): void {
    try {
      window.postMessage(
        {
          source: MAIN_SOURCE,
          type: "timedtext",
          url: payload.url,
          body: payload.body,
          movieId: payload.movieId,
          lang: payload.lang,
          isForced: payload.isForced,
          timestamp: payload.timestamp,
        },
        window.location.origin
      );
    } catch {
      // Ignore cross-origin or teardown postMessage errors
    }
  }

  function extractUrlLookupKeys(rawUrl: string): string[] {
    const keys: string[] = [];
    if (!rawUrl) return keys;
    keys.push(rawUrl);
    try {
      const parsed = new URL(rawUrl, window.location.href);
      const entries = Array.from(parsed.searchParams.entries()).sort((a, b) =>
        a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
      );
      if (entries.length > 0) {
        const sortedParams = new URLSearchParams(entries).toString();
        keys.push(`${parsed.origin}${parsed.pathname}?${sortedParams}`);
      } else if (
        parsed.pathname &&
        parsed.pathname !== "/" &&
        !parsed.pathname.startsWith("/range/")
      ) {
        keys.push(`${parsed.origin}${parsed.pathname}`);
      }
    } catch {
      // Ignore malformed URLs
    }
    return keys;
  }

  function setUrlMeta(rawUrl: string, meta: UrlMeta): void {
    const keys = extractUrlLookupKeys(rawUrl);
    for (const key of keys) {
      if (urlMetaMap.size >= MAX_URL_META) {
        const oldestKey = urlMetaMap.keys().next().value;
        if (oldestKey !== undefined) {
          urlMetaMap.delete(oldestKey);
        }
      }
      urlMetaMap.set(key, meta);
    }
  }

  function lookupUrlMeta(rawUrl: string): UrlMeta | null {
    const keys = extractUrlLookupKeys(rawUrl);
    for (const key of keys) {
      const found = urlMetaMap.get(key);
      if (found) return found;
    }
    return null;
  }

  function getCurrentWatchId(): string | null {
    const watchMatch = /^\/watch\/(\d+)/.exec(window.location.pathname);
    return watchMatch ? watchMatch[1] : null;
  }

  function hasCapturedJapaneseForMovie(movieKey: string | null): boolean {
    return capturedPayloads.some((p) => {
      if (p.isForced) return false;
      const langOk = (p.lang ?? "").startsWith("ja");
      if (!langOk) return false;
      if (!movieKey || movieKey === "default") return true;
      return (
        p.movieId === movieKey ||
        (p.movieId === null && p.capturedOnWatchId === movieKey)
      );
    });
  }

  function isTimedTextContent(text: string): boolean {
    if (!text) return false;
    const head = text.slice(0, 16384);
    if (/^\s*WEBVTT/m.test(head) && text.includes("-->")) {
      return true;
    }
    const lowerHead = head.toLowerCase();
    const looksLikeXmlOrTt =
      lowerHead.includes("<?xml") ||
      lowerHead.includes("<tt ") ||
      lowerHead.includes("<tt>") ||
      lowerHead.includes("<tt\n") ||
      lowerHead.includes("<tt\r") ||
      lowerHead.includes("<tt\t");
    if (looksLikeXmlOrTt) {
      return /<(?:\w+:)?p[\s>]/i.test(text);
    }
    return false;
  }

  function extractTimedTextFromBytes(bytes: Uint8Array): string | null {
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_PAYLOAD_BYTES) {
      return null;
    }
    const probeSlice = bytes.subarray(0, Math.min(2048, bytes.byteLength));
    const probeText = utf8Decoder.decode(probeSlice);
    const probeLower = probeText.toLowerCase();
    const mayBeTimedText =
      probeLower.includes("<?xml") ||
      probeLower.includes("<tt") ||
      probeText.includes("WEBVTT");
    if (!mayBeTimedText) {
      return null;
    }
    const fullText = utf8Decoder.decode(bytes);
    return isTimedTextContent(fullText) ? fullText : null;
  }

  function inferXmlLang(body: string): string | null {
    const match = /<(?:\w+:)?tt\b[^>]*\b(?:xml:)?lang\s*=\s*["']([^"']+)["']/i.exec(
      body.slice(0, 4096)
    );
    return match ? match[1].trim().toLowerCase() : null;
  }

  function recordAndEmitPayload(
    url: string,
    body: string,
    overrideMeta?: Partial<UrlMeta>
  ): void {
    const meta = lookupUrlMeta(url);
    const lang = (
      overrideMeta?.lang ??
      meta?.lang ??
      inferXmlLang(body) ??
      ""
    ).toLowerCase();
    const movieId = overrideMeta?.movieId ?? meta?.movieId ?? null;
    const capturedOnWatchId = getCurrentWatchId();
    const isForced = overrideMeta?.isForced ?? meta?.isForced ?? false;
    const key = `${movieId ?? ""}|${url}|${body.length}|${body.slice(0, 120)}`;

    const existingIdx = capturedPayloads.findIndex((p) => p.key === key);
    if (existingIdx !== -1) {
      const existing = capturedPayloads[existingIdx];
      existing.timestamp = Date.now();
      if (!existing.capturedOnWatchId && capturedOnWatchId) {
        existing.capturedOnWatchId = capturedOnWatchId;
      }
      postTimedTextToIsolated(existing);
      return;
    }

    const payload: CapturedPayload = {
      key,
      url,
      body,
      movieId,
      capturedOnWatchId,
      lang: lang || null,
      isForced,
      timestamp: Date.now(),
    };
    capturedPayloads.push(payload);
    if (capturedPayloads.length > MAX_CAPTURED) {
      capturedPayloads.shift();
    }
    postTimedTextToIsolated(payload);
  }

  function collectUrlsFromProfile(profileObj: unknown): string[] {
    const urls: string[] = [];
    if (!profileObj || typeof profileObj !== "object") return urls;
    const prof = profileObj as Record<string, unknown>;

    const pushUrl = (candidate: unknown) => {
      if (typeof candidate === "string" && candidate.startsWith("http")) {
        urls.push(candidate);
      } else if (candidate && typeof candidate === "object") {
        const obj = candidate as Record<string, unknown>;
        if (typeof obj.url === "string" && obj.url.startsWith("http")) {
          urls.push(obj.url);
        }
      }
    };

    if (Array.isArray(prof.urls)) {
      for (const item of prof.urls) pushUrl(item);
    } else if (prof.urls && typeof prof.urls === "object") {
      for (const val of Object.values(prof.urls as Record<string, unknown>)) {
        pushUrl(val);
      }
    }

    if (prof.downloadUrls && typeof prof.downloadUrls === "object") {
      for (const val of Object.values(
        prof.downloadUrls as Record<string, unknown>
      )) {
        pushUrl(val);
      }
    }
    return urls;
  }

  function processTimedTextManifestNode(node: Record<string, unknown>): void {
    const tracks = node.timedtexttracks;
    if (!Array.isArray(tracks)) return;

    const movieId =
      node.movieId !== undefined && node.movieId !== null
        ? String(node.movieId)
        : null;

    let bestJaUrl: string | null = null;
    let bestJaPriority = Number.MAX_SAFE_INTEGER;

    for (const rawTrack of tracks) {
      if (!rawTrack || typeof rawTrack !== "object") continue;
      const track = rawTrack as Record<string, unknown>;
      if (track.isNoneTrack || !track.ttDownloadables) continue;

      const lang = String(track.bcp47 ?? track.language ?? "")
        .trim()
        .toLowerCase();
      const rawType = String(
        track.rawTrackType ?? track.trackType ?? ""
      ).toLowerCase();
      const isForced = Boolean(
        track.isForcedNarrative || rawType.includes("forced")
      );
      const downloadables = track.ttDownloadables as Record<string, unknown>;

      for (const [profileName, profileObj] of Object.entries(downloadables)) {
        const urls = collectUrlsFromProfile(profileObj);
        for (const u of urls) {
          setUrlMeta(u, { movieId, lang, isForced });
          if (lang.startsWith("ja") && !isForced) {
            const idx = PROFILE_PRIORITY.indexOf(profileName);
            const prio = idx === -1 ? PROFILE_PRIORITY.length : idx;
            if (prio < bestJaPriority) {
              bestJaPriority = prio;
              bestJaUrl = u;
            }
          }
        }
      }
    }

    if (bestJaUrl) {
      const movieKey = movieId ?? "default";
      jaDownloadUrlByMovieId.set(movieKey, bestJaUrl);
      window.setTimeout(() => {
        void maybeFetchCatalogJapaneseTrack(movieId);
      }, 900);
    }
  }

  function scanObjectForTimedTextTracks(
    node: unknown,
    depth: number
  ): void {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        scanObjectForTimedTextTracks(item, depth + 1);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    if (Array.isArray(record.timedtexttracks)) {
      processTimedTextManifestNode(record);
    }
    for (const val of Object.values(record)) {
      if (val && typeof val === "object") {
        scanObjectForTimedTextTracks(val, depth + 1);
      }
    }
  }

  interface CadmiumPlayer {
    seek?: (ms: number) => void;
    getCurrentTime?: () => number;
    getDuration?: () => number;
    isPaused?: () => boolean;
    getMovieId?: () => string | number | null;
    isPlayingAd?: () => boolean;
    getTimedTextTrackList?: () => Array<Record<string, unknown>>;
    getTimedTextTrack?: () => Record<string, unknown> | null;
    setTimedTextTrack?: (track: Record<string, unknown>) => void;
  }

  function getCadmiumPlayer(expectedWatchId?: string | null): CadmiumPlayer | null {
    try {
      const nf = (window as unknown as Record<string, unknown>).netflix as
        | Record<string, unknown>
        | undefined;
      const appContext = nf?.appContext as Record<string, unknown> | undefined;
      const state = appContext?.state as Record<string, unknown> | undefined;
      const playerApp = state?.playerApp as Record<string, unknown> | undefined;
      const getAPI = playerApp?.getAPI as
        | (() => Record<string, unknown>)
        | undefined;
      const api = getAPI?.call(playerApp);
      const videoPlayer = api?.videoPlayer as
        | {
            getAllPlayerSessionIds?: () => string[];
            getVideoPlayerBySessionId?: (id: string) => CadmiumPlayer | null;
          }
        | undefined;
      if (
        !videoPlayer?.getAllPlayerSessionIds ||
        !videoPlayer?.getVideoPlayerBySessionId
      ) {
        return null;
      }
      const ids = videoPlayer.getAllPlayerSessionIds();
      if (!Array.isArray(ids) || ids.length === 0) return null;

      let newestWatchPlayer: CadmiumPlayer | null = null;
      let newestAnyPlayer: CadmiumPlayer | null = null;
      for (let i = ids.length - 1; i >= 0; i--) {
        const id = ids[i];
        if (typeof id !== "string") continue;
        const candidate = videoPlayer.getVideoPlayerBySessionId(id) ?? null;
        if (!candidate) continue;
        if (!newestAnyPlayer) newestAnyPlayer = candidate;
        if (id.startsWith("watch-")) {
          if (!newestWatchPlayer) newestWatchPlayer = candidate;
          if (expectedWatchId) {
            try {
              const rawMid = candidate.getMovieId?.();
              if (
                rawMid !== undefined &&
                rawMid !== null &&
                String(rawMid) === expectedWatchId
              ) {
                return candidate;
              }
            } catch {
              // Ignore getMovieId errors on inactive session
            }
          } else {
            return candidate;
          }
        }
      }

      return newestWatchPlayer ?? newestAnyPlayer;
    } catch {
      return null;
    }
  }

  let lastPostedSyncAt = 0;
  let lastPostedOffset = Number.NaN;
  let lastPostedIsAd = false;
  let lastPostedWatchId: string | null = null;

  function emitCadmiumTimeSync(force = false): void {
    const watchId = getCurrentWatchId();
    if (!watchId) return;

    const player = getCadmiumPlayer(watchId);
    const video = document.querySelector<HTMLVideoElement>(
      ".watch-video video, video"
    );

    const rawMs = player?.getCurrentTime?.();
    if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0) {
      return;
    }
    const cadmiumTimeSec = rawMs / 1000;
    const videoTimeSec =
      video && Number.isFinite(video.currentTime) ? video.currentTime : Number.NaN;

    if (
      cadmiumTimeSec <= 0 &&
      Number.isFinite(videoTimeSec) &&
      videoTimeSec >= 1.0
    ) {
      return;
    }

    const timelineOffset = Number.isFinite(videoTimeSec)
      ? cadmiumTimeSec - videoTimeSec
      : 0;

    let isAd = false;
    try {
      isAd = Boolean(
        player?.isPlayingAd?.() ||
          document.querySelector(
            '[data-uia="ads-info-marker"], .watch-video--ads-playing, [data-uia="ad-countdown"]'
          )
      );
    } catch {
      isAd = false;
    }

    let paused = video ? Boolean(video.paused) : false;
    try {
      const pPaused = player?.isPaused?.();
      if (typeof pPaused === "boolean") paused = pPaused;
    } catch {
      // Ignore Cadmium isPaused error
    }

    const playbackRate =
      video && Number.isFinite(video.playbackRate) && video.playbackRate > 0
        ? video.playbackRate
        : 1;

    let playerMovieId: string | null = null;
    try {
      const rawMovieId = player?.getMovieId?.();
      if (rawMovieId !== undefined && rawMovieId !== null) {
        playerMovieId = String(rawMovieId);
      }
    } catch {
      playerMovieId = null;
    }

    const now = performance.now();
    const offsetChanged =
      !Number.isFinite(lastPostedOffset) ||
      Math.abs(timelineOffset - lastPostedOffset) > 0.05;
    const adChanged = isAd !== lastPostedIsAd;
    const watchChanged = watchId !== lastPostedWatchId;
    const periodicDue = !paused && now - lastPostedSyncAt >= 250;

    if (!force && !offsetChanged && !adChanged && !watchChanged && !periodicDue) {
      return;
    }

    lastPostedSyncAt = now;
    lastPostedOffset = timelineOffset;
    lastPostedIsAd = isAd;
    lastPostedWatchId = watchId;

    try {
      window.postMessage(
        {
          source: MAIN_SOURCE,
          type: "time-sync",
          watchId,
          movieId: playerMovieId ?? watchId,
          currentTimeSec: cadmiumTimeSec,
          videoTimeSec: Number.isFinite(videoTimeSec) ? videoTimeSec : 0,
          timelineOffset,
          isAd,
          paused,
          playbackRate,
        },
        window.location.origin
      );
    } catch {
      // Ignore postMessage failure
    }
  }

  window.setInterval(() => {
    emitCadmiumTimeSync(false);
  }, 150);

  function pokeCadmiumJapaneseTrack(watchId: string | null): void {
    const key = watchId ?? "default";
    if (pokedMovies.has(key) || hasCapturedJapaneseForMovie(watchId)) {
      return;
    }
    const player = getCadmiumPlayer(watchId);
    if (
      !player?.getTimedTextTrackList ||
      !player?.getTimedTextTrack ||
      !player?.setTimedTextTrack
    ) {
      return;
    }

    try {
      const tracks = player.getTimedTextTrackList();
      if (!Array.isArray(tracks) || tracks.length === 0) return;

      const currentTrack = player.getTimedTextTrack();
      const isJa = (t: Record<string, unknown> | null): boolean => {
        if (!t || t.isNoneTrack) return false;
        const lang = String(t.bcp47 ?? t.language ?? "").toLowerCase();
        const rawType = String(t.rawTrackType ?? t.trackType ?? "").toLowerCase();
        const isForced = Boolean(
          t.isForcedNarrative || rawType.includes("forced")
        );
        return lang.startsWith("ja") && !isForced;
      };

      const targetJaTrack = isJa(currentTrack)
        ? currentTrack
        : tracks.find((t) => isJa(t)) ?? null;
      const noneTrack = tracks.find((t) => Boolean(t.isNoneTrack)) ?? null;

      if (!targetJaTrack) return;
      // Only re-trigger fetch if Japanese captions are already selected
      if (!isJa(currentTrack)) return;

      pokedMovies.add(key);
      if (noneTrack) {
        player.setTimedTextTrack(noneTrack);
        window.setTimeout(() => {
          try {
            player.setTimedTextTrack?.(targetJaTrack);
          } catch {
            // Ignore player teardown
          }
        }, 80);
      } else {
        player.setTimedTextTrack(targetJaTrack);
      }
    } catch {
      // Ignore Cadmium inspection errors
    }
  }

  // Hook 1: JSON.parse (captures timedtexttracks manifest metadata)
  const originalJsonParse = JSON.parse;
  JSON.parse = function patchedJsonParse(
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown
  ): unknown {
    const result = originalJsonParse.call(this, text, reviver);
    if (typeof text === "string" && text.includes("timedtexttracks")) {
      try {
        scanObjectForTimedTextTracks(result, 0);
      } catch {
        // Never break Netflix JSON parsing
      }
    }
    return result;
  };

  // Hook 2: window.fetch (captures non-DRM XML/WebVTT timedtext responses)
  const originalFetch = window.fetch.bind(window);

  async function maybeFetchCatalogJapaneseTrack(
    movieId: string | null
  ): Promise<void> {
    const watchMatch = /^\/watch\/(\d+)/.exec(window.location.pathname);
    if (!watchMatch) return;
    if (movieId && watchMatch[1] !== movieId) return;

    const key = movieId ?? "default";
    if (
      proactiveFetchedMovies.has(key) ||
      hasCapturedJapaneseForMovie(movieId)
    ) {
      return;
    }
    const targetUrl =
      jaDownloadUrlByMovieId.get(key) ??
      jaDownloadUrlByMovieId.get("default") ??
      null;
    if (!targetUrl) return;

    proactiveFetchedMovies.add(key);
    try {
      const resp = await originalFetch(targetUrl);
      if (!resp.ok) return;
      const buf = await resp.arrayBuffer();
      const text = extractTimedTextFromBytes(new Uint8Array(buf));
      if (text) {
        recordAndEmitPayload(targetUrl, text, {
          movieId,
          lang: "ja",
          isForced: false,
        });
      }
    } catch {
      // Ignore network/CORS errors on proactive fetch
    }
  }

  function isIgnoredContentType(ct: string | null): boolean {
    if (!ct) return false;
    const lower = ct.toLowerCase();
    return (
      lower.startsWith("video/") ||
      lower.startsWith("audio/") ||
      lower.startsWith("image/") ||
      lower.startsWith("font/") ||
      lower.startsWith("application/javascript") ||
      lower.startsWith("text/javascript") ||
      lower.startsWith("text/css")
    );
  }

  window.fetch = function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    const promise = originalFetch(input, init);
    promise.then(
      (resp) => {
        try {
          if (!resp || !resp.ok) return;
          const ct = resp.headers?.get("content-type") ?? null;
          if (isIgnoredContentType(ct)) return;
          const clRaw = resp.headers?.get("content-length");
          if (clRaw && Number(clRaw) > MAX_PAYLOAD_BYTES) return;

          const url =
            resp.url ||
            (typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url);

          void resp
            .clone()
            .arrayBuffer()
            .then((buf) => {
              const text = extractTimedTextFromBytes(new Uint8Array(buf));
              if (text) {
                recordAndEmitPayload(url, text);
              }
            })
            .catch(() => {});
        } catch {
          // Never interfere with app fetch
        }
      },
      () => {}
    );
    return promise;
  };

  // Hook 3: XMLHttpRequest.prototype.open & send
  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedXhrOpen(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null
  ): void {
    try {
      const resolvedUrl =
        typeof url === "string" ? url : url instanceof URL ? url.href : "";
      xhrUrlMap.set(this, resolvedUrl);
    } catch {
      // Ignore WeakMap errors
    }
    if (async === undefined) {
      originalXhrOpen.call(this, method, url, true);
    } else {
      originalXhrOpen.call(
        this,
        method,
        url,
        async,
        username ?? null,
        password ?? null
      );
    }
  };

  XMLHttpRequest.prototype.send = function patchedXhrSend(
    body?: Document | XMLHttpRequestBodyInit | null
  ): void {
    this.addEventListener("load", function onXhrLoad() {
      try {
        if (this.status < 200 || this.status >= 300) return;
        const ct = this.getResponseHeader("content-type");
        if (ct) {
          const lower = ct.toLowerCase();
          if (
            lower.startsWith("video/") ||
            lower.startsWith("audio/") ||
            lower.startsWith("image/")
          ) {
            return;
          }
        }
        const url = this.responseURL || xhrUrlMap.get(this) || "";
        const respType = this.responseType;

        if (respType === "" || respType === "text") {
          const text = this.responseText;
          if (
            typeof text === "string" &&
            text.length <= MAX_PAYLOAD_BYTES &&
            isTimedTextContent(text)
          ) {
            recordAndEmitPayload(url, text);
          }
        } else if (
          respType === "arraybuffer" &&
          this.response instanceof ArrayBuffer
        ) {
          if (this.response.byteLength <= MAX_PAYLOAD_BYTES) {
            const text = extractTimedTextFromBytes(
              new Uint8Array(this.response)
            );
            if (text) {
              recordAndEmitPayload(url, text);
            }
          }
        } else if (respType === "blob" && this.response instanceof Blob) {
          if (this.response.size <= MAX_PAYLOAD_BYTES) {
            void this.response
              .arrayBuffer()
              .then((buf) => {
                const text = extractTimedTextFromBytes(new Uint8Array(buf));
                if (text) {
                  recordAndEmitPayload(url, text);
                }
              })
              .catch(() => {});
          }
        }
      } catch {
        // Ignore XHR inspection errors
      }
    });

    originalXhrSend.call(this, body);
  };

  // Listen to requests from ISOLATED content script
  window.addEventListener("message", (event: MessageEvent) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      !event.data ||
      typeof event.data !== "object"
    ) {
      return;
    }

    const msg = event.data as Record<string, unknown>;
    if (msg.source !== ISOLATED_SOURCE) return;

    if (msg.type === "seek") {
      const timeSeconds = Number(msg.timeSeconds);
      if (!Number.isFinite(timeSeconds)) return;
      const targetMs = Math.max(0, Math.round(timeSeconds * 1000));
      const player = getCadmiumPlayer(getCurrentWatchId());
      if (player?.seek) {
        try {
          player.seek(targetMs);
          emitCadmiumTimeSync(true);
          window.setTimeout(() => emitCadmiumTimeSync(true), 60);
          return;
        } catch {
          // Fall back to HTMLVideoElement seek if Cadmium throws
        }
      }
      const video = document.querySelector<HTMLVideoElement>(
        ".watch-video video, video"
      );
      if (video) {
        video.currentTime = Math.max(0, timeSeconds);
      }
      emitCadmiumTimeSync(true);
      return;
    }

    if (msg.type === "request-subs") {
      const watchId =
        typeof msg.watchId === "string" && msg.watchId ? msg.watchId : null;

      emitCadmiumTimeSync(true);

      for (const payload of capturedPayloads) {
        const matchesWatch =
          !watchId ||
          payload.movieId === watchId ||
          (payload.movieId === null &&
            (!payload.capturedOnWatchId || payload.capturedOnWatchId === watchId));
        if (matchesWatch) {
          postTimedTextToIsolated(payload);
        }
      }

      if (!hasCapturedJapaneseForMovie(watchId)) {
        const movieKey = watchId ?? "default";
        if (
          jaDownloadUrlByMovieId.has(movieKey) ||
          jaDownloadUrlByMovieId.has("default")
        ) {
          void maybeFetchCatalogJapaneseTrack(watchId);
        } else {
          pokeCadmiumJapaneseTrack(watchId);
        }
      }
    }
  });
})();

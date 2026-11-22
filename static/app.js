(() => {
  "use strict";

  const state = {
    book: null,
    books: [],
    currentPage: 1,
    isFlipping: false,
    soundEnabled: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    isDragging: false,
    dragStartX: 0,
    dragStartY: 0,
    uploadMode: "pdf",
    leftPanel: null,
    rightPanelOpen: false,
    audioCtx: null,
    pinMode: false,
    pendingPin: null, // { page, x, y }
    readerName: localStorage.getItem("vb_reader_name") || "Dan",
    followSync: false,
    readers: {},
    syncTimer: null,
  };

  const el = (id) => document.getElementById(id);

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const box = el("app-toast");
    if (!box) return;
    box.textContent = msg;
    box.classList.toggle("is-error", Boolean(isError));
    box.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.add("hidden"), 4500);
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function isSingleMode() {
    return window.innerWidth < 820;
  }

  function isSameSpread(a, b) {
    return Boolean(a && b && a.left === b.left && a.right === b.right);
  }

  function getSpreadForPage(pageNum, total) {
    if (total <= 0) return { left: null, right: null, single: true };
    const p = Math.max(1, Math.min(pageNum, total));
    if (isSingleMode()) {
      return { left: null, right: p, single: true };
    }
    if (p === 1) {
      return { left: null, right: 1, single: true };
    }
    if (p === total && total % 2 === 0) {
      return { left: total, right: null, single: true };
    }
    const left = p % 2 === 0 ? p : p - 1;
    const right = left + 1 <= total ? left + 1 : null;
    return { left, right, single: right === null };
  }

  function playFlipSound(intensity = 1) {
    if (!state.soundEnabled || prefersReducedMotion()) return;
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      if (!state.audioCtx) state.audioCtx = new AudioContext();
      const ctx = state.audioCtx;
      if (ctx.state === "suspended") ctx.resume();

      const now = ctx.currentTime;
      const gainScale = Math.max(0.45, Math.min(1.15, intensity));

      // Layer 1: Warm 170gsm cotton-linen paper fiber rustle
      const dur = 0.165;
      const sampleRate = ctx.sampleRate;
      const buffer = ctx.createBuffer(1, Math.floor(sampleRate * dur), sampleRate);
      const data = buffer.getChannelData(0);
      let pink = 0;
      for (let i = 0; i < data.length; i++) {
        const t = i / data.length;
        const white = Math.random() * 2 - 1;
        pink = 0.82 * pink + 0.18 * white;
        const env = Math.pow(Math.sin(t * Math.PI), 0.75) * (1 - 0.35 * t);
        data[i] = pink * env * 0.28 * gainScale;
      }

      const noise = ctx.createBufferSource();
      noise.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.setValueAtTime(1680, now);
      filter.frequency.exponentialRampToValueAtTime(440, now + dur);
      filter.Q.value = 0.95;

      noise.connect(filter);
      filter.connect(ctx.destination);
      noise.start(now);

      // Layer 2: Subtle air-cushion settle whisper near page landing
      const settleOsc = ctx.createOscillator();
      const settleGain = ctx.createGain();
      settleOsc.type = "sine";
      settleOsc.frequency.setValueAtTime(135, now + 0.09);
      settleOsc.frequency.exponentialRampToValueAtTime(58, now + 0.21);
      settleGain.gain.setValueAtTime(0.0001, now + 0.09);
      settleGain.gain.linearRampToValueAtTime(0.018 * gainScale, now + 0.115);
      settleGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      settleOsc.connect(settleGain);
      settleGain.connect(ctx.destination);
      settleOsc.start(now + 0.09);
      settleOsc.stop(now + 0.23);
    } catch {
      // Ignore browser autoplay restrictions
    }
  }

  function updateHash() {
    if (!state.book) return;
    const hash = `#book=${encodeURIComponent(state.book.id)}&page=${state.currentPage}`;
    if (window.location.hash !== hash) {
      history.replaceState(null, "", hash);
    }
  }

  function parseHash() {
    const raw = window.location.hash.replace(/^#/, "");
    const params = new URLSearchParams(raw);
    return {
      bookId: params.get("book"),
      page: parseInt(params.get("page") || "1", 10) || 1,
    };
  }

  function applyZoomTransform() {
    const layer = el("book-pan-layer");
    layer.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
    layer.classList.toggle("is-zoomed", state.zoom > 1);

    const zoomPill = el("zoom-pill");
    const zoomReset = el("btn-zoom-reset");
    if (state.zoom > 1) {
      zoomPill.classList.remove("hidden");
      zoomReset.textContent = `${Math.round(state.zoom * 100)}% (Reset)`;
    } else {
      zoomPill.classList.add("hidden");
    }

    el("icon-zoom-in").classList.toggle("hidden", state.zoom >= 2.2);
    el("icon-zoom-out").classList.toggle("hidden", state.zoom < 2.2);
    if (typeof showZoomHud === "function") showZoomHud(state.zoom);
  }

  function resetZoom() {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoomTransform();
  }

  function cycleZoom() {
    if (state.zoom === 1) state.zoom = 1.65;
    else if (state.zoom < 2.2) state.zoom = 2.3;
    else {
      resetZoom();
      return;
    }
    applyZoomTransform();
  }

  function syncHardcoverBoard(spread, flipAmount = 0) {
    const coverFrame = el("book-cover-frame");
    const dropShadow = el("flip-drop-shadow");
    const singleMobile = isSingleMode();

    let boardLeft = "0%";
    let boardRight = "0%";
    let shadowLeft = "4%";
    let shadowRight = "4%";

    if (!singleMobile) {
      if (!spread.left && spread.right) {
        boardLeft = "50%";
        shadowLeft = "52%";
      } else if (spread.left && !spread.right) {
        boardRight = "50%";
        shadowRight = "52%";
      }
    }

    coverFrame.style.setProperty("--board-left", boardLeft);
    coverFrame.style.setProperty("--board-right", boardRight);
    coverFrame.style.setProperty("--board-opacity", "1");

    if (dropShadow) {
      dropShadow.classList.remove("hidden");
      dropShadow.style.setProperty("--shadow-left", shadowLeft);
      dropShadow.style.setProperty("--shadow-right", shadowRight);
      dropShadow.style.setProperty("--shadow-scale", (1 - flipAmount * 0.1).toFixed(3));
      dropShadow.style.setProperty("--shadow-alpha", (0.88 - flipAmount * 0.24).toFixed(3));
    }
  }

  function updatePaperStacks(spread, total) {
    const coverFrame = el("book-cover-frame");
    const stackLeft = el("stack-left");
    const stackRight = el("stack-right");

    const isCover = Boolean(spread.single);
    coverFrame.classList.toggle("is-cover", isCover);

    if (isSingleMode()) {
      stackLeft.classList.add("hidden");
      stackRight.classList.add("hidden");
      return;
    }

    const leftRatio = spread.left ? (spread.left - 1) / Math.max(1, total - 1) : 0;
    const rightRatio = spread.right ? (total - spread.right) / Math.max(1, total - 1) : 0;

    if (spread.left && leftRatio > 0.02) {
      stackLeft.classList.remove("hidden");
      stackLeft.style.width = `${Math.round(3 + leftRatio * 11)}px`;
    } else {
      stackLeft.classList.add("hidden");
    }

    if (spread.right && rightRatio > 0.02) {
      stackRight.classList.remove("hidden");
      stackRight.style.width = `${Math.round(3 + rightRatio * 11)}px`;
    } else {
      stackRight.classList.add("hidden");
    }
  }

  function renderPagePins(spread) {
    const leftLayer = el("pins-left");
    const rightLayer = el("pins-right");
    leftLayer.innerHTML = "";
    rightLayer.innerHTML = "";
    if (!state.book) return;

    const notes = state.book.notes || [];
    notes.forEach((note, idx) => {
      if (note.x == null || note.y == null) return;
      let targetLayer = null;
      if (spread.left === note.page) targetLayer = leftLayer;
      else if (spread.right === note.page) targetLayer = rightLayer;
      if (!targetLayer) return;

      const pin = document.createElement("button");
      pin.type = "button";
      const isHermes = (note.author || "").toLowerCase().startsWith("hermes") || (note.author || "").toLowerCase().includes("ai");
      pin.className = "page-pin" + (isHermes ? " hermes" : "");
      pin.style.left = `${note.x}%`;
      pin.style.top = `${note.y}%`;
      pin.title = `${note.author || "Reader"}: ${note.text}`;
      pin.setAttribute("aria-label", `Pin ${idx + 1} by ${note.author || "Reader"} on page ${note.page}`);
      pin.innerHTML = `<span>${idx + 1}</span>`;
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleNotesPanel(true);
      });
      targetLayer.appendChild(pin);
    });
  }

  const CANVAS_PAD = 80;

  function getCoverShiftPercent(spread) {
    if (isSingleMode()) return 0;
    if (!spread.left && spread.right) return -25;
    if (spread.left && !spread.right) return 25;
    return 0;
  }

  function getNextTargetPage() {
    if (!state.book) return 1;
    const total = state.book.page_count;
    if (isSingleMode()) return Math.min(total, state.currentPage + 1);
    const curSpread = getSpreadForPage(state.currentPage, total);
    if (!curSpread.right) return state.currentPage;
    return Math.min(total, curSpread.right + 1);
  }

  function getPrevTargetPage() {
    if (!state.book) return 1;
    const total = state.book.page_count;
    if (isSingleMode()) return Math.max(1, state.currentPage - 1);
    const curSpread = getSpreadForPage(state.currentPage, total);
    if (!curSpread.left) return state.currentPage;
    return Math.max(1, curSpread.left - 1);
  }

  function canTurnNext() {
    if (!state.book) return false;
    const total = state.book.page_count;
    const cur = getSpreadForPage(state.currentPage, total);
    const nxt = getSpreadForPage(getNextTargetPage(), total);
    return !isSameSpread(cur, nxt);
  }

  function canTurnPrev() {
    if (!state.book) return false;
    const total = state.book.page_count;
    const cur = getSpreadForPage(state.currentPage, total);
    const prv = getSpreadForPage(getPrevTargetPage(), total);
    return !isSameSpread(cur, prv);
  }

  function renderBookSpread() {
    if (!state.book) return;
    const total = state.book.page_count;
    const spread = getSpreadForPage(state.currentPage, total);

    const coverFrame = el("book-cover-frame");
    const container = el("book-container");
    const leftSlot = el("page-left-slot");
    const rightSlot = el("page-right-slot");
    const spine = el("book-spine");
    const imgLeft = el("img-left");
    const imgRight = el("img-right");

    const singleMobile = isSingleMode();
    const isSingleSpread = Boolean(spread.single) || singleMobile;

    container.classList.toggle("single-cover", Boolean(spread.single) && singleMobile);
    container.classList.toggle("single-mode", singleMobile);
    container.classList.toggle("is-single-spread", isSingleSpread);

    const shiftPct = getCoverShiftPercent(spread);
    coverFrame.style.transform = shiftPct !== 0 ? `translateX(${shiftPct}%)` : "translateX(0%)";

    if (singleMobile) {
      leftSlot.classList.add("hidden");
      leftSlot.classList.remove("empty-slot");
      rightSlot.classList.remove("hidden", "empty-slot");
      const activePage = spread.right || spread.left || 1;
      imgRight.src = state.book.pages[activePage - 1].image_url;
    } else {
      leftSlot.classList.remove("hidden");
      rightSlot.classList.remove("hidden");
      if (spread.left) {
        imgLeft.src = state.book.pages[spread.left - 1].image_url;
        leftSlot.classList.remove("empty-slot");
      } else {
        imgLeft.src = state.book.pages[0].image_url;
        leftSlot.classList.add("empty-slot");
      }

      if (spread.right) {
        imgRight.src = state.book.pages[spread.right - 1].image_url;
        rightSlot.classList.remove("empty-slot");
      } else {
        imgRight.src = state.book.pages[0].image_url;
        rightSlot.classList.add("empty-slot");
      }
    }

    // Keep spine width constant in desktop layout; toggle visibility via class
    spine.classList.remove("hidden");
    spine.classList.toggle("is-spine-hidden", !(spread.left && spread.right) || singleMobile);

    updatePaperStacks(spread, total);
    syncHardcoverBoard(spread, 0);
    renderPagePins(spread);

    const noPrev = !canTurnPrev();
    const noNext = !canTurnNext();
    el("page-input").value = String(state.currentPage);
    el("page-total").textContent = `/ ${total}`;
    el("btn-first").disabled = noPrev;
    el("btn-prev").disabled = noPrev;
    el("btn-next").disabled = noNext;
    el("btn-last").disabled = noNext;

    const activePages = new Set([spread.left, spread.right].filter(Boolean));
    document.querySelectorAll(".thumb-item").forEach((node) => {
      const p = Number(node.dataset.page);
      node.classList.toggle("active", activePages.has(p));
    });

    const noteSelect = el("note-page-select");
    if (noteSelect && noteSelect.options.length === total) {
      noteSelect.value = String(state.currentPage);
    }

    const announce = el("sr-page-announce");
    if (announce) {
      announce.textContent = spread.left && spread.right
        ? `Pages ${spread.left} and ${spread.right} of ${total}`
        : `Page ${spread.right || spread.left || state.currentPage} of ${total}`;
    }

    updateHash();
    pushSessionHeartbeat();
    if (typeof syncEditorialDock === "function") syncEditorialDock(state.currentPage, total);
    if (typeof renderAiContextChips === "function") renderAiContextChips(state.currentPage);
  }

  const imgCache = new Map();

  function getCachedImage(pageNum) {
    if (!state.book || !pageNum || pageNum < 1 || pageNum > state.book.page_count) return null;
    const url = state.book.pages[pageNum - 1].image_url;
    if (imgCache.has(url)) return imgCache.get(url);
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    imgCache.set(url, img);
    return img;
  }

  function preloadNearbyImages() {
    if (!state.book) return;
    for (let p = Math.max(1, state.currentPage - 3); p <= Math.min(state.book.page_count, state.currentPage + 4); p++) {
      getCachedImage(p);
    }
  }

  function getFoldThemePalette() {
    const isLamp = document.documentElement.dataset.theme === "lamp";
    if (isLamp) {
      return {
        isLamp: true,
        paperFill: "#f2e8d9",
        paperBackTint: "rgba(242, 230, 210, 0.94)",
        lampTintOverlay: "rgba(42, 28, 12, 0.055)",
        shadowUmbra: "rgba(8, 5, 3, 0.48)",
        shadowMid: "rgba(12, 8, 4, 0.20)",
        shadowZero: "rgba(12, 8, 4, 0)",
        flapDarkEdge: "rgba(18, 12, 6, 0.28)",
        flapSpecular: "rgba(255, 236, 202, 0.50)",
        flapSpecularZero: "rgba(255, 236, 202, 0)",
        flapBellyShade: "rgba(18, 12, 6, 0.09)",
        flapSpineTip: "rgba(18, 12, 6, 0.24)",
        creaseStroke: "rgba(255, 240, 214, 0.72)",
        gutterOuter: "rgba(10, 6, 3, 0)",
        gutterMid: "rgba(10, 6, 3, 0.24)",
        gutterCore: "rgba(5, 3, 2, 0.42)",
        gutterHighlight: "rgba(255, 235, 200, 0.14)",
      };
    }
    return {
      isLamp: false,
      paperFill: "#fffdfa",
      paperBackTint: "rgba(252, 248, 241, 0.95)",
      lampTintOverlay: null,
      shadowUmbra: "rgba(42, 28, 16, 0.34)",
      shadowMid: "rgba(42, 28, 16, 0.12)",
      shadowZero: "rgba(42, 28, 16, 0)",
      flapDarkEdge: "rgba(42, 28, 16, 0.20)",
      flapSpecular: "rgba(255, 254, 250, 0.68)",
      flapSpecularZero: "rgba(255, 254, 250, 0)",
      flapBellyShade: "rgba(42, 28, 16, 0.06)",
      flapSpineTip: "rgba(42, 28, 16, 0.17)",
      creaseStroke: "rgba(255, 252, 245, 0.90)",
      gutterOuter: "rgba(42, 28, 16, 0)",
      gutterMid: "rgba(42, 28, 16, 0.14)",
      gutterCore: "rgba(32, 20, 12, 0.28)",
      gutterHighlight: "rgba(255, 255, 255, 0.24)",
    };
  }

  function constrainFoldPoint(px, py, spineX, cy, pageW, pageH) {
    let x = px;
    let y = py;
    // Constraint 1: distance from near spine corner (spineX, cy) <= pageW
    const dx1 = x - spineX;
    const dy1 = y - cy;
    const d1 = Math.hypot(dx1, dy1);
    if (d1 > pageW && d1 > 0.001) {
      x = spineX + (dx1 / d1) * pageW;
      y = cy + (dy1 / d1) * pageW;
    }
    // Constraint 2: distance from far spine corner (spineX, farY) <= hypot(pageW, pageH)
    const farY = cy === 0 ? pageH : 0;
    const maxDiag = Math.hypot(pageW, pageH);
    const dx2 = x - spineX;
    const dy2 = y - farY;
    const d2 = Math.hypot(dx2, dy2);
    if (d2 > maxDiag && d2 > 0.001) {
      x = spineX + (dx2 / d2) * maxDiag;
      y = farY + (dy2 / d2) * maxDiag;
    }
    return { x, y };
  }

  function setupRetinaCanvas(canvas, totalW, totalH) {
    const dpr = Math.min(2.25, window.devicePixelRatio || 1);
    const pad2 = CANVAS_PAD * 2;
    const targetW = Math.round((totalW + pad2) * dpr);
    const targetH = Math.round((totalH + pad2) * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d", { alpha: true });
    ctx.setTransform(dpr, 0, 0, dpr, CANVAS_PAD * dpr, CANVAS_PAD * dpr);
    return { ctx, dpr };
  }

  // Analytical soft edge ambient shadow (replaces expensive Gaussian ctx.shadowBlur at 60-120fps)
  function drawAnalyticalPageDropShadow(ctx, x, y, w, h, pal) {
    const spread = 18;
    // Bottom penumbra
    const bGrad = ctx.createLinearGradient(0, y + h, 0, y + h + spread);
    bGrad.addColorStop(0, "rgba(38, 25, 14, 0.18)");
    bGrad.addColorStop(0.45, "rgba(38, 25, 14, 0.06)");
    bGrad.addColorStop(1, pal.shadowZero);
    ctx.fillStyle = bGrad;
    ctx.fillRect(x + 2, y + h, w - 4, spread);

    // Outer side penumbra
    const lGrad = ctx.createLinearGradient(x, 0, x - 12, 0);
    lGrad.addColorStop(0, "rgba(38, 25, 14, 0.11)");
    lGrad.addColorStop(1, pal.shadowZero);
    ctx.fillStyle = lGrad;
    ctx.fillRect(x - 12, y + 2, 12, h - 2);

    const rGrad = ctx.createLinearGradient(x + w, 0, x + w + 12, 0);
    rGrad.addColorStop(0, "rgba(38, 25, 14, 0.11)");
    rGrad.addColorStop(1, pal.shadowZero);
    ctx.fillStyle = rGrad;
    ctx.fillRect(x + w, y + 2, 12, h - 2);
  }

  function drawCurvedBackPage(ctx, img, ghostImg, localX, localY, w, h, flipProgress, pal) {
    ctx.fillStyle = pal.paperFill;
    ctx.fillRect(localX, localY, w, h);

    // Single-page mobile reverse side: warm cotton paper with subtle 5% reverse ink bleed-through
    if (!img && ghostImg && ghostImg.complete && ghostImg.naturalWidth > 0) {
      ctx.save();
      ctx.globalAlpha = 0.055;
      ctx.translate(localX + w, localY);
      ctx.scale(-1, 1);
      ctx.drawImage(ghostImg, 0, 0, w, h);
      ctx.restore();
      ctx.fillStyle = pal.paperBackTint;
      ctx.fillRect(localX, localY, w, h);
      return;
    }

    if (!img || !img.complete || img.naturalWidth === 0) return;

    // Bell-shaped arch: 0px at lift-off (0) AND 0px at flat landing (1) -> zero 14px DOM handoff snap!
    const archBell = Math.sin(Math.max(0, Math.min(1, flipProgress)) * Math.PI);
    const archAmp = 12.5 * archBell;

    if (archAmp < 0.35) {
      ctx.drawImage(img, localX, localY, w, h);
    } else {
      const strips = 24;
      const natW = img.naturalWidth;
      const natH = img.naturalHeight;
      const stripW = w / strips;
      const srcStripW = natW / strips;

      for (let i = 0; i < strips; i++) {
        const t = (i + 0.5) / strips;
        const curveOffsetY = -Math.sin(t * Math.PI) * archAmp;
        const sx = i * srcStripW;
        const sw = Math.min(natW - sx, srcStripW + 0.65);
        const dx = localX + i * stripW;
        ctx.drawImage(img, sx, 0, sw, natH, dx, localY + curveOffsetY, stripW + 0.65, h);
      }
    }

    if (pal.lampTintOverlay) {
      ctx.fillStyle = pal.lampTintOverlay;
      ctx.fillRect(localX, localY, w, h);
    }
  }

  function drawPaperFoldFrame(ctx, cfg) {
    const {
      foldSide, // "right-to-left" | "left-to-right"
      totalW,
      totalH,
      pageW,
      spineX,
      ox,
      cy,
      px,
      py,
      frontImg,
      backImg,
      underImg,
      staticImg,
      isSingle,
    } = cfg;

    const pal = getFoldThemePalette();
    const dpr = Math.min(2.25, window.devicePixelRatio || 1);
    const setWorldTransform = () => {
      ctx.setTransform(dpr, 0, 0, dpr, CANVAS_PAD * dpr, CANVAS_PAD * dpr);
    };

    setWorldTransform();
    ctx.clearRect(-CANVAS_PAD, -CANVAS_PAD, totalW + CANVAS_PAD * 2, totalH + CANVAS_PAD * 2);

    const drawPageOrPaper = (img, x, y, w, h, withShadow = false) => {
      if (withShadow) drawAnalyticalPageDropShadow(ctx, x, y, w, h, pal);
      ctx.fillStyle = pal.paperFill;
      ctx.fillRect(x, y, w, h);
      if (img && img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, x, y, w, h);
      }
      if (pal.lampTintOverlay) {
        ctx.fillStyle = pal.lampTintOverlay;
        ctx.fillRect(x, y, w, h);
      }
    };

    const isRTLFold = foldSide === "right-to-left";
    const pageStartX = isSingle ? 0 : isRTLFold ? spineX : 0;

    // 1. Static opposite page on desktop spreads
    if (!isSingle && staticImg) {
      const oppX = isRTLFold ? 0 : spineX;
      drawPageOrPaper(staticImg, oppX, 0, pageW, totalH, true);
    }

    const vx = ox - px;
    const vy = cy - py;
    const dist = Math.hypot(vx, vy);
    const flipProgress = Math.min(1, Math.max(0, dist / Math.max(1, pageW * 2)));
    const flipSin = Math.sin(flipProgress * Math.PI);

    // Update table contact shadow without invalidating CSS vars on #book-cover-frame subtree
    const dropShadow = el("flip-drop-shadow");
    if (dropShadow) {
      dropShadow.style.setProperty("--shadow-scale", (1 - flipSin * 0.1).toFixed(3));
      dropShadow.style.setProperty("--shadow-alpha", (0.88 - flipSin * 0.24).toFixed(3));
    }

    if (dist < 1.2) {
      drawPageOrPaper(frontImg, pageStartX, 0, pageW, totalH, true);
      return;
    }

    const mx = (ox + px) * 0.5;
    const my = (cy + py) * 0.5;
    const nx = vx / dist; // Unit normal pointing toward original outer corner O
    const ny = vy / dist;
    const tx = -ny;
    const ty = nx;
    const BIG = Math.max(totalW, totalH) * 3;

    const l1x = mx - tx * BIG;
    const l1y = my - ty * BIG;
    const l2x = mx + tx * BIG;
    const l2y = my + ty * BIG;

    // 2. Unpeeled portion of frontImg (-n side of fold line)
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(l1x, l1y);
    ctx.lineTo(l2x, l2y);
    ctx.lineTo(l2x - nx * BIG, l2y - ny * BIG);
    ctx.lineTo(l1x - nx * BIG, l1y - ny * BIG);
    ctx.closePath();
    ctx.clip();
    drawPageOrPaper(frontImg, pageStartX, 0, pageW, totalH, true);

    // Subtle upward convexity highlight just ahead of the fold crease on frontImg
    const preRollW = Math.min(34, dist * 0.22);
    if (preRollW > 3) {
      const preGrad = ctx.createLinearGradient(mx, my, mx - nx * preRollW, my - ny * preRollW);
      preGrad.addColorStop(0, "rgba(38, 25, 14, 0.08)");
      preGrad.addColorStop(0.45, pal.flapSpecularZero);
      preGrad.addColorStop(1, pal.flapSpecularZero);
      ctx.fillStyle = preGrad;
      ctx.fillRect(pageStartX, 0, pageW, totalH);
    }
    ctx.restore();

    // 3. Peeled region (+n side of fold line): reveal underImg + soft analytical cast shadow
    if (underImg) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(pageStartX, 0, pageW, totalH);
      ctx.clip();

      ctx.beginPath();
      ctx.moveTo(l1x, l1y);
      ctx.lineTo(l2x, l2y);
      ctx.lineTo(l2x + nx * BIG, l2y + ny * BIG);
      ctx.lineTo(l1x + nx * BIG, l1y + ny * BIG);
      ctx.closePath();
      ctx.clip();

      drawPageOrPaper(underImg, pageStartX, 0, pageW, totalH, !isSingle);

      // Taper under-page shadow to 0 as flip finishes so landing has zero shadow pop
      const settleFade = 1 - Math.pow(flipProgress, 3.2);
      const underShadowW = Math.min(108, dist * 0.48) * (0.35 + 0.65 * flipSin);
      if (underShadowW > 2 && settleFade > 0.01) {
        ctx.save();
        ctx.globalAlpha = settleFade;
        const uGrad = ctx.createLinearGradient(mx, my, mx + nx * underShadowW, my + ny * underShadowW);
        uGrad.addColorStop(0, pal.shadowUmbra);
        uGrad.addColorStop(0.38, pal.shadowMid);
        uGrad.addColorStop(1, pal.shadowZero);
        ctx.fillStyle = uGrad;
        ctx.fillRect(pageStartX, 0, pageW, totalH);
        ctx.restore();
      }
      ctx.restore();
    }

    // 4. Folded backside flap (-n side of fold line)
    // In single-page mode, smoothly tuck/fade the leaf once it folds past the left spine (px < 0)
    let flapAlpha = 1;
    if (isSingle && px < 0) {
      flapAlpha = Math.max(0, 1 - Math.pow(Math.min(1, -px / Math.max(1, pageW * 0.92)), 1.6));
    }

    if (flapAlpha > 0.005) {
      ctx.save();
      ctx.globalAlpha = flapAlpha;
      ctx.beginPath();
      ctx.moveTo(l1x, l1y);
      ctx.lineTo(l2x, l2y);
      ctx.lineTo(l2x - nx * BIG, l2y - ny * BIG);
      ctx.lineTo(l1x - nx * BIG, l1y - ny * BIG);
      ctx.closePath();
      ctx.clip();

      const theta = isRTLFold
        ? Math.atan2(cy - py, ox - px)
        : Math.atan2(cy - py, px - ox);
      const rotAngle = isRTLFold ? 2 * theta : -2 * theta;
      const localX = isRTLFold ? 0 : -pageW;
      const localY = -cy;

      // 4a. Analytical cast shadow ahead of the lifted flap's outer edges (0 Gaussian blur cost!)
      const liftShadowSpan = Math.min(34, 6 + flipSin * 28);
      if (liftShadowSpan > 2) {
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(rotAngle);
        const leadX = isRTLFold ? localX : localX + pageW;
        const dirSign = isRTLFold ? -1 : 1;
        const edgeGrad = ctx.createLinearGradient(leadX, 0, leadX + dirSign * liftShadowSpan, 0);
        edgeGrad.addColorStop(0, pal.shadowMid);
        edgeGrad.addColorStop(1, pal.shadowZero);
        ctx.fillStyle = edgeGrad;
        ctx.fillRect(
          isRTLFold ? leadX - liftShadowSpan : leadX,
          localY,
          liftShadowSpan,
          totalH
        );

        const tipY = cy === 0 ? localY : localY + totalH;
        const tipSign = cy === 0 ? -1 : 1;
        const tipGrad = ctx.createLinearGradient(0, tipY, 0, tipY + tipSign * (liftShadowSpan * 0.75));
        tipGrad.addColorStop(0, pal.shadowMid);
        tipGrad.addColorStop(1, pal.shadowZero);
        ctx.fillStyle = tipGrad;
        ctx.fillRect(
          localX,
          cy === 0 ? tipY - liftShadowSpan * 0.75 : tipY,
          pageW,
          liftShadowSpan * 0.75
        );
        ctx.restore();
      }

      // 4b. Reflected sheet clipped & strip-warped with bell-curve arch
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(rotAngle);
      ctx.beginPath();
      ctx.rect(localX, localY, pageW, totalH);
      ctx.clip();

      drawCurvedBackPage(ctx, backImg, frontImg, localX, localY, pageW, totalH, flipProgress, pal);

      // 4c. Cylindrical paper-roll specular sheen & belly shading
      setWorldTransform();
      const shadeIntensity = Math.min(1, (1 - Math.pow(flipProgress, 4)) * 1.08);
      if (shadeIntensity > 0.01) {
        const flapSpan = Math.max(26, dist * 0.54);
        const fGrad = ctx.createLinearGradient(mx, my, mx - nx * flapSpan, my - ny * flapSpan);
        fGrad.addColorStop(0, pal.flapDarkEdge);
        fGrad.addColorStop(0.13, pal.flapSpecular);
        fGrad.addColorStop(0.44, pal.flapSpecularZero);
        fGrad.addColorStop(0.84, pal.flapBellyShade);
        fGrad.addColorStop(1, pal.flapSpineTip);
        ctx.globalAlpha = flapAlpha * shadeIntensity;
        ctx.fillStyle = fGrad;
        ctx.fillRect(-CANVAS_PAD, -CANVAS_PAD, totalW + CANVAS_PAD * 2, totalH + CANVAS_PAD * 2);
      }

      // 4d. Crisp warm paper-thickness rim highlight along the fold crease
      ctx.globalAlpha = flapAlpha * Math.min(1, flipSin * 1.6);
      ctx.strokeStyle = pal.creaseStroke;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.moveTo(l1x, l1y);
      ctx.lineTo(l2x, l2y);
      ctx.stroke();

      ctx.restore(); // end sheet rect clip
      ctx.restore(); // end -n half-plane clip
    }

    // 5. Warm editorial book-gutter crease shadow when both sides are occupied
    if (!isSingle && ((staticImg && underImg) || (staticImg && dist > pageW * 0.25) || (underImg && dist > pageW * 0.35))) {
      const gutterAlpha = (!staticImg || !underImg)
        ? (staticImg ? 1 - flipProgress : flipProgress)
        : 1;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, gutterAlpha));
      const sGrad = ctx.createLinearGradient(spineX - 28, 0, spineX + 28, 0);
      sGrad.addColorStop(0, pal.gutterOuter);
      sGrad.addColorStop(0.35, "rgba(38, 25, 14, 0.05)");
      sGrad.addColorStop(0.485, pal.gutterMid);
      sGrad.addColorStop(0.5, pal.gutterCore);
      sGrad.addColorStop(0.515, pal.gutterHighlight);
      sGrad.addColorStop(0.66, "rgba(38, 25, 14, 0.05)");
      sGrad.addColorStop(1, pal.gutterOuter);
      ctx.fillStyle = sGrad;
      ctx.fillRect(spineX - 28, 0, 56, totalH);
      ctx.restore();
    }
  }

  function prepareFoldConfig(direction, targetPage, cornerV = "bottom") {
    const total = state.book.page_count;
    const prevSpread = getSpreadForPage(state.currentPage, total);
    const nextSpread = getSpreadForPage(targetPage, total);

    const container = el("book-container");
    const coverFrame = el("book-cover-frame");
    const rect = container.getBoundingClientRect();
    const coverRect = coverFrame.getBoundingClientRect();

    const totalW = Math.max(260, Math.round(rect.width));
    const totalH = Math.max(320, Math.round(rect.height));
    const coverFrameW = Math.max(totalW, Math.round(coverRect.width));
    const isSingle = isSingleMode();
    const pageW = isSingle ? totalW : Math.round(totalW / 2);
    const cy = cornerV === "top" ? 0 : totalH;

    // Single-page mobile mode: true left-spine LTR physics!
    // - "next": current page peels right-to-left off [0, pageW] revealing targetPage underneath.
    // - "prev": targetPage pulls back left-to-right from left spine (x=0) over current page.
    if (isSingle) {
      const curNum = prevSpread.right || prevSpread.left || state.currentPage;
      const tgtNum = nextSpread.right || nextSpread.left || targetPage;
      const isNext = direction === "next";
      return {
        direction,
        foldSide: "right-to-left",
        targetPage,
        totalW,
        totalH,
        coverFrameW,
        pageW,
        spineX: 0,
        ox: pageW,
        cy,
        isSingle: true,
        isCoverTransition: false,
        prevSpread,
        nextSpread,
        startShiftPct: 0,
        endShiftPct: 0,
        naturalStartX: isNext ? pageW - 20 : -Math.round(pageW * 0.78),
        naturalEndX: isNext ? -pageW : pageW,
        cancelEndX: isNext ? pageW : -pageW,
        frontImg: getCachedImage(isNext ? curNum : tgtNum),
        backImg: null, // Rendered as warm translucent reverse stock with faint bleed-through
        underImg: getCachedImage(isNext ? tgtNum : curNum),
        staticImg: null,
      };
    }

    const foldSide = direction === "next" ? "right-to-left" : "left-to-right";
    const spineX = pageW;
    const ox = direction === "next" ? totalW : 0;

    const frontPageNum = direction === "next"
      ? (prevSpread.right || prevSpread.left)
      : (prevSpread.left || prevSpread.right);
    const backPageNum = direction === "next"
      ? (nextSpread.left || nextSpread.right)
      : (nextSpread.right || nextSpread.left);
    const underPageNum = direction === "next" ? nextSpread.right : nextSpread.left;
    const staticPageNum = direction === "next" ? prevSpread.left : prevSpread.right;

    return {
      direction,
      foldSide,
      targetPage,
      totalW,
      totalH,
      coverFrameW,
      pageW,
      spineX,
      ox,
      cy,
      isSingle: false,
      isCoverTransition: Boolean(prevSpread.single || nextSpread.single),
      prevSpread,
      nextSpread,
      startShiftPct: getCoverShiftPercent(prevSpread),
      endShiftPct: getCoverShiftPercent(nextSpread),
      naturalStartX: direction === "next" ? totalW - 22 : 22,
      naturalEndX: direction === "next" ? 0 : totalW,
      cancelEndX: ox,
      frontImg: getCachedImage(frontPageNum),
      backImg: getCachedImage(backPageNum),
      underImg: getCachedImage(underPageNum),
      staticImg: getCachedImage(staticPageNum),
    };
  }

  function updateBoardDuringTransition(cfg, progress) {
    const coverFrame = el("book-cover-frame");
    if (cfg.isSingle) return;
    if (!cfg.isCoverTransition) {
      coverFrame.style.setProperty("--board-left", "0%");
      coverFrame.style.setProperty("--board-right", "0%");
      coverFrame.style.setProperty("--board-opacity", "1");
      return;
    }
    // Smoothly fade hardcover board in at landing when opening cover, or fade out early when closing
    const prevFull = !cfg.prevSpread.single;
    const nextFull = !cfg.nextSpread.single;
    if (!prevFull && nextFull) {
      coverFrame.style.setProperty("--board-left", "0%");
      coverFrame.style.setProperty("--board-right", "0%");
      const alpha = Math.max(0, Math.min(1, (progress - 0.72) / 0.28));
      coverFrame.style.setProperty("--board-opacity", alpha.toFixed(3));
    } else if (prevFull && !nextFull) {
      coverFrame.style.setProperty("--board-left", "0%");
      coverFrame.style.setProperty("--board-right", "0%");
      const alpha = Math.max(0, Math.min(1, 1 - progress / 0.28));
      coverFrame.style.setProperty("--board-opacity", alpha.toFixed(3));
    } else {
      coverFrame.style.setProperty("--board-opacity", "0");
    }
  }

  function runReducedMotionTurn(targetPage) {
    const container = el("book-container");
    state.currentPage = targetPage;
    renderBookSpread();
    container.classList.remove("is-crossfading");
    void container.offsetWidth;
    container.classList.add("is-crossfading");
    setTimeout(() => container.classList.remove("is-crossfading"), 180);
  }

  // Unified rAF transition runner supporting click-turns, velocity-continuous drag handoffs, AND cancel spring-backs
  function animateFoldTransition(cfg, opts = {}) {
    const {
      startPos = null,
      startShift = null,
      isCancel = false,
      releaseVelocity = 0, // px/ms magnitude
    } = opts;

    const canvas = el("fold-canvas");
    const coverFrame = el("book-cover-frame");
    const { ctx } = setupRetinaCanvas(canvas, cfg.totalW, cfg.totalH);

    coverFrame.classList.add("is-folding", "is-js-animating");
    coverFrame.classList.toggle("is-cover-transition", cfg.isCoverTransition);
    canvas.classList.remove("hidden");
    state.isFlipping = true;

    if (!isCancel) {
      playFlipSound(startPos ? Math.min(1.2, 0.75 + releaseVelocity * 0.35) : 1);
    }

    const sX = startPos ? startPos.x : cfg.naturalStartX;
    const sY = startPos ? startPos.y : (cfg.cy === 0 ? 16 : cfg.totalH - 16);
    const eX = isCancel ? cfg.cancelEndX : cfg.naturalEndX;
    const eY = cfg.cy;

    const sShift = startShift != null ? startShift : cfg.startShiftPct;
    const eShift = isCancel ? cfg.startShiftPct : cfg.endShiftPct;

    const fullSpan = Math.max(1, cfg.pageW * 2);
    const remRatio = Math.min(1, Math.hypot(eX - sX, eY - sY) / fullSpan);

    let duration;
    if (isCancel) {
      duration = Math.max(170, Math.min(310, Math.round(160 + remRatio * 210)));
    } else if (startPos) {
      const velBoost = Math.min(140, releaseVelocity * 95);
      duration = Math.max(190, Math.round(210 + remRatio * 260 - velBoost));
    } else {
      duration = cfg.isCoverTransition ? 620 : 540;
    }

    // Scale vertical arch proportionally to remaining travel so near-complete drags never spike upward
    const archScale = isCancel ? remRatio * 0.35 : (startPos ? Math.pow(remRatio, 0.85) : 1);
    const maxArch = cfg.totalH * 0.135 * archScale;
    const t0 = performance.now();

    function stepFrame(now) {
      const raw = Math.min(1, (now - t0) / duration);

      // Drag handoff / cancel uses immediate non-zero initial velocity (1 - (1 - t)^3.1);
      // Click-initiated flip uses gentle corner pickup + long air-cushioned paper settle.
      let ease;
      if (startPos || isCancel) {
        ease = 1 - Math.pow(1 - raw, 3.1);
      } else {
        const u = Math.pow(raw, 1.55);
        ease = 1 - Math.pow(1 - u, 2.75);
      }

      const curX = sX + (eX - sX) * ease;
      const archLift = (cfg.cy === 0 ? 1 : -1) * Math.sin(raw * Math.PI) * maxArch;
      const curY = sY + (eY - sY) * ease + archLift;

      const curShift = sShift + (eShift - sShift) * ease;
      coverFrame.style.transform = `translateX(${curShift.toFixed(3)}%)`;

      const overallProg = isCancel
        ? (1 - ease) * (1 - remRatio)
        : (1 - remRatio) + remRatio * ease;
      updateBoardDuringTransition(cfg, overallProg);

      const clampedPt = constrainFoldPoint(curX, curY, cfg.spineX, cfg.cy, cfg.pageW, cfg.totalH);
      drawPaperFoldFrame(ctx, { ...cfg, px: clampedPt.x, py: clampedPt.y });

      if (raw < 1) {
        requestAnimationFrame(stepFrame);
      } else {
        if (!isCancel) {
          state.currentPage = cfg.targetPage;
        }
        coverFrame.classList.remove("is-folding", "is-cover-transition");
        canvas.classList.add("hidden");
        renderBookSpread();
        requestAnimationFrame(() => coverFrame.classList.remove("is-js-animating"));
        state.isFlipping = false;
        preloadNearbyImages();
      }
    }

    requestAnimationFrame(stepFrame);
  }

  function animateFlip(direction, targetPage, startPos = null, cornerV = "bottom", handoffOpts = {}) {
    if (!state.book || state.isFlipping) return;
    const total = state.book.page_count;
    const clamped = Math.max(1, Math.min(targetPage, total));

    const prevSpread = getSpreadForPage(state.currentPage, total);
    const nextSpread = getSpreadForPage(clamped, total);

    // If target page is already visible on the current 2-page spread, update state without a phantom flip
    if (isSameSpread(prevSpread, nextSpread)) {
      if (state.currentPage !== clamped) {
        state.currentPage = clamped;
        renderBookSpread();
      }
      return;
    }

    preloadNearbyImages();

    if (prefersReducedMotion()) {
      runReducedMotionTurn(clamped);
      return;
    }

    const cfg = prepareFoldConfig(direction, clamped, cornerV);
    animateFoldTransition(cfg, {
      startPos,
      startShift: handoffOpts.startShift ?? null,
      releaseVelocity: handoffOpts.releaseVelocity ?? 0,
      isCancel: false,
    });
  }

  function goNext() {
    if (!state.book || !canTurnNext()) return;
    animateFlip("next", getNextTargetPage());
  }

  function goPrev() {
    if (!state.book || !canTurnPrev()) return;
    animateFlip("prev", getPrevTargetPage());
  }

  function jumpToPage(pageNum) {
    if (!state.book) return;
    const total = state.book.page_count;
    const target = Math.max(1, Math.min(pageNum, total));
    if (target === state.currentPage) return;

    const curSpread = getSpreadForPage(state.currentPage, total);
    const tgtSpread = getSpreadForPage(target, total);
    if (isSameSpread(curSpread, tgtSpread)) {
      state.currentPage = target;
      renderBookSpread();
      return;
    }

    const dir = target > state.currentPage ? "next" : "prev";
    animateFlip(dir, target);
  }

  // Spring-damped Corner Peek, 1:1 Coupled Cover Drag, & Left-Spine Mobile Gestures
  function setupDragToFlip() {
    const rightZone = document.querySelector(".click-zone-right");
    const leftZone = document.querySelector(".click-zone-left");
    const canvas = el("fold-canvas");
    const coverFrame = el("book-cover-frame");

    // Shared spring-lerped hover peek state (desktop only, coalesced to 1 rAF loop)
    const peek = {
      active: false,
      closing: false,
      rafId: 0,
      cfg: null,
      ctx: null,
      curX: 0,
      curY: 0,
      targetX: 0,
      targetY: 0,
    };

    function stopHoverPeekImmediate() {
      if (peek.rafId) cancelAnimationFrame(peek.rafId);
      peek.rafId = 0;
      peek.active = false;
      peek.closing = false;
      peek.cfg = null;
      if (!state.isFlipping) {
        coverFrame.classList.remove("is-folding", "is-cover-transition", "is-js-animating");
        canvas.classList.add("hidden");
        if (state.book) {
          syncHardcoverBoard(getSpreadForPage(state.currentPage, state.book.page_count), 0);
        }
      }
    }

    function stepHoverPeek() {
      peek.rafId = 0;
      if (state.isFlipping || !peek.cfg || !peek.ctx) {
        stopHoverPeekImmediate();
        return;
      }

      const ease = peek.closing ? 0.28 : 0.22;
      peek.curX += (peek.targetX - peek.curX) * ease;
      peek.curY += (peek.targetY - peek.curY) * ease;

      const distToRest = Math.hypot(peek.cfg.ox - peek.curX, peek.cfg.cy - peek.curY);
      if (peek.closing && distToRest < 1.6) {
        stopHoverPeekImmediate();
        return;
      }

      const pt = constrainFoldPoint(peek.curX, peek.curY, peek.cfg.spineX, peek.cfg.cy, peek.cfg.pageW, peek.cfg.totalH);
      drawPaperFoldFrame(peek.ctx, { ...peek.cfg, px: pt.x, py: pt.y });

      if (Math.hypot(peek.targetX - peek.curX, peek.targetY - peek.curY) > 0.35 || peek.closing) {
        peek.rafId = requestAnimationFrame(stepHoverPeek);
      }
    }

    function releaseHoverPeekSmooth() {
      if (!peek.active || !peek.cfg || state.isFlipping) return;
      peek.closing = true;
      peek.targetX = peek.cfg.ox;
      peek.targetY = peek.cfg.cy;
      if (!peek.rafId) peek.rafId = requestAnimationFrame(stepHoverPeek);
    }

    function attachDrag(zone, direction) {
      if (!zone) return;

      zone.addEventListener("pointermove", (e) => {
        if (
          isSingleMode() ||
          prefersReducedMotion() ||
          state.pinMode ||
          state.zoom > 1 ||
          state.isFlipping ||
          !state.book ||
          e.buttons !== 0 ||
          e.pointerType === "touch"
        ) {
          return;
        }
        if (direction === "next" && !canTurnNext()) return;
        if (direction === "prev" && !canTurnPrev()) return;

        const rect = el("book-container").getBoundingClientRect();
        const relY = e.clientY - rect.top;
        const cornerZoneH = Math.min(115, rect.height * 0.24);
        const isTopCorner = relY < cornerZoneH;
        const isBottomCorner = rect.height - relY < cornerZoneH;

        if (!isTopCorner && !isBottomCorner) {
          releaseHoverPeekSmooth();
          return;
        }

        const cornerV = isTopCorner ? "top" : "bottom";
        const targetPage = direction === "next" ? getNextTargetPage() : getPrevTargetPage();

        if (!peek.active || peek.cfg?.direction !== direction || peek.cfg?.cy !== (cornerV === "top" ? 0 : Math.round(rect.height))) {
          preloadNearbyImages();
          const cfg = prepareFoldConfig(direction, targetPage, cornerV);
          const { ctx } = setupRetinaCanvas(canvas, cfg.totalW, cfg.totalH);
          peek.cfg = cfg;
          peek.ctx = ctx;
          peek.curX = cfg.ox;
          peek.curY = cfg.cy;
          peek.active = true;
          coverFrame.classList.add("is-folding");
          coverFrame.classList.toggle("is-cover-transition", cfg.isCoverTransition);
          updateBoardDuringTransition(cfg, 0.02);
          canvas.classList.remove("hidden");
        }

        peek.closing = false;
        const proximity = isTopCorner
          ? 1 - Math.max(0, relY) / cornerZoneH
          : 1 - Math.max(0, rect.height - relY) / cornerZoneH;
        const curlDepth = 26 + proximity * 28;
        peek.targetX = direction === "next" ? peek.cfg.totalW - curlDepth : curlDepth;
        peek.targetY = isTopCorner ? curlDepth * 0.82 : peek.cfg.totalH - curlDepth * 0.82;

        if (!peek.rafId) peek.rafId = requestAnimationFrame(stepHoverPeek);
      });

      zone.addEventListener("pointerleave", () => {
        releaseHoverPeekSmooth();
      });

      zone.addEventListener("pointerdown", (e) => {
        if (isSingleMode()) return;
        if (state.pinMode || state.zoom > 1 || state.isFlipping || !state.book) return;
        if (direction === "next" && !canTurnNext()) return;
        if (direction === "prev" && !canTurnPrev()) return;

        const targetPage = direction === "next" ? getNextTargetPage() : getPrevTargetPage();
        const baseRect = el("book-container").getBoundingClientRect();
        const cornerV = (e.clientY - baseRect.top) < baseRect.height * 0.35 ? "top" : "bottom";

        if (prefersReducedMotion()) {
          runReducedMotionTurn(targetPage);
          return;
        }

        const initialPeekPt = peek.active && peek.cfg?.direction === direction
          ? { x: peek.curX, y: peek.curY }
          : null;
        stopHoverPeekImmediate();

        try {
          if (e.pointerId != null) zone.setPointerCapture(e.pointerId);
        } catch {}

        preloadNearbyImages();
        const cfg = prepareFoldConfig(direction, targetPage, cornerV);
        const { ctx } = setupRetinaCanvas(canvas, cfg.totalW, cfg.totalH);

        const startClientX = e.clientX;
        const startClientY = e.clientY;
        let moved = false;
        let dragRaf = 0;
        let pendingEv = null;
        let curShift = cfg.startShiftPct;

        const screenStartCornerX = baseRect.left + cfg.ox;
        const coverDeltaPx = ((cfg.endShiftPct - cfg.startShiftPct) / 100) * cfg.coverFrameW;
        const screenEndCornerX = baseRect.left + coverDeltaPx + cfg.naturalEndX;
        const screenSpan = Math.max(120, Math.abs(screenEndCornerX - screenStartCornerX));

        let lastPt = initialPeekPt || {
          x: direction === "next" ? cfg.totalW - 26 : 26,
          y: cornerV === "top" ? 24 : cfg.totalH - 24,
        };

        const samples = [{ x: e.clientX, t: performance.now() }];

        const renderDragFrame = () => {
          dragRaf = 0;
          if (!pendingEv) return;
          const ev = pendingEv;

          const rawScreenProg = direction === "next"
            ? (screenStartCornerX - ev.clientX) / screenSpan
            : (ev.clientX - screenStartCornerX) / screenSpan;
          const dragProg = Math.max(0, Math.min(1, rawScreenProg));

          curShift = cfg.startShiftPct + (cfg.endShiftPct - cfg.startShiftPct) * dragProg;
          coverFrame.style.transform = `translateX(${curShift.toFixed(3)}%)`;
          updateBoardDuringTransition(cfg, dragProg);

          const liveRectLeft = baseRect.left + ((curShift - cfg.startShiftPct) / 100) * cfg.coverFrameW;
          const localX = ev.clientX - liveRectLeft;
          const localY = ev.clientY - baseRect.top;

          lastPt = constrainFoldPoint(localX, localY, cfg.spineX, cfg.cy, cfg.pageW, cfg.totalH);
          drawPaperFoldFrame(ctx, { ...cfg, px: lastPt.x, py: lastPt.y });
        };

        const onMove = (ev) => {
          const now = performance.now();
          samples.push({ x: ev.clientX, t: now });
          while (samples.length > 6 && now - samples[0].t > 90) samples.shift();

          const dx = ev.clientX - startClientX;
          const dy = ev.clientY - startClientY;
          if (!moved && Math.hypot(dx, dy) < 5) return;

          if (!moved) {
            moved = true;
            coverFrame.classList.add("is-folding", "is-js-animating");
            coverFrame.classList.toggle("is-cover-transition", cfg.isCoverTransition);
            canvas.classList.remove("hidden");
            playFlipSound(0.55);
          }

          pendingEv = ev;
          if (!dragRaf) dragRaf = requestAnimationFrame(renderDragFrame);
        };

        const onUp = (ev) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          if (dragRaf) cancelAnimationFrame(dragRaf);
          try {
            if (ev.pointerId != null && zone.hasPointerCapture(ev.pointerId)) {
              zone.releasePointerCapture(ev.pointerId);
            }
          } catch {}

          if (!moved) {
            animateFlip(direction, targetPage, initialPeekPt, cornerV);
            return;
          }

          const now = performance.now();
          const first = samples[0];
          const dt = Math.max(1, now - first.t);
          const vxSigned = (ev.clientX - first.x) / dt;
          const forwardVel = direction === "next" ? -vxSigned : vxSigned;

          const foldTravel = Math.abs(cfg.ox - lastPt.x) / Math.max(1, cfg.pageW * 2);
          const shouldComplete =
            forwardVel > 0.38 ||
            (foldTravel > 0.20 && forwardVel > -0.22);

          if (shouldComplete) {
            animateFoldTransition(cfg, {
              startPos: lastPt,
              startShift: curShift,
              releaseVelocity: Math.max(0, forwardVel),
              isCancel: false,
            });
          } else {
            animateFoldTransition(cfg, {
              startPos: lastPt,
              startShift: curShift,
              releaseVelocity: Math.abs(forwardVel),
              isCancel: true,
            });
          }
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      });
    }

    attachDrag(rightZone, "next");
    attachDrag(leftZone, "prev");

    // Mobile Single-Page Mode (< 820px): True Left-Spine Swipe, Flick & Edge Tap
    const bookContainer = el("book-container");
    bookContainer.addEventListener("pointerdown", (e) => {
      if (!isSingleMode() || state.pinMode || state.zoom > 1 || state.isFlipping || !state.book) return;
      if (e.target.closest(".page-pin")) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const rect = bookContainer.getBoundingClientRect();
      const cornerV = (startY - rect.top) < rect.height * 0.35 ? "top" : "bottom";

      let direction = null;
      let cfg = null;
      let ctx = null;
      let lastPt = null;
      let dragRaf = 0;
      let pendingEv = null;
      const samples = [{ x: e.clientX, t: performance.now() }];

      try {
        if (e.pointerId != null) bookContainer.setPointerCapture(e.pointerId);
      } catch {}

      preloadNearbyImages();

      const renderMobileFrame = () => {
        dragRaf = 0;
        if (!pendingEv || !cfg || !ctx) return;
        const ev = pendingEv;
        const dx = ev.clientX - startX;
        const swipeSpan = Math.max(140, cfg.pageW * 0.92);

        let synthX;
        if (direction === "next") {
          const prog = Math.max(0.02, Math.min(0.96, -dx / swipeSpan));
          synthX = cfg.pageW - prog * (cfg.pageW * 2);
        } else {
          const prog = Math.max(0.04, Math.min(0.96, dx / swipeSpan));
          synthX = -cfg.pageW + prog * (cfg.pageW * 2);
        }

        const localY = Math.max(10, Math.min(cfg.totalH - 10, ev.clientY - rect.top));
        lastPt = constrainFoldPoint(synthX, localY, cfg.spineX, cfg.cy, cfg.pageW, cfg.totalH);
        drawPaperFoldFrame(ctx, { ...cfg, px: lastPt.x, py: lastPt.y });
      };

      const onMove = (ev) => {
        const now = performance.now();
        samples.push({ x: ev.clientX, t: now });
        while (samples.length > 6 && now - samples[0].t > 90) samples.shift();

        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (!direction) {
          if (Math.hypot(dx, dy) < 8) return;
          direction = dx < 0 ? "next" : "prev";
          if ((direction === "next" && !canTurnNext()) || (direction === "prev" && !canTurnPrev())) {
            direction = "blocked";
            return;
          }
          if (prefersReducedMotion()) {
            direction = "reduced";
            return;
          }
          const targetPage = direction === "next" ? getNextTargetPage() : getPrevTargetPage();
          cfg = prepareFoldConfig(direction, targetPage, cornerV);
          ctx = setupRetinaCanvas(canvas, cfg.totalW, cfg.totalH).ctx;
          coverFrame.classList.add("is-folding", "is-js-animating");
          canvas.classList.remove("hidden");
          playFlipSound(0.55);
        }

        if (direction === "blocked" || direction === "reduced" || !cfg) return;
        pendingEv = ev;
        if (!dragRaf) dragRaf = requestAnimationFrame(renderMobileFrame);
      };

      const onUp = (ev) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (dragRaf) cancelAnimationFrame(dragRaf);
        try {
          if (ev.pointerId != null && bookContainer.hasPointerCapture(ev.pointerId)) {
            bookContainer.releasePointerCapture(ev.pointerId);
          }
        } catch {}

        if (!direction) {
          const tapRelX = (ev.clientX - rect.left) / Math.max(1, rect.width);
          if (tapRelX < 0.35) goPrev();
          else goNext();
          return;
        }

        if (direction === "reduced") {
          const dx = ev.clientX - startX;
          if (dx < -35 && canTurnNext()) runReducedMotionTurn(getNextTargetPage());
          else if (dx > 35 && canTurnPrev()) runReducedMotionTurn(getPrevTargetPage());
          return;
        }

        if (direction === "blocked" || !cfg || !lastPt) {
          coverFrame.classList.remove("is-folding", "is-js-animating");
          canvas.classList.add("hidden");
          return;
        }

        const now = performance.now();
        const first = samples[0];
        const dt = Math.max(1, now - first.t);
        const vxSigned = (ev.clientX - first.x) / dt;
        const forwardVel = direction === "next" ? -vxSigned : vxSigned;
        const dx = ev.clientX - startX;
        const distThreshold = Math.min(58, cfg.pageW * 0.17);
        const passedDist = direction === "next" ? -dx > distThreshold : dx > distThreshold;

        const shouldComplete =
          forwardVel > 0.34 ||
          (passedDist && forwardVel > -0.20);

        animateFoldTransition(cfg, {
          startPos: lastPt,
          startShift: 0,
          releaseVelocity: Math.abs(forwardVel),
          isCancel: !shouldComplete,
        });
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  function renderThumbnails() {
    const grid = el("thumbs-grid");
    grid.innerHTML = "";
    if (!state.book) return;

    state.book.pages.forEach((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "thumb-item";
      btn.dataset.page = String(p.page);
      btn.innerHTML = `
        <img src="${p.thumb_url}" alt="Page ${p.page}" loading="lazy" />
        <div class="thumb-label">Page ${p.page}</div>
      `;
      btn.addEventListener("click", () => jumpToPage(p.page));
      grid.appendChild(btn);
    });
  }

  function renderNotes() {
    const list = el("notes-list");
    const badge = el("notes-badge");
    const select = el("note-page-select");
    if (document.activeElement && list.contains(document.activeElement) && document.activeElement.tagName === "INPUT") {
      return;
    }
    list.innerHTML = "";

    if (!state.book) return;

    if (select.options.length !== state.book.page_count) {
      select.innerHTML = "";
      for (let i = 1; i <= state.book.page_count; i++) {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = `Page ${i}`;
        select.appendChild(opt);
      }
    }
    select.value = String(state.pendingPin?.page || state.currentPage);

    const notes = state.book.notes || [];
    if (notes.length > 0) {
      badge.textContent = String(notes.length);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    renderPagePins(getSpreadForPage(state.currentPage, state.book.page_count));

    if (notes.length === 0) {
      list.innerHTML = '<div class="muted-note">No notes yet. Add one above or pin on a page!</div>';
      return;
    }

    notes.forEach((note, idx) => {
      const author = note.author || "Reader";
      const isHermes = author.toLowerCase().startsWith("hermes") || author.toLowerCase().includes("ai");
      const card = document.createElement("div");
      card.className = "note-card" + (isHermes ? " hermes" : "");
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.setAttribute("aria-label", `Note ${idx + 1} by ${author} on page ${note.page}`);
      card.innerHTML = `
        <div class="note-card-head">
          <span><span class="note-author-tag"></span>#${idx + 1} • Page ${note.page}${note.x != null ? " (Pinned)" : ""}</span>
          <button type="button" class="note-delete" title="Delete note">&times;</button>
        </div>
        <div class="note-card-body"></div>
        <div class="note-replies"></div>
        <form class="note-reply-form">
          <input type="text" placeholder="Reply..." required />
          <button type="submit">Send</button>
        </form>
      `;
      card.querySelector(".note-author-tag").textContent = author;
      card.querySelector(".note-card-body").textContent = note.text;

      const repliesBox = card.querySelector(".note-replies");
      const replies = note.replies || [];
      if (replies.length === 0) {
        repliesBox.classList.add("hidden");
      } else {
        replies.forEach((r) => {
          const item = document.createElement("div");
          item.className = "note-reply-item";
          item.innerHTML = `<strong></strong>: <span></span>`;
          item.querySelector("strong").textContent = r.author || "Reader";
          item.querySelector("span").textContent = r.text;
          repliesBox.appendChild(item);
        });
      }

      card.addEventListener("click", (e) => {
        if (e.target.closest(".note-delete") || e.target.closest(".note-reply-form")) return;
        jumpToPage(note.page);
      });
      card.addEventListener("keydown", (e) => {
        if (e.target.tagName === "INPUT" || e.target.tagName === "BUTTON") return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          jumpToPage(note.page);
        }
      });

      card.querySelector(".note-delete").addEventListener("click", async () => {
        try {
          const res = await fetch(`/api/books/${state.book.id}/notes/${note.id}`, { method: "DELETE" });
          if (res.ok) {
            const data = await res.json();
            state.book.notes = data.notes;
            renderNotes();
          } else {
            const err = await res.json().catch(() => ({}));
            showToast(err.error || "Failed to delete note", true);
          }
        } catch {
          showToast("Network error deleting note", true);
        }
      });

      card.querySelector(".note-reply-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = e.target.querySelector("input");
        const replyText = input.value.trim();
        if (!replyText) return;
        try {
          const res = await fetch(`/api/books/${state.book.id}/notes/${note.id}/replies`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ author: state.readerName, text: replyText }),
          });
          if (res.ok) {
            const data = await res.json();
            state.book.notes = data.notes;
            renderNotes();
          } else {
            const err = await res.json().catch(() => ({}));
            showToast(err.error || "Failed to save reply", true);
          }
        } catch {
          showToast("Network error saving reply", true);
        }
      });

      list.appendChild(card);
    });
  }

  async function pushSessionHeartbeat() {
    if (!state.book) return;
    try {
      await fetch(`/api/books/${state.book.id}/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reader: state.readerName, page: state.currentPage }),
      });
    } catch {
      // Ignore transient network errors
    }
  }

  async function pollSession() {
    if (!state.book || document.hidden) return;
    try {
      const res = await fetch(`/api/books/${state.book.id}/session`);
      if (!res.ok) return;
      const data = await res.json();
      state.readers = data.readers || {};

      const names = Object.keys(state.readers);
      el("collab-label").textContent = names.length > 1 ? `Co-Read (${names.length})` : "Co-Read";

      if (data.notes && JSON.stringify(data.notes) !== JSON.stringify(state.book.notes)) {
        state.book.notes = data.notes;
        renderNotes();
      }

      if (state.followSync) {
        const other = names.find((n) => n !== state.readerName);
        if (other && state.readers[other].page !== state.currentPage) {
          jumpToPage(state.readers[other].page);
        }
      }

      if (!el("modal-collab").classList.contains("hidden")) {
        renderActiveReaders();
      }
    } catch {
      // Ignore transient polling errors
    }
  }

  function renderActiveReaders() {
    const box = el("active-readers-list");
    box.innerHTML = "";
    const entries = Object.entries(state.readers);
    if (entries.length === 0) {
      box.innerHTML = '<div class="muted-note">Only you right now.</div>';
      return;
    }
    entries.forEach(([name, info]) => {
      const row = document.createElement("div");
      row.className = "library-item";
      row.innerHTML = `
        <div class="library-meta">
          <div class="library-title"></div>
          <div class="library-sub">Reading Page ${info.page}</div>
        </div>
        <button type="button" class="btn-ghost">Go to page</button>
      `;
      row.querySelector(".library-title").textContent = name === state.readerName ? `${name} (You)` : name;
      row.querySelector("button").addEventListener("click", () => {
        jumpToPage(info.page);
        el("modal-collab").classList.add("hidden");
      });
      box.appendChild(row);
    });
  }

  async function loadBook(bookId, initialPage = 1) {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}`);
    if (!res.ok) return false;
    state.book = await res.json();
    state.currentPage = Math.max(1, Math.min(initialPage, state.book.page_count));
    resetZoom();

    el("book-title").textContent = state.book.title;
    el("book-title").title = state.book.title;
    document.title = `${state.book.title} — Virtual Book`;

    renderThumbnails();
    renderNotes();
    renderBookSpread();
    imgCache.clear();
    preloadNearbyImages();
    return true;
  }

  async function refreshBookList() {
    const res = await fetch("/api/books");
    if (!res.ok) return;
    const data = await res.json();
    state.books = data.books || [];
  }

  function openLeftPanel(panelName) {
    const sidebar = el("left-sidebar");
    const isSame = state.leftPanel === panelName && !sidebar.classList.contains("hidden");
    if (isSame) {
      sidebar.classList.add("hidden");
      state.leftPanel = null;
      el("btn-thumbs").classList.remove("active");
      el("btn-search").classList.remove("active");
      return;
    }

    state.leftPanel = panelName;
    sidebar.classList.remove("hidden");
    el("panel-thumbs").classList.toggle("hidden", panelName !== "thumbs");
    el("panel-search").classList.toggle("hidden", panelName !== "search");
    el("left-sidebar-title").textContent = panelName === "thumbs" ? "Thumbnails" : "Search Book";
    el("btn-thumbs").classList.toggle("active", panelName === "thumbs");
    el("btn-search").classList.toggle("active", panelName === "search");

    if (panelName === "search") {
      setTimeout(() => el("search-input").focus(), 50);
    }
  }

  function toggleNotesPanel(forceOpen) {
    const sidebar = el("right-sidebar");
    const shouldOpen = typeof forceOpen === "boolean" ? forceOpen : sidebar.classList.contains("hidden");
    sidebar.classList.toggle("hidden", !shouldOpen);
    el("btn-notes").classList.toggle("active", shouldOpen);
    state.rightPanelOpen = shouldOpen;
    if (shouldOpen) {
      el("note-page-select").value = String(state.pendingPin?.page || state.currentPage);
    }
  }

  function setPinMode(enabled) {
    state.pinMode = enabled;
    el("btn-pin-mode").classList.toggle("active", enabled);
    el("pin-mode-label").textContent = enabled ? "Click page to pin..." : "Pin on page";
    el("page-left-slot").classList.toggle("pin-placing", enabled);
    el("page-right-slot").classList.toggle("pin-placing", enabled);
  }

  function renderLibraryModal() {
    const list = el("library-list");
    list.innerHTML = "";
    state.books.forEach((b) => {
      const item = document.createElement("div");
      item.className = "library-item" + (state.book && state.book.id === b.id ? " active" : "");
      item.innerHTML = `
        <div class="library-meta">
          <div class="library-title"></div>
          <div class="library-sub">${b.page_count} pages • ${b.source_type.toUpperCase()}</div>
        </div>
        <div class="library-actions">
          <button type="button" class="btn-solid btn-open">Open</button>
          ${b.id !== "demo-wellness-guide" ? '<button type="button" class="btn-ghost btn-del">Delete</button>' : ""}
        </div>
      `;
      item.querySelector(".library-title").textContent = b.title;
      const openFn = async () => {
        await loadBook(b.id, 1);
        el("modal-library").classList.add("hidden");
      };
      item.querySelector(".library-meta").addEventListener("click", openFn);
      item.querySelector(".btn-open").addEventListener("click", openFn);

      const delBtn = item.querySelector(".btn-del");
      if (delBtn) {
        delBtn.addEventListener("click", async () => {
          if (!confirm(`Delete "${b.title}"?`)) return;
          const res = await fetch(`/api/books/${b.id}`, { method: "DELETE" });
          if (res.ok) {
            await refreshBookList();
            if (state.book && state.book.id === b.id && state.books.length > 0) {
              await loadBook(state.books[0].id, 1);
            }
            renderLibraryModal();
          }
        });
      }
      list.appendChild(item);
    });
  }

  function setUploadMode(mode) {
    state.uploadMode = mode;
    el("tab-pdf").classList.toggle("active", mode === "pdf");
    el("tab-images").classList.toggle("active", mode === "images");
    const input = el("upload-file-input");
    input.value = "";
    if (mode === "pdf") {
      input.accept = ".pdf";
      input.multiple = false;
      el("dropzone-label").innerHTML = "<strong>Click to choose a PDF</strong> or drag and drop here";
      el("dropzone-sub").textContent = "Pages are rendered at high DPI with full-text search";
    } else {
      input.accept = "image/*";
      input.multiple = true;
      el("dropzone-label").innerHTML = "<strong>Click to choose page images</strong> or drag and drop here";
      el("dropzone-sub").textContent = "Select multiple PNG, JPG, or WebP files (sorted by filename)";
    }
  }

  function bindEvents() {
    el("btn-first").addEventListener("click", () => jumpToPage(1));
    el("btn-prev").addEventListener("click", goPrev);
    el("btn-next").addEventListener("click", goNext);
    el("btn-last").addEventListener("click", () => state.book && jumpToPage(state.book.page_count));
    setupDragToFlip();

    // Page Pin Placement
    el("btn-pin-mode").addEventListener("click", () => setPinMode(!state.pinMode));
    [
      { slotId: "page-left-slot", side: "left" },
      { slotId: "page-right-slot", side: "right" },
    ].forEach(({ slotId, side }) => {
      el(slotId).addEventListener("click", (e) => {
        if (!state.pinMode || !state.book) return;
        const spread = getSpreadForPage(state.currentPage, state.book.page_count);
        const pageNum = side === "left" ? spread.left : spread.right;
        if (!pageNum) return;

        const rect = el(slotId).getBoundingClientRect();
        const x = Math.round(((e.clientX - rect.left) / rect.width) * 1000) / 10;
        const y = Math.round(((e.clientY - rect.top) / rect.height) * 1000) / 10;

        state.pendingPin = { page: pageNum, x, y };
        setPinMode(false);
        el("pin-coords-hint").classList.remove("hidden");
        el("pin-coords-hint").textContent = `Pinning on Page ${pageNum} (${x}%, ${y}%)`;
        toggleNotesPanel(true);
        setTimeout(() => el("note-text").focus(), 50);
      });
    });

    el("page-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const val = parseInt(e.target.value, 10);
        if (!Number.isNaN(val)) jumpToPage(val);
        e.target.blur();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
      if (e.key === "ArrowRight") goNext();
      else if (e.key === "ArrowLeft") goPrev();
      else if (e.key === "Home") jumpToPage(1);
      else if (e.key === "End" && state.book) jumpToPage(state.book.page_count);
      else if (e.key === "Escape") {
        setPinMode(false);
        document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
        if (state.zoom > 1) resetZoom();
      }
    });

    el("btn-thumbs").addEventListener("click", () => openLeftPanel("thumbs"));
    el("btn-search").addEventListener("click", () => openLeftPanel("search"));
    el("close-left-sidebar").addEventListener("click", () => {
      el("left-sidebar").classList.add("hidden");
      state.leftPanel = null;
      el("btn-thumbs").classList.remove("active");
      el("btn-search").classList.remove("active");
    });

    el("btn-notes").addEventListener("click", () => toggleNotesPanel());
    el("btn-add-note-pill").addEventListener("click", () => {
      state.pendingPin = null;
      el("pin-coords-hint").classList.add("hidden");
      toggleNotesPanel(true);
      setTimeout(() => el("note-text").focus(), 50);
    });
    el("close-right-sidebar").addEventListener("click", () => toggleNotesPanel(false));
    el("btn-export-annotated").addEventListener("click", () => {
      if (state.book) {
        window.location.href = `/api/books/${state.book.id}/export-annotated-pdf`;
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pollSession();
    });

    window.__runAiPrompt = runAiCoReader;
    async function runAiCoReader(promptText) {
      if (!state.book) return;
      toggleNotesPanel(true);
      const chips = document.querySelectorAll(".btn-ai-chip");
      chips.forEach((c) => (c.disabled = true));
      try {
        const res = await fetch(`/api/books/${state.book.id}/ask-ai`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ page: state.currentPage, prompt: promptText }),
        });
        if (res.ok) {
          const data = await res.json();
          state.book.notes = data.notes;
          renderNotes();
        } else {
          const err = await res.json().catch(() => ({}));
          showToast(err.error || "AI summary could not be generated", true);
        }
      } catch {
        showToast("Network error contacting AI Co-Reader", true);
      } finally {
        chips.forEach((c) => (c.disabled = false));
      }
    }

    el("btn-ask-ai-pill").addEventListener("click", () => runAiCoReader("Key Clinical Takeaways"));
    document.querySelectorAll(".btn-ai-chip").forEach((chip) => {
      chip.addEventListener("click", () => runAiCoReader(chip.dataset.aiPrompt));
    });

    // Co-reading modal
    el("reader-name-input").value = state.readerName;
    el("btn-collab").addEventListener("click", () => {
      renderActiveReaders();
      el("modal-collab").classList.remove("hidden");
    });
    el("reader-name-input").addEventListener("change", (e) => {
      state.readerName = e.target.value.trim() || "Dan";
      localStorage.setItem("vb_reader_name", state.readerName);
      pushSessionHeartbeat();
    });
    el("follow-sync-checkbox").addEventListener("change", (e) => {
      state.followSync = e.target.checked;
    });

    el("search-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.book) return;
      const q = el("search-input").value.trim();
      const status = el("search-status");
      const resultsBox = el("search-results");
      resultsBox.innerHTML = "";
      if (!q) {
        status.textContent = "Type a keyword to search pages.";
        return;
      }
      status.textContent = "Searching...";
      const res = await fetch(`/api/books/${state.book.id}/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      const hits = data.results || [];
      status.textContent = hits.length ? `${hits.length} page(s) matched` : "No matches found.";
      hits.forEach((hit) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "search-hit";
        btn.innerHTML = `
          <div class="search-hit-page">Page ${hit.page}</div>
          <div class="search-hit-snippet"></div>
        `;
        btn.querySelector(".search-hit-snippet").textContent = hit.snippet;
        btn.addEventListener("click", () => jumpToPage(hit.page));
        resultsBox.appendChild(btn);
      });
    });

    el("note-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.book) return;
      const text = el("note-text").value.trim();
      const page = parseInt(el("note-page-select").value, 10) || state.currentPage;
      const author = el("note-author-select").value || state.readerName;
      if (!text) return;

      const payload = {
        page,
        author,
        text,
        x: state.pendingPin && state.pendingPin.page === page ? state.pendingPin.x : null,
        y: state.pendingPin && state.pendingPin.page === page ? state.pendingPin.y : null,
      };
      try {
        const res = await fetch(`/api/books/${state.book.id}/notes`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          const data = await res.json();
          state.book.notes = data.notes;
          state.pendingPin = null;
          el("pin-coords-hint").classList.add("hidden");
          el("note-text").value = "";
          renderNotes();
        } else {
          const err = await res.json().catch(() => ({}));
          showToast(err.error || "Failed to save note", true);
        }
      } catch {
        showToast("Network error saving note", true);
      }
    });

    el("btn-sound").addEventListener("click", () => {
      state.soundEnabled = !state.soundEnabled;
      el("icon-sound-on").classList.toggle("hidden", !state.soundEnabled);
      el("icon-sound-off").classList.toggle("hidden", state.soundEnabled);
      el("btn-sound").title = state.soundEnabled ? "Mute flip sound" : "Unmute flip sound";
    });

    el("btn-zoom").addEventListener("click", cycleZoom);
    el("btn-zoom-reset").addEventListener("click", resetZoom);
    el("book-container").addEventListener("dblclick", (e) => {
      if (e.target.closest(".click-zone") || state.pinMode) return;
      cycleZoom();
    });

    const panLayer = el("book-pan-layer");
    panLayer.addEventListener("mousedown", (e) => {
      if (state.zoom <= 1) return;
      state.isDragging = true;
      state.dragStartX = e.clientX - state.panX;
      state.dragStartY = e.clientY - state.panY;
      panLayer.classList.add("is-dragging");
    });
    window.addEventListener("mousemove", (e) => {
      if (!state.isDragging) return;
      state.panX = e.clientX - state.dragStartX;
      state.panY = e.clientY - state.dragStartY;
      panLayer.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
    });
    window.addEventListener("mouseup", () => {
      if (!state.isDragging) return;
      state.isDragging = false;
      panLayer.classList.remove("is-dragging");
    });

    // Touch pan when zoomed + 2-finger pinch-to-zoom for mobile/tablets
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    panLayer.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.hypot(dx, dy);
        pinchStartZoom = state.zoom;
      } else if (e.touches.length === 1 && state.zoom > 1) {
        state.isDragging = true;
        state.dragStartX = e.touches[0].clientX - state.panX;
        state.dragStartY = e.touches[0].clientY - state.panY;
      }
    }, { passive: true });
    panLayer.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && pinchStartDist > 0) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const scale = Math.hypot(dx, dy) / pinchStartDist;
        state.zoom = Math.max(1, Math.min(2.6, Number((pinchStartZoom * scale).toFixed(2))));
        panLayer.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
      } else if (e.touches.length === 1 && state.isDragging && state.zoom > 1) {
        state.panX = e.touches[0].clientX - state.dragStartX;
        state.panY = e.touches[0].clientY - state.dragStartY;
        panLayer.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
      }
    }, { passive: true });
    panLayer.addEventListener("touchend", () => {
      state.isDragging = false;
      pinchStartDist = 0;
    }, { passive: true });

    el("btn-fullscreen").addEventListener("click", () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => {});
      } else {
        document.exitFullscreen().catch(() => {});
      }
    });
    el("btn-print").addEventListener("click", () => window.print());
    el("btn-download").addEventListener("click", () => {
      if (state.book) window.location.href = state.book.download_url;
    });
    el("btn-share").addEventListener("click", () => {
      updateHash();
      el("share-url-input").value = window.location.href;
      el("share-copied-msg").classList.add("hidden");
      el("modal-share").classList.remove("hidden");
    });
    el("btn-copy-share").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(el("share-url-input").value);
        el("share-copied-msg").classList.remove("hidden");
      } catch {
        el("share-url-input").select();
      }
    });

    el("btn-library").addEventListener("click", async () => {
      await refreshBookList();
      renderLibraryModal();
      el("modal-library").classList.remove("hidden");
    });

    el("btn-upload").addEventListener("click", () => {
      el("upload-status").classList.add("hidden");
      el("upload-title").value = "";
      setUploadMode("pdf");
      el("modal-upload").classList.remove("hidden");
    });
    el("tab-pdf").addEventListener("click", () => setUploadMode("pdf"));
    el("tab-images").addEventListener("click", () => setUploadMode("images"));

    const dropzone = el("dropzone");
    const fileInput = el("upload-file-input");
    fileInput.addEventListener("change", () => {
      const lbl = el("dropzone-label");
      if (fileInput.files.length === 1) {
        lbl.textContent = `Selected: ${fileInput.files[0].name}`;
      } else if (fileInput.files.length > 1) {
        lbl.textContent = `Selected: ${fileInput.files.length} image files`;
      }
    });
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      if (e.dataTransfer.files.length > 0) {
        fileInput.files = e.dataTransfer.files;
        fileInput.dispatchEvent(new Event("change"));
      }
    });

    el("upload-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const files = fileInput.files;
      const status = el("upload-status");
      const btn = el("btn-submit-upload");

      if (!files || files.length === 0) {
        status.textContent = "Please choose file(s) first.";
        status.className = "upload-status error";
        return;
      }

      const formData = new FormData();
      formData.append("title", el("upload-title").value.trim());

      let endpoint = "/api/books/upload-pdf";
      if (state.uploadMode === "pdf") {
        formData.append("file", files[0]);
      } else {
        endpoint = "/api/books/upload-images";
        Array.from(files).forEach((f) => formData.append("files", f));
      }

      btn.disabled = true;
      status.textContent = "Converting pages... this may take a few seconds.";
      status.className = "upload-status";

      try {
        const res = await fetch(endpoint, { method: "POST", body: formData });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Upload failed");

        await refreshBookList();
        await loadBook(data.id, 1);
        el("modal-upload").classList.add("hidden");
      } catch (err) {
        status.textContent = err.message;
        status.className = "upload-status error";
      } finally {
        btn.disabled = false;
      }
    });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        el(btn.dataset.closeModal).classList.add("hidden");
      });
    });

    window.addEventListener("resize", renderBookSpread);
  }

  let zoomHudTimer = null;
  function showZoomHud(scale) {
    const hud = el("zoom-hud");
    const val = el("zoom-hud-val");
    if (!hud || !val) return;
    val.textContent = `${Math.round(scale * 100)}%`;
    hud.classList.add("is-on");
    clearTimeout(zoomHudTimer);
    zoomHudTimer = setTimeout(() => hud.classList.remove("is-on"), 1400);
  }

  function syncEditorialDock(page, total) {
    const range = el("page-range");
    const cur = el("dock-pg-cur");
    const tot = el("dock-pg-tot");
    const dPrev = el("dock-prev");
    const dNext = el("dock-next");
    if (!range) return;
    range.max = String(Math.max(1, total));
    range.value = String(page);
    const pct = total > 1 ? ((page - 1) / (total - 1)) * 100 : 100;
    range.style.setProperty("--p", `${pct}%`);
    if (cur) cur.textContent = String(page);
    if (tot) tot.textContent = String(total);
    if (dPrev) dPrev.disabled = page <= 1;
    if (dNext) dNext.disabled = page >= total;
  }

  const PAGE_AI_CHIPS = {
    1: [
      { label: "เจ็บไหม?", prompt: "เจาะชิ้นเนื้อเต้านมเจ็บไหม และฉีดยาชาช่วยอย่างไร" },
      { label: "ใช้เวลานานเท่าไร?", prompt: "ขั้นตอนทั้งหมดใช้เวลากี่นาที และกลับบ้านได้เลยไหม" },
      { label: "ส่วนใหญ่เป็นเนื้อร้ายไหม?", prompt: "โอกาสที่ก้อนจะไม่ใช่เนื้อร้ายมีมากน้อยแค่ไหน" },
    ],
    2: [
      { label: "ต้องงดน้ำ-อาหารไหม?", prompt: "ก่อนมาตรวจต้องงดน้ำและอาหารหรือไม่" },
      { label: "ยาละลายลิ่มเลือด", prompt: "ถ้าทานยาละลายลิ่มเลือดหรือวิตามินต้องทำอย่างไร" },
      { label: "วันตรวจแต่งตัวอย่างไร?", prompt: "วันมาตรวจควรเตรียมเสื้อผ้าหรือ Sports Bra อย่างไร" },
    ],
    3: [
      { label: "เสียงคลิกคืออะไร?", prompt: "เสียงคลิกเบาๆ ระหว่างเก็บชิ้นเนื้อคืออะไร น่ากลัวไหม" },
      { label: "วางคลิปไทเทเนียม?", prompt: "คลิปไทเทเนียมจิ๋ว 2 มม. ปลอดภัยไหม และใช้ทำอะไร" },
      { label: "ต้องเย็บแผลไหม?", prompt: "แผลขนาด 2-3 มม. ต้องเย็บแผลหรือไม่" },
    ],
    4: [
      { label: "อาบน้ำได้เมื่อไร?", prompt: "หลังเจาะชิ้นเนื้อกี่ชั่วโมงจึงจะอาบน้ำได้" },
      { label: "ปวดกินยาอะไรได้บ้าง?", prompt: "หลังตรวจทานยาแก้ปวดตัวไหนได้ และห้ามทานยาอะไร" },
      { label: "อาการที่ต้องรีบพบแพทย์", prompt: "อาการผิดปกติแบบไหนที่ต้องติดต่อโรงพยาบาลทันที" },
    ],
  };

  function renderAiContextChips(page) {
    const box = el("ai-context-chips");
    if (!box) return;
    box.innerHTML = "";
    const chips = PAGE_AI_CHIPS[page] || PAGE_AI_CHIPS[1];
    chips.forEach((c) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ai-context-chip";
      btn.textContent = c.label;
      btn.addEventListener("click", () => {
        const presetBtn = document.querySelector(`[data-ai-prompt]`);
        if (typeof window.__runAiPrompt === "function") {
          window.__runAiPrompt(c.prompt);
        } else if (presetBtn) {
          el("note-text").value = c.prompt;
        }
      });
      box.appendChild(btn);
    });
  }

  function initEditorialUX() {
    // 1. Reading-Lamp Mode
    const lampBtn = el("btn-lamp");
    const applyTheme = (theme) => {
      if (theme === "lamp") {
        document.documentElement.dataset.theme = "lamp";
        if (lampBtn) lampBtn.setAttribute("aria-pressed", "true");
      } else {
        delete document.documentElement.dataset.theme;
        if (lampBtn) lampBtn.setAttribute("aria-pressed", "false");
      }
    };
    try {
      applyTheme(localStorage.getItem("vb_theme") || "");
    } catch (_) {}
    if (lampBtn) {
      lampBtn.addEventListener("click", () => {
        const next = document.documentElement.dataset.theme === "lamp" ? "" : "lamp";
        applyTheme(next);
        try { localStorage.setItem("vb_theme", next); } catch (_) {}
      });
    }

    // 2. Floating Dock Scrubber
    const range = el("page-range");
    const peek = el("scrubber-peek");
    const dPrev = el("dock-prev");
    const dNext = el("dock-next");
    if (dPrev) dPrev.addEventListener("click", () => el("btn-prev").click());
    if (dNext) dNext.addEventListener("click", () => el("btn-next").click());
    if (range) {
      range.addEventListener("input", (e) => {
        const p = Number(e.target.value);
        const total = state.book ? state.book.page_count : 1;
        const pct = total > 1 ? ((p - 1) / (total - 1)) * 100 : 100;
        range.style.setProperty("--p", `${pct}%`);
        if (peek && state.book && state.book.pages[p - 1]) {
          peek.querySelector("img").src = state.book.pages[p - 1].thumb_url || state.book.pages[p - 1].image_url;
          peek.querySelector("span").textContent = `Page ${p}`;
          peek.classList.remove("hidden");
        }
      });
      range.addEventListener("change", (e) => {
        if (peek) peek.classList.add("hidden");
        jumpToPage(Number(e.target.value));
      });
    }

    // 3. Zoom HUD controls
    const zOut = el("zoom-hud-out");
    const zIn = el("zoom-hud-in");
    const zFit = el("zoom-hud-fit");
    if (zOut) zOut.addEventListener("click", () => {
      state.zoom = Math.max(1, Number((state.zoom - 0.25).toFixed(2)));
      if (state.zoom === 1) { state.panX = 0; state.panY = 0; }
      applyZoomTransform();
    });
    if (zIn) zIn.addEventListener("click", () => {
      state.zoom = Math.min(2.6, Number((state.zoom + 0.25).toFixed(2)));
      applyZoomTransform();
    });
    if (zFit) zFit.addEventListener("click", () => resetZoom());

    // 4. Auto-hide chrome after 3.5s idle reading
    let idleTimer = null;
    const topbar = el("top");
    const dock = el("reader-dock");
    const wakeChrome = () => {
      if (topbar) topbar.classList.remove("is-idle");
      if (dock) dock.classList.remove("is-idle");
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const anyOpen = document.querySelector(".sidebar:not(.hidden), .modal-backdrop:not(.hidden)");
        if (!anyOpen && state.zoom <= 1) {
          if (topbar) topbar.classList.add("is-idle");
          if (dock) dock.classList.add("is-idle");
        }
      }, 3500);
    };
    ["pointermove", "pointerdown", "keydown"].forEach((evt) => {
      window.addEventListener(evt, wakeChrome, { passive: true });
    });
    wakeChrome();
  }

  async function init() {
    initEditorialUX();
    bindEvents();
    await refreshBookList();
    const { bookId, page } = parseHash();
    const targetId =
      bookId && state.books.some((b) => b.id === bookId)
        ? bookId
        : state.books[0]?.id;
    if (targetId) {
      await loadBook(targetId, page);
    }
    state.syncTimer = setInterval(pollSession, 3000);
  }

  init();
})();

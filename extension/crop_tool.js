/**
 * Ross — On-Demand Screenshot Region Cropper
 *
 * Flow:
 * - Prevents accidental page scrolling during active pointer drag.
 * - On `pointerup`, extracts visible DOM text intersecting the selection rectangle
 *   (as a verbatim `#:~:text=` quote anchor and graceful fallback on text-only hardware).
 * - Immediately removes the overlay DOM, waits two `requestAnimationFrame` ticks + a
 *   brief paint flush so the browser compositor renders clean untinted pixels, and then
 *   messages `background.js` to capture & crop atomically.
 * - If Chrome blocks `chrome.action.openPopup()`, displays a calm 2.5s toast
 *   (`"Region captured — click Ross in your toolbar to review"`) before full cleanup.
 */

(() => {
  if (globalThis.__MIKE_ROSS_CROP_TOOL_LOADED__) {
    if (typeof globalThis.__MIKE_ROSS_TOGGLE_CROP__ === 'function') {
      globalThis.__MIKE_ROSS_TOGGLE_CROP__();
    }
    return;
  }
  globalThis.__MIKE_ROSS_CROP_TOOL_LOADED__ = true;

  const MIN_CROP_SIZE_PX = 14;
  let activeCleanup = null;

  /**
   * Collapses whitespace while keeping original casing intact.
   *
   * @param {string} raw
   * @returns {string}
   */
  function collapseWhitespace(raw) {
    return String(raw || '')
      .replace(/[\u00A0\s]+/g, ' ')
      .trim();
  }

  /**
   * Checks whether two DOMRect-like boxes overlap by at least a small threshold.
   *
   * @param {{ left: number, top: number, right: number, bottom: number }} a
   * @param {{ left: number, top: number, right: number, bottom: number }} b
   * @returns {boolean}
   */
  function rectsIntersect(a, b) {
    const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return overlapX > 4 && overlapY > 4;
  }

  /**
   * Collects visible leaf text blocks intersecting the user's dragged crop box.
   * Serves two purposes:
   * 1. Provides exact verbatim `source_quote` for `#:~:text=` deep-linking.
   * 2. Allows graceful extraction on machines where multimodal image AI is unavailable.
   *
   * @param {{ x: number, y: number, width: number, height: number }} cropRect
   * @returns {{ intersectingText: string, verbatimQuote: string | null }}
   */
  function extractIntersectingRegionText(cropRect) {
    const targetBox = {
      left: cropRect.x,
      top: cropRect.y,
      right: cropRect.x + cropRect.width,
      bottom: cropRect.y + cropRect.height
    };

    const lines = [];
    const seen = new Set();
    let totalChars = 0;

    if (!document.body) {
      return { intersectingText: '', verbatimQuote: null };
    }

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('#mike-ross-crop-root, #mike-ross-crop-toast, script, style, noscript, svg')) {
          return NodeFilter.FILTER_REJECT;
        }
        const text = collapseWhitespace(node.nodeValue || '');
        if (text.length < 3) {
          return NodeFilter.FILTER_SKIP;
        }
        const style = window.getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const range = document.createRange();
    let current = walker.nextNode();
    while (current && totalChars < 1500) {
      range.selectNodeContents(current);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rectsIntersect(targetBox, rect)) {
        const clean = collapseWhitespace(current.nodeValue || '');
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          lines.push(clean);
          totalChars += clean.length + 1;
        }
      }
      current = walker.nextNode();
    }

    const intersectingText = lines.join('\n').slice(0, 1500);
    const firstMeaningful = lines.find((line) => line.length >= 8) || null;
    const verbatimQuote = firstMeaningful
      ? firstMeaningful.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim().slice(0, 115)
      : null;

    return { intersectingText, verbatimQuote };
  }

  /**
   * Waits two animation frames plus a short paint flush so the browser compositor
   * renders untinted webpage pixels after removing the crop overlay.
   *
   * @returns {Promise<void>}
   */
  function waitForCleanCompositorPaint() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(resolve, 28);
        });
      });
    });
  }

  /**
   * Briefly displays a calm Tailored Minimalist toast when Chrome suppresses
   * programmatic `chrome.action.openPopup()`, then removes injected CSS.
   *
   * @param {string} message
   */
  function showFallbackToastAndUnloadCSS(message) {
    const existing = document.getElementById('mike-ross-crop-toast');
    if (existing) {
      existing.remove();
    }

    const toast = document.createElement('div');
    toast.id = 'mike-ross-crop-toast';
    toast.textContent = message;
    document.documentElement.appendChild(toast);

    setTimeout(() => {
      toast.remove();
      chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
    }, 2500);
  }

  /**
   * Mounts a fresh interactive region-selection overlay.
   */
  function startCropOverlay() {
    if (typeof activeCleanup === 'function') {
      activeCleanup(true);
    }

    document.documentElement.classList.add('mike-ross-cropping');

    const root = document.createElement('div');
    root.id = 'mike-ross-crop-root';

    const backdrop = document.createElement('div');
    backdrop.id = 'mike-ross-crop-backdrop';

    const box = document.createElement('div');
    box.id = 'mike-ross-crop-box';

    const pill = document.createElement('div');
    pill.id = 'mike-ross-crop-pill';

    const pillLabel = document.createElement('span');
    pillLabel.textContent = 'Drag across any task or date · Esc to cancel';

    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'mike-ross-crop-cancel';
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';

    pill.append(pillLabel, cancelBtn);
    root.append(backdrop, box, pill);
    document.documentElement.appendChild(root);

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let currentRect = null;

    const preventScroll = (event) => {
      event.preventDefault();
    };

    const cleanupOverlayDOM = (unloadCssImmediately = true) => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('wheel', preventScroll, { capture: true });
      window.removeEventListener('touchmove', preventScroll, { capture: true });
      document.documentElement.classList.remove('mike-ross-cropping');
      root.remove();
      activeCleanup = null;

      if (unloadCssImmediately) {
        chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
      }
    };

    activeCleanup = cleanupOverlayDOM;

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cleanupOverlayDOM(true);
      }
    };

    cancelBtn.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
    });
    cancelBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      cleanupOverlayDOM(true);
    });

    root.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      currentRect = { x: startX, y: startY, width: 0, height: 0 };

      root.classList.add('is-dragging');
      pill.style.display = 'none';
      box.style.display = 'block';
      box.style.left = `${startX}px`;
      box.style.top = `${startY}px`;
      box.style.width = '0px';
      box.style.height = '0px';

      try {
        root.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture errors on synthetic events
      }
    });

    root.addEventListener('pointermove', (event) => {
      if (!dragging) {
        return;
      }
      event.preventDefault();

      const clampedX = Math.max(0, Math.min(window.innerWidth, event.clientX));
      const clampedY = Math.max(0, Math.min(window.innerHeight, event.clientY));

      const left = Math.min(startX, clampedX);
      const top = Math.min(startY, clampedY);
      const width = Math.abs(clampedX - startX);
      const height = Math.abs(clampedY - startY);

      currentRect = { x: left, y: top, width, height };
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
      box.style.width = `${width}px`;
      box.style.height = `${height}px`;
    });

    const finishSelection = async (event) => {
      if (!dragging) {
        return;
      }
      dragging = false;
      event.preventDefault();

      const finalRect = currentRect;
      if (
        !finalRect ||
        finalRect.width < MIN_CROP_SIZE_PX ||
        finalRect.height < MIN_CROP_SIZE_PX
      ) {
        // Ignore accidental tiny clicks; reset overlay cleanly so user can drag again or cancel
        root.classList.remove('is-dragging');
        box.style.display = 'none';
        pill.style.display = 'inline-flex';
        return;
      }

      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const dpr = window.devicePixelRatio || 1;
      const pageUrl = window.location.href;
      const domain = window.location.hostname;
      const pageTitle = document.title || '';

      // 1. Extract intersecting visible DOM text before removing overlay
      const { intersectingText, verbatimQuote } = extractIntersectingRegionText(finalRect);

      // 2. Remove overlay DOM immediately (keep CSS loaded briefly in case fallback toast is needed)
      cleanupOverlayDOM(false);

      // 3. Wait 2 rAF ticks + paint flush so the browser renders clean untinted pixels
      await waitForCleanCompositorPaint();

      // 4. Ask background.js to atomically captureVisibleTab + crop on OffscreenCanvas
      try {
        const response = await chrome.runtime.sendMessage({
          type: 'CAPTURE_CROPPED_REGION',
          rect: finalRect,
          viewportWidth,
          viewportHeight,
          dpr,
          intersectingText,
          verbatimQuote,
          pageUrl,
          domain,
          pageTitle
        });

        if (response?.ok && !response.popupOpened) {
          showFallbackToastAndUnloadCSS('Region captured — click Ross in your toolbar to review');
        } else {
          chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
        }
      } catch {
        chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
      }
    };

    root.addEventListener('pointerup', finishSelection);
    root.addEventListener('pointercancel', () => {
      cleanupOverlayDOM(true);
    });

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('wheel', preventScroll, { passive: false, capture: true });
    window.addEventListener('touchmove', preventScroll, { passive: false, capture: true });
  }

  function isOverlayMounted() {
    return Boolean(
      typeof activeCleanup === 'function' || document.getElementById('mike-ross-crop-root')
    );
  }

  function toggleCropOverlay() {
    if (isOverlayMounted()) {
      if (typeof activeCleanup === 'function') {
        activeCleanup(true);
      } else {
        document.documentElement.classList.remove('mike-ross-cropping');
        document.getElementById('mike-ross-crop-root')?.remove();
        chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
      }
      return false;
    }
    startCropOverlay();
    return true;
  }

  globalThis.__MIKE_ROSS_START_CROP__ = startCropOverlay;
  globalThis.__MIKE_ROSS_TOGGLE_CROP__ = toggleCropOverlay;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id !== chrome.runtime.id) {
      return false;
    }
    if (message?.type === 'QUERY_CROP_STATE') {
      sendResponse({
        ok: true,
        loaded: true,
        active: isOverlayMounted()
      });
      return false;
    }
    if (message?.type === 'CANCEL_CROP_OVERLAY') {
      if (typeof activeCleanup === 'function') {
        activeCleanup(true);
      } else {
        document.documentElement.classList.remove('mike-ross-cropping');
        document.getElementById('mike-ross-crop-root')?.remove();
      }
      sendResponse({ ok: true, active: false });
      return false;
    }
    if (message?.type === 'START_CROP_OVERLAY') {
      startCropOverlay();
      sendResponse({ ok: true, active: true });
      return false;
    }
    return false;
  });

  startCropOverlay();
})();

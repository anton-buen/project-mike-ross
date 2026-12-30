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
  const MAX_VISITED_TEXT_NODES = 3500;
  const MAX_INTERSECTING_CHARS = 1500;
  const PAINT_FALLBACK_TIMEOUT_MS = 120;
  const CAPTURE_MESSAGE_TIMEOUT_MS = 10000;
  let activeCleanup = null;

  /**
   * Emergency fallback that strips host scroll-lock classes and overlay DOM nodes.
   */
  function forceRestoreHostPageStyles() {
    document.documentElement?.classList.remove('mike-ross-cropping');
    document.getElementById('mike-ross-crop-root')?.remove();
  }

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
    let visitedNodes = 0;

    if (!document.body) {
      return { intersectingText: '', verbatimQuote: null };
    }

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        visitedNodes += 1;
        if (visitedNodes > MAX_VISITED_TEXT_NODES) {
          return NodeFilter.FILTER_REJECT;
        }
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
        const parentRect = parent.getBoundingClientRect();
        if (
          parentRect.width <= 0 ||
          parentRect.height <= 0 ||
          !rectsIntersect(targetBox, parentRect)
        ) {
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
    while (
      current &&
      totalChars < MAX_INTERSECTING_CHARS &&
      visitedNodes <= MAX_VISITED_TEXT_NODES
    ) {
      range.selectNodeContents(current);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rectsIntersect(targetBox, rect)) {
        const clean = collapseWhitespace(current.nodeValue || '');
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          const clipped = clean.slice(0, 400);
          lines.push(clipped);
          totalChars += clipped.length + 1;
        }
      }
      current = walker.nextNode();
    }

    const intersectingText = lines.join('\n').slice(0, MAX_INTERSECTING_CHARS);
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
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const fallbackTimer = setTimeout(finish, PAINT_FALLBACK_TIMEOUT_MS);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(() => {
            clearTimeout(fallbackTimer);
            finish();
          }, 28);
        });
      });
    });
  }

  /**
   * Sends a message to `background.js` with a bounded timeout so injected CSS
   * is always unloaded even if the service worker restarts or times out.
   *
   * @param {Record<string, any>} payload
   * @param {number} timeoutMs
   * @returns {Promise<any>}
   */
  function sendRuntimeMessageWithTimeout(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          reject(new Error('Crop capture timed out.'));
        }
      }, timeoutMs);

      chrome.runtime
        .sendMessage(payload)
        .then((res) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(res);
          }
        })
        .catch((err) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            reject(err);
          }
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
   * Mounts a fresh interactive region-selection overlay with guaranteed `teardown()`
   * across Escape, tiny-drag cancel, message error, timeout, and unexpected exceptions.
   */
  function startCropOverlay() {
    if (typeof activeCleanup === 'function') {
      activeCleanup(true);
    }

    try {
      const root = document.createElement('div');
      root.id = 'mike-ross-crop-root';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-label', 'Select webpage area to capture');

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

      let dragging = false;
      let tornDown = false;
      let startX = 0;
      let startY = 0;
      let currentRect = null;

      const preventScroll = (event) => {
        event.preventDefault();
      };

      const handleKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          teardown(true);
        }
      };

      const handlePointerMove = (event) => {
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
      };

      const handlePointerCancel = () => {
        teardown(true);
      };

      const handlePageHide = () => {
        teardown(true);
      };

      function teardown(unloadCssImmediately = true) {
        if (tornDown) {
          if (unloadCssImmediately) {
            chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
          }
          return;
        }
        tornDown = true;
        dragging = false;

        window.removeEventListener('keydown', handleKeyDown, true);
        window.removeEventListener('wheel', preventScroll, { capture: true });
        window.removeEventListener('touchmove', preventScroll, { capture: true });
        window.removeEventListener('pointermove', handlePointerMove, true);
        window.removeEventListener('pointerup', finishSelection, true);
        window.removeEventListener('pointercancel', handlePointerCancel, true);
        window.removeEventListener('pagehide', handlePageHide);

        document.documentElement?.classList.remove('mike-ross-cropping');
        root.remove();
        if (activeCleanup === teardown) {
          activeCleanup = null;
        }

        if (unloadCssImmediately) {
          chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
        }
      }

      const finishSelection = async (event) => {
        if (!dragging) {
          return;
        }
        dragging = false;
        event.preventDefault();

        try {
          const finalRect = currentRect;
          if (
            !finalRect ||
            finalRect.width < MIN_CROP_SIZE_PX ||
            finalRect.height < MIN_CROP_SIZE_PX
          ) {
            // Tiny click/drag cancels cleanly and immediately restores host-page scrolling
            teardown(true);
            return;
          }

          const viewportWidth = window.innerWidth;
          const viewportHeight = window.innerHeight;
          const dpr = window.devicePixelRatio || 1;
          const pageUrl = window.location.href;
          const domain = window.location.hostname;
          const pageTitle = document.title || '';

          // 1. Extract intersecting visible DOM text safely before removing overlay
          let intersectingText = '';
          let verbatimQuote = null;
          try {
            const extracted = extractIntersectingRegionText(finalRect);
            intersectingText = extracted.intersectingText;
            verbatimQuote = extracted.verbatimQuote;
          } catch {
            intersectingText = '';
            verbatimQuote = null;
          }

          // 2. Tear down overlay & scroll-lock immediately (keep CSS briefly for fallback toast)
          teardown(false);

          // 3. Wait 2 rAF ticks + paint flush (bounded by 120ms fallback) for clean pixels
          await waitForCleanCompositorPaint();

          // 4. Ask background.js to captureVisibleTab + crop on OffscreenCanvas (bounded by 10s)
          const response = await sendRuntimeMessageWithTimeout(
            {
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
            },
            CAPTURE_MESSAGE_TIMEOUT_MS
          );

          if (response?.ok && !response.popupOpened) {
            showFallbackToastAndUnloadCSS('Region captured — click Ross in your toolbar to review');
          } else {
            chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
          }
        } catch {
          teardown(true);
        } finally {
          if (document.documentElement?.classList.contains('mike-ross-cropping')) {
            teardown(true);
          }
        }
      };

      activeCleanup = teardown;

      cancelBtn.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
      });
      cancelBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        teardown(true);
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
          // Window-level pointer listeners still guarantee completion/cleanup
        }
      });

      document.documentElement.classList.add('mike-ross-cropping');
      document.documentElement.appendChild(root);

      window.addEventListener('keydown', handleKeyDown, true);
      window.addEventListener('wheel', preventScroll, { passive: false, capture: true });
      window.addEventListener('touchmove', preventScroll, { passive: false, capture: true });
      window.addEventListener('pointermove', handlePointerMove, true);
      window.addEventListener('pointerup', finishSelection, true);
      window.addEventListener('pointercancel', handlePointerCancel, true);
      window.addEventListener('pagehide', handlePageHide);
    } catch {
      forceRestoreHostPageStyles();
      activeCleanup = null;
      chrome.runtime.sendMessage({ type: 'REMOVE_CROP_CSS' }).catch(() => {});
    }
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
        forceRestoreHostPageStyles();
      }
      document.getElementById('mike-ross-crop-toast')?.remove();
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

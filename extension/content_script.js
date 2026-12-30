/**
 * Ross — On-Demand Content Script (Section 6.1)
 *
 * Injected via `chrome.scripting.executeScript` only when the user opens Scan Page
 * or triggers a scan (zero background DOM footprint, zero `<all_urls>` host permission).
 *
 * Capabilities:
 * - Prioritizes user-highlighted text (`window.getSelection()`).
 * - Extracts clean, visible single-block text segments (`blocks[]`) while excluding
 *   navigation, footers, scripts, styles, and hidden DOM nodes.
 * - Enforces hard character, block, and visited-node ceilings so 50,000-node pages
 *   never stall the main thread.
 * - Preserves exact single-block text boundaries so WICG `#:~:text=` deep links
 *   never break across block elements.
 */

(() => {
  if (globalThis.__MIKE_ROSS_CONTENT_SCRIPT_READY__) {
    return;
  }
  globalThis.__MIKE_ROSS_CONTENT_SCRIPT_READY__ = true;

  const MAX_TEXT_CHARS = 12000;
  const MAX_BLOCKS = 160;
  const MAX_VISITED_NODES = 4000;
  const MAX_CHILD_BLOCK_PROBES = 40;

  const EXCLUDED_ANCESTOR_SELECTOR = [
    'script',
    'style',
    'noscript',
    'template',
    'svg',
    'canvas',
    'iframe',
    'nav',
    'footer',
    'aside',
    '[role="navigation"]',
    '[role="contentinfo"]',
    '[aria-hidden="true"]'
  ].join(', ');

  const BLOCK_TAGS = new Set([
    'P',
    'LI',
    'TD',
    'TH',
    'DD',
    'DT',
    'BLOCKQUOTE',
    'PRE',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'SUMMARY',
    'FIGCAPTION',
    'DIV',
    'SECTION',
    'ARTICLE'
  ]);

  /**
   * Checks if an element is visibly rendered in the layout.
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function isElementVisible(el) {
    if (!el || el.hasAttribute('hidden')) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0'
    ) {
      return false;
    }
    return true;
  }

  /**
   * Checks whether `el` has child block elements that should be visited individually
   * instead of concatenating a giant wrapper `<div>` into one block.
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function hasNestedBlockChildren(el) {
    let checked = 0;
    for (const child of el.children) {
      checked += 1;
      if (checked > MAX_CHILD_BLOCK_PROBES) {
        return true;
      }
      if (BLOCK_TAGS.has(child.tagName) && isElementVisible(child)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Collapses internal whitespace while keeping original casing and punctuation intact
   * for WICG Text-Fragment matching.
   *
   * @param {string} raw
   * @returns {string}
   */
  function normalizeBlockText(raw) {
    return String(raw || '')
      .replace(/[\u00A0\s]+/g, ' ')
      .trim();
  }

  /**
   * Extracts clean single-block strings from the user's current selection.
   *
   * @param {Selection | null} selection
   * @returns {{ text: string, blocks: string[] } | null}
   */
  function extractSelectionPayload(selection) {
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    const rawSelected = String(selection.toString() || '').slice(0, MAX_TEXT_CHARS * 2);
    const collapsed = normalizeBlockText(rawSelected);
    if (collapsed.length < 6) {
      return null;
    }

    // Split selection by line breaks so multi-paragraph highlights stay block-scoped.
    const blocks = rawSelected
      .split(/\r?\n+/)
      .map((line) => normalizeBlockText(line))
      .filter((line) => line.length >= 4)
      .slice(0, MAX_BLOCKS);

    return {
      text: blocks.join('\n').slice(0, MAX_TEXT_CHARS),
      blocks: blocks.length ? blocks : [collapsed.slice(0, 600)]
    };
  }

  /**
   * Walks visible leaf block elements inside the page's primary content area.
   *
   * @returns {{ text: string, blocks: string[] }}
   */
  function extractReadablePageBlocks() {
    const preferredRoot = document.querySelector('main, [role="main"], article');
    const root =
      preferredRoot && (preferredRoot.textContent || '').trim().length >= 160
        ? preferredRoot
        : document.body;

    if (!root) {
      return { text: '', blocks: [] };
    }

    const blocks = [];
    const seen = new Set();
    let totalChars = 0;
    let visitedNodes = 0;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        visitedNodes += 1;
        if (visitedNodes > MAX_VISITED_NODES) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!(node instanceof Element)) {
          return NodeFilter.FILTER_SKIP;
        }
        if (node.matches(EXCLUDED_ANCESTOR_SELECTOR)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!isElementVisible(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (BLOCK_TAGS.has(node.tagName) && !hasNestedBlockChildren(node)) {
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_SKIP;
      }
    });

    let current = walker.nextNode();
    while (
      current &&
      blocks.length < MAX_BLOCKS &&
      totalChars < MAX_TEXT_CHARS &&
      visitedNodes <= MAX_VISITED_NODES
    ) {
      const element = /** @type {HTMLElement} */ (current);
      const text = normalizeBlockText(element.innerText || element.textContent || '');
      if (text.length >= 4 && !seen.has(text)) {
        seen.add(text);
        const clipped = text.slice(0, 600);
        blocks.push(clipped);
        totalChars += clipped.length + 1;
      }
      current = walker.nextNode();
    }

    // Fallback if a custom web-component/SPA rendered text directly outside standard block tags
    if (blocks.length === 0 && document.body) {
      const rawLines = String(document.body.innerText || '')
        .slice(0, MAX_TEXT_CHARS * 2)
        .split(/\r?\n+/)
        .map((line) => normalizeBlockText(line))
        .filter((line) => line.length >= 4)
        .slice(0, MAX_BLOCKS);

      for (const line of rawLines) {
        if (totalChars >= MAX_TEXT_CHARS) {
          break;
        }
        blocks.push(line.slice(0, 600));
        totalChars += line.length + 1;
      }
    }

    return {
      text: blocks.join('\n').slice(0, MAX_TEXT_CHARS),
      blocks
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string' || sender?.id !== chrome.runtime.id) {
      return false;
    }

    if (message.type === 'GET_SELECTION_PREVIEW') {
      const selText = normalizeBlockText(window.getSelection()?.toString() || '');
      sendResponse({
        ok: true,
        hasSelection: selText.length >= 6,
        selectionPreview: selText.slice(0, 90),
        url: window.location.href,
        domain: window.location.hostname,
        pageTitle: document.title || ''
      });
      return false;
    }

    if (message.type === 'EXTRACT_PAGE_TEXT') {
      const selectionData = extractSelectionPayload(window.getSelection());
      const extracted = selectionData || extractReadablePageBlocks();

      sendResponse({
        ok: true,
        mode: selectionData ? 'selection' : 'page',
        text: extracted.text,
        blocks: extracted.blocks,
        url: window.location.href,
        domain: window.location.hostname,
        pageTitle: document.title || ''
      });
      return false;
    }

    return false;
  });
})();

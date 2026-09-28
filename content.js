/**
 * content.js
 * -----------------------------------------------------------------------
 * Instead of a separate floating search box, this attaches to nebulaONE's
 * own "Search chat titles" sidebar search (confirmed selector:
 * div[role="search"][aria-label="Search chat titles"] > input). That
 * native search only matches chat titles, so we listen alongside it and
 * inject a results panel right under its input showing full
 * message-content matches (via the Fuse.js index built by indexer.js),
 * letting the user jump straight to the matching chat.
 *
 * The native search UI appears to be conditionally rendered (toggled by
 * the "Search chat titles" icon button), so a MutationObserver re-attaches
 * our panel whenever it mounts/unmounts instead of assuming it exists
 * once at page load.
 *
 * Confirmed chat URL pattern: /chat/{gptSystemId}/{conversationId}
 * (verified from browser address bar + Referer header on API calls).
 * Confirmed the app uses React Router (sidebar links carry
 * data-discover="true", a React Router v6.4+/v7 marker).
 *
 * Jump-to-message: nebulaONE's own routing has no confirmed way to deep
 * link to a specific message, and the message list only keeps recently
 * viewed history mounted (older messages load in as you scroll up).
 *
 * Navigation strategy (revised): if the target chat already has a real
 * <a href="/chat/{gptSystemId}/{chatId}"> link rendered in the sidebar
 * (confirmed real anchors — data-discover="true" markers), we .click() it
 * directly so React Router's own click handling drives the transition —
 * this is the same navigation path a real user click takes, so it's high
 * confidence. Only when no such link is currently rendered (e.g. an older
 * chat not in the visible sidebar list) do we fall back to a raw
 * history.pushState + synthetic popstate dispatch, which remains UNTESTED
 * against nebulaONE's actual router — no browser automation available in
 * this environment to confirm it live, so treat that path as best-effort.
 *
 * Once the chat is showing, we locate the specific message via DOM text
 * matching (nudging the list to scroll up if it isn't mounted yet), then
 * highlight every occurrence of the search term on the page with a
 * Ctrl+F-style next/prev toolbar.
 *
 * Message matching (confirmed bug, fixed): the fingerprint used to be a
 * raw slice of the stored message text, but that text still contains
 * Markdown syntax (**bold**, [doc1] citation refs, etc.) that never
 * survives rendering — the rendered DOM never contains a literal "**" or
 * "[doc1]", so a substring match against raw text would (near-)always
 * fail for any answer with formatting or citations in its opening
 * characters, which is most of them. Fingerprints are now built from
 * Markdown-stripped text, and several candidate slices are tried so a
 * markdown-heavy opening doesn't sink the whole match.
 * -----------------------------------------------------------------------
 */

(function initSearchUI() {
  // Avoid double-injection if the script re-runs.
  if (window.__nebulaFtsInstalled) return;
  window.__nebulaFtsInstalled = true;

  const NATIVE_SEARCH_SELECTOR = 'div[role="search"][aria-label="Search chat titles"]';

  let attachedInput = null;
  let panelEl = null;
  let lastResults = [];
  let debounceTimer;

  function ensureAttached() {
    const container = document.querySelector(NATIVE_SEARCH_SELECTOR);
    if (!container) {
      detach();
      return;
    }
    const nativeInput = container.querySelector("input");
    if (!nativeInput) {
      detach();
      return;
    }
    if (nativeInput === attachedInput && panelEl && panelEl.isConnected) {
      return; // already wired up and still in the DOM
    }

    detach();
    attachedInput = nativeInput;

    panelEl = document.createElement("div");
    panelEl.id = "nebula-fts-panel";
    panelEl.innerHTML = `
      <div id="nebula-fts-status">Full-text search ready (build v3)…</div>
      <div id="nebula-fts-results" hidden></div>
    `;
    container.appendChild(panelEl);

    nativeInput.addEventListener("input", onNativeInput);

    setStatus("Loading full-text index…");
    window.__nebulaSearch.buildIndex().then((count) => {
      setStatus(count ? `${count} messages indexed for content search` : "");
      setTimeout(() => setStatus(""), 2500);
    }).catch((err) => {
      setStatus("Content index failed — see console.");
      console.error("[nebulaONE search] buildIndex failed:", err);
    });

    // Re-run on whatever text is already typed, in case we attached mid-search.
    if (nativeInput.value) runSearch(nativeInput.value);
  }

  function detach() {
    if (attachedInput) attachedInput.removeEventListener("input", onNativeInput);
    if (panelEl && panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
    attachedInput = null;
    panelEl = null;
  }

  function setStatus(text) {
    const el = document.getElementById("nebula-fts-status");
    if (el) el.textContent = text;
  }

  function onNativeInput(e) {
    clearTimeout(debounceTimer);
    const value = e.target.value;
    debounceTimer = setTimeout(() => runSearch(value), 200);
  }

  const observer = new MutationObserver(() => ensureAttached());
  observer.observe(document.body, { childList: true, subtree: true });
  ensureAttached();

  function runSearch(query) {
    const resultsBox = document.getElementById("nebula-fts-results");
    if (!resultsBox) return;

    if (!query || query.trim().length < 2) {
      resultsBox.hidden = true;
      resultsBox.innerHTML = "";
      return;
    }

    const results = window.__nebulaSearch.search(query);
    lastResults = results;
    resultsBox.hidden = false;

    if (results.length === 0) {
      resultsBox.innerHTML = `<div class="nebula-fts-empty">No message-content matches.</div>`;
      return;
    }

    resultsBox.innerHTML = results
      .map(({ item }, idx) => {
        const snippet = highlightMatch(item.text, query);
        return `
          <div class="nebula-fts-result" data-result-index="${idx}">
            <div class="nebula-fts-chatname">${escapeHtml(item.chatName)}</div>
            <div class="nebula-fts-role">${escapeHtml(item.role)}</div>
            <div class="nebula-fts-snippet">${snippet}</div>
          </div>
        `;
      })
      .join("");

    resultsBox.querySelectorAll(".nebula-fts-result").forEach((el) => {
      el.addEventListener("click", () => {
        const match = lastResults[Number(el.dataset.resultIndex)];
        if (match) navigateToChat(match.item, query);
      });
    });
  }

  function highlightMatch(text, query) {
    const safe = escapeHtml(text).slice(0, 200); // trim long messages
    const re = buildQueryRegex(query);
    if (!re) return safe;
    return safe.replace(re, (m) => `<mark>${m}</mark>`);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Confirmed bug fix: a multi-word query used to be matched as one
  // literal contiguous phrase, so "chat search" would never highlight a
  // sentence like "the search for this chat" even though both words are
  // right there. Split on whitespace and OR the words together instead —
  // each occurrence of any query word lights up, regardless of order or
  // adjacency.
  function buildQueryRegex(query) {
    const words = String(query || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(escapeRegExp);
    if (!words.length) return null;
    return new RegExp(`(${words.join("|")})`, "ig");
  }

  function normalizeText(s) {
    return String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // High confidence: if the target chat is already rendered as a real
  // sidebar link, clicking it drives React Router's own navigation exactly
  // like a real user click would — no guessing about how the router reacts
  // to synthetic history events. chatId (a UUID) is unique regardless of
  // gptSystemId, so a substring match on href is safe.
  function findSidebarChatLink(chatId) {
    if (!chatId) return null;
    const links = document.querySelectorAll('a[href*="/chat/"]');
    for (const link of links) {
      const href = link.getAttribute("href") || "";
      if (href.includes(chatId)) return link;
    }
    return null;
  }

  // Fallback only — UNTESTED against nebulaONE's actual router (no browser
  // automation available to confirm live). Used only when the target chat
  // has no real link currently rendered in the sidebar to click instead.
  function trySyntheticNavigation(url) {
    try {
      history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
      console.log("[nebulaONE search] pushState+popstate dispatched, location is now", window.location.href);
    } catch (e) {
      console.warn("[nebulaONE search] pushState/popstate threw", e);
    }
  }

  /**
   * Confirmed URL pattern from browser address bar + Referer header:
   *   https://cf.nebulaone.ai/chat/{gptSystemId}/{conversationId}
   */
  function navigateToChat(item, query) {
    const CONFIG = window.__nebulaSearch.CONFIG;
    const url = item.gptSystemId
      ? CONFIG.CHAT_PAGE_URL.replace("{gptSystemId}", item.gptSystemId).replace("{chatId}", item.chatId)
      : `${window.location.origin}/chat/${item.chatId}`;

    const pending = {
      chatId: item.chatId,
      chatName: item.chatName,
      query,
      text: item.text,
      role: item.role,
      url
    };

    console.log("[nebulaONE search] navigateToChat →", url, pending);

    // If the match is in the chat that's already open, don't navigate at
    // all — even a pushState+popstate to the identical URL can make the
    // app treat it as a fresh route change and refetch/remount the chat,
    // which is a visible, unwanted "refresh" for a chat you're already
    // looking at. Just locate and highlight the message in place.
    const alreadyOnThisChat = item.chatId && window.location.pathname.includes(item.chatId);
    if (alreadyOnThisChat) {
      console.log("[nebulaONE search] already viewing this chat — skipping navigation entirely to avoid an unnecessary refresh");
    } else {
      const sidebarLink = findSidebarChatLink(item.chatId);
      if (sidebarLink) {
        console.log("[nebulaONE search] found a real sidebar link for this chat, clicking it:", sidebarLink);
        try {
          sidebarLink.click();
          console.log("[nebulaONE search] sidebar link clicked, location is now", window.location.href);
        } catch (e) {
          console.warn("[nebulaONE search] sidebar link click threw, falling back to pushState+popstate", e);
          trySyntheticNavigation(url);
        }
      } else {
        console.log("[nebulaONE search] no rendered sidebar link for this chat — falling back to pushState+popstate (untested against nebulaONE's real router)");
        trySyntheticNavigation(url);
      }
    }

    resumeJump(pending);
  }

  // ------------------------------------------------------------------
  // Jump-to-message: locate the chat/message and highlight it
  // ------------------------------------------------------------------

  const MAX_LOCATE_ATTEMPTS = 20;
  const LOCATE_RETRY_DELAY_MS = 500;

  // Confirmed bug fix: the raw stored message text still has Markdown
  // syntax (**bold**, [doc1] citation refs, # headers, etc.) that never
  // survives rendering, so a fingerprint taken straight from raw text was
  // being compared against DOM text that structurally can't contain it.
  // This strips the syntax that we know gets removed/transformed by
  // rendering, so the fingerprint approximates plain rendered text.
  function stripMarkdownForMatch(text) {
    return String(text || "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // [text](url) -> text
      .replace(/\[[a-zA-Z0-9,._-]+\]/g, "")     // [doc1], [1], [1,2] citation refs
      .replace(/^#{1,6}\s+/gm, "")               // # Heading
      .replace(/^>\s?/gm, "")                    // > blockquote
      .replace(/^[-*•]\s+/gm, "")                // - / * / • list bullets
      .replace(/[*_`]{1,3}/g, "")                // bold/italic/code markers
      .replace(/^-{3,}$|^\*{3,}$/gm, "");         // horizontal rules
  }

  // Several candidate slices, not just the first 80 chars — a markdown-
  // heavy opening (headers, citations) can still leave a messy fingerprint
  // even after stripping, so later slices give a second/third chance at a
  // clean run of plain prose.
  function buildFingerprintCandidates(rawText) {
    const cleaned = normalizeText(stripMarkdownForMatch(rawText));
    const candidates = [];
    [[0, 80], [40, 120], [100, 180]].forEach(([start, end]) => {
      const slice = cleaned.slice(start, end).trim();
      if (slice.length >= 20) candidates.push(slice);
    });
    if (candidates.length === 0 && cleaned) {
      candidates.push(cleaned.slice(0, Math.min(cleaned.length, 80)));
    }
    return candidates;
  }

  // Best-effort: find the smallest element whose text contains one of the
  // fingerprint candidates. Assumes the rendered message text still
  // contains a long-enough literal run of the (markdown-stripped) original
  // text — may need further tuning against the real DOM.
  function findMessageElement(fingerprints) {
    const list = Array.isArray(fingerprints) ? fingerprints : [fingerprints];
    if (!list.length) return null;
    const all = document.querySelectorAll("body *");
    let best = null;
    for (const el of all) {
      if (el.closest("#nebula-fts-panel, #nebula-fts-findbar, #nebula-super-search-overlay")) continue;
      if (el.children.length > 6) continue; // skip large wrapping containers
      const t = normalizeText(el.innerText || el.textContent || "");
      if (!t) continue;
      for (const fp of list) {
        if (fp && t.includes(fp)) {
          if (!best || t.length < best.text.length) best = { el, text: t };
          break;
        }
      }
    }
    return best ? best.el : null;
  }

  // Best-effort: guess which element is the scrollable message list, so we
  // can nudge it upward to force older (virtualized) history to mount.
  // Untested against the real nebulaONE DOM — may need a more specific
  // selector once that structure is confirmed.
  function findLikelyScrollContainer() {
    const all = document.querySelectorAll("body *");
    let best = null;
    let bestOverflow = 0;
    for (const el of all) {
      const overflow = el.scrollHeight - el.clientHeight;
      if (overflow > 200) {
        const style = getComputedStyle(el);
        if (/(auto|scroll)/.test(style.overflowY) && overflow > bestOverflow) {
          best = el;
          bestOverflow = overflow;
        }
      }
    }
    return best || document.scrollingElement || document.documentElement;
  }

  async function resumeJump(pending) {
    console.log("[nebulaONE search] resumeJump start", pending);
    setStatus("Locating message…");
    const fingerprints = buildFingerprintCandidates(pending.text);
    console.log("[nebulaONE search] fingerprint candidates:", fingerprints);
    let target = null;

    // No more guessing whether the chat "loaded" before searching — that
    // heuristic was unreliable and was forcing an unwanted full reload even
    // when the in-app navigation had already silently succeeded. Just search
    // for the actual target message directly; if pushState really did switch
    // chats, it shows up in the DOM almost immediately regardless.
    for (let attempt = 0; attempt < MAX_LOCATE_ATTEMPTS && !target; attempt++) {
      target = findMessageElement(fingerprints);
      if (target) {
        console.log("[nebulaONE search] found target element", target);
        break;
      }

      await sleep(LOCATE_RETRY_DELAY_MS);
      if (attempt > 2) {
        // Give the (likely virtualized) message list a nudge upward — only
        // recently-viewed history stays mounted, per confirmed behavior.
        const container = findLikelyScrollContainer();
        container.scrollTop = Math.max(0, container.scrollTop - container.clientHeight);
      }
    }

    if (!target) {
      // Confirmed bug fix: this used to force a full page reload
      // (window.location.href = ...) as a "safety net" for when in-app
      // navigation might have silently failed — but with the sidebar
      // link-click strategy now reliable, this fallback was firing far
      // more often for the ordinary case of "message just not found by
      // fingerprint," turning a minor miss into a jarring, unrequested
      // page refresh. Never force a reload — just say so and still run
      // the whole-page query highlight, so the user isn't stranded but
      // also isn't abruptly kicked out of wherever they were.
      console.warn("[nebulaONE search] couldn't locate the exact message after in-app navigation — staying put, no reload");
      setStatus("Opened the chat — couldn't auto-scroll to the exact message.");
      setTimeout(() => setStatus(""), 4000);
      highlightQueryAndBuildFindBar(pending.query, document.body);
      return;
    }

    target.scrollIntoView({ block: "center", behavior: "smooth" });
    setStatus("");
    highlightQueryAndBuildFindBar(pending.query, target);
  }

  // ------------------------------------------------------------------
  // Ctrl+F-style highlight + next/prev toolbar
  // ------------------------------------------------------------------

  // Confirmed bug fix: splitting matched text into real <mark> elements
  // changes the DOM structure of nebulaONE's own content, and that was
  // enough to make the browser choose a different line-wrap point around
  // the inserted element (a word jumping to its own line, reverting once
  // the marks were removed) — CSS overrides on the mark couldn't fully
  // prevent this because the root cause is that a new inline element
  // exists at all, not how it's styled. The CSS Custom Highlight API
  // (CSS.highlights / ::highlight()) paints highlights over existing text
  // Ranges without inserting anything into the DOM, so the page's own
  // layout is never touched — this eliminates the whole bug class rather
  // than fighting it with more CSS.
  let highlightRanges = [];
  let activeMarkIndex = -1;
  let whitespaceOverrides = []; // { el, original } — see neutralizePreservedWhitespace()

  const FIND_HIGHLIGHT_NAME = "nebula-fts-jump";
  const FIND_HIGHLIGHT_ACTIVE_NAME = "nebula-fts-jump-active";

  function highlightApiSupported() {
    return !!(window.CSS && CSS.highlights && window.Highlight);
  }

  // Confirmed by symptom: painting a Custom Highlight range inside a
  // white-space: pre-wrap container (how user prompts render, to preserve
  // the user's own literal line breaks) shifts the line-wrap point in this
  // browser, even though ::highlight() shouldn't affect layout per spec.
  // Forcing that one container's white-space to "normal" for as long as
  // highlights are visible avoids the shift, so the match can be colored
  // like any other. Trade-off: if that specific message has real embedded
  // line breaks (the user actually pressed Enter), they'll be collapsed
  // while the search is open, reverting the moment it's closed.
  function neutralizePreservedWhitespace(range) {
    const node = range.commonAncestorContainer;
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!el) return;
    const ws = getComputedStyle(el).whiteSpace;
    const isPreserved = ws === "pre" || ws === "pre-wrap" || ws === "pre-line" || ws === "break-spaces";
    if (!isPreserved) return;
    if (whitespaceOverrides.some((o) => o.el === el)) return; // already handled

    whitespaceOverrides.push({ el, original: el.style.whiteSpace });
    el.style.whiteSpace = "normal";
    console.log(
      "[nebulaONE search] temporarily forcing white-space: normal to avoid a highlight-triggered line-break:",
      el
    );
  }

  function restorePreservedWhitespace() {
    whitespaceOverrides.forEach(({ el, original }) => {
      if (original) {
        el.style.whiteSpace = original;
      } else {
        el.style.removeProperty("white-space");
      }
    });
    whitespaceOverrides = [];
  }

  function clearHighlights() {
    if (highlightApiSupported()) {
      CSS.highlights.delete(FIND_HIGHLIGHT_NAME);
      CSS.highlights.delete(FIND_HIGHLIGHT_ACTIVE_NAME);
    }
    restorePreservedWhitespace();
    highlightRanges = [];
    activeMarkIndex = -1;
    const bar = document.getElementById("nebula-fts-findbar");
    if (bar) bar.remove();
    document.removeEventListener("keydown", handleFindBarKeydown, true);
  }

  function highlightQueryAndBuildFindBar(query, anchorEl) {
    console.log("[nebulaONE search] highlightQueryAndBuildFindBar called with query:", query);
    clearHighlights();
    if (!query || !query.trim()) return;

    if (!highlightApiSupported()) {
      console.warn("[nebulaONE search] CSS Custom Highlight API not available in this browser — skipping highlight");
      return;
    }

    const re = buildQueryRegex(query);
    if (!re) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        re.lastIndex = 0;
        if (!re.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        const parentEl = node.parentElement;
        if (!parentEl) return NodeFilter.FILTER_REJECT;
        if (parentEl.tagName === "SCRIPT" || parentEl.tagName === "STYLE") return NodeFilter.FILTER_REJECT;
        if (parentEl.closest("#nebula-fts-panel, #nebula-fts-findbar, #nebula-super-search-overlay")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const textNodes = [];
    let n;
    while ((n = walker.nextNode())) textNodes.push(n);

    textNodes.forEach((node) => {
      // One bad node (e.g. an unusual DOM shape around a user-prompt text
      // node) must not abort the whole loop and skip buildFindBar() below —
      // that would silently kill the find-bar for every other match too.
      try {
        const text = node.nodeValue;
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(text))) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          highlightRanges.push(range);
          if (match[0].length === 0) re.lastIndex++;
        }
      } catch (err) {
        console.warn("[nebulaONE search] failed to build a highlight range for one text node, continuing with the rest:", err);
      }
    });

    console.log("[nebulaONE search] highlight built", highlightRanges.length, "ranges (DOM untouched — Custom Highlight API)");
    if (!highlightRanges.length) return;

    highlightRanges.forEach(neutralizePreservedWhitespace);

    let startIndex = highlightRanges.findIndex((r) => anchorEl && anchorEl.contains(r.commonAncestorContainer));
    if (startIndex === -1) startIndex = 0;

    buildFindBar();
    goToMark(startIndex);
    document.addEventListener("keydown", handleFindBarKeydown, true);
  }

  function buildFindBar() {
    const bar = document.createElement("div");
    bar.id = "nebula-fts-findbar";
    bar.innerHTML = `
      <button data-action="prev" title="Previous match (Shift+Enter)"><span class="nebula-fts-chevron nebula-fts-chevron-up"></span></button>
      <span id="nebula-fts-findbar-count"></span>
      <button data-action="next" title="Next match (Enter)"><span class="nebula-fts-chevron nebula-fts-chevron-down"></span></button>
      <button data-action="close" title="Close (Esc)">✕</button>
    `;
    document.body.appendChild(bar);
    bar.querySelector('[data-action="prev"]').addEventListener("click", () => stepMark(-1));
    bar.querySelector('[data-action="next"]').addEventListener("click", () => stepMark(1));
    bar.querySelector('[data-action="close"]').addEventListener("click", clearHighlights);
  }

  function stepMark(delta) {
    if (!highlightRanges.length) return;
    goToMark(activeMarkIndex + delta);
  }

  // scrollIntoView() resolves which ancestor(s) to scroll automatically,
  // but that resolution is unreliable when there's a nested scroll
  // container (e.g. the message list scrolls independently of the outer
  // page) — it can end up moving the wrong container, or none visibly.
  // Walk up from the mark ourselves to find the real scrollable ancestor
  // and scroll that one directly, which is what actually moves nebulaONE's
  // own scrollbar/scroll position.
  function findScrollableAncestor(el) {
    let node = el.parentElement;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
        return node;
      }
      node = node.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  // Range has no scrollIntoView() of its own, but it does have
  // getBoundingClientRect(), which is all findScrollableAncestor's caller
  // actually needs — resolve the scrollable ancestor from the range's
  // container element instead of an inserted mark element.
  function scrollRangeIntoView(range) {
    const node = range.commonAncestorContainer;
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!el) return;

    const container = findScrollableAncestor(el);
    const usingWindowScroll = container === document.scrollingElement || container === document.documentElement;
    const rangeRect = range.getBoundingClientRect();

    if (usingWindowScroll) {
      const targetY = window.scrollY + rangeRect.top - window.innerHeight / 2 + rangeRect.height / 2;
      window.scrollTo({ top: targetY, behavior: "smooth" });
      console.log("[nebulaONE search] scrolled via window/document (no nested scroll container found)");
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const offset = rangeRect.top - containerRect.top - container.clientHeight / 2 + rangeRect.height / 2;
    console.log("[nebulaONE search] scrolling nested container into view", container, "by offset", offset);
    container.scrollTo({ top: container.scrollTop + offset, behavior: "smooth" });
  }

  function goToMark(index) {
    if (!highlightRanges.length) return;
    activeMarkIndex = ((index % highlightRanges.length) + highlightRanges.length) % highlightRanges.length;

    // ::highlight() has no built-in notion of "the current match," so the
    // active range gets its own highlight registry (a different color)
    // while every other range stays in the plain one. Preserved-whitespace
    // containers were already neutralized in highlightQueryAndBuildFindBar,
    // so every range can be painted normally here.
    const activeRange = highlightRanges[activeMarkIndex];
    const others = highlightRanges.filter((_, i) => i !== activeMarkIndex);
    CSS.highlights.set(FIND_HIGHLIGHT_NAME, new Highlight(...others));
    CSS.highlights.set(FIND_HIGHLIGHT_ACTIVE_NAME, new Highlight(activeRange));

    scrollRangeIntoView(activeRange);

    const counter = document.getElementById("nebula-fts-findbar-count");
    if (counter) counter.textContent = `${activeMarkIndex + 1} / ${highlightRanges.length}`;
  }

  function handleFindBarKeydown(e) {
    if (e.key === "Escape") {
      clearHighlights();
    } else if (e.key === "Enter") {
      stepMark(e.shiftKey ? -1 : 1);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  // ------------------------------------------------------------------
  // Reply-to-selection: quote an AI response and send it with a question
  // ------------------------------------------------------------------
  //
  // Confirmed selectors (from real nebulaONE DOM):
  //   AI response text  : [data-testid="chat-message-answer-body"]
  //   Chat input        : textarea#chat-message-input
  //   Send button       : [data-testid="send-chat-message-button"]
  //
  // No backend access, so the quoted excerpt only reaches the model by
  // being literally in the text sent through the real input + send button.

  const AI_RESPONSE_SELECTOR = '[data-testid="chat-message-answer-body"]';
  const CHAT_INPUT_ID = "chat-message-input";
  const SEND_BUTTON_SELECTOR = '[data-testid="send-chat-message-button"]';

  let currentQuote = null;
  let quoteChipEl = null;
  let replyTooltipEl = null;
  let pendingSelectionText = "";

  const BLOCK_TAGS = new Set([
    "P", "DIV", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6",
    "TR", "TABLE", "BLOCKQUOTE", "PRE", "SECTION", "ARTICLE"
  ]);

  // Selection.toString() is supposed to be layout-independent like
  // textContent, but browser implementations of selection-stringification
  // are known to insert spurious line breaks around inline elements that
  // carry certain CSS (e.g. padding) — exactly the case for our own
  // highlight <mark>. Walking the range's cloned contents ourselves avoids
  // that entirely: only insert a break when actually crossing a block-level
  // element boundary (paragraphs, list items, etc.), never for inline
  // elements like <mark>, <strong>, <em>, <sup>.
  function rangeToPlainText(range) {
    const frag = range.cloneContents();

    // DEBUG (temporary — remove once the fix is confirmed): dump the actual
    // DOM shape of what got selected, before any of our own processing.
    try {
      const probe = document.createElement("div");
      probe.appendChild(frag.cloneNode(true));
      console.log("[nebulaONE search] DEBUG raw selection fragment HTML:", probe.innerHTML);
    } catch (err) {
      console.warn("[nebulaONE search] DEBUG fragment probe failed:", err);
    }

    let out = "";

    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.nodeValue;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.tagName === "BR") {
        out += "\n";
        return;
      }
      const isBlock = BLOCK_TAGS.has(node.tagName);
      if (isBlock && out && !out.endsWith("\n")) out += "\n";
      node.childNodes.forEach(walk);
      if (isBlock && !out.endsWith("\n")) out += "\n";
    }

    frag.childNodes.forEach(walk);
    const result = out.replace(/\n{3,}/g, "\n\n").trim();

    // DEBUG checkpoint 1: raw extracted string, right at the source.
    console.log("[nebulaONE search] DEBUG step 1 — raw extracted text:", JSON.stringify(result));
    return result;
  }

  function getSelectedTextInAiResponse() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;

    const range = sel.getRangeAt(0);
    const text = rangeToPlainText(range);
    if (!text) return null;

    const node = range.commonAncestorContainer;
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!el || !el.closest(AI_RESPONSE_SELECTOR)) return null;

    return { text, rect: range.getBoundingClientRect() };
  }

  function showReplyTooltip(rect, text) {
    pendingSelectionText = text;
    if (!replyTooltipEl) {
      replyTooltipEl = document.createElement("button");
      replyTooltipEl.id = "nebula-reply-tooltip";
      replyTooltipEl.textContent = "❝ Reply";
      // mousedown (not click) fires before the browser's own click handling
      // would otherwise collapse the selection we still need to read.
      replyTooltipEl.addEventListener("mousedown", (e) => {
        e.preventDefault();
        setQuote(pendingSelectionText);
        hideReplyTooltip();
        // preventDefault() above also stops the browser's normal "clicking
        // elsewhere collapses the old selection" behavior, so without this
        // the stale selection is still there on the next mouseup and the
        // generic handler below re-shows the tooltip right after we hid it.
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
      });
      document.body.appendChild(replyTooltipEl);
    }
    replyTooltipEl.style.top = `${rect.top - 34}px`;
    replyTooltipEl.style.left = `${rect.left}px`;
    replyTooltipEl.style.display = "block";
  }

  function hideReplyTooltip() {
    if (replyTooltipEl) replyTooltipEl.style.display = "none";
  }

  document.addEventListener("mouseup", () => {
    const match = getSelectedTextInAiResponse();
    if (!match) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) {
        console.log("[nebulaONE search] selection detected but not inside an AI response — ignoring");
      }
      hideReplyTooltip();
      return;
    }
    console.log("[nebulaONE search] AI-response selection detected, showing reply tooltip:", match.text.slice(0, 60));
    showReplyTooltip(match.rect, match.text);
  });

  function findComposerRoot(textarea, sendBtn) {
    let node = textarea.parentElement;
    while (node) {
      if (node.contains(sendBtn)) return node;
      node = node.parentElement;
    }
    return textarea.parentElement;
  }

  function setQuote(text) {
    currentQuote = text.trim();
    // DEBUG checkpoint 2: the quote as captured into chip/send state.
    console.log("[nebulaONE search] DEBUG step 2 — quote captured into state:", JSON.stringify(currentQuote));
    renderQuoteChip();
  }

  function clearQuote() {
    currentQuote = null;
    if (quoteChipEl && quoteChipEl.parentNode) quoteChipEl.parentNode.removeChild(quoteChipEl);
    quoteChipEl = null;
  }

  function renderQuoteChip() {
    const textarea = document.getElementById(CHAT_INPUT_ID);
    const sendBtn = document.querySelector(SEND_BUTTON_SELECTOR);
    if (!textarea || !sendBtn) {
      console.warn("[nebulaONE search] renderQuoteChip: textarea or send button not found", {
        textarea: !!textarea,
        sendBtn: !!sendBtn
      });
      return;
    }
    console.log("[nebulaONE search] renderQuoteChip: rendering chip");

    if (!quoteChipEl) {
      quoteChipEl = document.createElement("div");
      quoteChipEl.id = "nebula-quote-chip";
      quoteChipEl.innerHTML = `
        <div id="nebula-quote-chip-text"></div>
        <button id="nebula-quote-chip-close" title="Remove quote">✕</button>
      `;
      const composerRoot = findComposerRoot(textarea, sendBtn);
      composerRoot.insertBefore(quoteChipEl, composerRoot.firstChild);
      quoteChipEl.querySelector("#nebula-quote-chip-close").addEventListener("click", clearQuote);
    }
    quoteChipEl.querySelector("#nebula-quote-chip-text").textContent = currentQuote;
  }

  // React tracks <textarea> values via its own property setter, so plain
  // `textarea.value = x` doesn't trigger its onChange — bypass it with the
  // native setter, then dispatch a real "input" event React does listen for.
  function setNativeTextareaValue(textarea, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function buildOutgoingMessage(quote, question) {
    // Plain text, not markdown — nebulaONE renders markdown in AI responses
    // but not in the user's own sent messages, so a "> " blockquote prefix
    // just shows up as a literal character instead of being styled.
    const quotedBlock = `"${quote.trim()}"`;
    return question ? `${quotedBlock}\n\n${question}` : quotedBlock;
  }

  // Shared by both send triggers (button click and Enter key) below. Cancels
  // the original event entirely, injects quote+question into the composer,
  // then — once React has had a couple of frames to actually commit that
  // state — re-fires a fresh version of the same trigger so the real send
  // handler reads the combined value instead of a pre-injection snapshot.
  function performQuotedSend(redispatch) {
    const quotedText = currentQuote;
    clearQuote(); // clear now so the redispatched trigger below passes through untouched

    const textarea = document.getElementById(CHAT_INPUT_ID);
    if (!textarea) return;
    const combined = buildOutgoingMessage(quotedText, textarea.value);
    // DEBUG checkpoint 3: fully assembled outgoing message, before it's set
    // into nebulaONE's input.
    console.log("[nebulaONE search] DEBUG step 3 — assembled message before injection:", JSON.stringify(combined));
    setNativeTextareaValue(textarea, combined);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const liveTextarea = document.getElementById(CHAT_INPUT_ID);
        // DEBUG checkpoint 4: the actual input value right before the real
        // send action is re-triggered.
        console.log(
          "[nebulaONE search] DEBUG step 4 — input value right before send:",
          liveTextarea ? JSON.stringify(liveTextarea.value) : "(textarea not found)"
        );

        redispatch();

        setTimeout(() => {
          const after = document.getElementById(CHAT_INPUT_ID);
          console.log(
            "[nebulaONE search] textarea value 300ms after re-send:",
            after ? JSON.stringify(after.value) : "(textarea not found)"
          );
        }, 300);
      });
    });
  }

  // Capture-phase listener runs before the send button's own click handler.
  document.addEventListener(
    "click",
    (e) => {
      if (!currentQuote) return;
      const sendBtn = e.target.closest(SEND_BUTTON_SELECTOR);
      if (!sendBtn) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      performQuotedSend(() => {
        // Re-query fresh rather than reusing this reference — if React
        // re-rendered the composer from our injected input event, the old
        // node could be stale/detached.
        const freshSendBtn = document.querySelector(SEND_BUTTON_SELECTOR);
        if (!freshSendBtn) {
          console.warn("[nebulaONE search] send button not found for re-dispatch");
          return;
        }
        freshSendBtn.click();
      });
    },
    true
  );

  // Enter (without Shift) submits in this composer, same problem as the
  // click case: intercepting and letting the original keydown continue
  // would submit before our injected text is committed. Cancel it, inject,
  // then re-fire a fresh Enter keydown on the textarea.
  document.addEventListener(
    "keydown",
    (e) => {
      if (!currentQuote) return;
      if (e.key !== "Enter" || e.shiftKey) return;
      if (!e.target || e.target.id !== CHAT_INPUT_ID) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      console.log("[nebulaONE search] intercepted Enter-to-send with a pending quote");

      performQuotedSend(() => {
        const liveTextarea = document.getElementById(CHAT_INPUT_ID);
        if (!liveTextarea) {
          console.warn("[nebulaONE search] textarea not found for Enter re-dispatch");
          return;
        }
        liveTextarea.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true
          })
        );
      });
    },
    true
  );

  // Exposed so super-search.js can reuse the same tested navigate-and-
  // highlight flow for chat (and artifact, via a synthetic chat item)
  // results, instead of duplicating the jump-to-message logic above.
  if (window.__nebulaSearch) {
    window.__nebulaSearch.navigateToChat = navigateToChat;
  }
})();

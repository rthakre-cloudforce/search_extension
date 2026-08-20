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
 * Clicking a result first tries an in-app navigation (pushState +
 * popstate — React Router's history listener reacts to popstate, so this
 * should switch chats without a full page load). We then watch the DOM
 * for the target chat's name to show up; if that never happens within a
 * few seconds, we fall back to a real navigation exactly once so the user
 * isn't stranded. Either way, once the chat is showing, we locate the
 * specific message via DOM text matching (nudging the list to scroll up
 * if it isn't mounted yet), then highlight every occurrence of the search
 * term on the page with a Ctrl+F-style next/prev toolbar.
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
    const re = new RegExp(escapeRegExp(query), "ig");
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

  function normalizeText(s) {
    return String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const PENDING_JUMP_KEY = "nebulaFtsPendingJump";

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
      url,
      viaFullReload: false
    };

    console.log("[nebulaONE search] navigateToChat →", url, pending);

    // Try an in-app navigation first — pushState + popstate is the usual way
    // to nudge a client-side router without a full page load. Untested
    // against nebulaONE's actual router; resumeJump() below detects if this
    // didn't work and falls back to a real navigation.
    try {
      history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
      console.log("[nebulaONE search] pushState+popstate dispatched, location is now", window.location.href);
    } catch (e) {
      console.warn("[nebulaONE search] pushState/popstate threw", e);
    }

    resumeJump(pending);
  }

  // ------------------------------------------------------------------
  // Jump-to-message: locate the chat/message and highlight it
  // ------------------------------------------------------------------

  const MAX_LOCATE_ATTEMPTS = 20;
  const LOCATE_RETRY_DELAY_MS = 500;

  // Best-effort: find the smallest element whose text contains the start of
  // the target message. Assumes the rendered message text still contains a
  // long-enough literal run of the original text — may need tuning against
  // the real DOM (e.g. if the UI reformats markdown).
  function findMessageElement(fingerprint) {
    if (!fingerprint) return null;
    const all = document.querySelectorAll("body *");
    let best = null;
    for (const el of all) {
      if (el.closest("#nebula-fts-panel, #nebula-fts-findbar")) continue;
      if (el.children.length > 6) continue; // skip large wrapping containers
      const t = normalizeText(el.innerText || el.textContent || "");
      if (t && t.includes(fingerprint)) {
        if (!best || t.length < best.text.length) best = { el, text: t };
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
    const fingerprint = normalizeText(pending.text).slice(0, 80);
    let target = null;

    // No more guessing whether the chat "loaded" before searching — that
    // heuristic was unreliable and was forcing an unwanted full reload even
    // when the in-app navigation had already silently succeeded. Just search
    // for the actual target message directly; if pushState really did switch
    // chats, it shows up in the DOM almost immediately regardless.
    for (let attempt = 0; attempt < MAX_LOCATE_ATTEMPTS && !target; attempt++) {
      target = findMessageElement(fingerprint);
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
      if (!pending.viaFullReload) {
        // Give it the full retry budget (~10s) before ever falling back —
        // only reached if the message genuinely never showed up at all.
        console.warn("[nebulaONE search] couldn't locate the message after in-app navigation, falling back to a full reload");
        try {
          sessionStorage.setItem(PENDING_JUMP_KEY, JSON.stringify({ ...pending, viaFullReload: true }));
        } catch (e) {
          // If storage isn't available, still force the reload — losing
          // the exact-message jump is better than never navigating.
        }
        window.location.href = pending.url;
        return;
      }
      setStatus("Opened the chat — couldn't auto-scroll to the exact message.");
      setTimeout(() => setStatus(""), 4000);
      highlightQueryAndBuildFindBar(pending.query, document.body);
      return;
    }

    target.scrollIntoView({ block: "center", behavior: "smooth" });
    setStatus("");
    highlightQueryAndBuildFindBar(pending.query, target);
  }

  // Resume a jump that survived a full-page reload (the fallback path).
  (function resumePendingJumpFromStorage() {
    let pending;
    try {
      const raw = sessionStorage.getItem(PENDING_JUMP_KEY);
      if (!raw) return;
      sessionStorage.removeItem(PENDING_JUMP_KEY);
      pending = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!pending || !pending.chatId) return;
    console.log("[nebulaONE search] resuming pending jump after full reload", pending);
    resumeJump(pending);
  })();

  // ------------------------------------------------------------------
  // Ctrl+F-style highlight + next/prev toolbar
  // ------------------------------------------------------------------

  let activeMarks = [];
  let activeMarkIndex = -1;

  function clearHighlights() {
    document.querySelectorAll("mark.nebula-fts-jump-mark").forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(mark.textContent), mark);
      parent.normalize();
    });
    activeMarks = [];
    activeMarkIndex = -1;
    const bar = document.getElementById("nebula-fts-findbar");
    if (bar) bar.remove();
    document.removeEventListener("keydown", handleFindBarKeydown, true);
  }

  function highlightQueryAndBuildFindBar(query, anchorEl) {
    console.log("[nebulaONE search] highlightQueryAndBuildFindBar called with query:", query);
    clearHighlights();
    if (!query || !query.trim()) return;

    const re = new RegExp(escapeRegExp(query), "ig");
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        re.lastIndex = 0;
        if (!re.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        const parentEl = node.parentElement;
        if (!parentEl) return NodeFilter.FILTER_REJECT;
        if (parentEl.tagName === "SCRIPT" || parentEl.tagName === "STYLE") return NodeFilter.FILTER_REJECT;
        if (parentEl.closest("#nebula-fts-panel, #nebula-fts-findbar")) return NodeFilter.FILTER_REJECT;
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
        const frag = document.createDocumentFragment();
        let lastIndex = 0;
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(text))) {
          if (match.index > lastIndex) {
            frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
          }
          const mark = document.createElement("mark");
          mark.className = "nebula-fts-jump-mark";
          mark.textContent = match[0];
          frag.appendChild(mark);
          activeMarks.push(mark);
          lastIndex = match.index + match[0].length;
          if (match[0].length === 0) re.lastIndex++;
        }
        if (lastIndex < text.length) {
          frag.appendChild(document.createTextNode(text.slice(lastIndex)));
        }
        node.parentNode.replaceChild(frag, node);
      } catch (err) {
        console.warn("[nebulaONE search] failed to highlight one text node, continuing with the rest:", err);
      }
    });

    console.log("[nebulaONE search] highlight built", activeMarks.length, "marks");
    if (!activeMarks.length) return;

    let startIndex = activeMarks.findIndex((mark) => anchorEl && anchorEl.contains(mark));
    if (startIndex === -1) startIndex = 0;

    buildFindBar();
    goToMark(startIndex);
    document.addEventListener("keydown", handleFindBarKeydown, true);
  }

  function buildFindBar() {
    const bar = document.createElement("div");
    bar.id = "nebula-fts-findbar";
    bar.innerHTML = `
      <button data-action="prev" title="Previous match (Shift+Enter)">▲</button>
      <span id="nebula-fts-findbar-count"></span>
      <button data-action="next" title="Next match (Enter)">▼</button>
      <button data-action="close" title="Close (Esc)">✕</button>
    `;
    document.body.appendChild(bar);
    bar.querySelector('[data-action="prev"]').addEventListener("click", () => stepMark(-1));
    bar.querySelector('[data-action="next"]').addEventListener("click", () => stepMark(1));
    bar.querySelector('[data-action="close"]').addEventListener("click", clearHighlights);
  }

  function stepMark(delta) {
    if (!activeMarks.length) return;
    goToMark(activeMarkIndex + delta);
  }

  function goToMark(index) {
    if (!activeMarks.length) return;
    if (activeMarkIndex >= 0 && activeMarks[activeMarkIndex]) {
      activeMarks[activeMarkIndex].classList.remove("active");
    }
    activeMarkIndex = ((index % activeMarks.length) + activeMarks.length) % activeMarks.length;
    const mark = activeMarks[activeMarkIndex];
    mark.classList.add("active");
    mark.scrollIntoView({ block: "center", behavior: "smooth" });
    const counter = document.getElementById("nebula-fts-findbar-count");
    if (counter) counter.textContent = `${activeMarkIndex + 1} / ${activeMarks.length}`;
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
})();

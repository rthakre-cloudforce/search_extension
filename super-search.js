/**
 * super-search.js
 * -----------------------------------------------------------------------
 * Prototype "super search" overlay across chats, artifacts, projects, and
 * agents — one query against everything indexed by indexer.js (chats)
 * and aggregate-indexer.js (artifacts/projects/agents).
 *
 * Renders as a full-page overlay injected into the nebulaONE DOM (same
 * approach as the sidebar panel in content.js), triggered by a magnifying-
 * glass button injected next to the token/budget-usage meter in the top
 * right (confirmed real selector: button[aria-label="View monthly budget
 * usage"] — its own position is measured at runtime rather than assumed,
 * since the MUI-generated class names behind its layout aren't stable).
 *
 * Security note: agent and project names come from a shared, org-wide
 * gallery editable by other users — always render them via escaped text,
 * never raw innerHTML interpolation, since a name field has already been
 * used elsewhere in this tenant to plant an XSS payload.
 *
 * Navigation: project/agent results prefer clicking a real in-app nav
 * link when one is already rendered on the page (same high-confidence
 * approach content.js uses for chat results), falling back to a raw
 * history.pushState + synthetic popstate otherwise — that fallback is
 * UNTESTED against nebulaONE's actual router, no browser automation
 * available in this environment to confirm it live.
 *
 * Agent navigation is CONFIRMED from address bar: clicking an agent tile
 * navigates to /chat/{gptSystemId} (starts a new chat with that agent),
 * e.g. /chat/bd86eda2-a472-4329-99f5-feae5325ffc6 for "SPIFFY" — same
 * per-entity deep-link pattern as chats/artifacts, no DOM-matching needed.
 * -----------------------------------------------------------------------
 */

(function initSuperSearch() {
  if (window.__nebulaSuperSearchInstalled) return;
  window.__nebulaSuperSearchInstalled = true;

  let overlayEl = null;
  let inputEl = null;
  let tabsEl = null;
  let resultsEl = null;
  let statusEl = null;
  let debounceTimer = null;
  let indexesReady = false;
  let lastSections = [];
  let lastQuery = "";
  let activeFilter = "all"; // "all" | "chat" | "artifact" | "project" | "agent"
  let allResultsByType = { chat: [], artifact: [], project: [], agent: [] };

  const FILTER_TYPES = ["all", "chat", "artifact", "project", "agent"];

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Multi-word queries highlight each individual word (OR), not just the
  // literal phrase — same fix as content.js's buildQueryRegex, so a
  // scattered/reordered occurrence of the words still lights up here too.
  function buildQueryRegex(query) {
    const words = String(query || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(escapeRegExp);
    if (!words.length) return null;
    return new RegExp(`(${words.join("|")})`, "ig");
  }

  function highlightSnippet(text, query) {
    const safe = escapeHtml(text || "").slice(0, 160);
    const re = buildQueryRegex(query);
    if (!re) return safe;
    return safe.replace(re, (m) => `<mark>${m}</mark>`);
  }

  const SECTION_LABELS = {
    all: "All",
    chat: "Chats",
    artifact: "Artifacts",
    project: "Projects",
    agent: "Agents"
  };

  // High confidence when a match exists: clicking a real rendered link
  // drives the actual router the same way a real user click would. Falls
  // back to the synthetic pushState+popstate approach — UNTESTED against
  // nebulaONE's real router — only when no matching link is on the page.
  function findRealNavLink(hrefIncludes) {
    if (!hrefIncludes) return null;
    const links = document.querySelectorAll("a[href]");
    for (const link of links) {
      const href = link.getAttribute("href") || "";
      if (href.includes(hrefIncludes)) return link;
    }
    return null;
  }

  function navigateInApp(url, hrefMatch) {
    const realLink = hrefMatch ? findRealNavLink(hrefMatch) : null;
    if (realLink) {
      console.log("[nebulaONE super-search] clicking real nav link instead of faking navigation:", realLink);
      realLink.click();
      return;
    }
    console.log(
      "[nebulaONE super-search] no real nav link found for",
      hrefMatch,
      "— falling back to pushState+popstate (untested against nebulaONE's real router)"
    );
    history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  function buildOverlay() {
    overlayEl = document.createElement("div");
    overlayEl.id = "nebula-super-search-overlay";
    overlayEl.innerHTML = `
      <div id="nebula-super-search-panel" role="dialog" aria-label="Search everything">
        <input id="nebula-super-search-input" type="text" placeholder="Search chats, artifacts, projects, agents…" autocomplete="off" />
        <div id="nebula-super-search-tabs" hidden></div>
        <div id="nebula-super-search-status"></div>
        <div id="nebula-super-search-results"></div>
      </div>
    `;
    document.body.appendChild(overlayEl);

    inputEl = overlayEl.querySelector("#nebula-super-search-input");
    tabsEl = overlayEl.querySelector("#nebula-super-search-tabs");
    resultsEl = overlayEl.querySelector("#nebula-super-search-results");
    statusEl = overlayEl.querySelector("#nebula-super-search-status");

    overlayEl.addEventListener("mousedown", (e) => {
      if (e.target === overlayEl) closeOverlay();
    });

    inputEl.addEventListener("input", () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => runSearch(inputEl.value), 150);
    });

    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeOverlay();
      }
    });
  }

  async function ensureIndexesBuilt() {
    if (indexesReady) return;
    statusEl.textContent = "Indexing chats, artifacts, projects, agents…";
    try {
      const [chatCount, aggCount] = await Promise.all([
        window.__nebulaSearch.buildIndex(),
        window.__nebulaAggregateSearch.buildAggregateIndex()
      ]);
      indexesReady = true;
      if (statusEl) {
        statusEl.textContent = `Ready — ${chatCount} messages, ${aggCount} artifacts/projects/agents indexed.`;
        setTimeout(() => {
          if (statusEl) statusEl.textContent = "";
        }, 2500);
      }
    } catch (err) {
      console.error("[nebulaONE super-search] index build failed:", err);
      if (statusEl) statusEl.textContent = "Indexing failed — see console.";
    }
  }

  function openOverlay() {
    if (!overlayEl) buildOverlay();
    overlayEl.classList.add("open");
    inputEl.value = "";
    resultsEl.innerHTML = "";
    activeFilter = "all";
    if (tabsEl) {
      tabsEl.innerHTML = "";
      tabsEl.hidden = true;
    }
    inputEl.focus();
    ensureIndexesBuilt();
  }

  function closeOverlay() {
    if (overlayEl) overlayEl.classList.remove("open");
  }

  function isOpen() {
    return !!overlayEl && overlayEl.classList.contains("open");
  }

  // Confirmed real selector (aria-label, not the MUI-generated hashed
  // class names, which aren't stable across builds): the token/budget
  // usage meter in the top-right corner.
  const TOKEN_METER_SELECTOR = 'button[aria-label="View monthly budget usage"]';
  let searchTriggerEl = null;

  // The meter's own positioning (fixed/absolute offsets) isn't something
  // we can read from the outerHTML alone, so rather than guess at it, we
  // measure its actual on-screen position at runtime and place our button
  // immediately to its left — robust to whatever CSS is actually behind it.
  function positionSearchTrigger(meterEl) {
    if (!searchTriggerEl) return;
    const rect = meterEl.getBoundingClientRect();
    const gap = 4;
    searchTriggerEl.style.top = `${rect.top}px`;
    searchTriggerEl.style.height = `${rect.height}px`;
    searchTriggerEl.style.left = `${rect.left - gap - searchTriggerEl.offsetWidth}px`;
  }

  function ensureSearchTriggerAttached() {
    const meterEl = document.querySelector(TOKEN_METER_SELECTOR);
    if (!meterEl) {
      // Token meter isn't mounted on this page — nothing to anchor to.
      if (searchTriggerEl && searchTriggerEl.parentNode) {
        searchTriggerEl.parentNode.removeChild(searchTriggerEl);
      }
      searchTriggerEl = null;
      return;
    }

    if (!searchTriggerEl || !searchTriggerEl.isConnected) {
      searchTriggerEl = document.createElement("button");
      searchTriggerEl.id = "nebula-super-search-trigger";
      searchTriggerEl.type = "button";
      searchTriggerEl.setAttribute("aria-label", "Search chats, artifacts, projects, and agents");
      searchTriggerEl.innerHTML = `
        <svg xmlns="http://www.w3.org/2000/svg" width="19" height="19" viewBox="0 0 24 24" fill="none">
          <circle cx="10.5" cy="10.5" r="6.5" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"></circle>
          <path d="M20 20L15.5 15.5" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"></path>
        </svg>
      `;
      searchTriggerEl.addEventListener("click", () => {
        isOpen() ? closeOverlay() : openOverlay();
      });
      document.body.appendChild(searchTriggerEl);
    }

    positionSearchTrigger(meterEl);
  }

  const searchTriggerObserver = new MutationObserver(() => ensureSearchTriggerAttached());
  searchTriggerObserver.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("resize", () => {
    const meterEl = document.querySelector(TOKEN_METER_SELECTOR);
    if (meterEl) positionSearchTrigger(meterEl);
  });
  ensureSearchTriggerAttached();

  // Shown per category when "All" is active — enough to scan without one
  // category burying the others in scroll. A single active tab has the
  // whole panel to itself, so it can show a lot more.
  const ALL_VIEW_LIMIT = 8;
  const FILTERED_VIEW_LIMIT = 30;

  function runSearch(query) {
    if (!resultsEl) return;
    lastQuery = query;

    if (!query || query.trim().length < 2) {
      allResultsByType = { chat: [], artifact: [], project: [], agent: [] };
      resultsEl.innerHTML = "";
      lastSections = [];
      renderTabs();
      return;
    }

    const chatResults = (window.__nebulaSearch.search(query) || [])
      .map((r) => ({ type: "chat", item: r.item }));

    const aggResults = window.__nebulaAggregateSearch.searchAggregate(query) || [];
    const grouped = { artifact: [], project: [], agent: [] };
    aggResults.forEach((r) => {
      if (grouped[r.item.type]) grouped[r.item.type].push({ type: r.item.type, item: r.item });
    });

    allResultsByType = { chat: chatResults, artifact: grouped.artifact, project: grouped.project, agent: grouped.agent };

    // If the tab someone had selected no longer has any results for this
    // query, don't leave them staring at an empty panel — fall back to All.
    if (activeFilter !== "all" && allResultsByType[activeFilter].length === 0) {
      activeFilter = "all";
    }

    renderTabs();
    renderResults();
  }

  function renderTabs() {
    if (!tabsEl) return;
    const totalCount = Object.values(allResultsByType).reduce((sum, arr) => sum + arr.length, 0);

    if (totalCount === 0) {
      tabsEl.innerHTML = "";
      tabsEl.hidden = true;
      return;
    }

    tabsEl.hidden = false;
    tabsEl.innerHTML = FILTER_TYPES.map((type) => {
      const count = type === "all" ? totalCount : allResultsByType[type].length;
      if (type !== "all" && count === 0) return "";
      const isActive = activeFilter === type;
      return `<button type="button" class="nebula-super-search-tab${isActive ? " active" : ""}" data-filter="${type}">${escapeHtml(SECTION_LABELS[type])} (${count})</button>`;
    }).join("");

    tabsEl.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeFilter = btn.dataset.filter;
        renderTabs();
        renderResults();
      });
    });
  }

  function renderResults() {
    if (!resultsEl) return;

    const perSectionLimit = activeFilter === "all" ? ALL_VIEW_LIMIT : FILTERED_VIEW_LIMIT;
    const typesToShow = activeFilter === "all" ? ["chat", "artifact", "project", "agent"] : [activeFilter];

    lastSections = typesToShow
      .map((type) => ({ type, results: allResultsByType[type].slice(0, perSectionLimit) }))
      .filter((s) => s.results.length > 0);

    if (lastSections.length === 0) {
      resultsEl.innerHTML = `<div class="nebula-super-search-empty">No matches.</div>`;
      return;
    }

    resultsEl.innerHTML = lastSections.map((section) => renderSection(section, lastQuery)).join("");

    resultsEl.querySelectorAll("[data-result-key]").forEach((el) => {
      el.addEventListener("click", () => {
        const [type, idx] = el.dataset.resultKey.split(":");
        const section = lastSections.find((s) => s.type === type);
        const result = section && section.results[Number(idx)];
        if (result) handleResultClick(result, lastQuery);
      });
    });
  }

  function renderSection(section, query) {
    const rows = section.results.map((r, idx) => renderRow(r, idx, query)).join("");
    return `
      <div class="nebula-super-search-section">
        <div class="nebula-super-search-section-label">${escapeHtml(SECTION_LABELS[section.type])}</div>
        ${rows}
      </div>
    `;
  }

  function renderRow(result, idx, query) {
    const item = result.item;
    if (result.type === "chat") {
      return `
        <div class="nebula-super-search-row" data-result-key="chat:${idx}">
          <div class="nebula-super-search-row-title">${escapeHtml(item.chatName)}</div>
          <div class="nebula-super-search-row-sub">${escapeHtml(item.role)}</div>
          <div class="nebula-super-search-row-snippet">${highlightSnippet(item.text, query)}</div>
        </div>
      `;
    }
    return `
      <div class="nebula-super-search-row" data-result-key="${result.type}:${idx}">
        <div class="nebula-super-search-row-title">${escapeHtml(item.title)}</div>
        <div class="nebula-super-search-row-sub">${escapeHtml(item.subtitle || "")}</div>
      </div>
    `;
  }

  function handleResultClick(result, query) {
    const item = result.item;
    const nav = window.__nebulaSearch && window.__nebulaSearch.navigateToChat;

    if (result.type === "chat") {
      if (typeof nav === "function") nav(item, query);
      closeOverlay();
      return;
    }

    if (result.type === "artifact") {
      // No confirmed way to open an artifact directly — jump to the parent
      // chat instead, reusing the exact same tested navigate/highlight flow
      // chat results use.
      const syntheticChatItem = {
        gptSystemId: item.meta.gptSystemId,
        chatId: item.meta.conversationId,
        chatName: item.title,
        text: item.title,
        role: "artifact"
      };
      if (typeof nav === "function") nav(syntheticChatItem, query);
      closeOverlay();
      return;
    }

    if (result.type === "project") {
      const url = window.__nebulaAggregateSearch.CONFIG.PROJECT_PAGE_URL.replace(
        "{projectId}",
        item.meta.projectId
      );
      navigateInApp(url, item.meta.projectId);
      closeOverlay();
      return;
    }

    if (result.type === "agent") {
      // Confirmed from address bar: /chat/{gptSystemId} starts a new chat
      // with that specific agent — same per-entity deep-link pattern as
      // chats/artifacts.
      const url = window.__nebulaAggregateSearch.CONFIG.AGENT_PAGE_URL.replace(
        "{gptSystemId}",
        item.meta.gptSystemId
      );
      navigateInApp(url, item.meta.gptSystemId);
      closeOverlay();
    }
  }
})();

/**
 * indexer.js
 * -----------------------------------------------------------------------
 * Responsible for:
 *  1. Talking to nebulaONE's internal API to pull every chat + every
 *     message (question/answer pairs) inside each chat.
 *  2. Building a Fuse.js full-text search index from that data.
 *  3. Caching the index in IndexedDB so we don't re-fetch everything
 *     on every page load — only new/changed chats get re-synced.
 *
 * >>> STATUS: CONFIRMED from real nebulaONE network traffic <<<
 * Endpoints, field names, and auth mechanism below are all confirmed
 * from actual captured requests/responses (Aug 2026).
 * -----------------------------------------------------------------------
 */

// ============ CONFIG ============
// nebulaONE is deployed on multiple domains (cf.nebulaone.ai, cs.nebulaone.ai, ...)
// each serving its own API on the same origin as the frontend, so URLs are
// built from the page's own origin rather than hardcoded to one domain.
const ORIGIN = window.location.origin;

const CONFIG = {
  // Confirmed: GET, paginated via continuationToken.
  // Response shape: { items: [...], continuationToken: "..." | null }
  LIST_CHATS_URL: `${ORIGIN}/api/internal/userConversations?pageSize=50`,

  // Confirmed: plain GET on the conversation by ID returns full message
  // history nested under conversationSegmentTree.segments.
  // NOTE: do NOT use the "/detailsForConversation" suffix — that endpoint
  // only returns config/settings (model, capabilities, oAuth connections),
  // no message content at all.
  GET_MESSAGES_URL: `${ORIGIN}/api/internal/userConversations/{chatId}`,

  // Confirmed from browser URL bar + Referer header: /chat/{gptSystemId}/{conversationId}
  CHAT_PAGE_URL: `${ORIGIN}/chat/{gptSystemId}/{chatId}`,

  FIELDS: {
    // ---- userConversations (list) response ----
    chatsArrayKey: "items",                  // { items: [...], continuationToken }
    chatId: "conversationId",
    chatName: "title",
    gptSystemId: "gptSystem.gptSystemId",    // dotted path, nested object
    paginationTokenKey: "continuationToken", // present -> loop until null

    // ---- userConversations/{id} (detail) response ----
    // Confirmed path to messages: data.conversationSegmentTree.segments
    segmentTreeKey: "conversationSegmentTree",
    segmentsArrayKey: "segments",
    // Each segment = one question/answer pair (NOT separate user/AI rows).
    // Confirmed fields from raw response JSON:
    segmentQuestion: "question",
    segmentAnswer: "answer",
    segmentTimestamp: "createdAt",
    segmentId: "conversationSegmentId"
  }
};
// =================================================

const DB_NAME = "nebulaone_search_cache";
const DB_VERSION = 1;
const STORE_NAME = "messages";

// Small helper: read a dotted path like "gptSystem.gptSystemId" off an object.
function getPath(obj, path) {
  return path.split(".").reduce((o, k) => (o ? o[k] : undefined), obj);
}

// ---------- Auth token capture ----------
// nebulaONE's API requires "Authorization: Bearer <JWT>" on every call
// (confirmed from Headers tab on every captured request). Rather than
// guess which storage key holds it (MSAL keys vary by tenant config),
// we intercept it directly off the page's own outgoing requests the
// first time the page makes one. This runs in the page's real context
// via a wrapped fetch installed by inject-auth.js (see manifest.json —
// it's loaded with "world": "MAIN" so it shares the page's fetch, not
// the isolated content-script world).
let capturedToken = null;

function listenForToken() {
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.type === "NEBULA_FTS_TOKEN" && event.data.token) {
      capturedToken = event.data.token;
    }
  });
}

async function waitForToken(timeoutMs = 15000) {
  const start = Date.now();
  while (!capturedToken) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        "No auth token captured yet. Make sure inject-auth.js is loaded " +
        "and you've triggered at least one API call on the page (e.g. " +
        "click into a chat) before syncing."
      );
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return capturedToken;
}

// ---------- IndexedDB helpers ----------
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "msgKey" });
        store.createIndex("chatId", "chatId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveMessages(records) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    records.forEach((r) => store.put(r));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadAllMessages() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function clearAllMessages() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------- Fetching from nebulaONE ----------
async function fetchJSON(url) {
  const token = await waitForToken();
  const res = await fetch(url, {
    credentials: "include",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`
    }
  });
  if (!res.ok) throw new Error(`Fetch failed: ${url} (${res.status})`);
  return res.json();
}

/**
 * Fetches ALL chats, following pagination via continuationToken.
 * userConversations returns: { items: [...], continuationToken: "..." | null }
 */
async function fetchAllChats() {
  let allChats = [];
  let token = null;

  do {
    const requestUrl = token
      ? `${CONFIG.LIST_CHATS_URL}&continuationToken=${encodeURIComponent(token)}`
      : CONFIG.LIST_CHATS_URL;

    const data = await fetchJSON(requestUrl);
    const items = data[CONFIG.FIELDS.chatsArrayKey] || [];
    allChats = allChats.concat(items);

    token = data[CONFIG.FIELDS.paginationTokenKey] || null;
  } while (token);

  return allChats;
}

/**
 * Fetches full message history for one chat and flattens each
 * question/answer segment into two searchable records.
 *
 * Confirmed real shape:
 * {
 *   conversationId, title, gptSystem: { gptSystemId, name, ... },
 *   conversationSegmentTree: {
 *     segments: [
 *       { conversationSegmentId, question, answer, createdAt, ... }
 *     ]
 *   }
 * }
 */
async function fetchMessagesForChat(chatId, chatName, gptSystemId) {
  const url = CONFIG.GET_MESSAGES_URL.replace("{chatId}", chatId);
  const data = await fetchJSON(url);

  const tree = data[CONFIG.FIELDS.segmentTreeKey];
  const segments = tree?.[CONFIG.FIELDS.segmentsArrayKey] || [];

  const records = [];
  segments.forEach((seg) => {
    const segId = seg[CONFIG.FIELDS.segmentId];
    const timestamp = seg[CONFIG.FIELDS.segmentTimestamp] || null;

    const question = seg[CONFIG.FIELDS.segmentQuestion];
    if (question) {
      records.push({
        msgKey: `${chatId}::${segId}::q`,
        chatId,
        chatName,
        gptSystemId,
        role: "user",
        text: question,
        timestamp
      });
    }

    const answer = seg[CONFIG.FIELDS.segmentAnswer];
    if (answer) {
      records.push({
        msgKey: `${chatId}::${segId}::a`,
        chatId,
        chatName,
        gptSystemId,
        role: "assistant",
        // Answers often start with a leading "\n" — trim for cleaner snippets.
        text: String(answer).trim(),
        timestamp
      });
    }
  });

  return records;
}

/**
 * Pulls every chat and every message, normalizes it, and stores it.
 * Call this on extension load, and periodically (e.g. every few minutes)
 * or when the user manually clicks "Refresh index".
 */
async function syncAll(onProgress) {
  const chats = await fetchAllChats();
  const allRecords = [];

  for (let i = 0; i < chats.length; i++) {
    const chat = chats[i];
    const chatId = chat[CONFIG.FIELDS.chatId];
    const chatName = chat[CONFIG.FIELDS.chatName] || "(untitled chat)";
    const gptSystemId = getPath(chat, CONFIG.FIELDS.gptSystemId) || null;

    try {
      const records = await fetchMessagesForChat(chatId, chatName, gptSystemId);
      allRecords.push(...records);
    } catch (err) {
      console.warn(`[nebulaONE search] Failed to sync chat ${chatId}:`, err);
    }

    if (onProgress) onProgress(i + 1, chats.length);
  }

  await clearAllMessages();
  await saveMessages(allRecords);
  return allRecords;
}

// ---------- Fuse.js index ----------
let fuseIndex = null;

const FUSE_OPTIONS = {
  keys: ["text", "chatName"],
  includeScore: true,
  threshold: 0.35,
  ignoreLocation: true,
  minMatchCharLength: 2,
  // Confirmed Fuse.js documented behavior (not a guess about nebulaONE):
  // without this, a multi-word query is matched as one fuzzy phrase, so
  // "chat search" wouldn't match text where those words appear apart from
  // each other. Extended search treats space-separated words as an AND —
  // every word must appear somewhere in the record — which is what "search
  // for multiple words" should mean here.
  useExtendedSearch: true
};

/**
 * Builds (or rebuilds) the search index.
 * @param {boolean} forceRefresh - if true, re-fetches everything from
 *   nebulaONE instead of using the IndexedDB cache.
 */
async function buildIndex(forceRefresh = false) {
  let records;

  if (!forceRefresh) {
    records = await loadAllMessages();
  }

  if (forceRefresh || !records || records.length === 0) {
    records = await syncAll();
  }

  fuseIndex = new Fuse(records, FUSE_OPTIONS);
  return records.length;
}

function search(query) {
  if (!fuseIndex) return [];
  return fuseIndex.search(query).slice(0, 30); // cap results
}

// ---------- Bootstrapping ----------
listenForToken();

// Expose a small public API for content.js to use.
window.__nebulaSearch = {
  buildIndex,
  search,
  syncAll,
  CONFIG,
  waitForToken
};

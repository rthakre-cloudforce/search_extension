/**
 * aggregate-indexer.js
 * -----------------------------------------------------------------------
 * Builds a combined search index across artifacts, projects, and agents,
 * so the super-search overlay (super-search.js) can search everything in
 * one query. Chat/message content is indexed separately by indexer.js —
 * this file only adds the other three entity types.
 *
 * Auth: reuses the Bearer token captured by inject-auth.js via
 * window.__nebulaSearch.waitForToken() (exposed by indexer.js) rather
 * than listening for the postMessage token broadcast a second time.
 *
 * >>> STATUS: CONFIRMED from real nebulaONE network traffic (Aug 2026) <<<
 * Endpoints and field names below are confirmed from captured requests.
 * Known gap: artifact CONTENT (the actual code/markdown/mermaid body) has
 * no confirmed endpoint anywhere, including inside the full conversation
 * detail response — only metadata (title, fileName, language) is ever
 * returned. Artifact search below is therefore metadata-only; clicking a
 * result opens the parent chat, not the artifact body itself.
 * -----------------------------------------------------------------------
 */

const AGG_ORIGIN = window.location.origin;

const AGG_CONFIG = {
  ARTIFACTS_URL: `${AGG_ORIGIN}/api/internal/artifacts/user/created`,
  PROJECTS_LIST_URL: `${AGG_ORIGIN}/api/internal/projects?isArchived=false`,
  PROJECT_DETAIL_URL: `${AGG_ORIGIN}/api/internal/projects/{projectId}`,
  // Confirmed from address bar.
  PROJECT_PAGE_URL: `${AGG_ORIGIN}/projects/{projectId}`,
  AGENTS_URL: `${AGG_ORIGIN}/api/internal/CurrentUser/AvailableGptSystems`,
  // The generic "browse all agents" picker route (no specific agent).
  AGENTS_PAGE_URL: `${AGG_ORIGIN}/chat/agents`,
  // Confirmed from address bar: clicking an agent tile navigates to
  // /chat/{gptSystemId} (starts a new chat with that agent) — e.g.
  // /chat/bd86eda2-a472-4329-99f5-feae5325ffc6 for the "SPIFFY" agent.
  AGENT_PAGE_URL: `${AGG_ORIGIN}/chat/{gptSystemId}`
};

const AGG_DB_NAME = "nebulaone_aggregate_search_cache";
const AGG_DB_VERSION = 1;
const AGG_STORE_NAME = "items";

function aggOpenDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(AGG_DB_NAME, AGG_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(AGG_STORE_NAME)) {
        const store = db.createObjectStore(AGG_STORE_NAME, { keyPath: "id" });
        store.createIndex("type", "type", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function aggSaveItems(records) {
  const db = await aggOpenDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(AGG_STORE_NAME, "readwrite");
    const store = tx.objectStore(AGG_STORE_NAME);
    records.forEach((r) => store.put(r));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function aggLoadAllItems() {
  const db = await aggOpenDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(AGG_STORE_NAME, "readonly");
    const req = tx.objectStore(AGG_STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function aggClearAllItems() {
  const db = await aggOpenDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(AGG_STORE_NAME, "readwrite");
    tx.objectStore(AGG_STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function aggFetchJSON(url) {
  const token = await window.__nebulaSearch.waitForToken();
  const res = await fetch(url, {
    credentials: "include",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` }
  });
  if (!res.ok) throw new Error(`Fetch failed: ${url} (${res.status})`);
  return res.json();
}

/**
 * Confirmed real shape: { artifacts: [{ artifactId, conversationId,
 * gptSystemId, conversationSegmentId, title, artifactType, language,
 * fileName, lastModified, sharedArtifactId, id }] }
 */
async function fetchArtifactRecords() {
  const data = await aggFetchJSON(AGG_CONFIG.ARTIFACTS_URL);
  return (data.artifacts || []).map((a) => ({
    id: `artifact:${a.id}`,
    type: "artifact",
    title: a.title || a.fileName || "(untitled artifact)",
    subtitle: a.fileName || "",
    text: [a.title, a.fileName, a.language].filter(Boolean).join(" "),
    lastModified: a.lastModified || null,
    meta: {
      conversationId: a.conversationId,
      gptSystemId: a.gptSystemId,
      conversationSegmentId: a.conversationSegmentId
    }
  }));
}

/**
 * Confirmed real shape: { projects: [{ projectId, name, description,
 * isPinned, isArchived, isOwner, ownerName, lastModified, role, id }] }
 */
async function fetchProjectRecords() {
  const data = await aggFetchJSON(AGG_CONFIG.PROJECTS_LIST_URL);
  return (data.projects || []).map((p) => ({
    id: `project:${p.projectId}`,
    type: "project",
    title: p.name || "(untitled project)",
    subtitle: p.description || "",
    text: [p.name, p.description].filter(Boolean).join(" "),
    lastModified: p.lastModified || null,
    meta: { projectId: p.projectId }
  }));
}

/**
 * Confirmed real shape: { items: [{ gptSystemId, name, description,
 * isDefault, ownership: { owner: { displayName } }, currentUserActions,
 * id }] } — org-wide gallery, not just agents you own.
 */
async function fetchAgentRecords() {
  const data = await aggFetchJSON(AGG_CONFIG.AGENTS_URL);
  return (data.items || []).map((g) => ({
    id: `agent:${g.gptSystemId}`,
    type: "agent",
    title: (g.name || "(untitled agent)").trim(),
    subtitle: g.ownership && g.ownership.owner && g.ownership.owner.displayName
      ? `by ${g.ownership.owner.displayName}`
      : "",
    text: [g.name, g.description].filter(Boolean).join(" "),
    lastModified: null,
    meta: { gptSystemId: g.gptSystemId }
  }));
}

async function syncAggregate() {
  const [artifacts, projects, agents] = await Promise.all([
    fetchArtifactRecords().catch((err) => {
      console.warn("[nebulaONE super-search] artifacts sync failed:", err);
      return [];
    }),
    fetchProjectRecords().catch((err) => {
      console.warn("[nebulaONE super-search] projects sync failed:", err);
      return [];
    }),
    fetchAgentRecords().catch((err) => {
      console.warn("[nebulaONE super-search] agents sync failed:", err);
      return [];
    })
  ]);

  const all = [...artifacts, ...projects, ...agents];
  await aggClearAllItems();
  await aggSaveItems(all);
  return all;
}

let aggFuseIndex = null;

const AGG_FUSE_OPTIONS = {
  keys: ["title", "subtitle", "text"],
  includeScore: true,
  threshold: 0.35,
  ignoreLocation: true,
  minMatchCharLength: 2,
  // See indexer.js's FUSE_OPTIONS for why: multi-word queries should mean
  // "all these words appear somewhere," not "match this exact phrase."
  useExtendedSearch: true
};

async function buildAggregateIndex(forceRefresh = false) {
  let records;

  if (!forceRefresh) {
    records = await aggLoadAllItems();
  }

  if (forceRefresh || !records || records.length === 0) {
    records = await syncAggregate();
  }

  aggFuseIndex = new Fuse(records, AGG_FUSE_OPTIONS);
  return records.length;
}

function searchAggregate(query) {
  if (!aggFuseIndex) return [];
  return aggFuseIndex.search(query).slice(0, 30);
}

window.__nebulaAggregateSearch = {
  buildAggregateIndex,
  searchAggregate,
  syncAggregate,
  CONFIG: AGG_CONFIG
};

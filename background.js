const LOG = "[Zotero Library Check]";
const ZOTERO_API = "https://api.zotero.org";

const REFRESH_MIN_AGE_MS = 2 * 60_000;     // skip update if checked < 2 min ago
const GROUPS_CACHE_MS = 5 * 60_000;
const SCAN_CAP = 10_000;                   // safety cap for first scan

let groupsCache = null;
let groupsCacheTime = 0;
let memoryIndex = null;                    // hydrated from storage on demand
const tabResults = new Map();

// --- credentials --------------------------------------------------------

async function getCredentials() {
  const { userId, apiKey } = await chrome.storage.local.get(["userId", "apiKey"]);
  if (!userId || !apiKey) return null;
  return { userId, apiKey };
}

// --- DOI helpers --------------------------------------------------------

function normalizeDoi(d) {
  if (!d) return null;
  return d
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/[.,;)\]]+$/, "")
    .trim()
    .toLowerCase();
}

function doiFromExtra(extra) {
  if (!extra) return null;
  const m = extra.match(/DOI:\s*(10\.\S+)/i);
  return m ? m[1] : null;
}

// --- index persistence --------------------------------------------------

async function loadIndex() {
  if (memoryIndex) return memoryIndex;
  const { libraryIndex } = await chrome.storage.local.get(["libraryIndex"]);
  memoryIndex = libraryIndex || {};
  return memoryIndex;
}

async function saveIndex() {
  if (!memoryIndex) return;
  await chrome.storage.local.set({ libraryIndex: memoryIndex });
}

function removeKeyFromIndex(doiToItems, key) {
  // Remove any references to this item key in any DOI bucket.
  for (const doi of Object.keys(doiToItems)) {
    const filtered = doiToItems[doi].filter((x) => x.key !== key);
    if (filtered.length === 0) delete doiToItems[doi];
    else doiToItems[doi] = filtered;
  }
}

// --- library discovery --------------------------------------------------

async function getLibraries(creds) {
  const now = Date.now();
  if (groupsCache && now - groupsCacheTime < GROUPS_CACHE_MS) return groupsCache;

  const libs = [{ type: "user", name: "My Library", path: `users/${creds.userId}` }];
  try {
    const res = await fetch(`${ZOTERO_API}/users/${creds.userId}/groups`, {
      headers: { "Zotero-API-Key": creds.apiKey },
    });
    if (res.ok) {
      const groups = await res.json();
      for (const g of groups) {
        libs.push({
          type: "group",
          id: g.id,
          name: g.data?.name || `Group ${g.id}`,
          path: `groups/${g.id}`,
        });
      }
      console.log(LOG, "libraries:", libs.map((l) => l.name).join(", "));
    } else {
      console.warn(LOG, "groups fetch failed:", res.status);
    }
  } catch (err) {
    console.warn(LOG, "could not fetch groups:", err.message);
  }
  groupsCache = libs;
  groupsCacheTime = now;
  return libs;
}

// --- incremental index update for one library ---------------------------

async function refreshLibrary(lib, creds, force = false) {
  const index = await loadIndex();
  const existing = index[lib.path];
  const sinceVersion = existing?.version ?? 0;
  const isInitial = sinceVersion === 0;

  // Skip if we updated recently and not forced.
  if (!force && existing && Date.now() - existing.lastUpdated < REFRESH_MIN_AGE_MS) {
    console.log(LOG, `  ${lib.name}: cache fresh, skipping update`);
    return existing;
  }

  const doiToItems = existing?.doiToItems ? { ...existing.doiToItems } : {};
  let start = 0;
  let total = -1;
  let latestVersion = sinceVersion;
  let changedCount = 0;

  console.log(
    LOG,
    `  ${lib.name}: ${isInitial ? "initial scan" : `updating since v${sinceVersion}`}`
  );

  while (true) {
    const url =
      `${ZOTERO_API}/${lib.path}/items?format=json&limit=100&start=${start}` +
      `&itemType=-attachment&since=${sinceVersion}`;
    const res = await fetch(url, { headers: { "Zotero-API-Key": creds.apiKey } });
    if (!res.ok) {
      console.warn(LOG, `  ${lib.name} fetch status:`, res.status);
      break;
    }

    if (total < 0) {
      total = parseInt(res.headers.get("Total-Results") || "0", 10);
      latestVersion = parseInt(
        res.headers.get("Last-Modified-Version") || String(sinceVersion),
        10
      );
      if (isInitial || total > 0) {
        console.log(LOG, `  ${lib.name}: ${total} item(s) changed, library at v${latestVersion}`);
      }
    }

    const items = await res.json();
    if (items.length === 0) break;

    for (const it of items) {
      removeKeyFromIndex(doiToItems, it.key);
      const raw = it.data?.DOI || doiFromExtra(it.data?.extra);
      const doi = normalizeDoi(raw);
      if (doi) {
        (doiToItems[doi] ??= []).push({ key: it.key, title: it.data?.title || "" });
      }
      changedCount++;
    }

    start += items.length;
    if (start >= SCAN_CAP) {
      console.warn(LOG, `  ${lib.name}: hit ${SCAN_CAP}-item cap`);
      break;
    }
    if (start >= total) break;
  }

  // Process deletions for incremental updates (not first scan).
  if (!isInitial) {
    try {
      const delRes = await fetch(
        `${ZOTERO_API}/${lib.path}/deleted?since=${sinceVersion}`,
        { headers: { "Zotero-API-Key": creds.apiKey } }
      );
      if (delRes.ok) {
        const deletions = await delRes.json();
        const deletedKeys = new Set(deletions.items || []);
        if (deletedKeys.size > 0) {
          console.log(LOG, `  ${lib.name}: ${deletedKeys.size} deleted items to purge`);
          for (const doi of Object.keys(doiToItems)) {
            const filtered = doiToItems[doi].filter((x) => !deletedKeys.has(x.key));
            if (filtered.length === 0) delete doiToItems[doi];
            else doiToItems[doi] = filtered;
          }
        }
      }
    } catch (err) {
      console.warn(LOG, `  ${lib.name} deletions fetch failed:`, err.message);
    }
  }

  const entry = {
    version: latestVersion,
    lastUpdated: Date.now(),
    libraryName: lib.name,
    doiToItems,
  };
  index[lib.path] = entry;
  memoryIndex = index;
  await saveIndex();

  console.log(
    LOG,
    `  ${lib.name}: ${changedCount} item(s) processed, ` +
      `${Object.keys(doiToItems).length} total DOIs indexed`
  );
  return entry;
}

// --- main check ---------------------------------------------------------

async function checkDoi(doi, force = false) {
  const creds = await getCredentials();
  if (!creds) {
    console.log(LOG, "no credentials — open the options page");
    return { configured: false, hits: [] };
  }

  console.log(LOG, "checking DOI:", doi);
  const libs = await getLibraries(creds);
  const target = normalizeDoi(doi);
  const hits = [];

  for (const lib of libs) {
    const entry = await refreshLibrary(lib, creds, force);
    const items = entry.doiToItems[target] || [];
    if (items.length > 0) hits.push({ library: lib, items });
  }

  console.log(LOG, "total hits:", hits.length);
  return { configured: true, hits };
}

// --- badge --------------------------------------------------------------

function updateBadge(tabId, result) {
  if (!result.configured) {
    chrome.action.setBadgeText({ tabId, text: "?" });
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#c62828" });
    chrome.action.setTitle({ tabId, title: "Not configured — click the icon" });
    return;
  }
  if (result.hits.length > 0) {
    chrome.action.setBadgeText({ tabId, text: "✓" });
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#2e7d32" });
    const summary = result.hits.map((h) => `${h.library.name} (${h.items.length})`).join("\n");
    chrome.action.setTitle({ tabId, title: `In Zotero:\n${summary}` });
  } else {
    chrome.action.setBadgeText({ tabId, text: "" });
    chrome.action.setTitle({ tabId, title: "Not in your Zotero libraries" });
  }
}

// --- messaging ----------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id ?? msg.tabId;

  if (msg.type === "CHECK_DOI" && msg.doi) {
    checkDoi(msg.doi, msg.force === true).then((result) => {
      if (tabId !== undefined) {
        tabResults.set(tabId, { doi: msg.doi, ...result });
        updateBadge(tabId, result);
      }
      sendResponse({ doi: msg.doi, ...result });
    });
    return true;
  }

  if (msg.type === "GET_TAB_RESULT") {
    sendResponse(tabResults.get(msg.tabId) || null);
    return false;
  }

  if (msg.type === "GET_INDEX_INFO") {
    loadIndex().then((index) => {
      const summary = Object.entries(index).map(([path, e]) => ({
        path,
        name: e.libraryName,
        version: e.version,
        lastUpdated: e.lastUpdated,
        doiCount: Object.keys(e.doiToItems).length,
      }));
      sendResponse(summary);
    });
    return true;
  }

  if (msg.type === "FORCE_REFRESH") {
    (async () => {
      const creds = await getCredentials();
      if (!creds) return sendResponse({ ok: false });
      const libs = await getLibraries(creds);
      for (const lib of libs) await refreshLibrary(lib, creds, true);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "CLEAR_GROUPS_CACHE") {
    groupsCache = null;
    groupsCacheTime = 0;
    memoryIndex = null;
    chrome.storage.local.remove(["libraryIndex"]).then(() => {
      console.log(LOG, "all caches cleared");
      sendResponse({ ok: true });
    });
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => tabResults.delete(tabId));

// --- pre-loading -------------------------------------------------------
// Eagerly refresh all libraries on browser startup or extension update,
// so the first DOI check after opening the browser is already instant.

async function preloadAllLibraries(reason) {
  const creds = await getCredentials();
  if (!creds) {
    console.log(LOG, `${reason}: no credentials, skipping pre-load`);
    return;
  }
  console.log(LOG, `${reason}: pre-loading libraries`);
  const libs = await getLibraries(creds);
  for (const lib of libs) {
    await refreshLibrary(lib, creds, false);
  }
  console.log(LOG, `${reason}: pre-load complete`);
}

chrome.runtime.onStartup.addListener(() => preloadAllLibraries("browser startup"));

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.runtime.openOptionsPage();
  } else if (details.reason === "update") {
    preloadAllLibraries("extension update");
  }
});

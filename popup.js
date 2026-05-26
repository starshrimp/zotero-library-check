// popup.js v0.5 — shows results, plus footer with last-updated info
// and a manual refresh link.

function timeAgo(ms) {
  const diff = Math.max(0, Date.now() - ms);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

async function render() {
  const root = document.getElementById("content");
  const footer = document.getElementById("footer");
  const meta = document.getElementById("meta");
  footer.style.display = "none";

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    root.innerHTML = '<div class="none">No active tab.</div>';
    return;
  }

  // Configured?
  const { userId, apiKey } = await chrome.storage.local.get(["userId", "apiKey"]);
  if (!userId || !apiKey) {
    root.innerHTML =
      '<div class="none">Not configured yet.<br><br>' +
      '<button id="openOptions" style="padding:6px 12px;background:#2e7d32;color:white;border:none;border-radius:3px;cursor:pointer;font-size:12px;">Open settings</button>' +
      "</div>";
    document.getElementById("openOptions").addEventListener("click", () => {
      chrome.runtime.openOptionsPage();
      window.close();
    });
    return;
  }

  // Get cached tab result, or ask content script for fresh DOI.
  let result = await new Promise((resolve) =>
    chrome.runtime.sendMessage({ type: "GET_TAB_RESULT", tabId: tab.id }, resolve)
  );

  if (!result || !result.doi) {
    const fresh = await new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_DOI" }, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp);
        });
      } catch {
        resolve(null);
      }
    });
    if (fresh?.doi) {
      result = await new Promise((resolve) =>
        chrome.runtime.sendMessage(
          { type: "CHECK_DOI", doi: fresh.doi, tabId: tab.id },
          resolve
        )
      );
    }
  }

  if (!result || !result.doi) {
    root.innerHTML =
      '<div class="none">No DOI detected on this page.<br><br>' +
      '<span style="font-size:10px;color:#888">If you just installed or reloaded, refresh the page (F5).</span></div>';
  } else {
    const { doi, hits } = result;
    const doiHtml = `<div class="doi">${esc(doi)}</div>`;

    if (!hits || hits.length === 0) {
      root.innerHTML = doiHtml + '<div class="none">Not in any of your Zotero libraries.</div>';
    } else {
      let html = doiHtml;
      for (const h of hits) {
        const titles = h.items.map((it) => esc(it.title || "(untitled)")).join(", ");
        html += `<div class="hit"><div class="lib">${esc(h.library.name)}</div><div class="title">${titles}</div></div>`;
      }
      root.innerHTML = html;
    }
  }

  // Footer: index info + refresh link
  const info = await new Promise((resolve) =>
    chrome.runtime.sendMessage({ type: "GET_INDEX_INFO" }, resolve)
  );
  if (info && info.length) {
    const newest = Math.max(...info.map((i) => i.lastUpdated || 0));
    const totalDois = info.reduce((sum, i) => sum + (i.doiCount || 0), 0);
    meta.textContent = `${info.length} libraries · ${totalDois.toLocaleString()} DOIs · updated ${timeAgo(newest)}`;
    footer.style.display = "flex";
  }
}

render();

document.getElementById("refresh").addEventListener("click", async (e) => {
  e.preventDefault();
  const root = document.getElementById("content");
  const meta = document.getElementById("meta");
  meta.textContent = "Refreshing…";
  await new Promise((resolve) =>
    chrome.runtime.sendMessage({ type: "FORCE_REFRESH" }, resolve)
  );
  // Also re-check current tab's DOI.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const fresh = await new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_DOI" }, (resp) => {
        void chrome.runtime.lastError;
        resolve(resp);
      });
    } catch {
      resolve(null);
    }
  });
  if (fresh?.doi) {
    await new Promise((resolve) =>
      chrome.runtime.sendMessage(
        { type: "CHECK_DOI", doi: fresh.doi, tabId: tab.id, force: true },
        resolve
      )
    );
  }
  render();
});

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

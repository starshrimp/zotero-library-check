// options.js — load existing credentials, save new ones, and test them
// by actually calling the Zotero Web API for groups.

const $ = (id) => document.getElementById(id);

(async () => {
  const { userId, apiKey } = await chrome.storage.local.get(["userId", "apiKey"]);
  if (userId) $("userId").value = userId;
  if (apiKey) $("apiKey").value = apiKey;
})();

$("save").addEventListener("click", async () => {
  const userId = $("userId").value.trim();
  const apiKey = $("apiKey").value.trim();
  const status = $("status");

  if (!userId || !apiKey) {
    status.textContent = "Please fill in both fields.";
    status.className = "err";
    return;
  }
  if (!/^\d+$/.test(userId)) {
    status.textContent = "User ID should be a number.";
    status.className = "err";
    return;
  }

  status.textContent = "Testing…";
  status.className = "";

  try {
    const res = await fetch(`https://api.zotero.org/users/${userId}/groups`, {
      headers: { "Zotero-API-Key": apiKey }
    });

    if (res.status === 403) {
      status.textContent = "403 — the API key is rejected. Check that it's correct and has access.";
      status.className = "err";
      return;
    }
    if (!res.ok) {
      status.textContent = `API returned ${res.status}. Check user ID and key.`;
      status.className = "err";
      return;
    }

    const groups = await res.json();
    await chrome.storage.local.set({ userId, apiKey });

    // Tell the background to drop its cached library list so it re-fetches.
    chrome.runtime.sendMessage({ type: "CLEAR_GROUPS_CACHE" });

    const names = groups.map((g) => g.data?.name || `Group ${g.id}`);
    status.innerHTML =
      "✓ Saved. Personal library + " +
      `${groups.length} group ${groups.length === 1 ? "library" : "libraries"}` +
      (names.length ? ": " + escapeHtml(names.join(", ")) : "") +
      ".";
    status.className = "ok";
  } catch (err) {
    status.textContent = `Network error: ${err.message}`;
    status.className = "err";
  }
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

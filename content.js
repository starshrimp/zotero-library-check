// content.js v0.2 — runs inside every web page.
// Finds a DOI using multiple strategies, sends it to the background,
// and responds to on-demand extraction requests from the popup.

const LOG = "[Zotero Library Check]";
console.log(LOG, "content script loaded on", location.href);

function extractDoi() {
  const href = location.href;

  // 1) doi.org URLs
  const u = href.match(/(?:doi\.org|dx\.doi\.org)\/(10\.\d{4,}\/\S+)/i);
  if (u) return clean(u[1]);

  // 2) arXiv → arXiv's registered DOI prefix
  const a = href.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/i);
  if (a) return `10.48550/arXiv.${a[1]}`;

  // 3) Standard meta tags used by most publishers
  const namedSelectors = [
    'meta[name="citation_doi" i]',
    'meta[name="dc.identifier" i]',
    'meta[name="dc.identifier.doi" i]',
    'meta[name="prism.doi" i]'
  ];
  for (const sel of namedSelectors) {
    const content = document.querySelector(sel)?.getAttribute("content");
    const m = content?.match(/(10\.\d{4,}\/\S+)/);
    if (m) return clean(m[1]);
  }

  // 4) Any meta tag whose entire content looks like a DOI
  for (const meta of document.querySelectorAll("meta[content]")) {
    const c = meta.getAttribute("content") || "";
    const m = c.match(/^(?:doi:\s*)?(10\.\d{4,}\/\S+)$/i);
    if (m) return clean(m[1]);
  }

  // 5) doi.org links anywhere on the page — covers PubMed, EuropePMC, many others
  for (const link of document.querySelectorAll('a[href*="doi.org/"]')) {
    const m = link.href.match(/doi\.org\/(10\.\d{4,}\/\S+)/i);
    if (m) return clean(m[1]);
  }

  // 6) Elements whose class or id mentions "doi"
  for (const el of document.querySelectorAll('[class*="doi" i], [id*="doi" i]')) {
    const t = (el.textContent || "").trim();
    const m = t.match(/(10\.\d{4,}\/\S+)/);
    if (m) return clean(m[1]);
  }

  // 7) Last resort: scan first 50 KB of body text
  const body = (document.body?.innerText || document.body?.textContent || "").slice(0, 50000);
  const b = body.match(/\b(10\.\d{4,}\/[^\s"'<>)]+)/);
  if (b) return clean(b[1]);

  return null;
}

function clean(doi) {
  return doi.replace(/[.,;)\]]+$/, "").trim();
}

function tryExtractAndSend() {
  const doi = extractDoi();
  console.log(LOG, "extracted DOI:", doi);
  if (doi) {
    chrome.runtime.sendMessage({ type: "CHECK_DOI", doi });
    return true;
  }
  return false;
}

// First attempt, then retry once after a second in case the page was still hydrating.
if (!tryExtractAndSend()) {
  setTimeout(() => {
    if (!tryExtractAndSend()) {
      console.log(LOG, "no DOI found on this page");
    }
  }, 1000);
}

// Allow the popup to request a fresh extraction at any time.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "EXTRACT_DOI") {
    const doi = extractDoi();
    console.log(LOG, "popup requested extraction →", doi);
    sendResponse({ doi });
    return false;
  }
});

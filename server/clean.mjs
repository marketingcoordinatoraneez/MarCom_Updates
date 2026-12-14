// Validates and normalizes dashboard content before it is saved.
// Rich text keeps a small set of tags; everything else is dropped.

const TAGS = new Set(["p", "br", "ul", "ol", "li", "strong", "b", "em", "i", "u", "a", "h4"]);
const IMAGE_SRC = /^(\/api\/img\/[a-f0-9]{32}|\/assets\/seed\/[a-f0-9]{20}\.(jpg|png))$/;
const VIMEO_THUMB = /^https:\/\/i\.vimeocdn\.com\/[\w\/.~%+=&?-]{1,300}$/;
const DEFAULT_STATUSES = ["Initiated", "In Queue", "In Progress", "Ongoing", "Live", "Completed", "On Hold", "TBD"];

const text = (value, max) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
const idOf = (value) => String(value ?? "").replace(/[^\w-]/g, "").slice(0, 80);
const stamp = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);

const decodeEntities = (s) =>
  s
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(parseInt(d, 10) || 32))
    .replace(/&(colon|tab|newline);/gi, (_, n) => ({ colon: ":", tab: "", newline: "" })[n.toLowerCase()])
    .replace(/&amp;/gi, "&");

export function safeUrl(value) {
  let url = decodeEntities(String(value ?? "")).replace(/[\u0000- ]/g, "").slice(0, 2000);
  if (!url) return "";
  if (/^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(url) && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : "";
}

// Reads a Vimeo address (share link, unlisted link, player link) and returns { vid, hash } or null.
export function parseVimeo(value) {
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(String(value).trim()) ? String(value).trim() : `https://${String(value).trim()}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !/^((www|player)\.)?vimeo\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  let at = -1;
  parts.forEach((part, i) => {
    if (/^\d{5,12}$/.test(part)) at = i;
  });
  if (at < 0) return null;
  const next = parts[at + 1] || "";
  const hash = /^[a-f0-9]{6,24}$/i.test(next) ? next : /^[a-f0-9]{6,24}$/i.test(u.searchParams.get("h") || "") ? u.searchParams.get("h") : "";
  return { vid: parts[at], hash: hash.toLowerCase() };
}

const escapeText = (s) => s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s) => s.replace(/&(?!(#\d+|#x[0-9a-f]+|\w+);)/gi, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function cleanHtml(value, max = 60000) {
  const source = String(value ?? "")
    .slice(0, max)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|template)\b[\s\S]*?<\/\1\s*>/gi, "");
  let out = "";
  let last = 0;
  for (const match of source.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g)) {
    out += escapeText(source.slice(last, match.index));
    last = match.index + match[0].length;
    const tag = match[2].toLowerCase();
    if (!TAGS.has(tag)) continue;
    if (match[1]) {
      if (tag !== "br") out += `</${tag}>`;
    } else if (tag === "a") {
      const href = match[3].match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
      const url = safeUrl(href ? href[1] ?? href[2] ?? href[3] : "");
      out += url ? `<a href="${escapeAttr(url)}">` : "<a>";
    } else {
      out += `<${tag}>`;
    }
  }
  return out + escapeText(source.slice(last));
}

function uniqueIds(items, label) {
  const seen = new Set();
  for (const item of items) {
    if (!item.id || seen.has(item.id)) throw new Error(`Two ${label} share the same ID. Reload the page and try again.`);
    seen.add(item.id);
  }
}

export function cleanDoc(input) {
  if (!input || !Array.isArray(input.projects) || !Array.isArray(input.details)) {
    throw new Error("The update is missing its project list. Reload the page and try again.");
  }
  if (input.projects.length > 400 || input.details.length > 300) {
    throw new Error("The dashboard holds up to 400 projects and 300 detail sections.");
  }
  const meta = input.meta || {};
  const statuses = (Array.isArray(meta.statuses) ? meta.statuses : []).map((s) => text(s, 40)).filter(Boolean).slice(0, 20);

  const projects = input.projects.map((p) => ({
    id: idOf(p?.id),
    category: text(p?.category, 80),
    name: text(p?.name, 200),
    goals: text(p?.goals, 400),
    progress: cleanHtml(p?.progress),
    status: text(p?.status, 40),
    statusNote: cleanHtml(p?.statusNote, 6000),
    cover: IMAGE_SRC.test(String(p?.cover?.src || ""))
      ? {
          src: String(p.cover.src),
          w: Math.max(0, Math.min(20000, Math.round(Number(p.cover.w) || 0))),
          h: Math.max(0, Math.min(20000, Math.round(Number(p.cover.h) || 0))),
        }
      : null,
    updatedAt: stamp(p?.updatedAt),
    updatedBy: text(p?.updatedBy, 60),
  }));
  uniqueIds(projects, "projects");
  const projectIds = new Set(projects.map((p) => p.id));

  const details = input.details.map((d) => ({
    id: idOf(d?.id),
    projectId: projectIds.has(idOf(d?.projectId)) ? idOf(d?.projectId) : "",
    title: text(d?.title, 200),
    body: cleanHtml(d?.body),
    images: (Array.isArray(d?.images) ? d.images : [])
      .filter((img) => IMAGE_SRC.test(String(img?.src || "")))
      .slice(0, 60)
      .map((img) => ({
        id: idOf(img.id),
        src: String(img.src),
        caption: text(img.caption, 300),
        w: Math.max(0, Math.min(20000, Math.round(Number(img.w) || 0))),
        h: Math.max(0, Math.min(20000, Math.round(Number(img.h) || 0))),
      })),
    videos: (Array.isArray(d?.videos) ? d.videos : [])
      .filter((v) => /^\d{5,12}$/.test(String(v?.vid || "")))
      .slice(0, 20)
      .map((v) => ({
        id: idOf(v.id),
        vid: String(v.vid),
        hash: /^[a-f0-9]{6,24}$/.test(String(v.hash || "")) ? String(v.hash) : "",
        title: text(v.title, 200),
        thumb: VIMEO_THUMB.test(String(v.thumb || "")) ? String(v.thumb) : "",
      })),
    links: (Array.isArray(d?.links) ? d.links : []).slice(0, 40).map((l) => ({
      id: idOf(l?.id),
      label: text(l?.label, 300),
      url: safeUrl(l?.url),
    })),
    updatedAt: stamp(d?.updatedAt),
    updatedBy: text(d?.updatedBy, 60),
  }));
  uniqueIds(details, "detail sections");

  return {
    schema: 1,
    meta: {
      title: text(meta.title, 120) || "MarCom Updates",
      reportDate: text(meta.reportDate, 60),
      owner: text(meta.owner, 80),
      statuses: statuses.length ? statuses : DEFAULT_STATUSES,
    },
    projects,
    details,
  };
}

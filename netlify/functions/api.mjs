// MarCom Update Dashboard API (one Netlify Function, storage in Netlify Blobs).
//
//   GET  /api/data            current dashboard content (public, or locked by VIEW_PASSWORD)
//   POST /api/login           password -> session token
//   PUT  /api/data            save content (edit token)
//   POST /api/upload          store an image (edit token)
//   GET  /api/img/:id         serve a stored image
//   GET  /api/history         list saved versions (edit token)
//   GET  /api/history/:key    read one saved version (edit token)
//
// Site settings (Netlify > Project configuration > Environment variables):
//   EDIT_PASSWORD   required to turn on edit mode
//   VIEW_PASSWORD   optional; when set, viewing also needs a password
//   SESSION_SECRET  optional extra signing secret

import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import seed from "../../server/seed.mjs";
import { cleanDoc, parseVimeo } from "../../server/clean.mjs";

export const config = { path: "/api/*" };

const DOC_KEY = "doc";
const SESSION_HOURS = 12;
const SNAPSHOT_EVERY_MS = 10 * 60 * 1000;
const SNAPSHOTS_KEPT = 60;
const MAX_DOC_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const env = (name) => (globalThis.Netlify?.env?.get(name) ?? process.env[name] ?? "").trim();
const docs = () => getStore({ name: "marcom-dashboard", consistency: "strong" });
const images = () => getStore({ name: "marcom-dashboard-images", consistency: "strong" });

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const fail = (status, code, message) => json(status, { error: code, message });

// ---------- sessions ----------

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const signingKey = () =>
  crypto.createHash("sha256").update(`marcom|${env("EDIT_PASSWORD")}|${env("VIEW_PASSWORD")}|${env("SESSION_SECRET")}`).digest();

function issueToken(role, name) {
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const payload = b64u(JSON.stringify({ role, name, exp }));
  const sig = b64u(crypto.createHmac("sha256", signingKey()).update(payload).digest());
  return { token: `${payload}.${sig}`, role, name, exp };
}

function readToken(req) {
  const header = req.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", signingKey()).update(payload).digest();
  let given;
  try {
    given = Buffer.from(sig, "base64url");
  } catch {
    return null;
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return session.exp > Date.now() ? session : null;
  } catch {
    return null;
  }
}

const samePassword = (given, actual) => {
  if (!actual) return false;
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(actual).digest();
  return crypto.timingSafeEqual(a, b);
};

const canView = (session) => !env("VIEW_PASSWORD") || Boolean(session);
const canEdit = (session) => session?.role === "edit";

// ---------- content ----------

async function readDoc() {
  const entry = await docs().getWithMetadata(DOC_KEY, { type: "json" });
  if (!entry || !entry.data) {
    return { etag: null, doc: { version: 0, rev: "seed", updatedAt: null, updatedBy: null, snapshotAt: 0, data: seed } };
  }
  return { etag: entry.etag, doc: entry.data };
}

const publicDoc = (doc) => ({
  version: doc.version,
  rev: doc.rev,
  updatedAt: doc.updatedAt,
  updatedBy: doc.updatedBy,
  data: doc.data,
});

const snapshotKey = (doc) => {
  const stamp = new Date(doc.updatedAt || Date.now()).toISOString().replace(/[:.]/g, "-");
  return `history/${stamp}~v${doc.version}~${b64u(doc.updatedBy || "")}`;
};

function describeSnapshot(key) {
  const [stamp, version, by] = key.slice("history/".length).split("~");
  const iso = stamp.replace(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, "$1:$2:$3.$4Z");
  let name = "";
  try {
    name = Buffer.from(by || "", "base64url").toString("utf8");
  } catch {}
  return { key, savedAt: iso, version: Number((version || "v0").slice(1)), by: name };
}

async function keepSnapshot(doc) {
  const store = docs();
  await store.setJSON(snapshotKey(doc), publicDoc(doc));
  const { blobs } = await store.list({ prefix: "history/" });
  const stale = blobs.map((b) => b.key).sort().slice(0, Math.max(0, blobs.length - SNAPSHOTS_KEPT));
  await Promise.all(stale.map((key) => store.delete(key)));
}

// ---------- routes ----------

async function getData(req, url) {
  const session = readToken(req);
  if (!canView(session)) return fail(401, "view_locked", "Enter the password to view this dashboard.");
  const { doc } = await readDoc();
  const since = url.searchParams.get("since");
  const flags = { editingEnabled: Boolean(env("EDIT_PASSWORD")), viewLocked: Boolean(env("VIEW_PASSWORD")) };
  if (since !== null && since === doc.rev) return json(200, { rev: doc.rev, unchanged: true, ...flags });
  return json(200, { ...publicDoc(doc), ...flags });
}

async function login(req, context) {
  if (!env("EDIT_PASSWORD") && !env("VIEW_PASSWORD")) {
    return fail(503, "not_configured", "Editing is off. Add EDIT_PASSWORD in the Netlify site settings, then redeploy.");
  }
  const store = docs();
  const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || "unknown";
  const limitKey = `logins/${crypto.createHash("sha256").update(ip).digest("hex").slice(0, 24)}`;
  const attempts = (await store.get(limitKey, { type: "json" })) || { count: 0, resetAt: 0 };
  if (attempts.resetAt < Date.now()) Object.assign(attempts, { count: 0, resetAt: Date.now() + LOGIN_WINDOW_MS });
  if (attempts.count >= MAX_LOGIN_FAILURES) {
    return fail(429, "too_many_attempts", "Too many attempts. Wait 15 minutes, then try again.");
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return fail(400, "bad_request", "Send a password.");
  }
  const name = String(body?.name || "").trim().slice(0, 60);
  const password = String(body?.password || "");

  if (samePassword(password, env("EDIT_PASSWORD"))) {
    if (!name) return fail(400, "name_required", "Enter your name so the team can see who made each update.");
    return json(200, issueToken("edit", name));
  }
  if (samePassword(password, env("VIEW_PASSWORD"))) return json(200, issueToken("view", name));

  attempts.count += 1;
  await store.setJSON(limitKey, attempts);
  return fail(401, "wrong_password", "That password is not correct.");
}

async function putData(req) {
  const session = readToken(req);
  if (!canEdit(session)) return fail(401, "sign_in", "Your edit session ended. Sign in again to save.");

  const raw = await req.text();
  if (raw.length > MAX_DOC_BYTES) return fail(413, "too_large", "This update is too large to save. Shorten the text and try again.");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, "bad_request", "The update could not be read.");
  }
  let data;
  try {
    data = cleanDoc(body.data);
  } catch (err) {
    return fail(400, "bad_content", err.message);
  }

  const { etag, doc: current } = await readDoc();
  if (body.baseRev !== current.rev) return json(409, { error: "conflict", ...publicDoc(current) });

  const now = Date.now();
  const dueSnapshot = etag && now - (current.snapshotAt || 0) > SNAPSHOT_EVERY_MS;
  const next = {
    version: current.version + 1,
    rev: crypto.randomBytes(9).toString("base64url"),
    updatedAt: new Date(now).toISOString(),
    updatedBy: session.name,
    snapshotAt: dueSnapshot || !etag ? now : current.snapshotAt,
    data,
  };
  const written = etag
    ? await docs().setJSON(DOC_KEY, next, { onlyIfMatch: etag })
    : await docs().setJSON(DOC_KEY, next, { onlyIfNew: true });
  // The write is conditional on the copy we read. Reading back confirms this save is the one that landed;
  // if another editor's save won, the browser merges with it and saves again.
  const latest = await readDoc();
  if (!written.modified || latest.doc.rev !== next.rev) return json(409, { error: "conflict", ...publicDoc(latest.doc) });
  // Keep the version that was just replaced, at most once every 10 minutes.
  if (dueSnapshot || body.snapshot === true) await keepSnapshot(current).catch(() => {});
  return json(200, { version: next.version, rev: next.rev, updatedAt: next.updatedAt, updatedBy: next.updatedBy });
}

const IMAGE_TYPES = [
  { type: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/png", test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { type: "image/gif", test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  { type: "image/webp", test: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

async function upload(req) {
  if (!canEdit(readToken(req))) return fail(401, "sign_in", "Your edit session ended. Sign in again to add images.");
  const bytes = Buffer.from(await req.arrayBuffer());
  if (!bytes.length) return fail(400, "empty", "No image was received.");
  if (bytes.length > MAX_IMAGE_BYTES) return fail(413, "too_large", "Images must be under 4 MB.");
  const kind = IMAGE_TYPES.find((k) => k.test(bytes));
  if (!kind) return fail(415, "not_an_image", "Use a JPG, PNG, GIF or WebP image.");
  const id = crypto.randomBytes(16).toString("hex");
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  await images().set(id, body, { metadata: { type: kind.type } });
  return json(200, { src: `/api/img/${id}` });
}

// Looks up a Vimeo video's title and cover picture so the dashboard can show it before anyone presses play.
async function vimeoInfo(req, url) {
  if (!canEdit(readToken(req))) return fail(401, "sign_in", "Your edit session ended. Sign in again to add videos.");
  const parsed = parseVimeo(url.searchParams.get("url") || "");
  if (!parsed) return fail(400, "not_vimeo", "Enter a Vimeo link, for example https://vimeo.com/1099418678.");
  const link = `https://vimeo.com/${parsed.vid}${parsed.hash ? `/${parsed.hash}` : ""}`;
  try {
    const res = await fetch(`https://vimeo.com/api/oembed.json?url=${encodeURIComponent(link)}`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return json(200, { ...parsed, title: "", thumb: "", found: false });
    const info = await res.json();
    const thumb = String(info.thumbnail_url || "").replace(/_\d+x\d+/, "_640");
    return json(200, { ...parsed, title: String(info.title || "").slice(0, 200), thumb: /^https:\/\/i\.vimeocdn\.com\//.test(thumb) ? thumb : "", found: true });
  } catch {
    return json(200, { ...parsed, title: "", thumb: "", found: false });
  }
}

async function getImage(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return fail(404, "not_found", "Image not found.");
  const entry = await images().getWithMetadata(id, { type: "arrayBuffer" });
  if (!entry || !entry.data) return fail(404, "not_found", "Image not found.");
  return new Response(entry.data, {
    headers: {
      "content-type": String(entry.metadata?.type || "application/octet-stream"),
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
    },
  });
}

async function listHistory(req) {
  if (!canEdit(readToken(req))) return fail(401, "sign_in", "Sign in to see saved versions.");
  const { blobs } = await docs().list({ prefix: "history/" });
  const versions = blobs.map((b) => describeSnapshot(b.key)).sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
  return json(200, { versions });
}

async function getHistory(req, id) {
  if (!canEdit(readToken(req))) return fail(401, "sign_in", "Sign in to see saved versions.");
  if (!/^[\w~-]+$/.test(id)) return fail(404, "not_found", "Version not found.");
  const snapshot = await docs().get(`history/${id}`, { type: "json" });
  if (!snapshot) return fail(404, "not_found", "Version not found.");
  return json(200, snapshot);
}

export default async (req, context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const route = `${req.method} ${path}`;
  try {
    if (route === "GET data") return await getData(req, url);
    if (route === "PUT data") return await putData(req);
    if (route === "POST login") return await login(req, context);
    if (route === "POST upload") return await upload(req);
    if (route === "GET vimeo") return await vimeoInfo(req, url);
    if (route === "GET history") return await listHistory(req);
    if (req.method === "GET" && path.startsWith("img/")) return await getImage(path.slice(4));
    if (req.method === "GET" && path.startsWith("history/")) return await getHistory(req, path.slice("history/".length));
    return fail(404, "not_found", "Not found.");
  } catch (err) {
    console.error(route, err);
    return fail(500, "server_error", "The dashboard could not reach its storage. Try again in a moment.");
  }
};

/* MarCom Update Dashboard
   View mode reads /api/data and refreshes on its own.
   Edit mode (password) edits in place and saves automatically for everyone. */
(() => {
  "use strict";

  const POLL_MS = 45000; // how often an open page checks for new updates
  const SAVE_DELAY_MS = 1500; // pause after the last keystroke before saving
  const RECENT_DAYS = 7; // "updated" marker window
  const MAX_UPLOAD_BYTES = 3.5 * 1024 * 1024;
  const MAX_IMAGE_SIDE = 2200;
  const KEEP_ORIGINAL_BYTES = 1.5 * 1024 * 1024;

  const state = {
    doc: null,
    base: null,
    version: 0,
    rev: "",
    updatedAt: null,
    updatedBy: null,
    flags: { editingEnabled: false, viewLocked: false },
    session: null,
    editing: false,
    filters: { q: "", category: "", status: "", recent: false },
    route: { kind: "home", id: "" },
    counted: false,
    expanded: new Set(),
    expandAll: false,
    dirty: false,
    saving: false,
    saveAgain: false,
    uploading: new Map(),
  };
  let saveTimer = 0;
  let activeRich = null;

  // ---------- small helpers ----------

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const uid = (prefix) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const project = (id) => state.doc.projects.find((p) => p.id === id);
  const detail = (id) => state.doc.details.find((d) => d.id === id);
  const detailsFor = (projectId) => state.doc.details.filter((d) => d.projectId === projectId);

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    let value;
    for (const [key, val] of Object.entries(props || {})) {
      if (val == null || val === false) continue;
      if (key === "class") el.className = val;
      else if (key === "text") el.textContent = val;
      else if (key === "value") value = val;
      else if (key.startsWith("on")) el.addEventListener(key.slice(2), val);
      else el.setAttribute(key, val === true ? "" : val);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    }
    if (value !== undefined) el.value = value;
    return el;
  }

  const ICONS = {
    up: "M6 15l6-6 6 6",
    down: "M6 9l6 6 6-6",
    left: "M15 6l-6 6 6 6",
    right: "M9 6l6 6-6 6",
    close: "M6 6l12 12M18 6L6 18",
    trash: "M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13",
    plus: "M12 5v14M5 12h14",
    link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
    ul: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
    ol: "M10 6h10M10 12h10M10 18h10M4 4.5h1.5v4M4 15.5h2.5L4 19h2.5",
    external: "M14 5h5v5M19 5l-8 8M11 7H6v11h11v-5",
    image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9.5h.01",
    play: "M8 5.5v13l11-6.5z",
    video: "M3.5 6.5h12v11h-12zM15.5 10.5l5-3v9l-5-3",
  };
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
  }

  const fmtDateTime = (iso) =>
    new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  const fmtDay = (iso) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(iso));
  const isRecent = (item) => item.updatedAt && Date.now() - Date.parse(item.updatedAt) < RECENT_DAYS * 864e5;

  function toast(message, kind) {
    const el = h("div", { class: `toast${kind ? ` toast-${kind}` : ""}`, text: message });
    $("#toasts").append(el);
    setTimeout(() => el.remove(), kind === "error" ? 7000 : 3500);
  }

  // ---------- rich text ----------

  const RICH_TAGS = new Set(["P", "BR", "UL", "OL", "LI", "STRONG", "B", "EM", "I", "U", "A", "H4"]);
  const DROP_TAGS = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "SVG", "MATH"]);
  const BLOCK_PARENTS = new Set(["P", "LI", "H4", "A", "STRONG", "B", "EM", "I", "U"]);

  function safeUrl(value) {
    let url = String(value || "").replace(/[\u0000- ]/g, "");
    if (!url) return "";
    if (/^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(url) && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
    return /^(https?:\/\/|mailto:)/i.test(url) ? url : "";
  }

  // Keeps a short list of tags and drops every attribute except a link's address.
  function sanitize(html) {
    const parsed = new DOMParser().parseFromString(`<body>${html || ""}`, "text/html");
    const out = document.createElement("div");
    (function walk(from, to) {
      for (const node of from.childNodes) {
        if (node.nodeType === 3) {
          to.append(node.textContent);
        } else if (node.nodeType === 1 && !DROP_TAGS.has(node.tagName.toUpperCase())) {
          let name = node.tagName.toUpperCase();
          if (/^H[1-6]$/.test(name)) name = "H4";
          if (name === "DIV") name = BLOCK_PARENTS.has(to.tagName) ? "" : "P";
          let target = to;
          if (RICH_TAGS.has(name)) {
            const el = document.createElement(name);
            if (name === "A") {
              const url = safeUrl(node.getAttribute("href"));
              if (url) el.setAttribute("href", url);
            }
            to.append(el);
            target = el;
          }
          walk(node, target);
        }
      }
    })(parsed.body, out);
    for (const p of $$("p, h4, li, a", out)) {
      if (!p.textContent.trim() && !p.querySelector("br, ul, ol")) p.remove();
    }
    const htmlOut = out.innerHTML.trim();
    return out.textContent.trim() ? htmlOut : "";
  }

  function prettyUrl(url) {
    try {
      const u = new URL(url);
      const s = u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/$/, "");
      return s.length > 44 ? `${s.slice(0, 42)}…` : s;
    } catch {
      return url;
    }
  }

  // Read-only rich text: plain URLs become links and long addresses are shortened for display.
  function richView(html, className) {
    const el = h("div", { class: `rich ${className || ""}` });
    el.innerHTML = sanitize(html);
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    for (const node of texts) {
      if (node.parentElement.closest("a")) continue;
      const parts = node.textContent.split(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g);
      if (parts.length < 2) continue;
      node.replaceWith(...parts.map((part, i) => (i % 2 ? h("a", { href: part, text: part }) : part)));
    }
    for (const a of $$("a", el)) {
      const href = a.getAttribute("href");
      if (!href) {
        a.replaceWith(...a.childNodes);
        continue;
      }
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      if (/^https?:\/\//i.test(a.textContent.trim())) {
        a.title = href;
        a.textContent = prettyUrl(href);
      }
    }
    return el;
  }

  function caretOffset(root) {
    const sel = getSelection();
    if (!sel.rangeCount || !root.contains(sel.focusNode)) return null;
    const range = document.createRange();
    range.selectNodeContents(root);
    range.setEnd(sel.focusNode, sel.focusOffset);
    return range.toString().length;
  }
  function setCaretOffset(root, offset) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let left = offset;
    let node;
    while ((node = walker.nextNode())) {
      if (left <= node.length) {
        const range = document.createRange();
        range.setStart(node, left);
        range.collapse(true);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
      left -= node.length;
    }
  }

  function richEditor(key, html, onChange, placeholder) {
    const el = h("div", {
      class: "rich editable",
      contenteditable: "true",
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": placeholder,
      "data-key": key,
      "data-placeholder": placeholder,
    });
    el.innerHTML = sanitize(html);
    const sync = () => {
      const clean = sanitize(el.innerHTML);
      el.classList.toggle("is-empty", !clean);
      onChange(clean);
    };
    el.classList.toggle("is-empty", !el.textContent.trim());
    el.addEventListener("input", sync);
    el.addEventListener("focus", () => {
      activeRich = el;
      $("#editbar")?.classList.add("has-rich");
    });
    el.addEventListener("blur", () => {
      const clean = sanitize(el.innerHTML);
      if (clean !== el.innerHTML.trim()) el.innerHTML = clean;
    });
    el.addEventListener("paste", (event) => {
      const data = event.clipboardData;
      if (!data) return;
      const pasted = data.getData("text/html");
      const text = data.getData("text/plain");
      if (!pasted && !text) return; // an image: the section's paste handler takes it
      event.preventDefault();
      event.stopPropagation();
      const clean = pasted ? sanitize(pasted) : "";
      if (clean) document.execCommand("insertHTML", false, clean);
      else document.execCommand("insertText", false, text);
    });
    el.addEventListener("keydown", (event) => {
      if (event.key === "Tab" && getSelection().focusNode?.parentElement?.closest("li")) {
        event.preventDefault();
        document.execCommand(event.shiftKey ? "outdent" : "indent");
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openLinkPopover();
      }
    });
    return el;
  }

  function format(command, value) {
    if (!activeRich) return;
    activeRich.focus();
    if (command === "heading") {
      const block = getSelection().focusNode?.parentElement?.closest("h4, p, li, div");
      document.execCommand("formatBlock", false, block?.tagName === "H4" ? "p" : "h4");
    } else {
      document.execCommand(command, false, value);
    }
    activeRich.dispatchEvent(new Event("input"));
  }

  let savedRange = null;
  function openLinkPopover() {
    if (!activeRich) return;
    const sel = getSelection();
    if (!sel.rangeCount || !activeRich.contains(sel.anchorNode)) return;
    savedRange = sel.getRangeAt(0).cloneRange();
    const existing = sel.anchorNode.parentElement?.closest("a");
    const pop = $("#linkpop");
    const input = $("input", pop);
    input.value = existing?.getAttribute("href") || "";
    $(".linkpop-remove", pop).hidden = !existing;
    pop.hidden = false;
    input.focus();
    input.select();
  }
  function applyLink(remove) {
    const pop = $("#linkpop");
    const url = safeUrl($("input", pop).value);
    pop.hidden = true;
    if (!activeRich || !savedRange) return;
    activeRich.focus();
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
    const existing = sel.anchorNode.parentElement?.closest("a");
    if (existing) {
      const range = document.createRange();
      range.selectNodeContents(existing);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    if (remove || !url) {
      if (existing) document.execCommand("unlink");
    } else if (sel.isCollapsed) {
      const a = h("a", { href: url, text: url });
      document.execCommand("insertHTML", false, a.outerHTML);
    } else {
      document.execCommand("createLink", false, url);
    }
    activeRich.dispatchEvent(new Event("input"));
  }

  // ---------- server ----------

  function loadSession() {
    try {
      const saved = JSON.parse(localStorage.getItem("marcom.session") || "null");
      state.session = saved && saved.exp > Date.now() ? saved : null;
    } catch {
      state.session = null;
    }
  }
  function storeSession(session) {
    state.session = session;
    try {
      if (session) {
        localStorage.setItem("marcom.session", JSON.stringify(session));
        if (session.name) localStorage.setItem("marcom.name", session.name);
      } else {
        localStorage.removeItem("marcom.session");
      }
    } catch {}
  }
  const rememberedName = () => {
    try {
      return localStorage.getItem("marcom.name") || "";
    } catch {
      return "";
    }
  };
  const canEdit = () => state.session?.role === "edit" && state.session.exp > Date.now();

  async function api(path, { method = "GET", body, raw, type } = {}) {
    const headers = {};
    if (state.session?.token) headers.authorization = `Bearer ${state.session.token}`;
    if (body) headers["content-type"] = "application/json";
    if (type) headers["content-type"] = type;
    const res = await fetch(`/api/${path}`, { method, headers, body: raw ?? (body ? JSON.stringify(body) : undefined), cache: "no-store" });
    let data = null;
    try {
      data = await res.json();
    } catch {}
    return { ok: res.ok, status: res.status, data };
  }

  function adopt(remote) {
    state.doc = remote.data;
    state.base = clone(remote.data);
    state.version = remote.version;
    state.rev = remote.rev;
    state.updatedAt = remote.updatedAt;
    state.updatedBy = remote.updatedBy;
    if ("editingEnabled" in remote) state.flags = { editingEnabled: remote.editingEnabled, viewLocked: remote.viewLocked };
  }

  // Three-way merge by item ID, so two people editing different projects never overwrite each other.
  function mergeList(base, local, remote) {
    const baseJson = new Map(base.map((x) => [x.id, JSON.stringify(x)]));
    const localById = new Map(local.map((x) => [x.id, x]));
    const remoteIds = new Set(remote.map((x) => x.id));
    const out = [];
    for (const r of remote) {
      const l = localById.get(r.id);
      if (!l) {
        if (!baseJson.has(r.id)) out.push(r); // added by someone else
        continue; // otherwise deleted here
      }
      out.push(JSON.stringify(l) !== baseJson.get(r.id) ? l : r);
    }
    local.forEach((l, i) => {
      if (remoteIds.has(l.id)) return;
      const changedHere = JSON.stringify(l) !== baseJson.get(l.id);
      if (baseJson.has(l.id) && !changedHere) return; // deleted by someone else
      const before = local.slice(0, i).reverse().find((x) => out.includes(x) || out.some((o) => o.id === x.id));
      const at = before ? out.findIndex((o) => o.id === before.id) + 1 : 0;
      out.splice(at, 0, l);
    });
    const common = (list) => list.map((x) => x.id).filter((id) => baseJson.has(id) && localById.has(id));
    if (common(base).join() !== common(local).join()) {
      const order = new Map(local.map((x, i) => [x.id, i]));
      out.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    }
    return out;
  }

  function mergeRemote(remote) {
    const { base, doc } = state;
    const meta = { ...remote.data.meta };
    for (const key of Object.keys(doc.meta)) {
      if (JSON.stringify(doc.meta[key]) !== JSON.stringify(base.meta[key])) meta[key] = doc.meta[key];
    }
    state.doc = {
      schema: 1,
      meta,
      projects: mergeList(base.projects, doc.projects, remote.data.projects),
      details: mergeList(base.details, doc.details, remote.data.details),
    };
    state.base = clone(remote.data);
    state.version = remote.version;
    state.rev = remote.rev;
    state.updatedAt = remote.updatedAt;
    state.updatedBy = remote.updatedBy;
  }

  function setSaveStatus(kind, message) {
    const el = $("#savestatus");
    if (!el) return;
    const text = {
      dirty: "Unsaved changes",
      saving: "Saving",
      saved: `Saved ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date())}. Live for everyone`,
      retry: "Not saved. No connection. Retrying",
      signin: "Not saved. Sign in again to save",
      error: message || "Not saved",
      idle: "All changes saved",
    }[kind];
    el.textContent = text;
    el.dataset.kind = kind;
  }

  function touch(item) {
    item.updatedAt = new Date().toISOString();
    item.updatedBy = state.session?.name || "";
  }

  function markDirty() {
    state.dirty = true;
    setSaveStatus("dirty");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, SAVE_DELAY_MS);
  }

  async function save(options = {}) {
    clearTimeout(saveTimer);
    if (state.saving) {
      state.saveAgain = true;
      return false;
    }
    if (!state.dirty && !options.force) return true;
    state.saving = true;
    state.dirty = false;
    setSaveStatus("saving");
    const sent = clone(state.doc);
    let res;
    try {
      res = await api("data", { method: "PUT", body: { baseRev: state.rev, data: sent, snapshot: options.snapshot } });
    } catch {
      res = { ok: false, status: 0, data: null };
    }
    state.saving = false;

    if (res.ok) {
      state.version = res.data.version;
      state.rev = res.data.rev;
      state.updatedAt = res.data.updatedAt;
      state.updatedBy = res.data.updatedBy;
      state.base = sent;
      renderMastheadMeta();
      if (state.dirty || state.saveAgain) {
        state.saveAgain = false;
        markDirty();
      } else {
        setSaveStatus("saved");
      }
      return true;
    }

    state.dirty = true;
    if (res.status === 409 && (options.attempt || 0) < 4) {
      // Someone else saved first. Fold their changes in, then save again.
      mergeRemote(res.data);
      renderContent({ keepFocus: true });
      return save({ ...options, force: true, attempt: (options.attempt || 0) + 1 });
    }
    if (res.status === 401) {
      setSaveStatus("signin");
      openLogin({ resume: true });
      return false;
    }
    if (res.status === 400 || res.status === 413) {
      setSaveStatus("error", `Not saved. ${res.data?.message || ""}`);
      return false;
    }
    setSaveStatus("retry");
    saveTimer = setTimeout(save, 8000);
    return false;
  }

  async function poll() {
    if (document.hidden || state.saving || !state.doc) return;
    let res;
    try {
      res = await api(`data?since=${encodeURIComponent(state.rev)}`);
    } catch {
      return;
    }
    if (!res.ok || res.data.unchanged || state.dirty || state.saving) return;
    adopt(res.data);
    if (state.editing) {
      renderContent({ keepFocus: true });
      renderMastheadMeta();
    } else {
      renderAll();
      toast("Showing the latest updates");
    }
  }

  // ---------- filters ----------

  const plain = (html) => {
    const el = document.createElement("div");
    el.innerHTML = sanitize(html);
    return el.textContent;
  };
  const filtersActive = () => Boolean(state.filters.q || state.filters.category || state.filters.status || state.filters.recent);

  function visibleProjects() {
    const { q, category, status, recent } = state.filters;
    const needle = q.trim().toLowerCase();
    return state.doc.projects.filter((p) => {
      if (category && p.category !== category) return false;
      if (status && p.status !== status) return false;
      if (recent && !isRecent(p)) return false;
      if (!needle) return true;
      return [p.name, p.category, p.goals, p.status, plain(p.progress), plain(p.statusNote)].join(" ").toLowerCase().includes(needle);
    });
  }
  const categories = () => [...new Set(state.doc.projects.map((p) => p.category).filter(Boolean))].sort();
  const statusList = () => [...new Set([...state.doc.meta.statuses, ...state.doc.projects.map((p) => p.status).filter(Boolean)])];
  const statusSlug = (s) => String(s).toLowerCase().replace(/[^a-z]+/g, "-");

  // ---------- pages (hash routes) ----------
  // #/ overview, #/p/<project id> project page, #/d/<id> page that belongs to no project

  const OTHER = "Other pages";
  const hrefFor = (kind, id) => (kind === "home" ? "#/" : `#/${kind === "project" ? "p" : "d"}/${id}`);

  function parseRoute() {
    const m = /^#\/(p|d)\/([\w-]+)$/.exec(location.hash);
    if (m && state.doc) {
      if (m[1] === "p" && project(m[2])) return { kind: "project", id: m[2] };
      if (m[1] === "d" && detail(m[2])) return { kind: "detail", id: m[2] };
    }
    return { kind: "home", id: "" };
  }

  function navGroups() {
    const groups = new Map();
    for (const p of state.doc.projects) {
      const key = p.category || "Uncategorized";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ kind: "project", id: p.id, name: p.name, status: p.status });
    }
    const loose = state.doc.details.filter((d) => !d.projectId || !project(d.projectId));
    if (loose.length) groups.set(OTHER, loose.map((d) => ({ kind: "detail", id: d.id, name: d.title, status: "" })));
    return groups;
  }

  function groupOfRoute(route) {
    if (route.kind === "project") return project(route.id)?.category || "Uncategorized";
    if (route.kind === "detail") {
      const owner = project(detail(route.id)?.projectId);
      return owner ? owner.category || "Uncategorized" : OTHER;
    }
    return "";
  }

  // ---------- header ----------

  function renderMasthead() {
    const { meta } = state.doc;
    $("#masthead").replaceChildren(
      h("div", { class: "wrap site-top" },
        h("a", { class: "brand", href: "#/", "aria-label": `${meta.title}, overview` },
          h("span", { class: "mark", "aria-hidden": "true" }),
          h("span", { class: "brand-title", text: meta.title })),
        h("div", { class: "masthead-actions" },
          !state.editing && h("button", { class: "btn btn-light", type: "button", onclick: startEditing }, "Edit dashboard"),
          h("button", { class: "btn btn-ghost", type: "button", onclick: (e) => downloadReport(e.currentTarget) }, "Download report"),
        ),
      ),
    );
    $("#sitenav").replaceChildren(
      h("nav", { class: "wrap site-cats", id: "sitecats", "aria-label": "Categories" }),
      h("nav", { class: "wrap site-projects", id: "siteprojects", "aria-label": "Projects" }),
    );
    renderQuickNav();
  }

  function renderMastheadMeta() {
    const slot = $("#lastsaved");
    if (!slot) return;
    slot.replaceChildren(
      h("dt", { text: "Last updated" }),
      h("dd", { text: state.updatedAt ? `${fmtDateTime(state.updatedAt)}${state.updatedBy ? ` by ${state.updatedBy}` : ""}` : "No edits yet" }),
    );
  }

  // Two or three words for the project tabs; the full name shows on hover.
  function shortName(name) {
    const full = String(name || "").trim();
    const head = full.split(/\s[–—-]\s|[–—:]|\sI\s/)[0].trim() || full;
    let words = head.split(/\s+/).filter(Boolean);
    if (words.length > 3 && head.length > 22) words = words.slice(0, 3);
    while (words.length > 1 && /^(and|of|the|for|to|in|&)$/i.test(words[words.length - 1])) words.pop();
    return words.join(" ") || "Untitled";
  }

  // Row 1: Overview and one tab per category. Row 2: one tab per project in the open category.
  function renderQuickNav() {
    const cats = $("#sitecats");
    const subs = $("#siteprojects");
    if (!cats || !subs) return;
    const route = state.route || { kind: "home", id: "" };
    const groups = navGroups();
    const active = groupOfRoute(route);
    cats.replaceChildren(
      h("a", { class: "navlink", href: "#/", "aria-current": route.kind === "home" ? "page" : null }, "Overview"),
      ...[...groups].map(([name, items]) =>
        h("a", { class: "navlink", href: hrefFor(items[0].kind, items[0].id), "aria-current": name === active ? "true" : null, title: `${name}, ${items.length} ${items.length === 1 ? "page" : "pages"}` },
          name, h("span", { class: "n", text: items.length }))),
    );
    const items = groups.get(active) || [];
    subs.hidden = !items.length;
    subs.replaceChildren(
      h("span", { class: "sub-label", text: active }),
      h("div", { class: "sub-list" },
        items.map((it) =>
          h("a", {
            class: `subtab${it.status ? ` status-${statusSlug(it.status)}` : ""}`,
            href: hrefFor(it.kind, it.id),
            "aria-current": route.id === it.id ? "page" : null,
            title: it.status ? `${it.name || "Untitled project"}\nStatus: ${it.status}` : it.name || "Untitled",
          }, it.status && h("i", { "aria-hidden": "true" }), h("span", { text: shortName(it.name) })))),
    );
    const list = $(".sub-list", subs);
    const current = list && $("[aria-current]", list);
    if (current) list.scrollLeft = Math.max(0, current.offsetLeft - list.clientWidth / 2 + current.offsetWidth / 2);
  }

  function setMeta(key, value) {
    state.doc.meta[key] = value;
    if (key === "title") {
      document.title = value;
      const brand = $(".brand-title");
      if (brand) brand.textContent = value;
    }
    markDirty();
  }

  // ---------- overview strip ----------

  function renderStrip() {
    const counts = new Map();
    for (const p of state.doc.projects) counts.set(p.status, (counts.get(p.status) || 0) + 1);
    const segments = statusList().filter((s) => counts.get(s));
    const strip = h("section", { class: "wrap strip", id: "overview", "aria-label": "Projects by status" },
      h("div", { class: "strip-total" },
        h("strong", { text: state.doc.projects.length, "data-count": state.doc.projects.length }),
        h("span", { text: state.doc.projects.length === 1 ? "Project" : "Projects" }),
      ),
      h("div", { class: "strip-bar" },
        segments.map((s) => {
          const seg = h("button", {
            type: "button",
            class: `seg status-${statusSlug(s)}`,
            "aria-pressed": String(state.filters.status === s),
            title: `Show ${s} projects`,
            onclick: () => {
              state.filters.status = state.filters.status === s ? "" : s;
              renderContent();
            },
          }, h("strong", { text: counts.get(s), "data-count": counts.get(s) }), h("span", { text: s }));
          seg.style.flexGrow = counts.get(s);
          return seg;
        }),
      ),
    );
    const old = $("#overview");
    if (old) old.replaceWith(strip);
    return strip;
  }

  // ---------- summary table ----------

  function renderToolbar() {
    const f = state.filters;
    const shown = visibleProjects().length;
    return h("div", { class: "toolbar", id: "toolbar" },
      h("label", { class: "search" },
        h("span", { class: "sr", text: "Search projects" }),
        h("input", {
          type: "search", placeholder: "Search projects", value: f.q, "data-key": "filter:q",
          oninput: (e) => {
            f.q = e.target.value;
            renderRows();
          },
        }),
      ),
      state.editing && h("label", null, h("span", { class: "sr", text: "Category" }),
        h("select", { value: f.category, onchange: (e) => { f.category = e.target.value; renderContent(); } },
          h("option", { value: "", text: "All categories" }),
          categories().map((c) => h("option", { value: c, text: c })),
        )),
      h("label", null, h("span", { class: "sr", text: "Status" }),
        h("select", { value: f.status, onchange: (e) => { f.status = e.target.value; renderContent(); } },
          h("option", { value: "", text: "All statuses" }),
          statusList().map((s) => h("option", { value: s, text: s })),
        )),
      h("label", { class: "check" },
        h("input", { type: "checkbox", checked: f.recent, onchange: (e) => { f.recent = e.target.checked; renderContent(); } }),
        `Updated in last ${RECENT_DAYS} days`,
      ),
      h("span", { class: "toolbar-count", id: "shown", text: `Showing ${shown} of ${state.doc.projects.length}` }),
      h("button", { class: "btn btn-text", id: "clearfilters", type: "button", hidden: !filtersActive(), onclick: clearFilters }, "Clear filters"),
      state.editing && h("button", { class: "btn btn-dark", type: "button", onclick: () => addProject(0) }, icon("plus"), "Add project"),
    );
  }

  function clearFilters() {
    state.filters = { q: "", category: "", status: "", recent: false };
    renderContent();
  }

  const statusPill = (status) => h("span", { class: `pill status-${statusSlug(status)}` }, h("i", { "aria-hidden": "true" }), status || "No status");

  const snippetOf = (html, max = 260) => {
    const el = document.createElement("div");
    el.innerHTML = sanitize(html).replace(/<\/(li|p|h4)>/gi, "</$1> ");
    const text = el.textContent.replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max).replace(/\s+\S*$/, "")}…` : text;
  };

  // Only Product Launch projects carry a project image. It is uploaded in edit mode and shown on the card and in the page banner.
  const isLaunch = (p) => /^product launch$/i.test(String(p.category || "").trim());
  const coverOf = (p) => (isLaunch(p) && p.cover?.src ? p.cover : null);
  const initials = (name) => shortName(name).split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

  function projectCard(p) {
    const cover = coverOf(p);
    const launch = isLaunch(p);
    const linked = detailsFor(p.id);
    const snippet = snippetOf(p.progress);
    const top = h("div", { class: "card-top" },
      statusPill(p.status),
      isRecent(p) && h("span", { class: "fresh", text: `Updated ${fmtDay(p.updatedAt)}` }),
    );
    return h("a", { class: `card status-${statusSlug(p.status)}${launch ? "" : " no-cover"}`, href: hrefFor("project", p.id), id: `project-${p.id}` },
      launch && h("div", { class: `card-cover${cover ? "" : " blank"}` },
        cover ? h("img", { src: cover.src, alt: "", loading: "lazy", decoding: "async" }) : h("span", { class: "initials", "aria-hidden": "true", text: initials(p.name) }),
        top,
      ),
      h("div", { class: "card-body" },
        !launch && top,
        h("h3", { text: p.name || "Untitled project" }),
        p.goals && h("p", { class: "card-goals", text: p.goals }),
        snippet && h("p", { class: "card-snippet", text: snippet }),
        h("span", { class: "card-foot" },
          h("span", { text: linked.length ? `${linked.length} detail ${linked.length === 1 ? "section" : "sections"}` : "" }),
          h("span", { class: "open" }, "Open project", icon("right")),
        ),
      ),
    );
  }

  function recentStrip() {
    const items = state.doc.projects.filter(isRecent).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 8);
    if (!items.length || filtersActive()) return null;
    return h("section", { class: "wrap recent", "aria-label": "Recently updated" },
      h("div", { class: "catgroup-head" }, h("h2", { text: "Recently updated" }), h("span", { class: "n", text: `Last ${RECENT_DAYS} days` })),
      h("div", { class: "recent-row" }, items.map((p) =>
        h("a", { class: `recent-item status-${statusSlug(p.status)}`, href: hrefFor("project", p.id) },
          h("i", { "aria-hidden": "true" }),
          h("span", null, h("strong", { text: shortName(p.name) }), h("small", { text: `${fmtDay(p.updatedAt)}${p.updatedBy ? ` by ${p.updatedBy}` : ""}` }))))));
  }

  function categoryChips() {
    const counts = new Map();
    for (const p of state.doc.projects) {
      const key = p.category || "Uncategorized";
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const pick = (value) => {
      state.filters.category = state.filters.category === value ? "" : value;
      for (const b of $$(".chip")) b.setAttribute("aria-pressed", String((b.dataset.cat || "") === state.filters.category));
      renderRows();
    };
    const chip = (value, label, n) =>
      h("button", { class: "chip", type: "button", "data-cat": value, "aria-pressed": String(state.filters.category === value), onclick: () => pick(value) }, label, h("span", { class: "n", text: n }));
    return h("div", { class: "chips", role: "group", "aria-label": "Filter by category" },
      chip("", "All", state.doc.projects.length),
      ...[...counts].map(([name, n]) => chip(name === "Uncategorized" ? "" : name, name, n)));
  }

  function otherCard(d) {
    const snippet = snippetOf(d.body);
    return h("a", { class: "card", href: hrefFor("detail", d.id) },
      h("h3", { text: d.title || "Untitled page" }),
      snippet && h("p", { class: "card-snippet", text: snippet }),
      h("span", { class: "card-foot" }, h("span", { text: "" }), h("span", { class: "open" }, "Open page", icon("right"))),
    );
  }

  function cardGroups(rows) {
    const groups = new Map();
    for (const p of rows) {
      const key = p.category || "Uncategorized";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    const out = [...groups].map(([name, list]) =>
      h("section", { class: "catgroup", "aria-label": name },
        h("div", { class: "catgroup-head" },
          h("h2", { text: name }),
          h("span", { class: "n", text: `${list.length} ${list.length === 1 ? "project" : "projects"}` }),
          h("a", { class: "btn btn-text", href: hrefFor("project", list[0].id) }, "Open first project"),
        ),
        h("div", { class: "cards" }, list.map(projectCard)),
      ));
    const loose = state.doc.details.filter((d) => !d.projectId || !project(d.projectId));
    if (loose.length && !filtersActive()) {
      out.push(h("section", { class: "catgroup", "aria-label": OTHER },
        h("div", { class: "catgroup-head" }, h("h2", { text: OTHER }), h("span", { class: "n", text: `${loose.length} ${loose.length === 1 ? "page" : "pages"}` })),
        h("div", { class: "cards" }, loose.map(otherCard)),
      ));
    }
    return out;
  }

  function homePage() {
    const { meta } = state.doc;
    const fact = (label, content) => h("div", null, h("dt", { text: label }), h("dd", null, content));
    return [
      h("div", { class: "hero-band" },
      h("section", { class: "wrap hero" },
        h("div", { class: "hero-main" },
          state.editing
            ? h("input", { class: "field field-title", value: meta.title, "aria-label": "Dashboard title", "data-key": "meta:title", oninput: (e) => setMeta("title", e.target.value) })
            : h("h1", { id: "page-title", tabindex: "-1", text: meta.title }),
          h("p", { class: "hero-sub", text: state.editing
            ? "Edit the title and dates here. Open a project tab to edit that project's page."
            : "Every project at a glance. Pick a category, then a project for the full update." }),
        ),
        h("dl", { class: "facts" },
          fact("Report date", state.editing
            ? h("input", { class: "field", value: meta.reportDate, "aria-label": "Report date", "data-key": "meta:reportDate", oninput: (e) => setMeta("reportDate", e.target.value) })
            : meta.reportDate),
          fact("Prepared by", state.editing
            ? h("input", { class: "field", value: meta.owner, "aria-label": "Prepared by", "data-key": "meta:owner", oninput: (e) => setMeta("owner", e.target.value) })
            : meta.owner),
          h("div", { id: "lastsaved" }),
        ),
      ),
      renderStrip(),
      ),
      !state.editing && recentStrip(),
      h("section", { class: "wrap", id: "summary", "aria-labelledby": "summary-h" },
        h("div", { class: "section-head" },
          h("h2", { id: "summary-h", text: state.editing ? "Project summary" : "Projects" }),
          h("p", { text: state.editing ? "Type in any cell. Changes save automatically and show for everyone." : "Select a project to open its page." }),
        ),
        !state.editing && categoryChips(),
        renderToolbar(),
        h("datalist", { id: "categories" }, categories().map((c) => h("option", { value: c }))),
        state.editing
          ? h("table", { class: "summary" },
              h("thead", null, h("tr", null,
                h("th", { scope: "col", class: "c-cat", text: "Category" }),
                h("th", { scope: "col", class: "c-name", text: "Project" }),
                h("th", { scope: "col", class: "c-goals", text: "Goals" }),
                h("th", { scope: "col", class: "c-progress", text: "Progress" }),
                h("th", { scope: "col", class: "c-status", text: "Status" }),
              )),
              h("tbody", { id: "rows" }))
          : h("div", { id: "cards" }),
        state.editing && h("button", { class: "btn btn-dark add-page", type: "button", onclick: addLoosePage }, icon("plus"), "Add page without a project"),
      ),
    ].filter(Boolean);
  }

  function crumbs(...trail) {
    return h("nav", { class: "crumbs", "aria-label": "Breadcrumb" },
      trail.flatMap((item, i) => [
        i > 0 && h("span", { "aria-hidden": "true", text: "/" }),
        item.href ? h("a", { href: item.href, text: item.label }) : h("span", { "aria-current": "page", text: item.label }),
      ]));
  }

  const firstOfCategory = (name) => {
    const first = state.doc.projects.find((x) => (x.category || "Uncategorized") === name);
    return first ? hrefFor("project", first.id) : "#/";
  };

  // Project image: upload in edit mode (Product Launch projects only). It sits on the right of the page banner.
  function coverEditor(p) {
    const id = p.id;
    const box = h("div", { class: "cover-edit", "data-cover": id });
    fillCover(box, p);
    return box;
  }

  function fillCover(box, p) {
    const id = p.id;
    if (!isLaunch(p)) {
      box.replaceChildren(h("p", { class: "cover-note", text: "Project images are used for Product Launch projects. Set the category to Product Launch to add one." }));
      return;
    }
    const picker = h("input", { type: "file", accept: "image/jpeg,image/png,image/gif,image/webp", hidden: true,
      onchange: (e) => {
        if (e.target.files[0]) setCover(id, e.target.files[0]);
        e.target.value = "";
      } });
    const busy = state.uploading.get(`cover:${id}`);
    if (p.cover?.src) {
      box.replaceChildren(
        h("span", { class: "flabel-text", text: "Project image" }),
        h("div", { class: "cover-preview" }, h("img", { src: p.cover.src, alt: "Project image" })),
        h("div", { class: "rowtools" },
          h("button", { class: "btn btn-mini", type: "button", disabled: Boolean(busy), onclick: () => picker.click() }, icon("image"), busy ? "Uploading" : "Replace image"),
          h("button", { class: "btn btn-mini", type: "button", onclick: () => {
            const target = project(id);
            target.cover = null;
            touch(target);
            markDirty();
            refreshCover(id);
          } }, "Remove image"),
        ),
        picker,
      );
    } else {
      const drop = h("button", { class: "dropzone cover-drop", type: "button", disabled: Boolean(busy), onclick: () => picker.click() },
        icon("image"), h("strong", { text: busy ? "Uploading" : "Add project image" }), h("span", { text: "Shows on the right of the page banner. Choose a file or drag it here" }));
      drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
      drop.addEventListener("dragleave", () => drop.classList.remove("over"));
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        if (e.dataTransfer.files[0]) setCover(id, e.dataTransfer.files[0]);
      });
      box.replaceChildren(h("span", { class: "flabel-text", text: "Project image" }), drop, picker);
    }
  }

  function refreshCover(id) {
    const box = $(`[data-cover="${CSS.escape(id)}"]`);
    const p = project(id);
    if (box && p) fillCover(box, p);
  }

  async function setCover(id, file) {
    if (!/^image\/(jpeg|png|gif|webp)$/.test(file.type)) {
      toast("Use a JPG, PNG, GIF or WebP image.", "error");
      return;
    }
    state.uploading.set(`cover:${id}`, 1);
    refreshCover(id);
    try {
      const { blob, w, h: height } = await prepareImage(file);
      const res = await api("upload", { method: "POST", raw: blob, type: blob.type });
      if (res.status === 401) {
        openLogin({ resume: true });
        throw new Error("Your edit session ended. Sign in, then add the image again.");
      }
      if (!res.ok) throw new Error(res.data?.message || "The image did not upload. Check your connection and try again.");
      const target = project(id);
      if (target) {
        target.cover = { src: res.data.src, w, h: height };
        touch(target);
        markDirty();
      }
    } catch (err) {
      toast(err.message || "The image did not upload. Try again.", "error");
    } finally {
      state.uploading.delete(`cover:${id}`);
      refreshCover(id);
    }
  }

  function projectPage(p) {
    const id = p.id;
    const cat = p.category || "Uncategorized";
    const trail = crumbs({ label: "Overview", href: "#/" }, { label: cat, href: firstOfCategory(cat) }, { label: shortName(p.name) });
    const list = state.doc.projects;
    const at = list.indexOf(p);
    const pager = h("nav", { class: "pager", "aria-label": "More projects" },
      list[at - 1] ? h("a", { class: "prev", href: hrefFor("project", list[at - 1].id) }, h("span", { class: "dir", text: "Previous project" }), h("strong", { text: list[at - 1].name || "Untitled project" })) : h("span"),
      list[at + 1] ? h("a", { class: "next", href: hrefFor("project", list[at + 1].id) }, h("span", { class: "dir", text: "Next project" }), h("strong", { text: list[at + 1].name || "Untitled project" })) : h("span"),
    );
    if (!state.editing) {
      const cover = coverOf(p);
      const linked = detailsFor(p.id);
      const hasVideos = linked.some((d) => (d.videos || []).length);
      const hero = h("div", { class: "phero-band" },
        h("div", { class: `wrap phero${cover ? "" : " no-image"}` },
          h("div", { class: "phero-main" },
            trail,
            h("span", { class: "cat", text: cat }),
            h("h1", { id: "page-title", tabindex: "-1", text: p.name || "Untitled project" }),
            h("div", { class: "phead-meta" },
              statusPill(p.status),
              isRecent(p) && h("span", { class: "stamp", text: `Updated ${fmtDay(p.updatedAt)}${p.updatedBy ? ` by ${p.updatedBy}` : ""}` }),
            ),
            h("div", { class: "phero-links" },
              h("button", { class: "btn btn-light", type: "button", onclick: () => jumpTo("sec-progress") }, "Progress"),
              h("button", { class: "btn btn-ghost", type: "button", onclick: () => jumpTo("sec-goals") }, "Goals"),
              linked.length > 0 && h("button", { class: "btn btn-ghost", type: "button", onclick: () => jumpTo("details") }, hasVideos ? "Details and videos" : "Details"),
            ),
          ),
          cover && h("button", { class: "phero-cover", type: "button", "aria-label": "View the project image full size", onclick: () => showPictures([{ src: cover.src, caption: "" }], 0, p.name) },
            h("img", { src: cover.src, alt: "" })),
        ),
      );
      const body = h("div", { class: "wrap page" },
        h("div", { class: "pgrid" },
          h("article", { class: "pmain", id: "sec-progress" },
            h("h2", { text: "Progress" }),
            p.progress ? richView(p.progress, "prose") : h("p", { class: "empty-note", text: "No progress update yet." }),
          ),
          h("aside", { class: "pside" },
            h("section", { id: "sec-goals" }, h("h2", { text: "Goals" }), h("p", { class: "goals", text: p.goals || "No goals added yet." })),
            p.statusNote && h("section", null, h("h2", { text: "Status note" }), richView(p.statusNote, "note-body")),
          ),
        ),
        h("section", { id: "details" }),
        pager,
      );
      return h("div", { class: "project-view" }, hero, body);
    }
    const locked = false;
    return h("div", { class: "wrap page" },
      trail,
      h("datalist", { id: "categories" }, categories().map((c) => h("option", { value: c }))),
      h("section", { class: "pedit" },
        h("div", { class: "pedit-head" },
        h("div", { class: "pedit-fields" },
        h("div", { class: "pedit-top" },
          h("label", { class: "flabel" }, "Category",
            h("input", { class: "field", list: "categories", value: p.category, placeholder: "Category", "data-key": `p:${id}:category`, oninput: (e) => updateProject(id, { category: e.target.value }) })),
          h("label", { class: "flabel" }, "Status",
            h("select", { class: "field", value: p.status, "data-key": `p:${id}:status`, onchange: (e) => updateProject(id, { status: e.target.value }) },
              statusList().map((s) => h("option", { value: s, text: s })))),
          h("div", { class: "rowtools" },
            h("button", { class: "btn btn-icon", type: "button", title: "Move project earlier", "aria-label": "Move project earlier", disabled: locked || at === 0, onclick: () => moveItem("projects", id, -1) }, icon("left")),
            h("button", { class: "btn btn-icon", type: "button", title: "Move project later", "aria-label": "Move project later", disabled: locked || at === list.length - 1, onclick: () => moveItem("projects", id, 1) }, icon("right")),
            confirmButton("Delete project", "Delete project", () => removeProject(id)),
          ),
        ),
        h("label", { class: "flabel pedit-name" }, "Project name",
          h("textarea", { class: "field field-strong auto", rows: "1", placeholder: "Project name", value: p.name, "data-key": `p:${id}:name`, oninput: (e) => updateProject(id, { name: e.target.value.replace(/\n/g, " ") }) })),
        ),
        coverEditor(p),
        ),
        h("div", { class: "pedit-grid" },
          h("div", null,
            h("h2", { text: "Progress" }),
            richEditor(`p:${id}:progress`, p.progress, (html) => updateProject(id, { progress: html }), "Progress update")),
          h("div", { class: "pedit-side" },
            h("div", null,
              h("h2", { text: "Goals" }),
              h("textarea", { class: "field auto", rows: "2", placeholder: "Goals", "aria-label": "Goals", value: p.goals, "data-key": `p:${id}:goals`, oninput: (e) => updateProject(id, { goals: e.target.value.replace(/\n/g, " ") }) })),
            h("div", null,
              h("h2", { text: "Status note" }),
              richEditor(`p:${id}:note`, p.statusNote, (html) => updateProject(id, { statusNote: html }), "Status note (optional)")),
          ),
        ),
      ),
      h("section", { id: "details" }),
    );
  }

  function detailPage(d) {
    return h("div", { class: "wrap page" },
      crumbs({ label: "Overview", href: "#/" }, { label: OTHER, href: firstOfLoose() }, { label: shortName(d.title) }),
      !state.editing && h("header", { class: "phead" }, h("span", { class: "cat", text: project(d.projectId)?.name || OTHER }), h("h1", { id: "page-title", tabindex: "-1", text: d.title || "Untitled page" })),
      h("section", { id: "details" }),
    );
  }
  const firstOfLoose = () => {
    const first = state.doc.details.find((d) => !d.projectId || !project(d.projectId));
    return first ? hrefFor("detail", first.id) : "#/";
  };

  function updateProject(id, patch) {
    const p = project(id);
    if (!p) return;
    Object.assign(p, patch);
    touch(p);
    markDirty();
    if ("name" in patch || "status" in patch || "category" in patch) renderQuickNav();
    if ("category" in patch) refreshCover(id);
  }

  function confirmButton(label, title, action) {
    let armed = 0;
    const btn = h("button", { class: "btn btn-icon danger", type: "button", title, "aria-label": title }, icon("trash"));
    btn.addEventListener("click", () => {
      if (armed) {
        clearTimeout(armed);
        action();
        return;
      }
      btn.replaceChildren(label);
      btn.classList.add("armed");
      armed = setTimeout(() => {
        armed = 0;
        btn.classList.remove("armed");
        btn.replaceChildren(icon("trash"));
      }, 4000);
    });
    return btn;
  }

  function editRow(p, index) {
    const id = p.id;
    const locked = filtersActive();
    const moveTitle = locked ? "Clear filters to reorder" : null;
    return h("tr", { id: `project-${id}`, "data-id": id, class: "editing" },
      h("td", { class: "c-cat", "data-label": "Category" },
        h("input", { class: "field", list: "categories", value: p.category, placeholder: "Category", "aria-label": "Category", "data-key": `p:${id}:category`,
          oninput: (e) => updateProject(id, { category: e.target.value }) })),
      h("td", { class: "c-name", "data-label": "Project" },
        h("textarea", { class: "field field-strong auto", rows: "1", placeholder: "Project name", "aria-label": "Project name", "data-key": `p:${id}:name`,
          value: p.name, oninput: (e) => updateProject(id, { name: e.target.value.replace(/\n/g, " ") }) }),
        h("a", { class: "btn btn-mini", href: hrefFor("project", id) }, "Open page")),
      h("td", { class: "c-goals", "data-label": "Goals" },
        h("textarea", { class: "field auto", rows: "1", placeholder: "Goals", "aria-label": "Goals", "data-key": `p:${id}:goals`,
          value: p.goals, oninput: (e) => updateProject(id, { goals: e.target.value.replace(/\n/g, " ") }) })),
      h("td", { class: "c-progress", "data-label": "Progress" },
        richEditor(`p:${id}:progress`, p.progress, (html) => updateProject(id, { progress: html }), "Progress update")),
      h("td", { class: "c-status", "data-label": "Status" },
        h("select", { class: "field", "aria-label": "Status", "data-key": `p:${id}:status`, value: p.status,
          onchange: (e) => {
            updateProject(id, { status: e.target.value });
            renderStrip();
          } },
          statusList().map((s) => h("option", { value: s, text: s }))),
        richEditor(`p:${id}:note`, p.statusNote, (html) => updateProject(id, { statusNote: html }), "Status note (optional)"),
        h("div", { class: "rowtools" },
          h("button", { class: "btn btn-icon", type: "button", title: moveTitle || "Move up", "aria-label": "Move up", disabled: locked || index === 0, onclick: () => moveItem("projects", id, -1) }, icon("up")),
          h("button", { class: "btn btn-icon", type: "button", title: moveTitle || "Move down", "aria-label": "Move down", disabled: locked || index === state.doc.projects.length - 1, onclick: () => moveItem("projects", id, 1) }, icon("down")),
          h("button", { class: "btn btn-icon", type: "button", title: "Add project below", "aria-label": "Add project below", onclick: () => addProject(index + 1) }, icon("plus")),
          confirmButton("Delete project", "Delete project", () => removeProject(id)),
        ),
        h("button", { class: "btn btn-mini", type: "button", onclick: () => addDetail(id) }, icon("image"), "Add details"),
      ),
    );
  }

  function renderRows() {
    const rows = visibleProjects();
    const body = $("#rows");
    const cards = $("#cards");
    const empty = (colspan) => {
      const msg = [
        state.doc.projects.length ? "No projects match these filters." : "No projects yet.",
        " ",
        state.doc.projects.length
          ? h("button", { class: "btn btn-text", type: "button", onclick: clearFilters }, "Clear filters")
          : state.editing && h("button", { class: "btn btn-text", type: "button", onclick: () => addProject(0) }, "Add project"),
      ];
      return colspan ? h("tr", { class: "empty" }, h("td", { colspan }, msg)) : h("p", { class: "empty-note" }, msg);
    };
    if (body) {
      body.replaceChildren(...rows.map((p) => editRow(p, state.doc.projects.indexOf(p))));
      if (!rows.length) body.append(empty("5"));
      // table cells link to the project's own page
    }
    if (cards) {
      const groups = cardGroups(rows);
      cards.replaceChildren(...(rows.length ? groups : [empty(0)]));
      if (!rows.length) cards.append(...groups);
    }
    const shown = $("#shown");
    if (shown) shown.textContent = `Showing ${rows.length} of ${state.doc.projects.length}`;
    const clear = $("#clearfilters");
    if (clear) clear.hidden = !filtersActive();
    afterLayout();
  }

  function afterLayout() {
    requestAnimationFrame(() => {
      for (const area of $$("textarea.auto")) autosize(area);
      for (const el of $$(".progress")) {
        const more = el.nextElementSibling;
        if (!more) continue;
        const clipped = el.classList.contains("clamp") && el.scrollHeight > el.clientHeight * 1.3;
        const openLong = !el.classList.contains("clamp") && !state.expandAll && state.expanded.has(el.closest("tr").dataset.id);
        if (!clipped) el.classList.remove("clamp");
        more.hidden = !(clipped || openLong);
      }
    });
  }
  function autosize(area) {
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight + 2}px`;
  }
  document.addEventListener("input", (e) => {
    if (e.target.matches?.("textarea.auto")) autosize(e.target);
  });

  // ---------- project details ----------

  function galleryTile(d, img, index) {
    const ratio = img.w && img.h ? img.w / img.h : 4 / 3;
    const picture = h("img", { src: img.src, alt: img.caption || `${d.title}, image ${index + 1}`, loading: "lazy", decoding: "async", width: img.w || null, height: img.h || null });
    const tile = h("figure", { class: "tile" });
    tile.style.setProperty("--ratio", ratio.toFixed(4));
    if (!state.editing) {
      tile.append(
        h("button", { class: "tile-open", type: "button", "aria-label": `Open image ${index + 1} of ${d.images.length}`, onclick: () => openLightbox(d.id, index) }, picture),
        img.caption && h("figcaption", { text: img.caption }),
      );
      return tile;
    }
    const did = d.id;
    tile.append(
      picture,
      h("div", { class: "tile-tools" },
        h("button", { class: "btn btn-icon", type: "button", title: "Move left", "aria-label": "Move image left", disabled: index === 0, onclick: () => moveImage(did, img.id, -1) }, icon("left")),
        h("button", { class: "btn btn-icon", type: "button", title: "Move right", "aria-label": "Move image right", disabled: index === d.images.length - 1, onclick: () => moveImage(did, img.id, 1) }, icon("right")),
        confirmButton("Delete", "Delete image", () => {
          const target = detail(did);
          target.images = target.images.filter((x) => x.id !== img.id);
          touch(target);
          markDirty();
          refreshGallery(did);
        }),
      ),
      h("input", { class: "field", placeholder: "Caption (optional)", "aria-label": "Image caption", value: img.caption, "data-key": `d:${did}:img:${img.id}`,
        oninput: (e) => {
          const target = detail(did)?.images.find((x) => x.id === img.id);
          if (!target) return;
          target.caption = e.target.value;
          touch(detail(did));
          markDirty();
        } }),
    );
    return tile;
  }

  function gallery(d) {
    const pending = state.uploading.get(d.id) || 0;
    const el = h("div", { class: `gallery${d.images.length + pending <= 4 ? " gallery-large" : ""}`, "data-gallery": d.id },
      d.images.map((img, i) => galleryTile(d, img, i)),
      Array.from({ length: pending }, () => h("div", { class: "tile tile-pending", text: "Uploading" })),
    );
    if (state.editing) {
      const picker = h("input", { type: "file", accept: "image/jpeg,image/png,image/gif,image/webp", multiple: true, hidden: true,
        onchange: (e) => {
          addImages(d.id, [...e.target.files]);
          e.target.value = "";
        } });
      const drop = h("button", { class: "tile dropzone", type: "button", onclick: () => picker.click() },
        icon("image"), h("strong", { text: "Add images" }), h("span", { text: "Choose files, drag them here, or paste" }));
      drop.addEventListener("dragover", (e) => {
        e.preventDefault();
        drop.classList.add("over");
      });
      drop.addEventListener("dragleave", () => drop.classList.remove("over"));
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        addImages(d.id, [...e.dataTransfer.files]);
      });
      el.append(drop, picker);
    }
    return el;
  }

  // ---------- videos (Vimeo) ----------

  // Accepts share links (vimeo.com/123?fl=pl&fe=sh), unlisted links (vimeo.com/123/abc123) and player links.
  function parseVimeo(value) {
    let u;
    try {
      const raw = String(value || "").trim();
      u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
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
    const q = u.searchParams.get("h") || "";
    const hash = /^[a-f0-9]{6,24}$/i.test(next) ? next : /^[a-f0-9]{6,24}$/i.test(q) ? q : "";
    return { vid: parts[at], hash: hash.toLowerCase() };
  }
  const vimeoPage = (v) => `https://vimeo.com/${v.vid}${v.hash ? `/${v.hash}` : ""}`;
  const videosOf = (d) => (Array.isArray(d.videos) ? d.videos : []);

  function playVideo(frame, v, label) {
    const src = `https://player.vimeo.com/video/${v.vid}?${v.hash ? `h=${v.hash}&` : ""}autoplay=1&dnt=1`;
    frame.replaceChildren(h("iframe", { src, title: label, allow: "autoplay; fullscreen; picture-in-picture", allowfullscreen: true, loading: "lazy", referrerpolicy: "strict-origin-when-cross-origin" }));
    frame.classList.add("playing");
  }

  function videoTile(d, v, index) {
    const label = v.title || `${d.title || "Section"}, video ${index + 1}`;
    const frame = h("div", { class: "vframe" });
    const open = h("button", { class: "vplay", type: "button", "aria-label": `Play video: ${label}`, onclick: () => playVideo(frame, v, label) },
      v.thumb && h("img", { src: v.thumb, alt: "", loading: "lazy", decoding: "async" }),
      h("span", { class: "vplay-icon" }, icon("play")),
      !v.thumb && h("span", { class: "vplay-label", text: v.title || "Play video" }),
    );
    frame.append(open);
    const tile = h("figure", { class: "vtile" }, frame);
    if (!state.editing) {
      tile.append(h("figcaption", null,
        v.title && h("strong", { text: v.title }),
        h("a", { href: vimeoPage(v), target: "_blank", rel: "noopener noreferrer" }, icon("external"), "Open on Vimeo")));
      return tile;
    }
    const did = d.id;
    const set = (patch) => {
      const target = videosOf(detail(did)).find((x) => x.id === v.id);
      if (!target) return;
      Object.assign(target, patch);
      touch(detail(did));
      markDirty();
    };
    tile.append(
      h("div", { class: "tile-tools" },
        h("button", { class: "btn btn-icon", type: "button", title: "Move left", "aria-label": "Move video left", disabled: index === 0, onclick: () => moveVideo(did, v.id, -1) }, icon("left")),
        h("button", { class: "btn btn-icon", type: "button", title: "Move right", "aria-label": "Move video right", disabled: index === videosOf(d).length - 1, onclick: () => moveVideo(did, v.id, 1) }, icon("right")),
        confirmButton("Delete", "Delete video", () => {
          const target = detail(did);
          target.videos = videosOf(target).filter((x) => x.id !== v.id);
          touch(target);
          markDirty();
          refreshVideos(did);
        }),
      ),
      h("input", { class: "field", placeholder: "Video title (optional)", "aria-label": "Video title", value: v.title, "data-key": `d:${did}:vid:${v.id}`, oninput: (e) => set({ title: e.target.value }) }),
    );
    return tile;
  }

  function moveVideo(did, videoId, step) {
    const list = videosOf(detail(did));
    const from = list.findIndex((x) => x.id === videoId);
    const to = from + step;
    if (from < 0 || to < 0 || to >= list.length) return;
    list.splice(to, 0, list.splice(from, 1)[0]);
    touch(detail(did));
    markDirty();
    refreshVideos(did);
  }

  function videoAdder(d) {
    const did = d.id;
    const input = h("input", { class: "field", type: "url", placeholder: "Paste a Vimeo link", "aria-label": "Vimeo link", "data-key": `d:${did}:vimeo` });
    const note = h("p", { class: "vadd-note", role: "status" });
    const button = h("button", { class: "btn btn-mini", type: "button" }, icon("video"), "Add video");
    const submit = async () => {
      const parsed = parseVimeo(input.value);
      note.classList.remove("error");
      if (!parsed) {
        note.classList.add("error");
        note.textContent = "Enter a Vimeo link, for example https://vimeo.com/1099418678.";
        input.classList.add("invalid");
        return;
      }
      input.classList.remove("invalid");
      button.disabled = true;
      note.textContent = "Adding video";
      let info = {};
      try {
        const res = await api(`vimeo?url=${encodeURIComponent(vimeoPage(parsed))}`);
        if (res.ok && res.data) info = res.data;
      } catch {}
      button.disabled = false;
      const target = detail(did);
      if (!target) return;
      (target.videos ||= []).push({ id: uid("v"), vid: parsed.vid, hash: parsed.hash, title: info.title || "", thumb: info.thumb || "" });
      touch(target);
      markDirty();
      refreshVideos(did);
      input.value = "";
      note.textContent = info.found === false ? "Video added. Its title and cover picture could not be loaded, so add a title below." : "Video added";
      input.focus();
    };
    button.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    input.addEventListener("input", () => input.classList.remove("invalid"));
    return h("div", { class: "vadd" }, h("div", { class: "vadd-row" }, input, button), note);
  }

  function videoBlock(d) {
    const list = videosOf(d);
    const el = h("div", { class: "videos", "data-videos": d.id }, list.map((v, i) => videoTile(d, v, i)));
    return el;
  }

  function refreshVideos(detailId) {
    const d = detail(detailId);
    if (!d) return;
    const old = $(`[data-videos="${CSS.escape(detailId)}"]`);
    if (!old) return;
    const next = videoBlock(d);
    old.replaceWith(next);
    next.hidden = !videosOf(d).length;
  }

  function refreshGallery(detailId) {
    const d = detail(detailId);
    const old = $(`[data-gallery="${CSS.escape(detailId)}"]`);
    if (d && old) old.replaceWith(gallery(d));
  }

  function updateDetail(id, patch) {
    const d = detail(id);
    if (!d) return;
    Object.assign(d, patch);
    touch(d);
    markDirty();
  }

  function linkRow(did, link) {
    const set = (patch) => {
      const target = detail(did)?.links.find((l) => l.id === link.id);
      if (!target) return;
      Object.assign(target, patch);
      touch(detail(did));
      markDirty();
    };
    return h("li", { class: "linkedit" },
      h("input", { class: "field", placeholder: "Link label", "aria-label": "Link label", value: link.label, "data-key": `d:${did}:link:${link.id}:label`, oninput: (e) => set({ label: e.target.value }) }),
      h("input", { class: "field", type: "url", placeholder: "https://", "aria-label": "Link address", value: link.url, "data-key": `d:${did}:link:${link.id}:url`,
        oninput: (e) => set({ url: e.target.value.trim() }),
        onchange: (e) => {
          const url = safeUrl(e.target.value);
          e.target.classList.toggle("invalid", Boolean(e.target.value.trim()) && !url);
          if (url) {
            e.target.value = url;
            set({ url });
          }
        } }),
      h("button", { class: "btn btn-icon danger", type: "button", title: "Remove link", "aria-label": "Remove link",
        onclick: () => {
          const target = detail(did);
          target.links = target.links.filter((l) => l.id !== link.id);
          touch(target);
          markDirty();
          renderDetails();
        } }, icon("trash")),
    );
  }

  function detailCard(d, siblings) {
    const index = siblings.indexOf(d);
    const owner = d.projectId ? project(d.projectId) : null;
    const id = d.id;
    if (!state.editing) {
      const links = d.links.filter((l) => safeUrl(l.url));
      return h("article", { class: "detail", id: `detail-${id}` },
        h("header", { class: "detail-head" },
          h("h3", { text: d.title || "Untitled section" }),
          owner && state.route.kind !== "project" && h("span", { class: "owner" }, h("span", { text: owner.name }), h("button", { class: "btn btn-mini", type: "button", onclick: () => go("project", owner.id) }, "View project")),
          isRecent(d) && h("span", { class: "stamp", text: `Updated ${fmtDay(d.updatedAt)}${d.updatedBy ? ` by ${d.updatedBy}` : ""}` }),
        ),
        d.body && richView(d.body, `detail-body${d.images.length || videosOf(d).length ? "" : " columns"}`),
        videosOf(d).length > 0 && videoBlock(d),
        d.images.length > 0 && gallery(d),
        links.length > 0 && h("ul", { class: "links" }, links.map((l) =>
          h("li", null, h("a", { href: safeUrl(l.url), target: "_blank", rel: "noopener noreferrer" },
            icon("external"), h("span", { text: l.label || prettyUrl(l.url) }), h("small", { text: prettyUrl(l.url) }))))),
      );
    }
    const card = h("article", { class: "detail editing", id: `detail-${id}` },
      h("header", { class: "detail-head" },
        h("input", { class: "field field-h3", placeholder: "Section title", "aria-label": "Section title", value: d.title, "data-key": `d:${id}:title`, oninput: (e) => updateDetail(id, { title: e.target.value }) }),
        h("label", { class: "inline" }, "Linked project",
          h("select", { class: "field", value: d.projectId, "data-key": `d:${id}:project`, onchange: (e) => {
            updateDetail(id, { projectId: e.target.value });
            renderContent();
          } },
            h("option", { value: "", text: "None" }),
            state.doc.projects.map((p) => h("option", { value: p.id, text: p.name || "Untitled project" })))),
        h("div", { class: "rowtools" },
          h("button", { class: "btn btn-icon", type: "button", title: "Move up", "aria-label": "Move section up", disabled: index === 0, onclick: () => moveDetail(id, -1, siblings) }, icon("up")),
          h("button", { class: "btn btn-icon", type: "button", title: "Move down", "aria-label": "Move section down", disabled: index === siblings.length - 1, onclick: () => moveDetail(id, 1, siblings) }, icon("down")),
          confirmButton("Delete section", "Delete section", () => {
            state.doc.details = state.doc.details.filter((x) => x.id !== id);
            markDirty();
            renderContent();
          }),
        ),
      ),
      richEditor(`d:${id}:body`, d.body, (html) => updateDetail(id, { body: html }), "Explanation, notes or next steps"),
      (() => {
        const block = videoBlock(d);
        block.hidden = !videosOf(d).length;
        return block;
      })(),
      videoAdder(d),
      gallery(d),
      h("div", { class: "linksedit" },
        h("h4", { text: "Links" }),
        h("ul", null, d.links.map((l) => linkRow(id, l))),
        h("button", { class: "btn btn-mini", type: "button",
          onclick: () => {
            const link = { id: uid("l"), label: "", url: "" };
            detail(id).links.push(link);
            markDirty();
            renderDetails();
            $(`[data-key="d:${id}:link:${link.id}:label"]`)?.focus();
          } }, icon("plus"), "Add link"),
      ),
    );
    card.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
      if (!files.length || e.clipboardData.getData("text/plain")) return;
      e.preventDefault();
      addImages(id, files);
    });
    return card;
  }

  function renderDetails() {
    const section = $("#details");
    const route = state.route;
    if (!section || route.kind === "home") return;
    const list = route.kind === "project" ? detailsFor(route.id) : [detail(route.id)].filter(Boolean);
    const onProject = route.kind === "project";
    section.replaceChildren(...[
      onProject && (list.length > 0 || state.editing) && h("div", { class: "section-head" },
        h("h2", { text: "Details" }),
        h("p", { text: state.editing ? "Add renders, mockups, videos, links and notes. Changes save automatically." : "Renders, videos, links and notes for this project." }),
      ),
      list.map((d) => detailCard(d, list)),
      state.editing && onProject && h("button", { class: "btn btn-dark", type: "button", onclick: () => addDetail(route.id) }, icon("plus"), "Add details"),
    ].flat().filter(Boolean));
  }

  // ---------- edit actions ----------

  function addProject(at) {
    if (filtersActive()) state.filters = { q: "", category: "", status: "", recent: false };
    const neighbour = state.doc.projects[Math.max(0, at - 1)];
    const p = { id: uid("p"), category: at > 0 && neighbour ? neighbour.category : "", name: "", goals: "", progress: "", status: "In Progress", statusNote: "", cover: null, updatedAt: null, updatedBy: "" };
    touch(p);
    state.doc.projects.splice(at, 0, p);
    markDirty();
    renderContent();
    const field = $(`[data-key="p:${p.id}:name"]`);
    field?.scrollIntoView({ block: "center" });
    field?.focus();
  }

  function removeProject(id) {
    state.doc.projects = state.doc.projects.filter((p) => p.id !== id);
    for (const d of state.doc.details) if (d.projectId === id) d.projectId = "";
    markDirty();
    if (state.route.id === id) location.hash = "#/";
    else renderContent();
  }

  function addDetail(projectId) {
    const owner = projectId ? project(projectId) : null;
    const d = { id: uid("d"), projectId: projectId || "", title: owner?.name ? `${owner.name} – Details` : "", body: "", images: [], videos: [], links: [], updatedAt: null, updatedBy: "" };
    touch(d);
    const lastSibling = owner ? state.doc.details.map((x) => x.projectId).lastIndexOf(projectId) : -1;
    state.doc.details.splice(lastSibling >= 0 ? lastSibling + 1 : state.doc.details.length, 0, d);
    markDirty();
    if (projectId && !(state.route.kind === "project" && state.route.id === projectId)) {
      location.hash = hrefFor("project", projectId);
      setTimeout(() => $(`[data-key="d:${d.id}:title"]`)?.focus(), 80);
      return;
    }
    renderContent();
    const field = $(`[data-key="d:${d.id}:title"]`);
    field?.scrollIntoView({ block: "center" });
    field?.focus();
  }

  function addLoosePage() {
    addDetail("");
    const d = state.doc.details[state.doc.details.length - 1];
    location.hash = hrefFor("detail", d.id);
    setTimeout(() => $(`[data-key="d:${d.id}:title"]`)?.focus(), 80);
  }

  function moveDetail(id, step, siblings) {
    const i = siblings.findIndex((x) => x.id === id);
    const j = i + step;
    if (i < 0 || j < 0 || j >= siblings.length) return;
    const all = state.doc.details;
    const a = all.findIndex((x) => x.id === id);
    const b = all.findIndex((x) => x.id === siblings[j].id);
    [all[a], all[b]] = [all[b], all[a]];
    markDirty();
    renderContent();
    $(`#detail-${CSS.escape(id)}`)?.scrollIntoView({ block: "nearest" });
  }

  function moveItem(listName, id, step) {
    const list = state.doc[listName];
    const from = list.findIndex((x) => x.id === id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= list.length) return;
    list.splice(to, 0, list.splice(from, 1)[0]);
    markDirty();
    renderContent();
    $(`#${listName === "projects" ? "project" : "detail"}-${CSS.escape(id)}`)?.scrollIntoView({ block: "nearest" });
  }

  function moveImage(detailId, imageId, step) {
    const d = detail(detailId);
    const from = d.images.findIndex((x) => x.id === imageId);
    const to = from + step;
    if (from < 0 || to < 0 || to >= d.images.length) return;
    d.images.splice(to, 0, d.images.splice(from, 1)[0]);
    touch(d);
    markDirty();
    refreshGallery(detailId);
  }

  // ---------- images ----------

  const toBlob = (canvas, type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));

  async function loadPicture(file) {
    if ("createImageBitmap" in window) {
      try {
        return await createImageBitmap(file, { imageOrientation: "from-image" });
      } catch {}
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("This file could not be read as an image."));
      img.src = URL.createObjectURL(file);
    });
  }

  // Large photos are resized in the browser so uploads stay fast and under the 4 MB limit.
  async function prepareImage(file) {
    const picture = await loadPicture(file);
    const w = picture.width;
    const hgt = picture.height;
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, hgt));
    if (file.type === "image/gif") {
      if (file.size > MAX_UPLOAD_BYTES) throw new Error("GIFs must be under 3.5 MB.");
      return { blob: file, w, h: hgt };
    }
    if (scale === 1 && file.size <= KEEP_ORIGINAL_BYTES) return { blob: file, w, h: hgt };
    const cw = Math.round(w * scale);
    const ch = Math.round(hgt * scale);
    const draw = (background) => {
      const canvas = h("canvas", { width: cw, height: ch });
      const ctx = canvas.getContext("2d");
      if (background) {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, cw, ch);
      }
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(picture, 0, 0, cw, ch);
      return canvas;
    };
    if (file.type === "image/png") {
      const png = await toBlob(draw(), "image/png");
      if (png && png.size <= MAX_UPLOAD_BYTES) return { blob: png, w: cw, h: ch };
    }
    const canvas = draw("#ffffff");
    for (const quality of [0.86, 0.74, 0.6]) {
      const jpg = await toBlob(canvas, "image/jpeg", quality);
      if (jpg && jpg.size <= MAX_UPLOAD_BYTES) return { blob: jpg, w: cw, h: ch };
    }
    throw new Error("This image is too large. Use one under 20 megapixels.");
  }

  async function addImages(detailId, files) {
    const images = files.filter((f) => /^image\/(jpeg|png|gif|webp)$/.test(f.type));
    if (images.length < files.length) toast("Use JPG, PNG, GIF or WebP images.", "error");
    if (!images.length) return;
    state.uploading.set(detailId, (state.uploading.get(detailId) || 0) + images.length);
    refreshGallery(detailId);
    for (const file of images) {
      try {
        const { blob, w, h: height } = await prepareImage(file);
        const res = await api("upload", { method: "POST", raw: blob, type: blob.type });
        if (res.status === 401) {
          openLogin({ resume: true });
          throw new Error("Your edit session ended. Sign in, then add the image again.");
        }
        if (!res.ok) throw new Error(res.data?.message || "The image did not upload. Check your connection and try again.");
        const d = detail(detailId);
        if (d) {
          d.images.push({ id: uid("i"), src: res.data.src, caption: "", w, h: height });
          touch(d);
          markDirty();
        }
      } catch (err) {
        toast(err.message || "The image did not upload. Try again.", "error");
      } finally {
        state.uploading.set(detailId, Math.max(0, (state.uploading.get(detailId) || 1) - 1));
        refreshGallery(detailId);
      }
    }
  }

  // ---------- download report (PDF) ----------

  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const script = h("script", { src });
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        reject(new Error(`Could not load ${src}`));
      };
      document.head.append(script);
    });

  async function saveFile(blob, filename) {
    if (typeof window.marcomSaveFile === "function") return window.marcomSaveFile(blob, filename);
    const url = URL.createObjectURL(blob);
    const link = h("a", { href: url, download: filename, hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // The PDF tools (about 1 MB) load only when someone asks for the report.
  let reportTools = null;
  async function downloadReport(button) {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "Preparing report";
    try {
      reportTools ||= loadScript("vendor/pdfmake.min.js").then(() => loadScript("report.js"));
      await reportTools.catch((err) => {
        reportTools = null;
        throw err;
      });
      const { blob, filename, skipped } = await window.MarcomReport.build({
        doc: clone(state.doc),
        updatedAt: state.updatedAt,
        updatedBy: state.updatedBy,
        richView,
        prettyUrl,
        safeUrl,
        fmtDateTime,
        fmtDay,
      });
      await saveFile(blob, filename);
      toast(skipped ? `Report downloaded. ${skipped} ${skipped === 1 ? "image" : "images"} could not be included.` : "Report downloaded");
    } catch (err) {
      console.error(err);
      toast(err?.userMessage || "The report could not be created. Check your connection and try again.", "error");
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  // ---------- lightbox ----------

  function openLightbox(detailId, index) {
    const d = detail(detailId);
    if (d?.images.length) showPictures(d.images, index, d.title);
  }

  function showPictures(images, index, title) {
    const d = { images, title };
    if (!images.length) return;
    let at = index;
    const img = h("img", { alt: "" });
    const caption = h("p", { class: "lightbox-caption" });
    const show = (next) => {
      at = (next + d.images.length) % d.images.length;
      const item = d.images[at];
      img.src = item.src;
      img.alt = item.caption || `${d.title}, image ${at + 1}`;
      caption.textContent = [`${at + 1} of ${d.images.length}`, d.title, item.caption].filter(Boolean).join("  |  ");
    };
    const many = d.images.length > 1;
    const dialog = h("dialog", { class: "lightbox", "aria-label": d.title },
      h("button", { class: "btn btn-icon lightbox-close", type: "button", "aria-label": "Close", onclick: () => dialog.close() }, icon("close")),
      many && h("button", { class: "btn btn-icon lightbox-prev", type: "button", "aria-label": "Previous image", onclick: () => show(at - 1) }, icon("left")),
      img,
      many && h("button", { class: "btn btn-icon lightbox-next", type: "button", "aria-label": "Next image", onclick: () => show(at + 1) }, icon("right")),
      caption,
    );
    dialog.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") show(at - 1);
      if (e.key === "ArrowRight") show(at + 1);
    });
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    show(at);
    dialog.showModal();
  }

  // ---------- navigation ----------

  function jumpTo(elementId) {
    const el = document.getElementById(elementId);
    if (!el) return;
    el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1800);
  }
  function go(kind, id) {
    const next = hrefFor(kind, id);
    if (location.hash === next) onRoute();
    else location.hash = next;
  }

  // ---------- page assembly ----------

  function onRoute() {
    if (!state.doc) return;
    const app = $("#app");
    app.classList.remove("page-enter");
    renderContent();
    void app.offsetWidth;
    app.classList.add("page-enter");
    window.scrollTo({ top: 0 });
    $("#page-title")?.focus({ preventScroll: true });
  }

  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Numbers in the status bar count up once when the overview first opens.
  function countUp() {
    if (state.counted || state.route.kind !== "home") return;
    state.counted = true;
    if (calm()) return;
    const els = $$("[data-count]");
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / 750);
      const eased = 1 - (1 - t) ** 3;
      for (const el of els) el.textContent = Math.round(Number(el.dataset.count) * eased);
      if (t < 1) requestAnimationFrame(tick);
    };
    for (const el of els) el.textContent = "0";
    requestAnimationFrame(tick);
  }

  // Sections slide in as they scroll into view. Everything shows by itself if the observer is unavailable.
  let revealer = null;
  function setupReveal() {
    revealer?.disconnect();
    revealer = null;
    const targets = $$(".catgroup, .detail, .pmain, .pside section, .recent, .pager");
    if (calm() || !("IntersectionObserver" in window) || state.editing) return;
    revealer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("in");
        revealer.unobserve(entry.target);
      }
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.04 });
    for (const el of targets) {
      const r = el.getBoundingClientRect();
      if (r.top < innerHeight) continue;
      el.classList.add("reveal");
      revealer.observe(el);
    }
    setTimeout(() => $$(".reveal:not(.in)").forEach((el) => el.classList.add("in")), 4000);
  }

  function renderContent({ keepFocus } = {}) {
    let restore = null;
    if (keepFocus) {
      const active = document.activeElement;
      const key = active?.dataset?.key;
      if (key) {
        restore = { key, caret: active.isContentEditable ? caretOffset(active) : null, start: active.selectionStart, end: active.selectionEnd };
      }
    }
    const route = (state.route = parseRoute());
    if (route.kind === "home" && location.hash && !/^#(\/)?$/.test(location.hash) && location.hash !== "#edit") {
      try {
        history.replaceState(null, "", "#/");
      } catch {}
    }
    const app = $("#app");
    let name = state.doc.meta.title;
    if (route.kind === "home") {
      app.replaceChildren(...homePage());
    } else if (route.kind === "project") {
      const p = project(route.id);
      app.replaceChildren(projectPage(p));
      name = `${p.name || "Untitled project"} | ${name}`;
    } else {
      const d = detail(route.id);
      const page = detailPage(d);
      page.classList.add("solo");
      app.replaceChildren(page);
      name = `${d.title || "Untitled page"} | ${name}`;
    }
    document.title = name;
    if (route.kind === "home") renderRows();
    renderDetails();
    renderQuickNav();
    renderMastheadMeta();
    if (restore) {
      const el = $(`[data-key="${CSS.escape(restore.key)}"]`);
      if (el) {
        el.focus({ preventScroll: true });
        if (restore.caret != null) setCaretOffset(el, restore.caret);
        else if (restore.start != null && el.setSelectionRange) {
          try {
            el.setSelectionRange(restore.start, restore.end);
          } catch {}
        }
      }
    }
    afterLayout();
    countUp();
    setupReveal();
  }

  function renderEditBar() {
    const bar = $("#editbar");
    bar.hidden = !state.editing;
    document.body.classList.toggle("is-editing", state.editing);
    if (!state.editing) {
      bar.replaceChildren();
      document.documentElement.style.setProperty("--editbar-h", "0px");
      return;
    }
    const tool = (label, title, command, content) => {
      const btn = h("button", { class: "btn btn-tool", type: "button", title, "aria-label": title }, content || label);
      btn.addEventListener("mousedown", (e) => e.preventDefault()); // keep the text selection
      btn.addEventListener("click", () => (command === "link" ? openLinkPopover() : format(command)));
      return btn;
    };
    bar.replaceChildren(
      h("div", { class: "wrap editbar-in" },
        h("div", { class: "editbar-id" }, h("strong", { text: "Edit mode" }), h("span", { text: state.session?.name || "" })),
        h("div", { class: "editbar-tools", role: "toolbar", "aria-label": "Text formatting" },
          tool("B", "Bold", "bold", h("b", { text: "B" })),
          tool("I", "Italic", "italic", h("i", { text: "I" })),
          tool("H", "Heading", "heading", h("span", { text: "H" })),
          tool("", "Bulleted list", "insertUnorderedList", icon("ul")),
          tool("", "Numbered list", "insertOrderedList", icon("ol")),
          tool("", "Add or edit link", "link", icon("link")),
          h("form", { id: "linkpop", class: "linkpop", hidden: true, onsubmit: (e) => { e.preventDefault(); applyLink(false); } },
            h("input", { type: "text", placeholder: "Paste a link", "aria-label": "Link address" }),
            h("button", { class: "btn btn-dark", type: "submit" }, "Apply link"),
            h("button", { class: "btn btn-text linkpop-remove", type: "button", onclick: () => applyLink(true) }, "Remove link"),
            h("button", { class: "btn btn-icon", type: "button", "aria-label": "Close", onclick: () => { $("#linkpop").hidden = true; activeRich?.focus(); } }, icon("close")),
          ),
        ),
        h("span", { id: "savestatus", class: "savestatus", role: "status" }),
        h("div", { class: "editbar-actions" },
          h("button", { class: "btn btn-text", type: "button", onclick: openHistory }, "View history"),
          h("button", { class: "btn btn-text", type: "button", onclick: signOut }, "Sign out"),
          h("button", { class: "btn btn-dark", type: "button", onclick: stopEditing }, "Finish editing"),
        ),
      ),
    );
    setSaveStatus(state.dirty ? "dirty" : "idle");
    const measure = () => document.documentElement.style.setProperty("--editbar-h", `${bar.offsetHeight}px`);
    measure();
    if (!bar._observer && "ResizeObserver" in window) {
      bar._observer = new ResizeObserver(measure);
      bar._observer.observe(bar);
    }
  }

  function renderAll() {
    renderEditBar();
    renderMasthead();
    renderContent();
    $("#foot").replaceChildren(h("div", { class: "wrap" },
      h("p", { text: "Live report. New updates appear on this page automatically." }),
    ));
  }

  // ---------- sign in, edit mode ----------

  function dialog(title, ...content) {
    const el = h("dialog", { class: "modal", "aria-label": title },
      h("button", { class: "btn btn-icon modal-close", type: "button", "aria-label": "Close", onclick: () => el.close() }, icon("close")),
      h("h2", { text: title }),
      ...content,
    );
    el.addEventListener("close", () => el.remove());
    document.body.append(el);
    el.showModal();
    return el;
  }

  function startEditing() {
    if (!state.flags.editingEnabled) {
      dialog("Editing is off", h("p", { text: "Add an EDIT_PASSWORD environment variable in the Netlify site settings, then redeploy. Edit mode turns on after that." }));
      return;
    }
    if (canEdit()) {
      state.editing = true;
      try {
        document.execCommand("defaultParagraphSeparator", false, "p");
        document.execCommand("styleWithCSS", false, false);
      } catch {}
      renderAll();
      return;
    }
    openLogin({});
  }

  let loginOpen = false;
  function openLogin({ resume, viewOnly }) {
    if (loginOpen) return;
    loginOpen = true;
    const error = h("p", { class: "form-error", role: "alert", hidden: true });
    const name = h("input", { class: "input", name: "name", autocomplete: "name", required: !viewOnly, maxlength: "60", value: state.session?.name || rememberedName() });
    const password = h("input", { class: "input", name: "password", type: "password", autocomplete: "current-password", required: true });
    const submit = h("button", { class: "btn btn-dark", type: "submit" }, viewOnly ? "View dashboard" : "Start editing");
    const form = h("form", { class: "form",
      onsubmit: async (e) => {
        e.preventDefault();
        submit.disabled = true;
        error.hidden = true;
        let res;
        try {
          res = await api("login", { method: "POST", body: { name: name.value.trim(), password: password.value } });
        } catch {
          res = { ok: false, data: { message: "No connection. Check your network and try again." } };
        }
        submit.disabled = false;
        if (!res.ok) {
          error.textContent = res.data?.message || "Sign-in did not work. Try again.";
          error.hidden = false;
          password.select();
          return;
        }
        storeSession(res.data);
        box.close();
        if (viewOnly) return boot();
        if (res.data.role !== "edit") {
          toast("That password allows viewing only. Use the edit password to make changes.", "error");
          return;
        }
        if (resume) {
          renderEditBar();
          markDirty();
        } else {
          startEditing();
        }
      } },
      !viewOnly && h("label", null, "Your name", name),
      h("label", null, "Password", password),
      error,
      submit,
    );
    const box = dialog(
      viewOnly ? "Enter password" : resume ? "Sign in again" : "Edit mode",
      h("p", { text: viewOnly
        ? "This dashboard is password protected."
        : resume
          ? "Your edit session ended. Sign in to save your changes. Nothing you typed is lost."
          : "Enter your name and the team edit password. Your changes save automatically and show for everyone with the link." }),
      form,
    );
    box.addEventListener("close", () => {
      loginOpen = false;
    });
    if (viewOnly) {
      box.addEventListener("cancel", (e) => e.preventDefault());
      $(".modal-close", box).remove();
    }
    (name.value || viewOnly ? password : name).focus();
  }

  async function settle() {
    while (state.saving) await new Promise((done) => setTimeout(done, 120));
    return save();
  }

  async function stopEditing() {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const ok = await settle();
    if (!ok && state.dirty) {
      toast("Changes are not saved yet. Stay on this page until the status shows Saved.", "error");
      return;
    }
    state.editing = false;
    activeRich = null;
    renderAll();
    window.scrollTo({ top: 0 });
  }

  async function signOut() {
    await settle();
    if (state.dirty) {
      toast("Changes are not saved yet. Stay on this page until the status shows Saved.", "error");
      return;
    }
    storeSession(null);
    state.editing = false;
    renderAll();
  }

  async function openHistory() {
    const list = h("ul", { class: "history" }, h("li", { text: "Loading saved versions" }));
    const box = dialog("Version history",
      h("p", { text: "The dashboard keeps a copy of the previous version at most every 10 minutes while the team edits. The last 60 copies are kept." }),
      list,
    );
    const res = await api("history").catch(() => null);
    if (!res?.ok) {
      list.replaceChildren(h("li", { text: res?.data?.message || "Saved versions could not be loaded. Try again." }));
      return;
    }
    if (!res.data.versions.length) {
      list.replaceChildren(h("li", { text: "No earlier versions yet. The first copy is kept 10 minutes after editing starts." }));
      return;
    }
    list.replaceChildren(...res.data.versions.map((v) =>
      h("li", null,
        h("span", null, h("strong", { text: fmtDateTime(v.savedAt) }), v.by ? ` saved by ${v.by}` : ""),
        h("button", { class: "btn btn-mini", type: "button",
          onclick: async (e) => {
            e.target.disabled = true;
            const snap = await api(`history/${v.key.replace(/^history\//, "")}`).catch(() => null);
            if (!snap?.ok) {
              toast("That version could not be loaded. Try again.", "error");
              e.target.disabled = false;
              return;
            }
            state.doc = snap.data.data;
            state.dirty = true;
            box.close();
            renderAll();
            if (await save({ force: true, snapshot: true })) toast(`Restored the version from ${fmtDateTime(v.savedAt)}`);
          } }, "Restore version"),
      )));
  }

  // ---------- start ----------

  async function boot() {
    loadSession();
    let res;
    try {
      res = await api("data");
    } catch {
      res = { ok: false, status: 0 };
    }
    if (res.status === 401) {
      storeSession(null);
      $("#app").replaceChildren();
      openLogin({ viewOnly: true });
      return;
    }
    if (!res.ok) {
      $("#app").replaceChildren(h("div", { class: "loading" },
        h("p", { text: "The dashboard could not load. Check your connection." }),
        h("button", { class: "btn btn-dark", type: "button", onclick: boot }, "Try again"),
      ));
      return;
    }
    adopt(res.data);
    renderAll();
    if (location.hash === "#edit") {
      try {
        history.replaceState(null, "", "#/");
      } catch {}
      startEditing();
    }
  }

  window.addEventListener("hashchange", onRoute);
  setInterval(poll, POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) poll();
  });
  window.addEventListener("beforeunload", (e) => {
    if (state.dirty || state.saving) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#linkpop") && !$("#linkpop").hidden) {
      $("#linkpop").hidden = true;
      activeRich?.focus();
    }
  });

  $(".skip")?.addEventListener("click", (e) => {
    e.preventDefault();
    $("#app").focus();
  });
  boot();
})();

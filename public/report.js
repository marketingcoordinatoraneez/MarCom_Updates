/* Builds the downloadable PDF report.
   Loaded only when someone selects DOWNLOAD REPORT, together with vendor/pdfmake.min.js.
   Layout: Letter landscape. Page 1 starts with the title and status counts, then the summary
   table (header row repeats on every page), then one block per detail section with its images. */
(() => {
  "use strict";

  const INK = "#141414";
  const MUTED = "#565c63";
  const LINE = "#d3d7db";
  const ACCENT = "#f5a700";
  const PAGE_MARGIN = 32;
  const CONTENT_WIDTH = 792 - PAGE_MARGIN * 2;
  const IMAGE_MAX_SIDE = 1500;

  const STATUS = {
    initiated: ["#4b6079", "#ffffff"],
    "in-queue": ["#bcc1c7", INK],
    "in-progress": ["#f5a700", INK],
    ongoing: ["#23737d", "#ffffff"],
    live: ["#1b7f4b", "#ffffff"],
    completed: [INK, "#ffffff"],
    "on-hold": ["#c8102e", "#ffffff"],
    tbd: ["#e7e9eb", INK],
  };
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const statusColors = (s) => STATUS[slug(s)] || ["#8d939a", INK];
  const upper = (s) => String(s || "").toUpperCase();
  const fontUrl = (file) => new URL(`assets/fonts/pdf/${file}`, document.baseURI).href;

  // ----- rich text (the dashboard's small HTML subset) to pdfmake nodes -----

  function inlineRuns(node, style, out) {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        const text = child.textContent.replace(/\s+/g, " ");
        if (text) out.push({ text, ...style });
      } else if (child.nodeType === 1) {
        const tag = child.tagName;
        if (tag === "BR") out.push({ text: "\n" });
        else if (tag === "UL" || tag === "OL") continue; // nested lists are handled by the list builder
        else if (tag === "STRONG" || tag === "B") inlineRuns(child, { ...style, bold: true }, out);
        else if (tag === "EM" || tag === "I") inlineRuns(child, { ...style, italics: true }, out);
        else if (tag === "U") inlineRuns(child, { ...style, decoration: "underline" }, out);
        else if (tag === "A" && child.getAttribute("href")) {
          inlineRuns(child, { ...style, link: child.getAttribute("href"), decoration: "underline", decorationColor: ACCENT }, out);
        } else inlineRuns(child, style, out);
      }
    }
    return out;
  }

  const hasText = (runs) => runs.some((r) => r.text.trim());

  function listNode(el) {
    const items = [];
    for (const child of el.children) {
      if (child.tagName === "LI") {
        const runs = inlineRuns(child, {}, []);
        const nested = [...child.children].filter((c) => c.tagName === "UL" || c.tagName === "OL").map(listNode);
        if (!hasText(runs) && !nested.length) continue;
        items.push(nested.length ? { stack: [{ text: hasText(runs) ? runs : "" }, ...nested] } : { text: runs });
      } else if (child.tagName === "UL" || child.tagName === "OL") {
        // a list placed directly inside a list (what browsers produce on indent)
        const nested = listNode(child);
        const last = items[items.length - 1];
        if (!last) items.push(nested);
        else if (last.stack) last.stack.push(nested);
        else items[items.length - 1] = { stack: [last, nested] };
      }
    }
    const node = el.tagName === "OL" ? { ol: items } : { ul: items };
    return { ...node, margin: [0, 1, 0, 3] };
  }

  function blocks(root) {
    const out = [];
    let loose = [];
    const flush = () => {
      if (hasText(loose)) out.push({ text: loose, margin: [0, 0, 0, 3] });
      loose = [];
    };
    for (const child of root.childNodes) {
      if (child.nodeType === 3) {
        const text = child.textContent.replace(/\s+/g, " ");
        if (text.trim() || loose.length) loose.push({ text });
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName;
      if (tag === "P" || tag === "H4") {
        flush();
        const runs = inlineRuns(child, {}, []);
        if (hasText(runs)) out.push(tag === "H4" ? { text: runs, style: "h4" } : { text: runs, margin: [0, 0, 0, 3] });
      } else if (tag === "UL" || tag === "OL") {
        flush();
        const list = listNode(child);
        if ((list.ul || list.ol).length) out.push(list);
      } else if (tag === "BR") {
        loose.push({ text: "\n" });
      } else {
        inlineRuns({ childNodes: [child] }, {}, loose);
      }
    }
    flush();
    return out;
  }

  // ----- images -----

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.84));
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error(`Image did not load: ${src}`));
      img.src = src;
    });
  }

  // ----- document -----

  const fact = (label, value) => ({
    width: "auto",
    stack: [{ text: upper(label), style: "label" }, { text: value || "Not set", fontSize: 10.5 }],
  });

  function statusStrip(projects, statuses) {
    const counts = new Map();
    for (const p of projects) counts.set(p.status, (counts.get(p.status) || 0) + 1);
    const used = [...new Set([...statuses, ...projects.map((p) => p.status)])].filter((s) => counts.get(s));
    if (!used.length) return null;
    const cells = used.map((s) => {
      const [fill, ink] = statusColors(s);
      return {
        fillColor: fill,
        stack: [
          { text: String(counts.get(s)), font: "BarlowCondensed", bold: true, fontSize: 19, color: ink, lineHeight: 0.95 },
          { text: upper(s), font: "BarlowCondensed", bold: true, fontSize: 8, characterSpacing: 0.5, color: ink },
        ],
      };
    });
    const total = {
      stack: [
        { text: String(projects.length), font: "BarlowCondensed", bold: true, fontSize: 19, lineHeight: 0.95 },
        { text: projects.length === 1 ? "PROJECT" : "PROJECTS", font: "BarlowCondensed", bold: true, fontSize: 8, characterSpacing: 0.5 },
      ],
    };
    return {
      table: { widths: [62, ...used.map(() => "*")], body: [[total, ...cells]] },
      layout: {
        hLineWidth: () => 0,
        vLineWidth: (i) => (i > 1 ? 3 : 0),
        vLineColor: () => "#ffffff",
        paddingLeft: (i) => (i === 0 ? 0 : 8),
        paddingRight: () => 6,
        paddingTop: () => 6,
        paddingBottom: () => 6,
      },
    };
  }

  function statusCell(p, richView, fmtDay) {
    const [fill] = statusColors(p.status);
    const pale = /^#(fff|e7e9eb)/i.test(fill);
    const stack = [
      {
        columns: [
          { width: 10, canvas: [{ type: "rect", x: 0, y: 1.8, w: 6, h: 6, color: fill, lineColor: INK, lineWidth: pale ? 0.75 : 0 }] },
          { width: "*", text: upper(p.status || "No status"), font: "BarlowCondensed", bold: true, fontSize: 9.5, characterSpacing: 0.4 },
        ],
      },
    ];
    if (p.statusNote) stack.push({ stack: blocks(richView(p.statusNote)), color: MUTED, fontSize: 7.5, margin: [0, 4, 0, 0] });
    if (p.updatedAt && Date.now() - Date.parse(p.updatedAt) < 7 * 864e5) {
      stack.push({ text: `Updated ${fmtDay(p.updatedAt)}${p.updatedBy ? ` by ${p.updatedBy}` : ""}`, color: MUTED, fontSize: 7, margin: [0, 4, 0, 0] });
    }
    return { stack };
  }

  function summaryTable(projects, richView, fmtDay) {
    const th = (text) => ({ text, font: "BarlowCondensed", bold: true, fontSize: 9, characterSpacing: 0.6, color: "#ffffff", fillColor: INK });
    const body = [[th("CATEGORY"), th("PROJECT"), th("GOALS"), th("PROGRESS"), th("STATUS")]];
    for (const p of projects) {
      const progress = blocks(richView(p.progress));
      body.push([
        { text: upper(p.category), font: "BarlowCondensed", bold: true, fontSize: 8, characterSpacing: 0.5, color: MUTED },
        { text: p.name || "Untitled project", bold: true, fontSize: 9.5 },
        { text: p.goals || "", color: MUTED, fontSize: 8 },
        progress.length ? { stack: progress } : { text: "" },
        statusCell(p, richView, fmtDay),
      ]);
    }
    return {
      table: { headerRows: 1, widths: [58, 104, 90, "*", 104], body },
      layout: {
        hLineWidth: (i) => (i <= 1 ? 0 : 0.5),
        hLineColor: () => LINE,
        vLineWidth: () => 0,
        paddingLeft: () => 6,
        paddingRight: () => 6,
        paddingTop: () => 6,
        paddingBottom: () => 6,
      },
    };
  }

  function imageGrid(detail, keys) {
    const usable = detail.images.filter((img) => keys.has(img.src));
    if (!usable.length) return [];
    const perRow = usable.length <= 4 ? 2 : 3;
    const gap = 12;
    const cellWidth = (CONTENT_WIDTH - gap * (perRow - 1)) / perRow;
    const maxHeight = perRow === 2 ? 236 : 168;
    const layout = {
      hLineWidth: () => 0,
      vLineWidth: () => 0,
      paddingLeft: (i) => (i === 0 ? 0 : gap / 2),
      paddingRight: (i, node) => (i === node.table.widths.length - 1 ? 0 : gap / 2),
      paddingTop: () => 0,
      paddingBottom: () => 12,
    };
    const rows = [];
    for (let i = 0; i < usable.length; i += perRow) {
      const row = usable.slice(i, i + perRow).map((img) => ({
        stack: [
          { image: keys.get(img.src), fit: [cellWidth - 2, maxHeight], alignment: "center" },
          img.caption ? { text: img.caption, color: MUTED, fontSize: 8, alignment: "center", margin: [0, 4, 0, 0] } : null,
        ].filter(Boolean),
      }));
      while (row.length < perRow) row.push({ text: "" });
      rows.push({ table: { widths: Array(perRow).fill("*"), body: [row], dontBreakRows: true }, layout });
    }
    return rows;
  }

  function detailBlocks(doc, keys, tools) {
    if (!doc.details.length) return [];
    const out = [{ text: "PROJECT DETAILS", style: "h2", pageBreak: "before", margin: [0, 0, 0, 4] }];
    doc.details.forEach((d, index) => {
      const owner = d.projectId ? doc.projects.find((p) => p.id === d.projectId) : null;
      const heading = {
        margin: [0, index ? 16 : 6, 0, 8],
        stack: [
          { canvas: [{ type: "rect", x: 0, y: 0, w: CONTENT_WIDTH, h: 2.5, color: INK }], margin: [0, 0, 0, 8] },
          { text: upper(d.title || "Untitled section"), font: "BarlowCondensed", bold: true, fontSize: 15 },
          owner ? { text: `Project: ${owner.name}`, color: MUTED, fontSize: 8.5, margin: [0, 2, 0, 0] } : null,
        ].filter(Boolean),
      };
      // Text keeps a readable line length; each paragraph or list is its own block so pages break between them.
      const parts = blocks(tools.richView(d.body)).map((block) => ({ stack: [block], fontSize: 9.5, margin: [0, 0, CONTENT_WIDTH - 520, 0] }));
      parts.push(...imageGrid(d, keys));
      const links = [
        ...(Array.isArray(d.videos) ? d.videos : []).map((v) => ({ label: `Video: ${v.title || "Vimeo"}`, url: `https://vimeo.com/${v.vid}${v.hash ? `/${v.hash}` : ""}` })),
        ...d.links,
      ].filter((l) => tools.safeUrl(l.url));
      // The heading always stays on the same page as the first thing under it.
      out.push({ unbreakable: true, stack: [heading, ...parts.splice(0, 1)] });
      out.push(...parts);
      if (links.length) {
        out.push({
          ul: links.map((l) => ({
            text: [
              { text: l.label || tools.prettyUrl(l.url), link: tools.safeUrl(l.url), bold: true, decoration: "underline", decorationColor: ACCENT },
              { text: `   ${tools.prettyUrl(l.url)}`, color: MUTED },
            ],
          })),
          fontSize: 9,
          margin: [0, 2, 0, 0],
        });
      }
    });
    return out;
  }

  async function build({ doc, updatedAt, updatedBy, richView, prettyUrl, safeUrl, fmtDateTime, fmtDay }) {
    const pdfMake = window.pdfMake;
    if (!pdfMake) throw new Error("PDF library did not load");
    pdfMake.addFonts({
      Barlow: {
        normal: fontUrl("Barlow-Regular.ttf"),
        bold: fontUrl("Barlow-SemiBold.ttf"),
        italics: fontUrl("Barlow-Italic.ttf"),
        bolditalics: fontUrl("Barlow-SemiBoldItalic.ttf"),
      },
      BarlowCondensed: {
        normal: fontUrl("BarlowCondensed-SemiBold.ttf"),
        bold: fontUrl("BarlowCondensed-Bold.ttf"),
        italics: fontUrl("BarlowCondensed-SemiBold.ttf"),
        bolditalics: fontUrl("BarlowCondensed-Bold.ttf"),
      },
    });

    // Images are embedded once each, resized so the file stays small.
    const images = {};
    const keys = new Map();
    let skipped = 0;
    for (const src of new Set(doc.details.flatMap((d) => d.images.map((img) => img.src)))) {
      try {
        const key = `img${keys.size + 1}`;
        images[key] = await loadImage(src);
        keys.set(src, key);
      } catch {
        skipped += 1;
      }
    }

    const { meta } = doc;
    const title = meta.title || "MarCom Updates";
    const strip = statusStrip(doc.projects, meta.statuses || []);
    const definition = {
      pageSize: "LETTER",
      pageOrientation: "landscape",
      pageMargins: [PAGE_MARGIN, 34, PAGE_MARGIN, 40],
      info: { title: `${title} ${meta.reportDate || ""}`.trim(), author: meta.owner || "", subject: "MarCom project updates" },
      defaultStyle: { font: "Barlow", fontSize: 8.5, lineHeight: 1.22, color: INK },
      styles: {
        title: { font: "BarlowCondensed", bold: true, fontSize: 36, lineHeight: 0.95 },
        h2: { font: "BarlowCondensed", bold: true, fontSize: 19 },
        h4: { font: "BarlowCondensed", bold: true, fontSize: 11.5, margin: [0, 8, 0, 3] },
        label: { font: "BarlowCondensed", fontSize: 8, characterSpacing: 0.7, color: MUTED, margin: [0, 0, 0, 2] },
      },
      footer: (page, pages) => ({
        margin: [PAGE_MARGIN, 14, PAGE_MARGIN, 0],
        fontSize: 7.5,
        color: MUTED,
        columns: [
          { text: [title, meta.reportDate ? `  |  Report date ${meta.reportDate}` : ""].join("") },
          { text: `Page ${page} of ${pages}`, alignment: "right" },
        ],
      }),
      images,
      content: [
        { canvas: [{ type: "rect", x: 0, y: 0, w: 46, h: 6, color: ACCENT }], margin: [0, 0, 0, 10] },
        { text: upper(title), style: "title" },
        {
          columns: [
            fact("Report date", meta.reportDate),
            fact("Prepared by", meta.owner),
            fact("Last updated", updatedAt ? `${fmtDateTime(updatedAt)}${updatedBy ? ` by ${updatedBy}` : ""}` : "No edits yet"),
            fact("Downloaded", fmtDateTime(new Date().toISOString())),
          ],
          columnGap: 30,
          margin: [0, 10, 0, 14],
        },
        strip,
        { text: "PROJECT SUMMARY", style: "h2", margin: [0, 16, 0, 6] },
        doc.projects.length ? summaryTable(doc.projects, richView, fmtDay) : { text: "No projects yet.", color: MUTED },
        ...detailBlocks(doc, keys, { richView, prettyUrl, safeUrl }),
      ].filter(Boolean),
    };

    const blob = await pdfMake.createPdf(definition).getBlob();
    const filename = `${[title, meta.reportDate].filter(Boolean).map((part) => String(part).trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")).filter(Boolean).join("-") || "MarCom-Updates"}.pdf`;
    return { blob, filename, skipped };
  }

  window.MarcomReport = { build };
})();

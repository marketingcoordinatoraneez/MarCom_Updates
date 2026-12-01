// Local preview: `npm run dev`, then open http://localhost:8888
// Serves /public and runs the same function Netlify runs, with storage in ./.local-data
// (a local stand-in for Netlify Blobs). Nothing here is deployed.

import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { BlobsServer } from "@netlify/blobs/server";
import { setEnvironmentContext } from "@netlify/blobs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT || 8888);
process.env.EDIT_PASSWORD ||= "local-preview";

const token = "local-token";
const blobs = new BlobsServer({ directory: path.join(root, ".local-data"), token, logger: () => {} });
const { port: blobsPort } = await blobs.start();
const blobsUrl = `http://localhost:${blobsPort}`;
setEnvironmentContext({ edgeURL: blobsUrl, uncachedEdgeURL: blobsUrl, siteID: "local-site", token });

const { default: api } = await import("../netlify/functions/api.mjs");

// The local storage stand-in does not make "save only if unchanged" atomic the way Netlify Blobs does,
// so saves are handled one at a time here.
let queue = Promise.resolve();
const oneAtATime = (task) => (queue = queue.then(task, task));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    try {
      if (url.pathname.startsWith("/api/")) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const hasBody = !["GET", "HEAD"].includes(req.method);
        const run = () =>
          api(new Request(url, { method: req.method, headers: req.headers, body: hasBody ? Buffer.concat(chunks) : undefined }), {
            ip: req.socket.remoteAddress,
          });
        const response = await (req.method === "PUT" ? oneAtATime(run) : run());
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      const file = path.join(root, "public", path.normalize(url.pathname === "/" ? "/index.html" : url.pathname));
      if (!file.startsWith(path.join(root, "public"))) throw new Error("outside public");
      const body = await readFile(file);
      res.writeHead(200, {
        "content-type": TYPES[path.extname(file)] || "application/octet-stream",
        // same policy as netlify.toml, so the preview behaves like the deployed site
        "content-security-policy": "default-src 'self'; img-src 'self' data: blob: https://i.vimeocdn.com; frame-src https://player.vimeo.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
    }
  })
  .listen(port, () => {
    console.log(`MarCom dashboard: http://localhost:${port}`);
    console.log(`Edit password for this local preview: ${process.env.EDIT_PASSWORD}`);
  });

// Serves this repo, with the headers that let a page have shared memory: `npm run examples`.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };

export const serve = (port) => new Promise((ready) => {
  const server = createServer((request, response) => {
    const path = join(ROOT, decodeURIComponent(new URL(request.url, "http://here").pathname));
    if (!path.startsWith(ROOT + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return response.writeHead(404).end();
    response.writeHead(200, {
      "Content-Type": TYPES[extname(path)] ?? "application/octet-stream", "Cache-Control": "no-store",
      "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
    });
    createReadStream(path).pipe(response);
  });
  server.listen(port, "127.0.0.1", () => ready(server));
});

if (process.argv[1] === import.meta.filename) {
  await serve(5205);
  console.log("http://localhost:5205/examples/index.html");
}

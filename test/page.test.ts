// The host in Chromium, with the programs that `npm run fixtures` compiled. CHROMIUM says where the browser is.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import puppeteer from "puppeteer-core";
import { serve } from "../examples/serve.js";

const executablePath = [process.env.CHROMIUM, "/usr/bin/chromium", "/usr/bin/google-chrome"].find((it) => it && existsSync(it));

test("programs run in a page", { skip: !executablePath && "there is no Chromium", timeout: 60_000 }, async () => {
  const server = await serve(0);
  const browser = await puppeteer.launch({ executablePath, headless: true, args: process.env.CI ? ["--no-sandbox"] : [] });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/test/page.html`);
    const programs = Object.fromEntries(["threads", "files", "echo", "in_page"].map((it) =>
      [it, gunzipSync(readFileSync(join(import.meta.dirname, `fixtures/${it}.wasm.gz`))).toString("base64")]));
    const got = await page.evaluate(async (programs: Record<string, string>) => {
      const { open, run } = await import("/host/page.js" as string);
      const bytes = (name: string) => Uint8Array.from(atob(programs[name]), (it) => it.charCodeAt(0));
      const outputOf = async (name: string) => {
        let text = "";
        const status = await run(bytes(name), { write: (_: number, part: Uint8Array) => (text += new TextDecoder().decode(part)) });
        return [status, text];
      };
      const program = await open(bytes("in_page"), { threads: 4 });
      const counts = [1, 4, 4].map((it) => program.exports.mandelbrot(200, it));
      program.stop();
      return { isShared: crossOriginIsolated, threads: await outputOf("threads"), files: await outputOf("files"), echo: await outputOf("echo"), counts };
    }, programs);
    assert.equal(got.isShared, true);
    assert.deepEqual(got.threads, [0, "17984 primes below 200000\n"]);
    assert.deepEqual(got.files, [0, "lines.txt has 8 bytes\n- one\n- two\n"]);
    assert.deepEqual(got.echo, [0, "you said hello from 1\nyou said hello from 2\nyou said hello from 3\n"]);
    assert.ok(got.counts[0] > 0);
    assert.deepEqual(got.counts, Array(3).fill(got.counts[0]));
  } finally {
    await browser.close();
    server.close();
  }
});

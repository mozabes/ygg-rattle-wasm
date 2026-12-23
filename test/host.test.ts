// The host by itself, with programs that were compiled before, so this needs no Rattle compiler.
// `npm run fixtures` compiles them again.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { createKernel, WAITS } from "../host/kernel.js";
import { loopback } from "../host/loopback.js";
import { memoryFiles } from "../host/memory-files.js";
import { run } from "../host/node.js";

const program = (name: string) => gunzipSync(readFileSync(join(import.meta.dirname, `fixtures/${name}.wasm.gz`)));
async function outputOf(name: string, options: Parameters<typeof run>[1] = {}) {
  let text = "";
  const status = await run(program(name), { input: new Uint8Array(), write: (_: number, bytes: Uint8Array) => (text += new TextDecoder().decode(bytes)), ...options });
  return { status, text };
}
const HELLOS = [1, 2, 3].map((it) => `you said hello from ${it}\n`).join("");

test("threads share memory", async () => {
  assert.deepEqual(await outputOf("threads"), { status: 0, text: "17984 primes below 200000\n" });
});

test("a program uses real files", async () => {
  const folder = await mkdtemp(join(tmpdir(), "rattle-"));
  const { status, text } = await outputOf("files", { args: ["files", `${folder}/a/b`] });
  assert.deepEqual([status, text], [0, "lines.txt has 8 bytes\n- one\n- two\n"]);
  assert.deepEqual(await readdir(folder), ["a"]);
  await rm(folder, { recursive: true });
});

test("a program uses files in memory", async () => {
  const files = memoryFiles({ "/tmp/notes/old.txt": "old" });
  const { status, text } = await outputOf("files", { files });
  assert.equal(status, 0);
  assert.match(text, /^old\.txt has 3 bytes\nlines\.txt has 8 bytes\n/);
  assert.equal(existsSync("/tmp/notes"), false);
});

test("sockets connect over the real network, and inside a program", async () => {
  assert.deepEqual(await outputOf("echo"), { status: 0, text: HELLOS });
  assert.deepEqual(await outputOf("echo", { network: loopback() }), { status: 0, text: HELLOS });
});

test("another program can connect to a server", { timeout: 20_000 }, async () => {
  const reply = await new Promise<string>((done, failed) => {
    let text = "";
    // It serves until it is stopped, so this only waits for its address.
    const child = import("node:child_process").then(({ spawn }) => {
      const script = `import { run } from ${JSON.stringify(import.meta.resolve("../host/node.js"))}; import { readFileSync } from "node:fs"; import { gunzipSync } from "node:zlib";
        await run(gunzipSync(readFileSync(${JSON.stringify(join(import.meta.dirname, "fixtures/echo.wasm.gz"))})), { args: ["echo", "127.0.0.1:0"] });`;
      const it = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      it.stdout.on("data", (bytes) => {
        const port = /127\.0\.0\.1:(\d+)/.exec((text += bytes))?.[1];
        if (!port) return;
        const client = net.connect(Number(port), "127.0.0.1", () => client.end("from outside\n"));
        let answer = "";
        // It can come in parts.
        client.on("data", (bytes) => {
          if ((answer += bytes).endsWith("\n")) it.kill(), done(answer);
        }).on("error", failed);
      });
      return it;
    });
    child.catch(failed);
  });
  assert.equal(reply, "you said from outside\n");
});

test("files in memory act as Linux's do", () => {
  const files = memoryFiles({ "/a/b.txt": "text" });
  const code = (act: () => unknown) => {
    try {
      act();
    } catch (error) {
      return (error as { code: string }).code;
    }
    return null;
  };
  assert.equal(files.text("/a/../a/./b.txt"), "text");
  assert.equal(code(() => files.read("/a/none")), "ENOENT");
  assert.equal(code(() => files.read("/a/b.txt/c")), "ENOTDIR");
  assert.equal(code(() => files.rmdirSync("/a")), "ENOTEMPTY");
  assert.equal(code(() => files.unlinkSync("/a")), "EISDIR");
  assert.equal(code(() => files.renameSync("/a", "/a/c")), "EINVAL");
  files.symlinkSync("../a/b.txt", "/a/link");
  assert.equal(files.text("/a/link"), "text");
  files.symlinkSync("loop", "/a/loop");
  assert.equal(code(() => files.read("/a/loop")), "ELOOP");
  files.renameSync("/a", "/z");
  assert.equal(files.text("/z/b.txt"), "text");
});

test("a pipe waits until it has something, and ends when its writer closes", () => {
  const memory = new WebAssembly.Memory({ initial: 1 }), view = new DataView(memory.buffer);
  const kernel = createKernel({ files: memoryFiles(), network: loopback(), outside: { write() {} } });
  kernel.attach(memory);
  const answers: bigint[] = [];
  const call = (name: string, ...args: bigint[]) => kernel.call(name, args, (it: bigint) => answers.push(it));
  assert.equal(call("pipe2", 0n, 0n), 0n);
  const [reader, writer] = [0, 4].map((it) => BigInt(view.getInt32(it, true)));
  assert.equal(call("read", reader, 100n, 10n), WAITS);
  view.setUint32(200, 0x01020304);
  assert.equal(call("write", writer, 200n, 4n), 4n);
  assert.deepEqual(answers, [4n]);
  assert.equal(view.getUint32(100), 0x01020304);
  assert.equal(call("read", reader, 100n, 10n), WAITS);
  assert.equal(call("close", writer), 0n);
  assert.deepEqual(answers, [4n, 0n]);
  assert.equal(call("write", reader, 200n, 4n), -9n);
  // An address outside of the memory is an error for the program, and not for the host.
  assert.equal(call("getcwd", 1n << 40n, 10n), -14n);
});

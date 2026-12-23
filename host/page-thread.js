import { runThreads } from "./threads.js";

addEventListener("message", ({ data }) => runThreads(data, (message) => postMessage(message)), { once: true });

import { writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { writeAll } from "./node.js";
import { runThreads } from "./threads.js";

runThreads(workerData, (message) => parentPort.postMessage(message), (fd, bytes) => writeAll(writeSync, fd, bytes));

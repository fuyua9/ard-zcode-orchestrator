#!/usr/bin/env node
import path from "node:path";
import os from "node:os";
// Single-source shim -> canonical runner lives in antigravity-remote-computer
import { spawnSync } from "node:child_process";
const target = path.join(os.homedir(), '.agents', 'skills', 'antigravity-remote-computer', 'scripts', 'remote_offload.mjs');
const r = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 1);

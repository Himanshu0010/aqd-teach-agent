// Points the app's data directory (sessions, taught procedures) at a throwaway folder for this test process.
//
// lib/store.ts fixes RUNS_DIR from AQD_RUNS_DIR when it is first loaded, so this module must be the FIRST import of a
// test file that signs in or reads taught procedures. It has no imports of its own and no top-level await, so it is
// fully evaluated before the next import starts. Each test file runs in its own process; the folder is removed on exit.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const TEST_RUNS_DIR = mkdtempSync(path.join(tmpdir(), "aqd-platform-api-"));
process.env.AQD_RUNS_DIR = TEST_RUNS_DIR;
process.on("exit", () => rmSync(TEST_RUNS_DIR, { recursive: true, force: true }));

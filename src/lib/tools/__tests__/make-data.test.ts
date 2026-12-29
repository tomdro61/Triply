/**
 * scripts/tool-pages/source/build/make-data.js turns the blog engine's airport files into the tools'
 * data (scripts/tool-pages/README.md). It has to keep running as those files change shape: #234 stored
 * EWR P6's pre-book rate as the number 21 instead of "$21/day …" text, and the script threw on it.
 * Drift between the files and the committed data is allowed here (a rebuild fixes it); a script that
 * can't run is not.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("make-data.js", () => {
  it("runs on this checkout's airport files (check only: writes nothing)", () => {
    const source = path.resolve(__dirname, "../../../../scripts/tool-pages/source");
    const run = spawnSync(process.execPath, ["build/make-data.js", "--check"], {
      cwd: source,
      encoding: "utf8",
      // An empty AIRPORTS_DIR means this checkout's own files.
      env: { ...process.env, AIRPORTS_DIR: "" },
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toMatch(/check only: \d+ bundle\(s\) differ from disk/);
  }, 60_000);
});

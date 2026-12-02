import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FileLogWriter,
  folderFor,
  safeFolderName,
} from "../../src/file-log-writer";
import { localDate } from "../../src/logger";

describe("FileLogWriter", () => {
  let dir: string;
  let now: Date;
  let writer: FileLogWriter;
  let errors: string[];

  const createWriter = (retentionDays = 30) => {
    writer = new FileLogWriter({
      dir,
      retentionDays,
      now: () => now,
      reportError: (line) => errors.push(line),
    });
    return writer;
  };

  const write = (entry: Record<string, unknown>) => {
    writer.write(entry, JSON.stringify(entry));
  };

  const read = (...path: string[]) =>
    readFileSync(join(dir, ...path), "utf8").trim().split("\n");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ocpp-proxy-logs-"));
    now = new Date(2026, 11, 2, 10, 0, 0);
    errors = [];
  });

  afterEach(() => {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes lines without a charger to the proxy folder", () => {
    createWriter();

    write({ tag: "proxy", msg: "proxy listening" });

    expect(read("proxy", "2026-12-02.log")).toEqual([
      JSON.stringify({ tag: "proxy", msg: "proxy listening" }),
    ]);
  });

  it("writes each charger's lines to its own folder", () => {
    createWriter();

    write({ tag: "connection", chargePointId: "CP001", msg: "a" });
    write({ tag: "connection", chargePointId: "CP002", msg: "b" });
    write({ tag: "proxy", chargePointId: "CP001", msg: "charger connected" });

    expect(read("chargers", "CP001", "2026-12-02.log")).toHaveLength(2);
    expect(read("chargers", "CP002", "2026-12-02.log")).toHaveLength(1);
    expect(existsSync(join(dir, "proxy"))).toBe(false);
  });

  it("starts a new file when the day changes", () => {
    createWriter();

    write({ chargePointId: "CP001", msg: "before midnight" });
    now = new Date(2026, 11, 3, 0, 0, 1);
    write({ chargePointId: "CP001", msg: "after midnight" });

    expect(read("chargers", "CP001", "2026-12-03.log")).toEqual([
      JSON.stringify({ chargePointId: "CP001", msg: "after midnight" }),
    ]);
  });

  it("appends to today's file after a restart", () => {
    createWriter();
    write({ msg: "first" });
    writer.close();

    createWriter();
    write({ msg: "second" });

    expect(read("proxy", "2026-12-02.log")).toHaveLength(2);
  });

  it("deletes files past the retention period and empty charger folders", () => {
    const old = join(dir, "chargers", "GONE");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "2026-10-01.log"), "");
    mkdirSync(join(dir, "proxy"));
    writeFileSync(join(dir, "proxy", "2026-11-01.log"), "");
    writeFileSync(join(dir, "proxy", "2026-11-02.log"), "");
    writeFileSync(join(dir, "proxy", "notes.txt"), "");
    createWriter(30);

    writer.maintain();

    expect(existsSync(old)).toBe(false);
    expect(readdirSync(join(dir, "proxy")).sort()).toEqual([
      "2026-11-02.log",
      "notes.txt",
    ]);
  });

  it("keeps every file when the retention is 0", () => {
    const folder = join(dir, "chargers", "CP001");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "2020-01-01.log"), "");
    createWriter(0);

    writer.maintain();

    expect(readdirSync(folder)).toEqual(["2020-01-01.log"]);
  });

  it("keeps charger IDs from leaving the log directory", () => {
    createWriter();

    write({ chargePointId: "../../escape", msg: "a" });
    write({ chargePointId: "..", msg: "b" });

    expect(readdirSync(dir)).toEqual(["chargers"]);
    expect(readdirSync(join(dir, "chargers")).sort()).toEqual([
      "%2E%2E",
      "..%2F..%2Fescape",
    ]);
  });

  it("takes the file's date from the line's own time", () => {
    createWriter();

    write({ time: "2026-12-01T23:59:59.999+02:00", msg: "late" });

    expect(read("proxy", "2026-12-01.log")).toHaveLength(1);
  });

  it("keeps at most 32 files open", () => {
    createWriter();

    for (let i = 0; i < 40; i++) {
      now = new Date(2026, 11, 2, 10, 0, i);
      write({ chargePointId: `CP${String(i)}`, msg: "a" });
    }
    write({ chargePointId: "CP0", msg: "b" });

    const files = (writer as unknown as { files: Map<string, unknown> }).files;
    expect(files.size).toBe(32);
    expect(read("chargers", "CP0", "2026-12-02.log")).toHaveLength(2);
  });

  it("reports a failure once, waits before retrying, and reports recovery", () => {
    // A file where the proxy folder should be makes opening it fail.
    writeFileSync(join(dir, "proxy"), "");
    createWriter();

    write({ msg: "a" });
    write({ msg: "b" });
    write({ chargePointId: "CP001", msg: "c" });

    expect(errors).toHaveLength(2);
    expect(JSON.parse(errors[0])).toMatchObject({
      level: "error",
      tag: "log-files",
      msg: "failed to open log file",
    });
    // CP001 is written, which counts as recovery.
    expect(JSON.parse(errors[1])).toMatchObject({
      level: "info",
      msg: "writing log files again",
    });

    rmSync(join(dir, "proxy"));
    write({ msg: "within a minute: not tried" });
    expect(existsSync(join(dir, "proxy"))).toBe(false);

    now = new Date(2026, 11, 2, 10, 1, 1);
    write({ msg: "after a minute" });
    expect(read("proxy", "2026-12-02.log")).toEqual([
      JSON.stringify({ msg: "after a minute" }),
    ]);
  });
});

describe("folderFor", () => {
  it("uses the proxy folder for lines without a charger", () => {
    expect(folderFor(undefined)).toBe("proxy");
    expect(folderFor("")).toBe("proxy");
    expect(folderFor(42)).toBe("proxy");
  });

  it("keeps a charger named proxy apart from the proxy folder", () => {
    expect(folderFor("proxy")).toBe(join("chargers", "proxy"));
  });
});

describe("safeFolderName", () => {
  it.each([
    ["CP-001_a.b", "CP-001_a.b"],
    ["a/b", "a%2Fb"],
    ["a\\b", "a%5Cb"],
    [".", "%2E"],
    ["..", "%2E%2E"],
    ["50%", "50%25"],
    ["Zürich", "Z%C3%BCrich"],
  ])("%s → %s", (id, expected) => {
    expect(safeFolderName(id)).toBe(expected);
  });

  it("shortens long IDs and keeps different ones apart", () => {
    const a = safeFolderName("x".repeat(100) + "a");
    const b = safeFolderName("x".repeat(100) + "b");

    expect(a).toHaveLength(64);
    expect(a).not.toBe(b);
  });
});

describe("localDate", () => {
  it("formats the local date", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});

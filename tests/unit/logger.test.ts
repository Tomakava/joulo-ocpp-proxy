import {
  afterEach,
  describe,
  expect,
  it,
  beforeEach,
  vi,
} from "vitest";

import {
  configureLogger,
  createLogger,
  formatLocalTime,
} from "../../src/logger";
import { OCPP_MSG_CALLRESULT } from "../../src/types";

function parseLogEntry(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected a JSON log object");
  }
  return parsed as Record<string, unknown>;
}

describe("logger", () => {
  const createSink = () => {
    const stdoutEntries: string[] = [];
    const stderrEntries: string[] = [];

    return {
      sink: {
        stdout: (line: string) => stdoutEntries.push(line),
        stderr: (line: string) => stderrEntries.push(line),
      },
      stdoutEntries,
      stderrEntries,
    };
  };

  beforeEach(() => {
    configureLogger({ logLevel: "info" });
  });

  it("suppresses logs below configured level", () => {
    const { sink, stdoutEntries, stderrEntries } = createSink();
    configureLogger({ logLevel: "error", sink });
    const logger = createLogger("proxy");

    logger.info("info message");
    logger.error("error message");

    expect(stdoutEntries).toHaveLength(0);
    expect(stderrEntries).toHaveLength(1);
    expect(parseLogEntry(stderrEntries[0]).level).toBe("error");
  });

  const longPayload =
    '[2,"abc","Heartbeat",{"data":"' + "a".repeat(160) + '"}]';

  it.each([
    {
      description: "uses a configured limit",
      config: { debugMessageMaxLength: 4 },
      payload: '[2,"abc","Heartbeat",{}]',
      expectedPayload: '[2,"',
    },
    {
      description: "uses the default limit",
      config: {},
      payload: longPayload,
      expectedPayload: longPayload.slice(0, 120),
    },
    {
      description: "does not truncate when the limit is explicitly undefined",
      config: { debugMessageMaxLength: undefined },
      payload: longPayload,
      expectedPayload: longPayload,
    },
  ])(
      "$description",
      ({ config, payload, expectedPayload }) => {
        const { sink, stdoutEntries } = createSink();
        configureLogger({ logLevel: "debug", sink, ...config });
        const logger = createLogger("proxy");

        logger.debugOcppFrame("charger -> proxy", payload);

        const parsed = parseLogEntry(stdoutEntries[0]);
        expect(parsed.level).toBe("debug");
        expect(parsed.message).toBe(
            "[OCPP CALL] (abc): " + expectedPayload
        );
      }
  );

  it("formats an already-decoded frame without reparsing it", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "debug", sink });
    const logger = createLogger("proxy");

    // `raw` is deliberately not valid JSON: the label can only come out right
    // if the logger trusts the decoded fields instead of parsing again.
    logger.debugOcppFrame("charger -> proxy", {
      type: OCPP_MSG_CALLRESULT,
      id: "xyz",
      raw: "<<already decoded>>",
    });

    expect(parseLogEntry(stdoutEntries[0]).message).toBe(
      "[OCPP RESULT] (xyz): <<already decoded>>"
    );
  });

  it("truncates a decoded frame with the configured limit", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "debug", sink, debugMessageMaxLength: 8 });
    const logger = createLogger("proxy");

    logger.debugOcppFrame("charger -> proxy", {
      type: OCPP_MSG_CALLRESULT,
      id: "xyz",
      raw: '[3,"xyz",{"status":"Accepted"}]',
    });

    expect(parseLogEntry(stdoutEntries[0]).message).toBe(
      "[OCPP RESULT] (xyz): [3,\"xyz\""
    );
  });

  it("labels a frame whose message type it does not recognize", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "debug", sink });
    const logger = createLogger("proxy");

    logger.debugOcppFrame("charger -> proxy", '[9,"abc","Whatever",{}]');

    expect(parseLogEntry(stdoutEntries[0]).message).toBe(
      '[OCPP UNKNOWN] (9): [9,"abc","Whatever",{}]'
    );
  });

  it("adds the logger's context to every line", () => {
    const { sink, stdoutEntries, stderrEntries } = createSink();
    configureLogger({ logLevel: "info", sink });
    const logger = createLogger("connection", { chargePointId: "CP001" });

    logger.info("primary connected", { url: "wss://csms.example/CP001" });
    logger.error("primary error");

    expect(parseLogEntry(stdoutEntries[0])).toMatchObject({
      tag: "connection",
      chargePointId: "CP001",
      msg: "primary connected",
      url: "wss://csms.example/CP001",
    });
    expect(parseLogEntry(stderrEntries[0])).toMatchObject({
      tag: "connection",
      chargePointId: "CP001",
    });
  });

  it("does not let a field passed with one call overwrite the context", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "info", sink });
    const logger = createLogger("connection", { chargePointId: "CP001" });

    logger.info("message", { chargePointId: "OTHER" });

    expect(parseLogEntry(stdoutEntries[0]).chargePointId).toBe("CP001");
  });

  it("does not let a field passed with one call overwrite time, level, tag or msg", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "info", sink });
    const logger = createLogger("connection");

    logger.info("message", {
      time: "2000-01-01",
      level: "x",
      tag: "x",
      msg: "x",
    });

    const line = stdoutEntries[0];
    expect(line.startsWith('{"time":"20')).toBe(true);
    expect(parseLogEntry(line)).toMatchObject({
      level: "info",
      tag: "connection",
      msg: "message",
    });
    expect(parseLogEntry(line).time).not.toBe("2000-01-01");
  });

  it("adds the context to OCPP frame lines", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "debug", sink });
    const logger = createLogger("connection", { chargePointId: "CP001" });

    logger.debugOcppFrame("charger -> proxy", '[2,"abc","Heartbeat",{}]', {
      url: "wss://secondary.example",
    });

    expect(parseLogEntry(stdoutEntries[0])).toMatchObject({
      chargePointId: "CP001",
      url: "wss://secondary.example",
      message: '[OCPP CALL] (abc): [2,"abc","Heartbeat",{}]',
    });
  });

  it("child() adds fields without changing the parent", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "info", sink });
    const parent = createLogger("connection", { chargePointId: "CP001" });
    const child = parent.child({ csms: "wss://secondary.example" });

    child.info("from child");
    parent.info("from parent");

    expect(parseLogEntry(stdoutEntries[0])).toMatchObject({
      tag: "connection",
      chargePointId: "CP001",
      csms: "wss://secondary.example",
    });
    expect(parseLogEntry(stdoutEntries[1])).not.toHaveProperty("csms");
  });

  it("child() can replace a field of its parent's context", () => {
    const { sink, stdoutEntries } = createSink();
    configureLogger({ logLevel: "info", sink });
    const child = createLogger("proxy", { csms: "a" }).child({ csms: "b" });

    child.info("message");

    expect(parseLogEntry(stdoutEntries[0]).csms).toBe("b");
  });

  it("passes each logged entry and its line to the entry writer", () => {
    const { sink, stdoutEntries } = createSink();
    const written: { entry: Record<string, unknown>; line: string }[] = [];
    configureLogger({
      logLevel: "info",
      sink,
      entryWriter: { write: (entry, line) => written.push({ entry, line }) },
    });
    const logger = createLogger("connection", { chargePointId: "CP001" });

    logger.debug("below the level");
    logger.info("message");

    expect(written).toHaveLength(1);
    expect(written[0].entry).toMatchObject({
      chargePointId: "CP001",
      msg: "message",
    });
    expect(written[0].line).toBe(stdoutEntries[0]);
  });

  it("writes logs to a provided sink", () => {
    const outputSink = createSink();
    configureLogger({
      logLevel: "debug",
      sink: outputSink.sink,
    });
    const logger = createLogger("proxy");

    logger.debug("debug message");
    logger.info("info message");
    logger.warn("warn message");
    logger.error("error message");

    expect(outputSink.stdoutEntries).toHaveLength(3);
    expect(outputSink.stderrEntries).toHaveLength(1);
    expect(parseLogEntry(outputSink.stderrEntries[0]).level).toBe("error");
  });
});

describe("formatLocalTime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const moment = new Date(Date.UTC(2026, 11, 2, 22, 30, 15, 7));

  it.each([
    ["UTC", "2026-12-02T22:30:15.007+00:00"],
    ["Europe/Vilnius", "2026-12-03T00:30:15.007+02:00"],
    ["America/New_York", "2026-12-02T17:30:15.007-05:00"],
    ["America/St_Johns", "2026-12-02T19:00:15.007-03:30"],
  ])("formats a moment in %s", (timeZone, expected) => {
    vi.stubEnv("TZ", timeZone);

    expect(formatLocalTime(moment)).toBe(expected);
    expect(Date.parse(expected)).toBe(moment.getTime());
  });

  it("follows daylight saving time", () => {
    vi.stubEnv("TZ", "Europe/Vilnius");

    expect(formatLocalTime(new Date(Date.UTC(2026, 6, 1, 12)))).toBe(
      "2026-07-01T15:00:00.000+03:00"
    );
  });
});

describe("lines logged before the logger is configured", () => {
  it("are handed to the entry writer once it is configured", async () => {
    vi.resetModules();
    const logger = await import("../../src/logger");
    const written: string[] = [];

    logger.createLogger("config").info("loading config file");
    logger.configureLogger({
      logLevel: "info",
      sink: { stdout: () => undefined, stderr: () => undefined },
      entryWriter: { write: (entry) => written.push(String(entry.msg)) },
    });
    logger.createLogger("proxy").info("proxy listening");

    expect(written).toEqual(["loading config file", "proxy listening"]);
  });

  it("are dropped when no entry writer is configured", async () => {
    vi.resetModules();
    const logger = await import("../../src/logger");
    const written: string[] = [];
    const sink = { stdout: () => undefined, stderr: () => undefined };

    logger.createLogger("config").info("loading config file");
    logger.configureLogger({ logLevel: "info", sink });
    logger.configureLogger({
      logLevel: "info",
      sink,
      entryWriter: { write: (entry) => written.push(String(entry.msg)) },
    });

    expect(written).toEqual([]);
  });
});

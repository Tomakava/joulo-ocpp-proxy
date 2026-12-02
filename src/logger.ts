import {
  OCPP_MSG_CALL,
  OCPP_MSG_CALLERROR,
  OCPP_MSG_CALLRESULT,
  type ParsedMessage,
} from "./types";
import { parseOcppFrameArray } from "./utils/ocpp";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export const DEFAULT_LOG_LEVEL: LogLevel = "info";
export const DEFAULT_DEBUG_MESSAGE_MAX_LENGTH = 120;

export interface LoggerConfig {
  logLevel: LogLevel;
  debugMessageMaxLength?: number;
  sink?: LoggerSink;
  /** Also receives every logged entry, e.g. to write it to a file. */
  entryWriter?: LogEntryWriter;
}

export interface LoggerSink {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/** One log line before it is serialized. */
export type LogEntry = Record<string, unknown>;

/** Fields a logger adds to every line it writes. */
export type LogContext = Record<string, unknown>;

export interface LogEntryWriter {
  /** `line` is the entry serialized exactly as it went to stdout or stderr. */
  write(entry: LogEntry, line: string): void;
}

const defaultLoggerSink: LoggerSink = {
  stdout: (line) => {
    process.stdout.write(line + "\n");
  },
  stderr: (line) => {
    process.stderr.write(line + "\n");
  },
};

let loggerSink: LoggerSink = defaultLoggerSink;
let entryWriter: LogEntryWriter | undefined;

/**
 * Lines logged before the first configureLogger call, such as those from
 * loading the config, which has to finish before an entry writer can exist.
 * They are handed to the writer once it is configured.
 */
const MAX_EARLY_ENTRIES = 100;
let earlyEntries: { entry: LogEntry; line: string }[] | undefined = [];

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

export function parseLogLevel(
  value: string | undefined,
  fallback: LogLevel = DEFAULT_LOG_LEVEL
): LogLevel {
  const level = (value ?? fallback).toLowerCase();
  return isLogLevel(level) ? level : fallback;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

let minLevel: LogLevel = DEFAULT_LOG_LEVEL;
let debugMessageMaxLength: number | undefined = DEFAULT_DEBUG_MESSAGE_MAX_LENGTH;

export function setLogLevel(level: LogLevel): void {
  minLevel = level;
}

export function setDebugMessageMaxLength(value?: number): void {
  debugMessageMaxLength = value;
}

function resolveDebugMessageMaxLength(
  config: Partial<LoggerConfig>
): number | undefined {
  if ("debugMessageMaxLength" in config) {
    return config.debugMessageMaxLength;
  }

  return DEFAULT_DEBUG_MESSAGE_MAX_LENGTH;
}

function setLoggerSink(sink: LoggerSink): void {
  loggerSink = sink;
}

export function configureLogger(config: Partial<LoggerConfig> = {}): void {
  const { logLevel, sink } = config;
  setLogLevel(logLevel ?? DEFAULT_LOG_LEVEL);
  setDebugMessageMaxLength(resolveDebugMessageMaxLength(config));
  setLoggerSink(sink ?? defaultLoggerSink);
  entryWriter = config.entryWriter;

  const early = earlyEntries ?? [];
  earlyEntries = undefined;
  for (const { entry, line } of early) entryWriter?.write(entry, line);
}

function truncateMessage(raw: string): string {
  if (debugMessageMaxLength === undefined) return raw;
  return raw.slice(0, debugMessageMaxLength);
}

function formatOcppFrame(type: unknown, id: string, raw: string): string {
  const payload = truncateMessage(raw);

  if (type === OCPP_MSG_CALL) {
    return `[OCPP CALL] (${id}): ${payload}`;
  }

  if (type === OCPP_MSG_CALLRESULT) {
    return `[OCPP RESULT] (${id}): ${payload}`;
  }

  if (type === OCPP_MSG_CALLERROR) {
    return `[OCPP ERROR] (${id}): ${payload}`;
  }

  return `[OCPP UNKNOWN] (${String(type)}): ${payload}`;
}

/**
 * Summarize a frame for debug output. Callers that already decoded the frame
 * pass the parsed message so it isn't parsed a second time here.
 *
 * The elements are formatted without validating them, so an unrecognized
 * message type is still labelled rather than dumped as raw text.
 */
function summarizeOcppFrame(frame: string | ParsedMessage): string {
  if (typeof frame !== "string") {
    return formatOcppFrame(frame.type, frame.id, frame.raw);
  }

  const elements = parseOcppFrameArray(frame);
  if (elements === null) return truncateMessage(frame);

  return formatOcppFrame(elements[0], String(elements[1]), frame);
}

function buildOcppFrameDebugExtra(
  payload: string | ParsedMessage,
  extra?: object
): object | undefined {
  if (!extra) return { message: summarizeOcppFrame(payload) };

  const fields = extra as Record<string, unknown>;
  return {
    ...fields,
    message: summarizeOcppFrame(payload),
  };
}

function log(
  level: LogLevel,
  tag: string,
  context: LogContext,
  message: string,
  extra?: object
) {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[minLevel]) return;

  // The logger's context goes after a call's own fields so they can't
  // overwrite it: the file writer picks the folder from chargePointId, and a
  // line must not land in another charger's log by accident. The core fields
  // are set again last for the same reason (time picks the file's date), and
  // keep their place at the start of the line.
  const core = { time: formatLocalTime(new Date()), level, tag, msg: message };
  const entry: LogEntry = Object.assign(
    { ...core, ...extra, ...context },
    core
  );

  const line = JSON.stringify(entry);

  if (level === "error") loggerSink.stderr(line);
  else loggerSink.stdout(line);

  entryWriter?.write(entry, line);
  if (earlyEntries && earlyEntries.length < MAX_EARLY_ENTRIES) {
    earlyEntries.push({ entry, line });
  }
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

/** `YYYY-MM-DD` in the local time zone (TZ). */
export function localDate(date: Date): string {
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * ISO 8601 in the local time zone with its offset, such as
 * `2026-12-02T23:04:51.589+02:00`: readable next to a local clock, and still
 * one exact moment. A line's date is the date of the log file it goes to.
 */
export function formatLocalTime(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const offsetHours = pad(Math.floor(Math.abs(offset) / 60));
  const offsetMinutes = pad(Math.abs(offset) % 60);

  return (
    `${localDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:` +
    `${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${offsetHours}:${offsetMinutes}`
  );
}

/**
 * A logger whose lines carry `tag` (the part of the proxy that wrote them)
 * and every field in `context` (what they are about, such as chargePointId).
 */
export function createLogger(tag: string, context: LogContext = {}) {
  return {
    debug: (msg: string, extra?: object) => {
      log("debug", tag, context, msg, extra);
    },
    debugOcppFrame: (
      msg: string,
      payload: string | ParsedMessage,
      extra?: object
    ) => {
      log("debug", tag, context, msg, buildOcppFrameDebugExtra(payload, extra));
    },
    info: (msg: string, extra?: object) => {
      log("info", tag, context, msg, extra);
    },
    warn: (msg: string, extra?: object) => {
      log("warn", tag, context, msg, extra);
    },
    error: (msg: string, extra?: object) => {
      log("error", tag, context, msg, extra);
    },
    /** A logger with the same tag that adds `more` to this one's context. */
    child: (more: LogContext) => createLogger(tag, { ...context, ...more }),
  };
}

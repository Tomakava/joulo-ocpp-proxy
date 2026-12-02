import { createHash } from "crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "fs";
import { join } from "path";

import type { LogEntry, LogEntryWriter } from "./logger";
import { formatLocalTime, localDate } from "./logger";

export const DEFAULT_LOG_RETENTION_DAYS = 30;

/** Lines without a chargePointId: startup, config, state. */
const PROXY_FOLDER = "proxy";
/** One folder per charger below this one. */
const CHARGERS_FOLDER = "chargers";
const MAX_FOLDER_NAME_LENGTH = 64;
/**
 * Charge point IDs are chosen by whoever connects, so the number of open
 * files is capped: past it, the file written to least recently is closed.
 */
const MAX_OPEN_FILES = 32;
const IDLE_CLOSE_MS = 15 * 60 * 1000;
/** After a folder or file can't be opened, lines for it are dropped this long. */
const OPEN_RETRY_MS = 60 * 1000;
const MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;

/** `2026-12-02.log` */
const LOG_FILE_NAME = /^(\d{4}-\d{2}-\d{2})\.log$/;
const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

export interface FileLogWriterOptions {
  dir: string;
  /** Files older than this many days are deleted; 0 keeps them forever. */
  retentionDays: number;
  now?: () => Date;
  /** Where the writer reports its own failures. */
  reportError?: (line: string) => void;
}

interface OpenFile {
  date: string;
  fd: number;
  lastWriteMs: number;
}

/**
 * Writes every log line to `<dir>/proxy/<date>.log` or, for lines that carry
 * a chargePointId, `<dir>/chargers/<chargePointId>/<date>.log`. The date is
 * the one in the line's own time, so the two always agree. Files past the
 * retention period are deleted.
 *
 * Lines are written synchronously: each one is a single small append to an
 * open file, and nothing is held in memory to be lost when the process exits.
 * A failure is reported on stderr and never reaches the proxy itself.
 */
export class FileLogWriter implements LogEntryWriter {
  private readonly files = new Map<string, OpenFile>();
  /** Folder → time before which opening it again is not tried. */
  private readonly openRetryAt = new Map<string, number>();
  /** Open and write failures reported since the last line was written. */
  private readonly writeFailures = new Set<string>();
  private maintainedDate: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => Date;
  private readonly reportError: (line: string) => void;

  constructor(private readonly options: FileLogWriterOptions) {
    this.now = options.now ?? (() => new Date());
    this.reportError =
      options.reportError ??
      ((line) => {
        process.stderr.write(line + "\n");
      });
  }

  /** Delete old files now, then check again every few minutes. */
  start(): void {
    this.maintain();
    this.timer = setInterval(() => {
      this.closeIdleFiles();
      this.maintain();
    }, MAINTENANCE_INTERVAL_MS);
    this.timer.unref();
  }

  write(entry: LogEntry, line: string): void {
    const now = this.now();
    const folder = folderFor(entry.chargePointId);
    const date = lineDate(entry, now);

    const retryAt = this.openRetryAt.get(folder);
    if (retryAt === undefined || now.getTime() >= retryAt) {
      this.writeLine(folder, date, line, now);
    }

    this.maintain();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    for (const file of this.files.values()) closeQuietly(file.fd);
    this.files.clear();
  }

  /**
   * Delete files past the retention period and remove charger folders left
   * empty. Runs at most once per day.
   */
  maintain(): void {
    const today = localDate(this.now());
    if (today === this.maintainedDate) return;
    this.maintainedDate = today;
    if (this.options.retentionDays <= 0) return;

    const cutoff = localDate(daysBefore(this.now(), this.options.retentionDays));
    for (const folder of this.listLogFolders()) {
      this.cleanFolder(folder, cutoff);
    }
  }

  private writeLine(folder: string, date: string, line: string, now: Date) {
    let file: OpenFile;
    try {
      file = this.fileFor(folder, date);
    } catch (error) {
      this.openRetryAt.set(folder, now.getTime() + OPEN_RETRY_MS);
      this.reportWriteFailure("failed to open log file", error);
      return;
    }
    this.openRetryAt.delete(folder);

    try {
      writeAll(file.fd, line + "\n");
      file.lastWriteMs = now.getTime();
      this.recovered();
    } catch (error) {
      this.reportWriteFailure("failed to write log file", error);
    }
  }

  /** Delete files dated before `cutoff`; remove the folder if left empty. */
  private cleanFolder(folder: string, cutoff: string): void {
    const path = join(this.options.dir, folder);

    for (const name of readdirQuietly(path)) {
      const date = LOG_FILE_NAME.exec(name)?.[1];
      if (date !== undefined && date < cutoff) this.removeFile(join(path, name));
    }

    if (folder !== PROXY_FOLDER && readdirQuietly(path).length === 0) {
      try {
        rmdirSync(path);
      } catch {
        // Something was written to it meanwhile; it stays.
      }
    }
  }

  /** `proxy` and `chargers/<id>`, relative to the log directory. */
  private listLogFolders(): string[] {
    const chargers = readdirQuietly(join(this.options.dir, CHARGERS_FOLDER));
    return [
      PROXY_FOLDER,
      ...chargers.map((name) => join(CHARGERS_FOLDER, name)),
    ];
  }

  private fileFor(folder: string, date: string): OpenFile {
    const open = this.files.get(folder);
    if (open?.date === date) return open;

    if (open) {
      closeQuietly(open.fd);
      this.files.delete(folder);
    }
    if (this.files.size >= MAX_OPEN_FILES) this.closeLeastRecentFile();

    const path = join(this.options.dir, folder);
    mkdirSync(path, { recursive: true, mode: 0o750 });
    const file: OpenFile = {
      date,
      fd: openSync(join(path, `${date}.log`), "a", 0o640),
      lastWriteMs: 0,
    };
    this.files.set(folder, file);
    return file;
  }

  private closeLeastRecentFile(): void {
    let oldest: [string, OpenFile] | undefined;
    for (const entry of this.files) {
      if (!oldest || entry[1].lastWriteMs < oldest[1].lastWriteMs) {
        oldest = entry;
      }
    }
    if (!oldest) return;

    closeQuietly(oldest[1].fd);
    this.files.delete(oldest[0]);
  }

  private closeIdleFiles(): void {
    const now = this.now().getTime();
    for (const [folder, file] of this.files) {
      if (now - file.lastWriteMs < IDLE_CLOSE_MS) continue;
      closeQuietly(file.fd);
      this.files.delete(folder);
    }
  }

  private removeFile(file: string): void {
    try {
      unlinkSync(file);
    } catch (error) {
      if (!isNotFound(error)) this.report("failed to delete log file", error);
    }
  }

  /**
   * Report an open or write failure on stderr once until a line is written
   * again: a full disk would otherwise add an error line for every line it
   * failed to write.
   */
  private reportWriteFailure(message: string, error: unknown): void {
    const code =
      error instanceof Error && "code" in error ? String(error.code) : "";
    const key = `${message}:${code}`;
    if (this.writeFailures.has(key)) return;
    this.writeFailures.add(key);
    this.report(message, error);
  }

  /** After a line is written, say so once if writing had been failing. */
  private recovered(): void {
    if (this.writeFailures.size === 0) return;
    this.writeFailures.clear();
    this.reportLine("info", "writing log files again", {});
  }

  /**
   * Report a failure on stderr. It can't go through the logger, which would
   * hand it straight back to this writer.
   */
  private report(message: string, error: unknown): void {
    this.reportLine("error", message, {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private reportLine(level: string, message: string, fields: object): void {
    this.reportError(
      JSON.stringify({
        time: formatLocalTime(this.now()),
        level,
        tag: "log-files",
        msg: message,
        dir: this.options.dir,
        ...fields,
      })
    );
  }
}

/**
 * The folder for a line: `proxy`, or `chargers/<name>` for a line about a
 * charger. Charge point IDs come from the URL any client connects with, so
 * the name keeps only `A-Z a-z 0-9 . _ -` and percent-encodes every other
 * byte. That keeps `/` and `..` from leading outside the log directory.
 */
export function folderFor(chargePointId: unknown): string {
  if (typeof chargePointId !== "string" || chargePointId === "") {
    return PROXY_FOLDER;
  }
  return join(CHARGERS_FOLDER, safeFolderName(chargePointId));
}

export function safeFolderName(id: string): string {
  let name = "";
  for (const byte of Buffer.from(id, "utf8")) {
    const char = String.fromCharCode(byte);
    name += /^[A-Za-z0-9._-]$/.test(char)
      ? char
      : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }

  if (name === "." || name === "..") name = name.replaceAll(".", "%2E");

  if (name.length > MAX_FOLDER_NAME_LENGTH) {
    // Keep the start readable; the hash keeps two long IDs apart.
    const hash = createHash("sha256").update(id).digest("hex").slice(0, 8);
    name = name.slice(0, MAX_FOLDER_NAME_LENGTH - 9) + "~" + hash;
  }

  return name;
}

/** The date of the line's own time, which the logger writes in local time. */
function lineDate(entry: LogEntry, now: Date): string {
  const time = entry.time;
  if (typeof time === "string" && DATE_PREFIX.test(time)) {
    return time.slice(0, 10);
  }
  return localDate(now);
}

/** writeSync may write fewer bytes than asked; a line must not be cut off. */
function writeAll(fd: number, text: string): void {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset);
    if (written === 0) throw new Error("no bytes written");
    offset += written;
  }
}

function daysBefore(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - days);
}

function readdirQuietly(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed or gone; nothing to do.
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

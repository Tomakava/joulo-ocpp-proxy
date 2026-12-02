import type { Config } from "./config";
import { loadConfig } from "./config";
import { FileLogWriter } from "./file-log-writer";
import { configureLogger, createLogger } from "./logger";
import { startProxy } from "./proxy";

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  // A missing or malformed setting is a user error, not a bug — a Home
  // Assistant user reads this line straight from the addon log, so print the
  // message rather than a stack trace, then let the supervisor restart us.
  createLogger("config").error(
    error instanceof Error ? error.message : String(error)
  );
  process.exit(1);
}

const logFiles = config.logFiles ? new FileLogWriter(config.logFiles) : undefined;
configureLogger({ ...config.loggerConfig, entryWriter: logFiles });
if (logFiles && config.logFiles) {
  logFiles.start();
  createLogger("proxy").info("writing log files", {
    ...config.logFiles,
    // The zone that decides each file's date: TZ, or UTC without it.
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
}

startProxy(config);

import { config, LogLevel, parseLogLevel } from "../config/index.js";

export interface LogEntry {
  timestamp: string;
  level: "INFO" | "ERROR" | "WARN" | "DEBUG";
  message: string;
  data: any;
  pid: number;
}

const LOG_LEVEL_PRIORITY: Record<LogEntry["level"], number> = {
  ERROR: 0,
  WARN: 1,
  INFO: 2,
  DEBUG: 3,
};

const CONFIG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

export class Logger {
  private levelOverride?: LogLevel;

  constructor(level?: LogLevel) {
    if (level !== undefined) {
      this.levelOverride = parseLogLevel(level);
    }
  }

  getLevel(): LogLevel {
    return this.levelOverride ?? config.logLevel;
  }

  setLevel(level?: LogLevel): void {
    this.levelOverride = level !== undefined ? parseLogLevel(level) : undefined;
  }

  private shouldLog(level: LogEntry["level"]): boolean {
    return LOG_LEVEL_PRIORITY[level] <= CONFIG_LEVEL_PRIORITY[this.getLevel()];
  }

  private log(
    level: LogEntry["level"],
    message: string,
    data: any = null,
  ): void {
    if (!this.shouldLog(level)) {
      return;
    }

    const timestamp = new Date().toISOString();
    const logEntry: LogEntry = {
      timestamp,
      level,
      message,
      data,
      pid: process.pid,
    };

    const logLine = JSON.stringify(logEntry);
    process.stderr.write(logLine + "\n");
  }

  info(message: string, data?: any): void {
    this.log("INFO", message, data);
  }

  error(message: string, data?: any): void {
    this.log("ERROR", message, data);
  }

  warn(message: string, data?: any): void {
    this.log("WARN", message, data);
  }

  debug(message: string, data?: any): void {
    this.log("DEBUG", message, data);
  }
}

export const logger = new Logger();

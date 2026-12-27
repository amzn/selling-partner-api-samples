export type LogLevel = "error" | "warn" | "info" | "debug";

const VALID_LOG_LEVELS = new Set<LogLevel>(["error", "warn", "info", "debug"]);

export function parseLogLevel(value?: string): LogLevel {
  const normalized = value?.trim().toLowerCase();
  if (normalized && VALID_LOG_LEVELS.has(normalized as LogLevel)) {
    return normalized as LogLevel;
  }
  return "info";
}

export interface AppConfig {
  debug: boolean;
  logLevel: LogLevel;
  catalogPath: string;
  maxTokens: number;
}

export const config: AppConfig = {
  debug: process.env.NODE_ENV !== "production",
  get logLevel(): LogLevel {
    return parseLogLevel(process.env.LOG_LEVEL);
  },
  catalogPath: process.env.CATALOG_PATH || "./swagger",
  maxTokens: parseInt(process.env.MAX_RESPONSE_TOKENS || "25000", 10),
};

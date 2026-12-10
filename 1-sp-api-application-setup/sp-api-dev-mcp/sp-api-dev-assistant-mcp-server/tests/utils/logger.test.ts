import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseLogLevel } from "../../src/config/index";
import { Logger } from "../../src/utils/logger";

describe("parseLogLevel", () => {
  it("accepts valid log levels case-insensitively", () => {
    expect(parseLogLevel("error")).toBe("error");
    expect(parseLogLevel("WARN")).toBe("warn");
    expect(parseLogLevel(" Info ")).toBe("info");
    expect(parseLogLevel("Debug")).toBe("debug");
  });

  it("defaults to info for undefined or invalid values", () => {
    expect(parseLogLevel(undefined)).toBe("info");
    expect(parseLogLevel("")).toBe("info");
    expect(parseLogLevel("verbose")).toBe("info");
  });
});

describe("Logger level filtering", () => {
  const originalLogLevel = process.env.LOG_LEVEL;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    if (originalLogLevel === undefined) {
      delete process.env.LOG_LEVEL;
    } else {
      process.env.LOG_LEVEL = originalLogLevel;
    }
  });

  function emittedLevels(): string[] {
    return stderrSpy.mock.calls.map(
      (call) => JSON.parse(String(call[0])).level,
    );
  }

  it("defaults to info and suppresses debug logs", () => {
    delete process.env.LOG_LEVEL;
    const log = new Logger();

    log.error("e");
    log.warn("w");
    log.info("i");
    log.debug("d");

    expect(emittedLevels()).toEqual(["ERROR", "WARN", "INFO"]);
  });

  it("emits only error logs when LOG_LEVEL=error", () => {
    process.env.LOG_LEVEL = "error";
    const log = new Logger();

    log.error("e");
    log.warn("w");
    log.info("i");
    log.debug("d");

    expect(emittedLevels()).toEqual(["ERROR"]);
  });

  it("emits error and warn logs when LOG_LEVEL=warn", () => {
    process.env.LOG_LEVEL = "warn";
    const log = new Logger();

    log.error("e");
    log.warn("w");
    log.info("i");
    log.debug("d");

    expect(emittedLevels()).toEqual(["ERROR", "WARN"]);
  });

  it("emits all log levels when LOG_LEVEL=debug", () => {
    process.env.LOG_LEVEL = "debug";
    const log = new Logger();

    log.error("e");
    log.warn("w");
    log.info("i");
    log.debug("d");

    expect(emittedLevels()).toEqual(["ERROR", "WARN", "INFO", "DEBUG"]);
  });

  it("supports explicit instance level override", () => {
    process.env.LOG_LEVEL = "debug";
    const log = new Logger("warn");

    log.error("e");
    log.warn("w");
    log.info("i");
    log.debug("d");

    expect(emittedLevels()).toEqual(["ERROR", "WARN"]);

    log.setLevel(undefined);
    log.debug("d2");
    expect(emittedLevels()).toEqual(["ERROR", "WARN", "DEBUG"]);
  });
});

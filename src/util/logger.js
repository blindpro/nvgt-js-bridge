const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = "info", base = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function emit(lvl, msg, fields) {
    if (LEVELS[lvl] < threshold) return;
    const line = {
      time: new Date().toISOString(),
      level: lvl,
      msg,
      ...base,
      ...(fields || {}),
    };
    const out = JSON.stringify(line);
    if (lvl === "error" || lvl === "warn") process.stderr.write(out + "\n");
    else process.stdout.write(out + "\n");
  }

  return {
    level,
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    child: (fields) => createLogger(level, { ...base, ...fields }),
  };
}

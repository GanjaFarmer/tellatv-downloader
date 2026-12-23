// Universal logger for skool-downloader (works in browser & Node)
// - Level control via globalThis.SKOOL_LOG_LEVEL or process.env.SKOOL_LOG_LEVEL
// - Methods: debug, info, warn, error, trace

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 90 };

function detectLevel() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.SKOOL_LOG_LEVEL) {
      const lvl = String(globalThis.SKOOL_LOG_LEVEL).toLowerCase();
      if (lvl in LEVELS) return lvl;
    }
  } catch (_) {}
  try {
    if (typeof process !== 'undefined' && process.env && process.env.SKOOL_LOG_LEVEL) {
      const lvl = String(process.env.SKOOL_LOG_LEVEL).toLowerCase();
      if (lvl in LEVELS) return lvl;
    }
  } catch (_) {}
  try {
    // Fallback: SiteConfig.LOG_LEVEL mapping
    if (typeof globalThis !== 'undefined' && globalThis.SiteConfig && globalThis.SiteConfig.LOG_LEVEL) {
      const map = { none: 'silent', error: 'error', warn: 'warn', log: 'info', info: 'info', debug: 'debug' };
      const lvl = map[String(globalThis.SiteConfig.LOG_LEVEL).toLowerCase()];
      if (lvl && lvl in LEVELS) return lvl;
    }
  } catch (_) {}
  return 'info';
}

const state = { level: detectLevel(), prefix: 'SKOOL' };

function getEffectiveLevel() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.SKOOL_LOG_LEVEL) {
      const v = String(globalThis.SKOOL_LOG_LEVEL).toLowerCase();
      if (v in LEVELS) return v;
    }
  } catch (_) {}
  try {
    if (typeof globalThis !== 'undefined' && globalThis.SiteConfig && globalThis.SiteConfig.LOG_LEVEL) {
      const map = { none: 'silent', error: 'error', warn: 'warn', log: 'info', info: 'info', debug: 'debug' };
      const v = map[String(globalThis.SiteConfig.LOG_LEVEL).toLowerCase()];
      if (v && v in LEVELS) return v;
    }
  } catch (_) {}
  return state.level;
}

function shouldLog(method) {
  const threshold = LEVELS[getEffectiveLevel()] || LEVELS.info;
  const lvl = LEVELS[method] ?? LEVELS.info;
  return lvl >= threshold;
}

function formatArgs(method, args) {
  const time = new Date().toISOString();
  const tag = `[${state.prefix}]`;
  const h = `${time} ${tag}`;
  return [h + ':', ...args];
}

// Capture original console methods to avoid recursion after patching
const __orig = (() => {
  try {
    const c = console || {};
    const fallback = function () {};
    return {
      log:   (c.log   || fallback).bind(console),
      info:  (c.info  || c.log || fallback).bind(console),
      warn:  (c.warn  || c.log || fallback).bind(console),
      error: (c.error || c.log || fallback).bind(console),
      debug: (c.debug || c.log || fallback).bind(console),
      trace: (c.trace || c.log || fallback).bind(console),
    };
  } catch (_) {
    // Non-console environments: use no-ops
    const noop = function () {};
    return { log: noop, info: noop, warn: noop, error: noop, debug: noop, trace: noop };
  }
})();

const logger = {
  setLevel(lvl) {
    const v = String(lvl || '').toLowerCase();
    if (v in LEVELS) state.level = v;
    return state.level;
  },
  getLevel() { return state.level; },
  setPrefix(p) { state.prefix = String(p || 'SKOOL'); return state.prefix; },
  getPrefix() { return state.prefix; },

  debug: (...args) => { if (shouldLog('debug')) __orig.debug(...formatArgs('debug', args)); },
  info:  (...args) => { if (shouldLog('info'))  __orig.info (...formatArgs('info', args)); },
  warn:  (...args) => { if (shouldLog('warn'))  __orig.warn (...formatArgs('warn', args)); },
  error: (...args) => { if (shouldLog('error')) __orig.error(...formatArgs('error', args)); },
  trace: (...args) => { if (shouldLog('debug')) __orig.trace(...formatArgs('trace', args)); },
  patchConsole() {
    try {
      const map = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug', trace: 'trace' };
      Object.entries(map).forEach(([from, to]) => {
        const fn = (...args) => logger[to](...args);
        try { Object.defineProperty(fn, 'name', { value: `logger_${to}` }); } catch (_) {}
        try { console[from] = fn; } catch (_) {}
      });
    } catch (_) {}
  },
};

try { if (typeof globalThis !== 'undefined') globalThis.sLogger = logger; } catch (_) {}

// Auto-patch console once per context
try {
  if (typeof globalThis !== 'undefined' && !globalThis.__SKOOL_LOGGER_PATCHED__) {
    logger.patchConsole();
    globalThis.__SKOOL_LOGGER_PATCHED__ = true;
  }
} catch (_) {}

// Note: no ESM export here to keep compatibility with classic script loading
// CommonJS export for Node scripts
try { if (typeof module !== 'undefined' && module.exports) module.exports = logger; } catch(_) {}

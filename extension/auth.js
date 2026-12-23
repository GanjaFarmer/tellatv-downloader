// Ported from serp-extensions-v2-app-factory factory/shared-core/files/auth.js (2026-10-24) by
// scripts/access-trial-port/port-access-trial.mjs; see
// docs/plans/active/2026-10-24-access-trial-support-context-port.md. Edit the template and re-run
// the port instead of hand-editing app copies.
// Ensure global SiteConfig is initialized even when this module is imported from
// a service worker (background) that doesn't explicitly load site-config.js.
import './site-config.js';

import { authSiteName, AUTH_CONFIG } from './auth/auth-config.js';
import { authTelemetryLog, authTelemetryDump, authTelemetryClear } from './auth/auth-telemetry.js';
import { hasAnyEntitlement, resolveEntitlementNames, isTokenFresh } from './auth/auth-token.js';
import { getOrCreateDeviceId, readStoredAuth } from './auth/auth-storage.js';
import {
  requestSignInOtp,
  login,
  resumeStoredSession,
  checkEntitlement,
  exchangeSessionForToken,
  trialStatus,
  trialConsume,
  registerAuthMessageListener,
  storageKeys,
} from './auth/auth-api.js';

const AUTH_ACCESS_TIMEOUT_MS = 12000;

// Owner decision (2026-10-24, docs/plans/active/2026-10-24-extension-access-trial-and-support-context.md):
// when SERP Auth cannot be reached, keep the last confirmed paid state for this long. Change only
// with owner approval.
export const ACCESS_UNKNOWN_GRACE_MS = 72 * 60 * 60 * 1000;
export const TRIAL_RESERVATION_PROTOCOL = 'reservation';
export const ACCESS_UNKNOWN_MESSAGE = "Can't reach SERP to confirm your access \u2014 retrying. Please try again in a moment.";
const TRIAL_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
// Funnel events (serp-auth POST /telemetry/events, docs/README.md "Extension funnel events").
const FUNNEL_EVENTS = new Set([
  'installed',
  'signed_in',
  'media_detected',
  'download_attempted',
  'download_finished',
  'download_failed',
  'auth_send_failed',
  'auth_verify_failed',
]);
// At most one media_detected per this interval per extension (the server allows 30 requests per
// device per ten minutes).
const FUNNEL_THROTTLE_MS = { media_detected: 6 * 60 * 60 * 1000 };
const FUNNEL_THROTTLE_KEY = `${AUTH_CONFIG.storagePrefix}:funnelThrottle`;
const FUNNEL_TIMEOUT_MS = 8000;
// Download funnel fields (2026-11-14, docs/plans/active/2026-11-14-telemetry-source-channel.md).
// channel: where this build is distributed. The build stamps the literal below ('cws' for the
// Chrome Web Store build, 'zip' for the serp.store ZIP); an unpacked checkout reports 'unknown'.
const DISTRIBUTION_CHANNEL_STAMP = 'serp-distribution-channel:unknown';
const DISTRIBUTION_CHANNELS = new Set(['cws', 'zip', 'unknown']);

function distributionChannel() {
  const value = String(DISTRIBUTION_CHANNEL_STAMP).split(':').pop();
  return DISTRIBUTION_CHANNELS.has(value) ? value : 'unknown';
}

function sourceSlug(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
}

// source: the provider that handled the download (the detector's platform name as a slug). The
// site's own player, or a download without a platform name, is 'native'. A URL or hostname is never
// sent: it reports 'other'.
function downloadSourceSlug(value) {
  if (/[./]/.test(String(value || ''))) return 'other';
  const slug = sourceSlug(value);
  if (!slug) return 'native';
  const site = sourceSlug(globalThis.SiteConfig && globalThis.SiteConfig.SITE_NAME);
  if (site && slug === site) return 'native';
  return /^[a-z0-9_-]{1,24}$/.test(slug) ? slug : 'other';
}

// The access a download runs under carries its source, so the settled outcome reports it too.
function withDownloadSource(access, context) {
  try {
    if (access && typeof access === 'object' && !access.source) {
      access.source = downloadSourceSlug(context && context.downloadSource);
    }
  } catch {}
  return access;
}
// serp-auth's per-email resend cooldown (60 s) when a send response carries no wait of its own.
const OTP_RESEND_DEFAULT_SECONDS = 60;
const TERMINAL_SESSION_CODE_PATTERN = /\b(MISSING_SESSION_TOKEN|SESSION_EXPIRED|SESSION_INVALID|SESSION_MISSING_EMAIL)\b/;
const ACCESS_DIAGNOSTICS_KEY = `${AUTH_CONFIG.storagePrefix}:accessDiagnostics`;
const FINALIZATION_REASONS = new Set([
  'download_succeeded',
  'download_failed',
  'save_failed',
  'cancelled',
  'queued_cancelled',
  'user_cancelled',
  'worker_recovery',
]);

function timeoutError(label, timeoutMs) {
  return new Error(`${label} timed out after ${timeoutMs}ms`);
}

async function withTimeout(label, task, timeoutMs = AUTH_ACCESS_TIMEOUT_MS) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(label, timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function entitlementNames() {
  return resolveEntitlementNames(AUTH_CONFIG.entitlementName, AUTH_CONFIG.entitlementAliases);
}

function sanitizeErrorCode(value) {
  const code = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_').slice(0, 40);
  return code || null;
}

// Classify a failed /auth/token or /trial/* call. Only "transient" failures can produce the
// unknown access state; "terminal" clears the session and "denied" is a definite answer.
export function classifyAuthFailure(error) {
  const status = Number(error?.status) || 0;
  const message = error instanceof Error ? error.message : String(error?.message || error || '');
  const terminal = message.match(TERMINAL_SESSION_CODE_PATTERN);
  if (terminal) return { kind: 'terminal', code: terminal[1] };
  if (/timed out|AbortError|aborted/i.test(message) || error?.name === 'AbortError') {
    return { kind: 'transient', code: 'TIMEOUT' };
  }
  const statusMatch = message.match(/\((\d{3})\)/);
  const httpStatus = status || (statusMatch ? Number(statusMatch[1]) : 0);
  if (httpStatus) {
    if (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500) {
      return { kind: 'transient', code: `HTTP_${httpStatus}` };
    }
    if (httpStatus >= 400) {
      const named = message.slice(message.indexOf(')') + 1).match(/\b([A-Z][A-Z0-9_]{3,39})\b/);
      return { kind: 'denied', code: sanitizeErrorCode(error?.code || (named && named[1])) || `HTTP_${httpStatus}` };
    }
  }
  return { kind: 'transient', code: 'NETWORK' };
}

// True when the last successful /auth/token exchange (stored entitlements + lastCheck) granted
// this app and happened within the grace window.
export function hasRecentPaidState(stored, names, aliases = [], now = Date.now(), graceMs = ACCESS_UNKNOWN_GRACE_MS) {
  if (!stored) return false;
  const lastCheck = Number(stored.lastCheck) || 0;
  if (!lastCheck || now - lastCheck > graceMs || lastCheck - now > 60 * 1000) return false;
  const entitlements = Array.isArray(stored.entitlements) ? stored.entitlements : [];
  return hasAnyEntitlement(entitlements, names, aliases);
}

function accessUnknownError(code) {
  const error = new Error(ACCESS_UNKNOWN_MESSAGE);
  error.code = 'ACCESS_UNKNOWN';
  error.accessErrorCode = code || 'ACCESS_UNKNOWN';
  return error;
}

function appVersion() {
  try {
    const version = String(chrome.runtime?.getManifest?.()?.version || '');
    return /^[A-Za-z0-9._+-]{1,64}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

async function recordAccess(result) {
  try {
    await chrome.storage.local.set({
      [ACCESS_DIAGNOSTICS_KEY]: { mode: result.state, code: result.code || null, at: Date.now() },
    });
  } catch {}
  return result;
}

// Signed-in identity from storage only (no network): the popup shows "Signed in as <email>".
async function getSignedInState() {
  const stored = await readStoredAuth(storageKeys).catch(() => ({}));
  return { signedIn: Boolean(stored.sessionToken), email: stored.sessionToken ? stored.email || null : null };
}

// Forget the session but keep the device id, so switching email never resets device trial counts.
async function signOut() {
  stopAllReservationHeartbeats();
  try {
    await chrome.storage.local.remove([
      storageKeys.token,
      storageKeys.entitlements,
      storageKeys.expiresAt,
      storageKeys.sessionToken,
      storageKeys.lastCheck,
      storageKeys.email,
      ACCESS_DIAGNOSTICS_KEY,
    ]);
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
  } catch {}
}

async function readAccessDiagnostics() {
  try {
    const data = await chrome.storage.local.get(ACCESS_DIAGNOSTICS_KEY);
    return data?.[ACCESS_DIAGNOSTICS_KEY] || null;
  } catch {
    return null;
  }
}

async function recordAccessErrorCode(code) {
  const current = (await readAccessDiagnostics()) || {};
  await recordAccess({ state: current.mode || 'none', code });
}

async function clearStoredSession() {
  try {
    await chrome.storage.local.remove([
      storageKeys.token,
      storageKeys.entitlements,
      storageKeys.expiresAt,
      storageKeys.sessionToken,
      storageKeys.lastCheck,
    ]);
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
  } catch {}
}

// Decide paid / none / unknown from /auth/token. Unlike checkEntitlement(), a network error,
// timeout, 408, 429 or 5xx after the JWT expires is "unknown", never "unpaid".
async function resolveAccess({ timeoutMs = AUTH_ACCESS_TIMEOUT_MS } = {}) {
  const names = entitlementNames();
  const aliases = AUTH_CONFIG.entitlementAliases;
  const stored = await readStoredAuth(storageKeys);

  if (!stored.sessionToken) {
    const res = await withTimeout('Entitlement check', () => checkEntitlement(names, storageKeys), timeoutMs)
      .catch(() => ({ ok: false }));
    if (res?.ok) return recordAccess({ state: 'paid', source: 'cached-token', signedIn: false });
    return recordAccess({ state: 'none', code: stored.token ? 'NO_ENTITLEMENT' : 'NOT_SIGNED_IN', signedIn: false });
  }

  const deviceId = stored.deviceId || (await getOrCreateDeviceId(storageKeys));
  let exchanged = null;
  try {
    exchanged = await withTimeout(
      'Entitlement check',
      () => exchangeSessionForToken({ baseUrl: AUTH_CONFIG.baseUrl, sessionToken: stored.sessionToken, deviceId }),
      timeoutMs
    );
  } catch (err) {
    const failure = classifyAuthFailure(err);
    authTelemetryLog('auth.access.check.error', { kind: failure.kind, code: failure.code, ctx: AUTH_CONFIG.storagePrefix });
    if (failure.kind === 'terminal') {
      await clearStoredSession();
      return recordAccess({ state: 'none', code: failure.code, signedIn: false, reauthRequired: true });
    }
    if (failure.kind === 'denied') {
      return recordAccess({ state: 'none', code: failure.code, signedIn: true });
    }
    const cachedEntitlements = stored.entitlements && stored.entitlements.length ? stored.entitlements : stored.token;
    if (stored.token && isTokenFresh(stored.expiresAt) && hasAnyEntitlement(cachedEntitlements, names, aliases)) {
      return recordAccess({ state: 'paid', source: 'cached-token', code: failure.code, signedIn: true });
    }
    const graceActive = hasRecentPaidState(stored, names, aliases);
    return recordAccess({ state: 'unknown', code: failure.code, graceActive, signedIn: true });
  }

  const entitled = hasAnyEntitlement(exchanged.entitlements || exchanged.token, names, aliases);
  await chrome.storage.local.set({
    [storageKeys.token]: exchanged.token,
    [storageKeys.entitlements]: exchanged.entitlements,
    [storageKeys.expiresAt]: exchanged.expiresAt,
    [storageKeys.sessionToken]: stored.sessionToken,
    [storageKeys.deviceId]: deviceId,
    [storageKeys.lastCheck]: Date.now(),
    ...(entitled ? { [storageKeys.activatedFlag]: true } : {}),
  });
  return recordAccess({ state: entitled ? 'paid' : 'none', code: entitled ? null : 'NO_ENTITLEMENT', signedIn: true });
}

async function resolveAccessSafely(options) {
  try {
    return await resolveAccess(options);
  } catch (err) {
    const failure = classifyAuthFailure(err);
    const stored = await readStoredAuth(storageKeys).catch(() => ({}));
    const graceActive = hasRecentPaidState(stored, entitlementNames(), AUTH_CONFIG.entitlementAliases);
    return recordAccess({ state: 'unknown', code: failure.code, graceActive, signedIn: Boolean(stored.sessionToken) });
  }
}

async function getTrialStatus() {
  const stored = await readStoredAuth(storageKeys);
  const sessionToken = stored.sessionToken;
  if (!sessionToken) return { ok: false, remaining: 0 };
  const deviceId = stored.deviceId || (await getOrCreateDeviceId(storageKeys));
  return trialStatus({
    baseUrl: AUTH_CONFIG.baseUrl,
    sessionToken,
    deviceId,
    entitlement: AUTH_CONFIG.entitlementName,
  });
}

async function postTrial(path, body, timeoutMs = AUTH_ACCESS_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(new URL(path, AUTH_CONFIG.baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch (err) {
    if (err?.name === 'AbortError') throw timeoutError(path, timeoutMs);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function trialHttpError(label, res) {
  const code = sanitizeErrorCode(res?.data?.error) || `HTTP_${res?.status || 0}`;
  const error = new Error(`${label} failed (${res?.status || 0}): ${code}`);
  error.status = res?.status || 0;
  error.code = code;
  return error;
}

function createIntentId() {
  const random =
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' && crypto.randomUUID()) ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `dl-${random}`.slice(0, 128);
}

function sanitizeIntentId(value) {
  const id = String(value || '').trim();
  return id && id.length <= 128 && /^[a-zA-Z0-9._:-]+$/.test(id) ? id : null;
}

async function trialRequestBase() {
  const stored = await readStoredAuth(storageKeys);
  if (!stored.sessionToken) return null;
  const deviceId = stored.deviceId || (await getOrCreateDeviceId(storageKeys));
  return { sessionToken: stored.sessionToken, deviceId, entitlement: AUTH_CONFIG.entitlementName };
}

// serp-auth allowance ({ mode, total, used, reserved, remaining, resetsAt }); resetsAt is epoch
// seconds. Missing on older servers, so callers must treat null as "no allowance details".
export function normalizeAllowance(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
  let resetsAt = null;
  if (typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0) {
    resetsAt = raw.resetsAt < 1e12 ? raw.resetsAt * 1000 : raw.resetsAt;
  } else if (typeof raw.resetsAt === 'string' && raw.resetsAt) {
    const parsed = Date.parse(raw.resetsAt);
    resetsAt = Number.isFinite(parsed) ? parsed : null;
  }
  return {
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    total: num(raw.total),
    used: num(raw.used),
    reserved: num(raw.reserved),
    remaining: num(raw.remaining),
    resetsAt,
  };
}

function exhaustedMessage(allowance) {
  if (allowance && allowance.mode === 'reservation_weekly') {
    // Weekly allowance: push to buy; no reset day (2026-10-29 paywall).
    return "You've used your free downloads. Get unlimited access to keep downloading.";
  }
  return 'Free trial used up. Please purchase access to continue.';
}

async function trialAllowedResult(data, extra = {}) {
  if (data?.mode === 'paid' || data?.paid === true) {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
    return { ok: true, mode: 'paid', remaining: null };
  }
  const allowed = Boolean(data?.allowed);
  const remaining = Number(data?.remaining) || 0;
  // If this was the last free download, remaining will be 0 *after* consume.
  // We still allow this request, but future actions should be gated.
  await chrome.storage.local.set({ [storageKeys.activatedFlag]: allowed });
  if (!allowed) {
    await recordAccessErrorCode(sanitizeErrorCode(data?.reason) || 'TRIAL_EXHAUSTED');
    const allowance = normalizeAllowance(data?.allowance);
    const error = new Error(exhaustedMessage(allowance));
    error.code = 'TRIAL_EXHAUSTED';
    if (allowance) error.allowance = allowance;
    throw error;
  }
  await recordAccess({ state: 'trial', code: null });
  return { ok: true, mode: 'trial', remaining, ...extra };
}

const activeReservationHeartbeats = new Map();
const finalizedReservations = new Map();

function startReservationHeartbeat(access) {
  if (!access?.reservationId || activeReservationHeartbeats.has(access.reservationId)) return;
  const timer = setInterval(() => {
    void (async () => {
      const base = await trialRequestBase();
      if (!base) return;
      const res = await postTrial('/trial/heartbeat', { ...base, entitlement: access.entitlement || base.entitlement, reservationId: access.reservationId });
      if (res.status === 404 || res.status === 409) stopReservationHeartbeat(access.reservationId);
    })().catch(() => {});
  }, TRIAL_HEARTBEAT_INTERVAL_MS);
  if (timer && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  activeReservationHeartbeats.set(access.reservationId, timer);
}

// ---------------------------------------------------------------------------------------------
// Funnel telemetry: fire-and-forget, device-scoped, no PII (never URLs, titles, media ids, emails).
function funnelEventId() {
  const random =
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' && crypto.randomUUID()) ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `ev-${random}`.slice(0, 64);
}

async function funnelThrottled(event) {
  const interval = FUNNEL_THROTTLE_MS[event];
  if (!interval) return false;
  try {
    const data = await chrome.storage.local.get(FUNNEL_THROTTLE_KEY);
    const seen = (data && data[FUNNEL_THROTTLE_KEY]) || {};
    const last = Number(seen[event]) || 0;
    if (last && Date.now() - last < interval && last <= Date.now()) return true;
    await chrome.storage.local.set({ [FUNNEL_THROTTLE_KEY]: { ...seen, [event]: Date.now() } });
  } catch {}
  return false;
}

// Events are queued and sent together (at most 20 per request) a few seconds later, so a download
// path never waits on, or races, a telemetry request.
const FUNNEL_FLUSH_MS = 10 * 1000;
const FUNNEL_MAX_BATCH = 20;
const funnelQueue = [];
let funnelTimer = null;

async function queueFunnelEvent(event, extra = {}) {
  if (!FUNNEL_EVENTS.has(event) || typeof fetch !== 'function' || !AUTH_CONFIG.baseUrl) return { ok: false, skipped: true };
  const product = String(AUTH_CONFIG.entitlementName || '').trim().toLowerCase();
  if (!product) return { ok: false, skipped: true };
  if (await funnelThrottled(event)) return { ok: true, throttled: true };
  const record = { event, product, eventId: funnelEventId() };
  const version = appVersion();
  if (version) record.appVersion = version;
  record.channel = distributionChannel();
  if (extra && extra.source !== undefined && extra.source !== null) record.source = downloadSourceSlug(extra.source);
  if (event === 'download_failed' || event === 'auth_send_failed' || event === 'auth_verify_failed') {
    const code = String(extra?.errorCode || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
    if (code) record.errorCode = code;
  }
  funnelQueue.push(record);
  if (funnelQueue.length >= FUNNEL_MAX_BATCH) return flushFunnelEvents();
  if (!funnelTimer) {
    funnelTimer = setTimeout(() => {
      funnelTimer = null;
      void flushFunnelEvents().catch(() => {});
    }, FUNNEL_FLUSH_MS);
    if (funnelTimer && typeof funnelTimer === 'object' && typeof funnelTimer.unref === 'function') funnelTimer.unref();
  }
  return { ok: true, queued: true };
}

async function flushFunnelEvents() {
  if (funnelTimer) clearTimeout(funnelTimer);
  funnelTimer = null;
  const events = funnelQueue.splice(0, FUNNEL_MAX_BATCH);
  if (!events.length) return { ok: true, sent: 0 };
  const deviceId = await getOrCreateDeviceId(storageKeys);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), FUNNEL_TIMEOUT_MS) : null;
  try {
    const res = await fetch(new URL('/telemetry/events', AUTH_CONFIG.baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId, events }),
      keepalive: true,
      ...(controller ? { signal: controller.signal } : {}),
    });
    return { ok: res.ok, status: res.status, sent: events.length };
  } finally {
    if (timer) clearTimeout(timer);
    if (funnelQueue.length) void flushFunnelEvents().catch(() => {});
  }
}

// Paywall (2026-10-29, docs/plans/active/2026-10-29-trial-exhausted-paywall.md): a download the
// user started that is refused because the free downloads are used up opens the buy page in a new
// tab, at most once per 24 h per extension. Paid users, unknown access and signed-out users never
// get TRIAL_EXHAUSTED; automatic checks pass { paywall: false } (or automatic / background: true).
export const PAYWALL_REOPEN_MS = 24 * 60 * 60 * 1000;
export const PAYWALL_UTM = Object.freeze({ utm_source: 'extension', utm_medium: 'paywall', utm_campaign: 'trial_exhausted' });
const PAYWALL_OPENED_KEY = `${AUTH_CONFIG.storagePrefix}:paywallOpenedAt`;
// serp-auth accepts only its six funnel events, so the paywall reuses download_failed with its own code.
const PAYWALL_EVENT_CODE = 'trial_exhausted_paywall';
let paywallPending = null;

// SiteConfig.PRODUCT_URL with the paywall UTM. Other parameters are kept; the app's own
// utm_campaign moves to utm_content so the product stays attributable.
export function paywallUrl(productUrl) {
  try {
    const url = new URL(String(productUrl || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const campaign = url.searchParams.get('utm_campaign');
    if (campaign && campaign !== PAYWALL_UTM.utm_campaign && !url.searchParams.has('utm_content')) {
      url.searchParams.set('utm_content', campaign);
    }
    for (const [key, value] of Object.entries(PAYWALL_UTM)) url.searchParams.set(key, value);
    return url.toString();
  } catch {
    return null;
  }
}

async function openPaywallTab(context) {
  if (context && (context.paywall === false || context.automatic === true || context.background === true)) {
    return { opened: false, reason: 'automatic' };
  }
  if (typeof chrome === 'undefined' || !chrome.tabs || typeof chrome.tabs.create !== 'function') {
    return { opened: false, reason: 'no_tabs_api' };
  }
  const url = paywallUrl(globalThis.SiteConfig && globalThis.SiteConfig.PRODUCT_URL);
  if (!url) return { opened: false, reason: 'no_url' };
  const now = Date.now();
  const stored = await chrome.storage.local.get(PAYWALL_OPENED_KEY);
  const last = Number(stored && stored[PAYWALL_OPENED_KEY]) || 0;
  if (last && last <= now && now - last < PAYWALL_REOPEN_MS) return { opened: false, reason: 'throttled' };
  // Stamped before the tab opens, so a refusal racing this one (another worker wake) opens none.
  await chrome.storage.local.set({ [PAYWALL_OPENED_KEY]: now });
  try {
    await chrome.tabs.create({ url, active: true });
  } catch (err) {
    await chrome.storage.local.set({ [PAYWALL_OPENED_KEY]: last });
    return { opened: false, reason: 'tab_failed' };
  }
  void trackEvent('download_failed', { errorCode: PAYWALL_EVENT_CODE, source: downloadSourceSlug(context && context.downloadSource) });
  return { opened: true, url };
}

// Serialised, so the refusals of a bulk run open at most one tab. Never throws.
export function maybeOpenPaywall(context) {
  const run = (paywallPending || Promise.resolve())
    .then(() => openPaywallTab(context))
    .catch(() => ({ opened: false, reason: 'error' }));
  paywallPending = run;
  return run;
}

// Sign-in prompt (2026-12-01, docs/plans/active/2026-12-01-sign-in-required-download.md): a
// download refused because nobody is signed in reports download_failed (sign_in_required), and a
// download the user started opens the popup's sign-in screen with a notice. An open popup shows
// the notice itself; a browser that cannot open the popup gets the popup page in a tab.
export const SIGN_IN_REQUIRED_CODE = 'SIGN_IN_REQUIRED';
export const SIGN_IN_REQUIRED_EVENT_CODE = 'sign_in_required';
export const SIGN_IN_PROMPT_TTL_MS = 2 * 60 * 1000;
export const SIGN_IN_PROMPT_REOPEN_MS = 10 * 1000;
const SIGN_IN_PROMPT_KEY = `${AUTH_CONFIG.storagePrefix}:signInPrompt`;
let signInPromptPending = null;
let signInPromptOpenedAt = 0;

async function popupIsOpen() {
  try {
    if (!chrome.runtime || typeof chrome.runtime.getContexts !== 'function') return false;
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['POPUP'] });
    return Array.isArray(contexts) && contexts.length > 0;
  } catch {
    return false;
  }
}

async function openSignInPrompt(context) {
  if (context && (context.paywall === false || context.automatic === true || context.background === true)) {
    return { opened: false, reason: 'automatic' };
  }
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return { opened: false, reason: 'no_storage' };
  const now = Date.now();
  if (signInPromptOpenedAt && signInPromptOpenedAt <= now && now - signInPromptOpenedAt < SIGN_IN_PROMPT_REOPEN_MS) {
    return { opened: false, reason: 'throttled' };
  }
  signInPromptOpenedAt = now;
  await chrome.storage.local.set({ [SIGN_IN_PROMPT_KEY]: { at: now } });
  if (await popupIsOpen()) return { opened: false, reason: 'popup_open' };
  try {
    if (chrome.action && typeof chrome.action.openPopup === 'function') {
      await chrome.action.openPopup();
      return { opened: true, via: 'popup' };
    }
  } catch {}
  try {
    const page = chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest()?.action?.default_popup;
    if (page && chrome.tabs && typeof chrome.tabs.create === 'function') {
      await chrome.tabs.create({ url: chrome.runtime.getURL(page), active: true });
      return { opened: true, via: 'tab' };
    }
  } catch {}
  return { opened: false, reason: 'no_popup' };
}

// Serialised, so the refusals of a bulk run open at most one prompt. Never throws.
export function maybeOpenSignInPrompt(context) {
  const run = (signInPromptPending || Promise.resolve())
    .then(() => openSignInPrompt(context))
    .catch(() => ({ opened: false, reason: 'error' }));
  signInPromptPending = run;
  return run;
}

// The popup's sign-in screen: a fresh prompt, once (the key is removed).
async function consumeSignInPrompt() {
  try {
    const stored = await chrome.storage.local.get(SIGN_IN_PROMPT_KEY);
    const at = Number(stored && stored[SIGN_IN_PROMPT_KEY] && stored[SIGN_IN_PROMPT_KEY].at) || 0;
    if (!at) return null;
    await chrome.storage.local.remove(SIGN_IN_PROMPT_KEY);
    const age = Date.now() - at;
    return age >= 0 && age < SIGN_IN_PROMPT_TTL_MS ? { at } : null;
  } catch {
    return null;
  }
}

function signInRequired(err, context) {
  try {
    if (err && typeof err === 'object' && !err.code) err.code = SIGN_IN_REQUIRED_CODE;
  } catch {}
  void trackEvent('download_failed', { errorCode: SIGN_IN_REQUIRED_EVENT_CODE, source: downloadSourceSlug(context && context.downloadSource) });
  void maybeOpenSignInPrompt(context);
  return err;
}

// Never awaited by download paths and never throws.
function trackEvent(event, extra) {
  try {
    return queueFunnelEvent(event, extra).catch(() => ({ ok: false }));
  } catch {
    return Promise.resolve({ ok: false });
  }
}

function flushEvents() {
  try {
    return flushFunnelEvents().catch(() => ({ ok: false }));
  } catch {
    return Promise.resolve({ ok: false });
  }
}

function isServiceWorkerContext() {
  try {
    return typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope;
  } catch {
    return false;
  }
}

// installed / signed_in come from the background service worker only, so popups never double them.
function registerFunnelListeners() {
  if (!isServiceWorkerContext() || globalThis.__serpFunnelListeners) return;
  globalThis.__serpFunnelListeners = true;
  try {
    chrome.runtime?.onInstalled?.addListener((details) => {
      if (details && details.reason === 'install') void trackEvent('installed');
    });
  } catch {}
  try {
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !changes) return;
      const change = changes[storageKeys.sessionToken];
      if (change && change.newValue && !change.oldValue) void trackEvent('signed_in');
    });
  } catch {}
}

registerFunnelListeners();

// A restarted service worker keeps an in-flight reservation alive (trial-reservation.js recovery).
function resumeDownloadAccess(access) {
  startReservationHeartbeat(access);
}

function stopAllReservationHeartbeats() {
  for (const reservationId of [...activeReservationHeartbeats.keys()]) stopReservationHeartbeat(reservationId);
}

function stopReservationHeartbeat(reservationId) {
  const timer = activeReservationHeartbeats.get(reservationId);
  if (timer) clearInterval(timer);
  activeReservationHeartbeats.delete(reservationId);
}

// Spend (legacy) or reserve (reservation protocol) one free download.
// context.reservation === true advertises that the caller will commit/release; only then is the
// trialProtocol flag sent. Old servers ignore the flag, and a server without an enabled policy
// answers the flagged consume exactly like the legacy consume.
async function startTrialDownload(context = {}) {
  const base = await trialRequestBase();
  if (!base) throw new Error('Please sign in to start your free trial.');

  if (context?.reservation !== true) {
    // Legacy consume (every legacy background today). Keep forwarding the download intent the
    // backgrounds already pass so server-side idempotency keeps working.
    const trialContext = context && typeof context === 'object' ? context : {};
    const downloadIntentId = trialContext.downloadIntentId || trialContext.intentId || null;
    const assetKey = trialContext.assetKey || null;
    const consumed = await trialConsume({
      baseUrl: AUTH_CONFIG.baseUrl,
      ...base,
      downloadIntentId,
      assetKey,
      operationType: trialContext.operationType || trialContext.action || null,
      metadata: trialContext.metadata || null,
    });
    return trialAllowedResult(consumed, { downloadIntentId, assetKey });
  }

  // The flagged consume is the legacy consume when the server has no reservation policy, so it
  // carries the same download intent fields: server-side idempotency must not depend on the flag.
  const intentFields = {};
  const legacyIntentId = context.downloadIntentId || context.intentId || null;
  if (legacyIntentId) intentFields.downloadIntentId = String(legacyIntentId);
  if (context.assetKey) intentFields.assetKey = String(context.assetKey);
  if (context.operationType || context.action) intentFields.operationType = String(context.operationType || context.action);
  if (context.metadata && typeof context.metadata === 'object') intentFields.metadata = context.metadata;
  let res = await postTrial('/trial/consume', { ...base, ...intentFields, trialProtocol: TRIAL_RESERVATION_PROTOCOL });
  if (!(res.status === 409 && res.data?.error === 'USE_RESERVATION_PROTOCOL')) {
    if (!res.ok) throw trialHttpError('Trial consume', res);
    return trialAllowedResult(res.data, { downloadIntentId: intentFields.downloadIntentId || null, assetKey: intentFields.assetKey || null });
  }

  const downloadIntentId = sanitizeIntentId(context.downloadIntentId || context.intentId) || createIntentId();
  const reserveBody = {
    ...base,
    trialProtocol: TRIAL_RESERVATION_PROTOCOL,
    downloadIntentId,
    operationType: String(context.operationType || 'download').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 40) || 'download',
  };
  if (context.assetKey) reserveBody.assetKey = String(context.assetKey).slice(0, 512);
  const version = appVersion();
  if (version) reserveBody.metadata = { appVersion: version };
  res = await postTrial('/trial/reserve', reserveBody);
  if (res.status === 409 && res.data?.error === 'WEEKLY_POLICY_DISABLED') {
    // The policy was switched off between the two calls: fall back to the legacy counter.
    const legacy = await postTrial('/trial/consume', { ...base, ...intentFields });
    if (!legacy.ok) throw trialHttpError('Trial consume', legacy);
    return trialAllowedResult(legacy.data);
  }
  if (!res.ok) throw trialHttpError('Trial reserve', res);
  if (!res.data?.reservationId || res.data?.mode === 'paid') return trialAllowedResult(res.data);
  const result = await trialAllowedResult(res.data, {
    reservationId: String(res.data.reservationId),
    downloadIntentId: res.data.downloadIntentId || downloadIntentId,
    leaseExpiresAt: res.data.leaseExpiresAt || null,
    entitlement: base.entitlement,
  });
  startReservationHeartbeat(result);
  return result;
}

// Commit a reservation on a confirmed save, release it on error or cancel. No-op for paid and
// legacy-consumed downloads. Never throws: an unsettled reservation expires server-side.
async function finalizeDownloadAccess(access, action, reason) {
  const reservationId = access?.reservationId ? String(access.reservationId) : '';
  if (!reservationId) return { ok: true, skipped: true };
  const desired = action === 'commit' ? 'commit' : 'release';
  if (finalizedReservations.has(reservationId)) {
    return { ok: true, idempotent: true, state: finalizedReservations.get(reservationId) };
  }
  stopReservationHeartbeat(reservationId);
  const finalReason = FINALIZATION_REASONS.has(reason) ? reason : desired === 'commit' ? 'download_succeeded' : 'download_failed';
  const base = await trialRequestBase().catch(() => null);
  if (!base) return { ok: false, error: 'NOT_SIGNED_IN' };
  const body = { ...base, entitlement: access.entitlement || base.entitlement, reservationId, reason: finalReason };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await postTrial(`/trial/${desired}`, body);
      if (res.ok) {
        const state = desired === 'commit' ? 'committed' : 'released';
        finalizedReservations.set(reservationId, state);
        authTelemetryLog('auth.trial.reservation.finalized', { action: desired, reason: finalReason, ctx: AUTH_CONFIG.storagePrefix });
        return { ok: true, state };
      }
      if (res.status !== 408 && res.status !== 429 && res.status < 500) {
        finalizedReservations.set(reservationId, res.data?.state || 'conflict');
        return { ok: false, status: res.status, error: res.data?.error || null };
      }
    } catch {}
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  authTelemetryLog('auth.trial.reservation.finalize_failed', { action: desired, ctx: AUTH_CONFIG.storagePrefix });
  return { ok: false, error: 'FINALIZE_FAILED' };
}

function statusFromAccess(access, stored, extra = {}) {
  return {
    isActivated: false,
    mode: 'none',
    remaining: null,
    licenseKey: null,
    email: stored?.email || null,
    signedIn: Boolean(stored?.sessionToken),
    errorCode: access?.code || null,
    ...extra,
  };
}

async function checkActivationStatus() {
  const access = await resolveAccessSafely();
  const stored = await readStoredAuth(storageKeys).catch(() => ({}));
  if (access.state === 'paid') {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
    return statusFromAccess(access, stored, { isActivated: true, mode: 'paid' });
  }
  if (access.state === 'unknown') {
    // Do not fall back to the trial UI or the OTP screen: we simply cannot confirm right now.
    return statusFromAccess(access, stored, {
      isActivated: true,
      mode: 'unknown',
      accessUnknown: true,
      graceActive: Boolean(access.graceActive),
    });
  }
  if (!stored.sessionToken) {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
    return statusFromAccess(access, stored);
  }

  try {
    const trial = await withTimeout('Trial status', () => getTrialStatus());
    if (trial?.mode === 'paid' || trial?.paid === true) {
      await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
      return statusFromAccess(access, stored, { isActivated: true, mode: 'paid', errorCode: null });
    }
    const remaining = Number(trial?.remaining) || 0;
    const ok = Boolean(trial?.ok) && remaining > 0;
    const allowance = normalizeAllowance(trial?.allowance);
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: ok });
    const mode = ok ? 'trial' : trial?.ok ? 'trial_exhausted' : 'none';
    await recordAccess({ state: ok ? 'trial' : 'none', code: mode === 'trial_exhausted' ? 'TRIAL_EXHAUSTED' : access.code || null });
    return statusFromAccess(access, stored, {
      isActivated: ok,
      mode,
      remaining,
      allowance,
      errorCode: mode === 'trial_exhausted' ? 'TRIAL_EXHAUSTED' : access.code || null,
    });
  } catch (err) {
    const failure = classifyAuthFailure(err);
    if (failure.kind === 'transient') {
      await recordAccess({ state: 'unknown', code: failure.code });
      return statusFromAccess(access, stored, {
        isActivated: true,
        mode: 'unknown',
        accessUnknown: true,
        graceActive: false,
        errorCode: failure.code,
      });
    }
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
    return statusFromAccess(access, stored, { errorCode: failure.code });
  }
}

async function ensureDownloadAccess(context = {}) {
  void trackEvent('download_attempted', { source: downloadSourceSlug(context && context.downloadSource) });
  // Prefer entitlement check first (paid users should never consume trial).
  const access = await resolveAccessSafely({ timeoutMs: AUTH_ACCESS_TIMEOUT_MS });
  if (access.state === 'paid') {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
    return { ok: true, mode: 'paid', remaining: null };
  }
  if (access.state === 'unknown') {
    authTelemetryLog('auth.download.access.unknown', { code: access.code, graceActive: Boolean(access.graceActive), ctx: AUTH_CONFIG.storagePrefix });
    // Never spend or reserve a trial while access is unknown.
    if (access.graceActive) return { ok: true, mode: 'paid-grace', remaining: null, accessUnknown: true };
    throw accessUnknownError(access.code);
  }

  try {
    return await withTimeout('Trial access', () => startTrialDownload(context));
  } catch (err) {
    if (err?.code === 'TRIAL_EXHAUSTED') throw err;
    if (/sign in/i.test(String(err?.message || ''))) throw signInRequired(err, context);
    const failure = classifyAuthFailure(err);
    authTelemetryLog('auth.download.trial.error', { kind: failure.kind, code: failure.code, ctx: AUTH_CONFIG.storagePrefix });
    if (failure.kind === 'transient') {
      await recordAccess({ state: 'unknown', code: failure.code });
      throw accessUnknownError(failure.code);
    }
    await recordAccessErrorCode(failure.code);
    throw err;
  }
}

// The download gate the background calls: a used-up trial also opens the buy page (see above).
async function ensureDownloadAccessWithPaywall(context = {}) {
  try {
    return withDownloadSource(await ensureDownloadAccess(context), context);
  } catch (err) {
    if (err && err.code === 'TRIAL_EXHAUSTED') void maybeOpenPaywall(context);
    throw err;
  }
}

// "OTP request failed (429): {...\"retryAfterSeconds\":40}" -> 40 (serp-auth rate-limit body).
export function retryAfterFromError(err) {
  const direct = Number(err && err.retryAfterSeconds);
  if (direct > 0) return Math.ceil(direct);
  const match = String((err && err.message) || '').match(/"retryAfterSeconds"\s*:\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

function productSlug() {
  const config = globalThis.SiteConfig || {};
  if (config.PRODUCT_SLUG) return String(config.PRODUCT_SLUG);
  try {
    const segment = new URL(String(config.PRODUCT_URL || '')).pathname.split('/').filter(Boolean).pop();
    if (segment) return segment;
  } catch {}
  return null;
}

// Context for the support deep link. Never includes the email, tokens or device id.
async function getSupportContext() {
  const diagnostics = await readAccessDiagnostics();
  const mode = ['paid', 'trial', 'unknown', 'none'].includes(diagnostics?.mode) ? diagnostics.mode : null;
  return {
    product: productSlug(),
    entitlement: AUTH_CONFIG.entitlementName || null,
    version: appVersion(),
    access: mode,
    errorCode: diagnostics?.code || null,
  };
}

const Auth = {
  requestCode: async (email) => {
    if (!email) throw new Error('Email is required');
    authTelemetryLog('auth.otp.request', { email, ctx: AUTH_CONFIG.storagePrefix });
    try {
      const sent = await requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email });
      authTelemetryLog('auth.otp.sent', { email, ctx: AUTH_CONFIG.storagePrefix });
      // Truthy like the former `true`; the resend wait is the server's when it sends one.
      const wait = Number(sent && sent.retryAfterSeconds);
      return { ok: true, retryAfterSeconds: wait > 0 ? Math.ceil(wait) : OTP_RESEND_DEFAULT_SECONDS };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      authTelemetryLog('auth.otp.error', { email, error: message, ctx: AUTH_CONFIG.storagePrefix });
      const wait = retryAfterFromError(err);
      if (wait && err && typeof err === 'object') err.retryAfterSeconds = wait;
      throw err;
    }
  },
  activate: async ({ email, code }) => {
    if (!email || !code) throw new Error('Email and code are required');
    return login(email, code, storageKeys);
  },
  // Signed in already as this email: get access back without sending a new code.
  resumeSession: (email) => resumeStoredSession(email, storageKeys),
  activateLicense: async (licenseKey, email) => {
    if (!email) return { success: false, error: 'Email is required' };
    if (!licenseKey) {
      await requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email });
      return { success: false, error: 'Code sent. Please enter the verification code.' };
    }
    try {
      const res = await login(email, licenseKey, storageKeys);
      const entitled = hasAnyEntitlement(
        res.entitlements || res.token,
        AUTH_CONFIG.entitlementName,
        AUTH_CONFIG.entitlementAliases
      );
      if (!entitled) {
        await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
        return { success: false, error: `This email does not have access to ${authSiteName}.` };
      }
      await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
      return { success: true };
    } catch (err) {
      return { success: false, error: err?.message || 'Activation failed' };
    }
  },
  hasEntitlement: async (scope) => {
    const res = await checkEntitlement(
      scope || resolveEntitlementNames(AUTH_CONFIG.entitlementName, AUTH_CONFIG.entitlementAliases),
      storageKeys
    );
    return Boolean(res.ok);
  },
  checkActivation: () => checkActivationStatus(),
  checkActivationStatus: () => checkActivationStatus(),
  ensureDownloadAccess: (context = {}) => ensureDownloadAccessWithPaywall(context),
  finalizeDownloadAccess: (access, action, reason) => finalizeDownloadAccess(access, action, reason),
  resumeDownloadAccess: (access) => resumeDownloadAccess(access),
  trackEvent: (event, extra) => trackEvent(event, extra),
  flushEvents: () => flushEvents(),
  consumeSignInPrompt: () => consumeSignInPrompt(),
  signInPromptKey: SIGN_IN_PROMPT_KEY,
  getSupportContext: () => getSupportContext(),
  getSignedInState: () => getSignedInState(),
  signOut: () => signOut(),
  deactivate: async () => {
    try {
      await chrome.storage.local.remove([...Object.values(storageKeys), ACCESS_DIAGNOSTICS_KEY]);
    } catch {}
  },
  registerAuthMessageListener: () => registerAuthMessageListener(storageKeys),
  telemetryDump: () => authTelemetryDump(),
  telemetryClear: () => authTelemetryClear(),
  storageKeys,
  config: AUTH_CONFIG,
  accessUnknownGraceMs: ACCESS_UNKNOWN_GRACE_MS,
};

globalThis.Auth = Auth;

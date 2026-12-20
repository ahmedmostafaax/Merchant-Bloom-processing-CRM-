import { logWarn } from './log.js';

/**
 * Error notifications without a paid service: if ERROR_WEBHOOK_URL is set (Slack, Discord, a
 * self-hosted endpoint, anything that takes a JSON POST), a 5xx is posted there once. Unset, the
 * hook is inert and the structured log line is the record.
 *
 * Deliberately modest: a hard 5 second timeout, no retries, a cap per process per minute so a
 * failing endpoint cannot turn one bug into a request storm, and it never throws into the request.
 */
const MAX_PER_MINUTE = 20;
const hits = [];

function overBudget(now) {
  while (hits.length && now - hits[0] > 60_000) hits.shift();
  if (hits.length >= MAX_PER_MINUTE) return true;
  hits.push(now);
  return false;
}

export function errorHookConfigured(env = process.env) {
  return Boolean(String(env.ERROR_WEBHOOK_URL || '').trim());
}

export async function notifyError(payload, env = process.env) {
  const url = String(env.ERROR_WEBHOOK_URL || '').trim();
  if (!url) return { sent: false, reason: 'not configured' };
  if (overBudget(Date.now())) return { sent: false, reason: 'rate limited' };

  const body = JSON.stringify({
    text: `[${payload.environment || 'unknown'}] ${payload.status} ${payload.method} ${payload.path}: ${payload.message}`,
    service: payload.service,
    version: payload.version,
    commit: payload.commit,
    request_id: payload.request_id,
    status: payload.status,
    method: payload.method,
    path: payload.path,
    message: payload.message,
    user_id: payload.user_id || null,
    at: new Date().toISOString(),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: controller.signal,
    });
    if (!res.ok) {
      logWarn('error webhook rejected the notification', { status: res.status });
      return { sent: false, reason: `endpoint returned ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    logWarn('error webhook failed', { error: err.message });
    return { sent: false, reason: err.message };
  } finally {
    clearTimeout(timer);
  }
}

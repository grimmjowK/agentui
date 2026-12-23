import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_EXPIRED_EVENT,
  AUTH_TOKEN_REFRESHED_EVENT,
  applyRefreshedToken,
  authenticatedFetch,
} from './api.js';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

describe('api token refresh and auth expiry handling', () => {
  const storage = new Map<string, string>();
  const dispatchedEvents: Array<{ type: string; detail?: unknown }> = [];
  const originalLocalStorage = globalThis.localStorage;
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    storage.clear();
    dispatchedEvents.length = 0;

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, String(value));
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
    });

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        dispatchEvent: (event: Event) => {
          dispatchedEvents.push({
            type: event.type,
            detail: (event as CustomEvent).detail,
          });
          return true;
        },
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalLocalStorage,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
    });
    globalThis.fetch = originalFetch;
  });

  it('rejects already-expired refreshed tokens', () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = makeJwt({ userId: 1, iat: now - 7 * 86400, exp: now - 60 });
    const fresh = makeJwt({ userId: 1, iat: now, exp: now + 7 * 86400 });
    storage.set('auth-token', fresh);

    const applied = applyRefreshedToken(expired);

    assert.equal(applied, false);
    assert.equal(storage.get('auth-token'), fresh);
    assert.equal(dispatchedEvents.length, 0);
  });

  it('rejects older refreshed tokens that would downgrade the current token', () => {
    const now = Math.floor(Date.now() / 1000);
    const current = makeJwt({ userId: 1, iat: now, exp: now + 7 * 86400 });
    const older = makeJwt({ userId: 1, iat: now - 3600, exp: now + 7 * 86400 - 3600 });
    storage.set('auth-token', current);

    const applied = applyRefreshedToken(older);

    assert.equal(applied, false);
    assert.equal(storage.get('auth-token'), current);
    assert.equal(dispatchedEvents.length, 0);
  });

  it('applies newer refreshed tokens and dispatches refresh event', () => {
    const now = Math.floor(Date.now() / 1000);
    const current = makeJwt({ userId: 1, iat: now - 4 * 86400, exp: now + 3 * 86400 });
    const newer = makeJwt({ userId: 1, iat: now, exp: now + 7 * 86400 });
    storage.set('auth-token', current);

    const applied = applyRefreshedToken(newer);

    assert.equal(applied, true);
    assert.equal(storage.get('auth-token'), newer);
    assert.deepEqual(dispatchedEvents, [
      { type: AUTH_TOKEN_REFRESHED_EVENT, detail: { token: newer } },
    ]);
  });

  it('uses cache: no-store and dispatches auth-expired on 401 for the active token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = makeJwt({ userId: 1, iat: now - 7 * 86400, exp: now - 10 });
    storage.set('auth-token', expired);

    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return new Response(JSON.stringify({ error: 'Invalid or expired token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const response = await authenticatedFetch('/api/projects');

    assert.equal(response.status, 401);
    assert.equal(capturedInit?.cache, 'no-store');
    assert.deepEqual(dispatchedEvents, [{ type: AUTH_EXPIRED_EVENT, detail: null }]);
  });

  it('does not dispatch auth-expired if a newer login replaced the token while the request was in flight', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = makeJwt({ userId: 1, iat: now - 7 * 86400, exp: now - 10 });
    const fresh = makeJwt({ userId: 1, iat: now, exp: now + 7 * 86400 });
    storage.set('auth-token', expired);

    globalThis.fetch = (async () => {
      // Simulate user logging in with a fresh token before this old request finishes
      storage.set('auth-token', fresh);
      return new Response(JSON.stringify({ error: 'Invalid or expired token' }), {
        status: 401,
      });
    }) as typeof fetch;

    await authenticatedFetch('/api/projects');

    assert.equal(dispatchedEvents.length, 0);
    assert.equal(storage.get('auth-token'), fresh);
  });

  it('rejects malformed or exp-less refreshed tokens', () => {
    const now = Math.floor(Date.now() / 1000);
    const current = makeJwt({ userId: 1, iat: now, exp: now + 7 * 86400 });
    const withoutExp = makeJwt({ userId: 1, iat: now });
    storage.set('auth-token', current);

    assert.equal(applyRefreshedToken('not-a-jwt'), false);
    assert.equal(applyRefreshedToken(withoutExp), false);
    assert.equal(storage.get('auth-token'), current);
    assert.equal(dispatchedEvents.length, 0);
  });

  it('does not resurrect a logged-out session when an in-flight request returns X-Refreshed-Token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const oldToken = makeJwt({ userId: 1, iat: now - 4 * 86400, exp: now + 3 * 86400 });
    const refreshed = makeJwt({ userId: 1, iat: now, exp: now + 7 * 86400 });
    storage.set('auth-token', oldToken);

    globalThis.fetch = (async () => {
      // Simulate user logging out while the request is in flight
      storage.delete('auth-token');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'X-Refreshed-Token': refreshed },
      });
    }) as typeof fetch;

    await authenticatedFetch('/api/projects');

    assert.equal(storage.get('auth-token'), undefined);
    assert.equal(dispatchedEvents.length, 0);
  });
});

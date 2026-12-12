import { pause } from './api';
import { ACCOUNTS, BUILT_IN_ID, KEY, MOCK, REDIRECT, SCOPES } from './config';
import { LS } from './util';

interface StoredToken { access: string; refresh?: string; exp: number }
interface TokenResponse { access_token: string; refresh_token?: string; expires_in: number; error?: string; error_description?: string }

export class SignedOutError extends Error {
    readonly signedOut = true;
}

const b64url = (buf: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const randStr = (n: number) => {
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    return b64url(a).slice(0, n);
};

export const getClientId = () => (MOCK ? 'mock' : BUILT_IN_ID || LS.get<string | null>(KEY.clientId, null));
export const setClientId = (id: string) => LS.set(KEY.clientId, id);
export const hasToken = () => MOCK || !!LS.get<StoredToken | null>(KEY.token, null);
export const signOut = () => LS.del(KEY.token);

/** The Siri shortcut only reads what's playing and adds it to a playlist, so its sign-in can do no more. */
const SIRI_SCOPES = 'user-read-playback-state playlist-modify-private';
const SIRI = 'siri-';

/**
 * Starts the Authorization Code + PKCE flow by redirecting to Spotify. `forSiri` gets a separate
 * sign-in for the Siri shortcut: refresh tokens are single-use, so it can't share this browser's.
 */
export async function login(forSiri = false): Promise<void> {
    if (MOCK) { location.reload(); return; }
    const clientId = getClientId();
    if (!clientId) throw new Error('Missing Client ID');
    const verifier = randStr(64);
    const state = (forSiri ? SIRI : '') + randStr(16);
    LS.set(KEY.verifier, verifier);
    LS.set(KEY.state, state);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    location.href = `${ACCOUNTS}/authorize?` + new URLSearchParams({
        response_type: 'code', client_id: clientId, scope: forSiri ? SIRI_SCOPES : SCOPES, redirect_uri: REDIRECT,
        code_challenge_method: 'S256', code_challenge: challenge, state
    });
}

/**
 * Completes sign-in if the page was opened by Spotify's redirect. A Siri sign-in isn't saved:
 * its refresh token is returned, for the shortcut. Otherwise returns null.
 */
export async function handleRedirect(): Promise<string | null> {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return null;
    history.replaceState(null, '', REDIRECT);
    const state = LS.get<string | null>(KEY.state, null);
    const verifier = LS.get<string>(KEY.verifier, '');
    // Single-use: gone whether this sign-in works or not.
    LS.del(KEY.verifier);
    LS.del(KEY.state);
    if (q.get('error')) throw new Error(`Spotify sign-in did not finish (${q.get('error')}).`);
    if (!state || q.get('state') !== state) throw new Error('Sign-in check failed. Connect again.');

    const r = await fetch(`${ACCOUNTS}/api/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: q.get('code') ?? '',
            redirect_uri: REDIRECT,
            client_id: getClientId() ?? '',
            code_verifier: verifier
        })
    });
    const j = (await r.json().catch(() => ({}))) as Partial<TokenResponse>;
    if (!r.ok || !j.access_token) {
        throw new Error(`Spotify refused the sign-in: ${j.error_description || j.error || r.status}. Check the Redirect URI and user list in your app settings.`);
    }
    if (state.startsWith(SIRI)) {
        if (!j.refresh_token) throw new Error('Spotify sent no refresh token for the shortcut. Try again.');
        return j.refresh_token;
    }
    saveToken(j as TokenResponse);
    return null;
}

function saveToken(t: TokenResponse): void {
    const old = LS.get<Partial<StoredToken>>(KEY.token, {});
    LS.set(KEY.token, {
        access: t.access_token,
        refresh: t.refresh_token || old.refresh,
        exp: Date.now() + (t.expires_in - 60) * 1000
    } satisfies StoredToken);
}

let refreshing: Promise<void> | null = null;

/** Returns a valid access token, refreshing it when expired (or when `force` is true). */
export async function getToken(force = false): Promise<string> {
    if (MOCK) return 'mock-token';
    const t = LS.get<StoredToken | null>(KEY.token, null);
    if (!t) throw new SignedOutError('Signed out');
    if (!force && Date.now() < t.exp) return t.access;

    // One tab at a time: refresh tokens are single-use, so two tabs sending the same one would sign one out.
    const oneTab = async (f: () => Promise<void>) => { if (navigator.locks) await navigator.locks.request('cullture-token', f); else await f(); };
    refreshing ??= oneTab(async () => {
        // Another tab may have refreshed while this one waited for the lock.
        const now = LS.get<StoredToken | null>(KEY.token, null);
        if (!now) throw new SignedOutError('Signed out');
        if (now.refresh !== t.refresh || (!force && Date.now() < now.exp)) return;
        const r = await fetch(`${ACCOUNTS}/api/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh ?? '', client_id: getClientId() ?? '' })
        });
        if (!r.ok) {
            // Another tab refreshed first, which used up this refresh token: use the token it saved.
            if (LS.get<StoredToken | null>(KEY.token, null)?.refresh !== t.refresh) return;
            // Spotify being busy isn't a sign-out; only a refused refresh token is.
            if (r.status === 429) throw pause(); // or every request would try another refresh
            if (r.status >= 500) throw new Error('Spotify sign-in is busy. Try again in a moment.');
            LS.del(KEY.token);
            throw new SignedOutError('Your Spotify session expired. Connect again.');
        }
        saveToken((await r.json()) as TokenResponse);
    }).finally(() => { refreshing = null; });

    await refreshing;
    const fresh = LS.get<StoredToken | null>(KEY.token, null);
    if (!fresh) throw new SignedOutError('Signed out');
    return fresh.access;
}

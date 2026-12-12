import { API, KEY } from './config';
import { getToken } from './auth';
import { toast } from './toast';
import { LS, sleep } from './util';

export class SpotifyError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
}

interface ApiOpts {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: unknown;
    query?: Record<string, string | number>;
    /** A button press: never waits for the request budget, since a play or skip landing late is worse than one extra request. */
    urgent?: boolean;
}

// Spotify counts requests over a rolling 30 s window; 20 per tab keeps a couple of open tabs well under it.
const BUDGET = 20;
const WINDOW = 30_000;
const sent: number[] = [];
/** After this long without a 429, the next pause starts short again. */
const CALM = 15 * 60_000;
/** 60 s × 2⁶ passes the hour cap: the longest pause. */
const MAX_STEP = 6;
/** This tab's copy of the pause, only when localStorage can't be written (full, or blocked): otherwise another tab couldn't end it. */
let memUntil = 0;
/** When the request that started the pause was sent: a success sent after it means Spotify is answering again. */
let memFrom = 0;
const pauseFrom = () => Math.max(memFrom, LS.get(KEY.pauseFrom, 0));
const lastUntil = () => Math.max(memUntil, LS.get(KEY.pausedUntil, 0));

/** When the pause after a 429 ends, or 0. Kept in localStorage so every open tab stops together. */
export const pausedUntil = (): number => { const t = lastUntil(); return t > Date.now() ? t : 0; };

const resumes = (until: number) => `Cullture has paused talking to it until ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
/** Says which kind of pause it is, so every error during it (in every tab) tells the user the same. */
const pausedError = (until: number) => new SpotifyError(`${LS.get(KEY.pauseQuota, false)
    ? 'Spotify says Cullture has used up its request quota, which can take many hours to reset.'
    : 'Spotify is limiting requests.'} ${resumes(until)}`, 429);

/** Waits for a free slot in this tab's budget and claims it; throws instead while requests are paused. */
async function slot(urgent?: boolean): Promise<void> {
    for (;;) {
        const until = pausedUntil();
        if (until) throw pausedError(until);
        const now = Date.now();
        if (sent.at(-1)! > now) sent.length = 0; // the clock was set back: waiting for it would stall requests for as long
        while (sent.length && sent[0] <= now - WINDOW) sent.shift();
        if (urgent || sent.length < BUDGET) { sent.push(now); return; }
        await sleep(sent[0] + WINDOW - now);
    }
}

/**
 * Starts the shared pause after a 429 and returns the error to throw. Spotify doesn't expose
 * Retry-After to pages, so the length is a guess: 60 s, doubling with each 429 up to an hour.
 * `quota`: Spotify says the app's quota is used up, a lockout of many hours: go straight to the hour.
 */
export function pause(quota = false, sentAt = Date.now()): SpotifyError {
    const existing = pausedUntil();
    // Other requests already in flight when the pause began: don't escalate or toast again for each.
    if (existing && !quota) return pausedError(existing);
    // Not reset by a success: one request getting through between 429s would keep every pause at a minute.
    const step = quota ? MAX_STEP : Date.now() - lastUntil() > CALM ? 0 : LS.get(KEY.pauseStep, 0);
    const until = Math.max(existing, Date.now() + Math.min(60 * 2 ** step, 3600) * 1000);
    LS.set(KEY.pauseStep, Math.min(step + 1, MAX_STEP));
    LS.set(KEY.pausedUntil, until, () => { memUntil = until; });
    LS.set(KEY.pauseFrom, sentAt, () => { memFrom = sentAt; });
    if (until > existing) LS.set(KEY.pauseQuota, quota);
    const err = pausedError(until);
    if (until > existing) toast(err.message);
    return err;
}

/**
 * Calls the Spotify Web API. Accepts a path ("/me") or a full URL (Spotify's `next` links).
 * Refreshes the token once on 401, retries brief 5xx errors (except POST, which isn't safe to repeat).
 * A 429 pauses every request from every tab (see pause): hammering a limited app gets it locked out for hours.
 */
export async function api<T = unknown>(path: string, { method = 'GET', body, query, urgent }: ApiOpts = {}): Promise<T> {
    let url = path.startsWith('http') ? path : API + path;
    if (query) {
        const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
        url += (url.includes('?') ? '&' : '?') + qs;
    }
    let refreshed = false;
    let force = false;
    // Ends by returning or throwing: one 401 retry and two 5xx retries at most.
    for (let i = 0; ; i++) {
        await slot(urgent);
        const sentAt = Date.now();
        const tok = await getToken(force);
        force = false;
        const payload = body === undefined ? undefined : JSON.stringify(body);
        // In test mode the simulated server answers instead; the import is dropped from normal builds.
        const r = __MOCK__
            ? await (await import('./mock/server')).mockFetch(method, url, payload)
            : await fetch(url, {
                method,
                body: payload,
                headers: { Authorization: 'Bearer ' + tok, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) }
            });
        if (r.status === 401 && !refreshed) { refreshed = force = true; continue; }
        // The body says which: a brief rate limit, or "reason": "QUOTA_EXCEEDED" for the long lockout.
        if (r.status === 429) throw pause((await r.text().catch(() => '')).includes('QUOTA_EXCEEDED'), sentAt);
        // Spotify answered a request sent after the one it refused: the limit is over, so end the pause now.
        // Not a request already in flight before it, which says nothing. Ends at now, not 0, so the next pause still escalates.
        if (r.ok && pausedUntil() && sentAt > pauseFrom()) {
            const now = Date.now();
            memUntil = 0;
            LS.set(KEY.pausedUntil, now, () => { memUntil = now; });
        }
        // Not POST: Spotify often answers 5xx to a request it carried out, and a repeat would queue or skip twice.
        if (r.status >= 500 && i < 2 && method !== 'POST') { await sleep(700); continue; }
        if (!r.ok) {
            let msg = '';
            try { const j = await r.json(); msg = j.error?.message || j.error_description || ''; } catch { /* no body */ }
            throw new SpotifyError(msg || `Spotify returned ${r.status}`, r.status);
        }
        const txt = await r.text();
        try { return (txt ? JSON.parse(txt) : null) as T; } catch { return null as T; }
    }
}

export const statusOf = (e: unknown): number | undefined => (e instanceof SpotifyError ? e.status : undefined);
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

import './styles.css';
import { messageOf } from './api';
import { SignedOutError, getClientId, handleRedirect, hasToken, login, setClientId, signOut } from './auth';
import { BUILT_IN_ID, KEY, MOCK, REDIRECT } from './config';
import { closeStats, openStats, pickArtist, placeTip, renderStats, setLook, setRankBy, setScope, tip } from './dashboard';
import { exportRatings, importRatings, openCull, refreshCull, removeTracks, reviewCull, cullIds, saveKeepers } from './cull';
import { clickSelect, renderBulk, renderList, renderSummary, reshuffle, resumeTarget, showMore, syncSelDom, toggleSel, updateBarSpace, updateRow } from './list';
import {
    followSpotify, goNext, goPrev, loadSDK, loopIfWaiting, playSong, prefsChanged, rateCurrent, ratingsChanged, renderDeck, seekBy, seekToFraction, setDragging, toggleTagCurrent, togglePlay
} from './player';
import { S, flushRatings, hasTag, onRatingsEdited, rOf, reloadRatings, saveOpts, setRating, setTag } from './state';
import { nextTagFilter, TAGS, type TagKey, tagDef } from './tags';
import { setupSiri, showShortcutSettings } from './siri';
import { LISTS, missingLists, setupSync, sync, syncSoon } from './sync';
import { getMe, getSources } from './spotify';
import { toast } from './toast';
import type { SortKey } from './types';
import { $, LS, esc, plural, starsHtml } from './util';
import { downloadSource, openSource, renderPicker, show, showSetup } from './views';

/**
 * Rates many songs at once, with an undo. Only the affected rows are redrawn, so the
 * list doesn't move and filters aren't reapplied until you next change them.
 */
function bulkRate(ids: string[], r: number | null): void {
    const prev = ids.map(id => [id, rOf(id), S.ratings[id]?.t] as const);
    const refresh = () => {
        for (const id of ids) updateRow(id);
        renderSummary();
        ratingsChanged(ids);
    };
    setRating(ids, r);
    refresh();
    toast(r ? `Rated ${plural(ids.length, 'song')} ${r}★` : `Cleared ratings on ${plural(ids.length, 'song')}`, {
        undo: () => {
            for (const [id, old, t] of prev) setRating([id], old || null, t);
            refresh();
        }
    });
}

const closest = <T extends Element = HTMLElement>(e: Event, sel: string) =>
    (e.target as Element | null)?.closest<T>(sel) ?? null;

function bindSetup(): void {
    $('#copyRedirect').onclick = () => {
        navigator.clipboard.writeText(REDIRECT).then(() => toast('Redirect URI copied.'), () => toast('Couldn\'t copy. Select the address and copy it yourself.'));
    };
    $('#signInBtn').onclick = () => void login();
    $('#connectBtn').onclick = () => {
        const id = $<HTMLInputElement>('#clientId').value.trim();
        if (!/^[0-9a-f]{32}$/i.test(id)) {
            toast('A Client ID is 32 letters and numbers. Copy it from your app\'s settings page.');
            return;
        }
        setClientId(id);
        void login();
    };
    $('#srcGrid').onclick = e => {
        const id = closest(e, '.src')?.dataset.id;
        if (!id) return;
        if (closest(e, '.src-act')) { void downloadSource(id); return; }
        const open = closest<HTMLButtonElement>(e, '.src-open');
        if (open && !open.disabled) void openSource(id);
    };
    $('#switchBtn').onclick = renderPicker;
    $('#cullBtn').onclick = openCull;
}

function bindStats(): void {
    $('#statsBtn').onclick = openStats;
    $('#statsBack').onclick = closeStats;
    $('#scope').onclick = e => {
        const s = closest(e, 'button')?.dataset.scope;
        if (s === 'all' || s === 'list') setScope(s);
    };
    // A button, so Enter and Space open an artist too.
    $('#statsBody').onclick = e => {
        const cell = closest(e, '.tm-cell');
        if (cell?.dataset.a != null) {
            pickArtist(cell.dataset.a);
            // A tap (not a mouse click, nor Enter, which has detail 0) shows the tooltip hover would.
            if ((e as MouseEvent).detail && lastPointer !== 'mouse') tip(cell, true);
        }
        const r = closest(e, '[data-rank]');
        if (r) setRankBy(r.closest('.st-card')?.id ?? '', r.dataset.rank ?? '');
        const look = closest(e, '[data-look]')?.dataset.look;
        if (look) setLook(look);
    };
    // The treemap's tooltip, delegated: mouse hover and keyboard focus here; taps above.
    let lastPointer = '';
    const body = $('#statsBody');
    // lastPointer, not the event's type: a scroll after a tap can send mouse boundary events where the pointer last was.
    const mouse = () => lastPointer === 'mouse';
    body.addEventListener('pointerover', e => { const c = closest(e, '.tm-cell'); if (c && mouse()) tip(c); });
    body.addEventListener('pointerout', e => { if (mouse() && !(e.relatedTarget as Element | null)?.closest?.('.tm-cell')) tip(null); });
    body.addEventListener('focusin', e => { const c = closest(e, '.tm-cell'); if (c?.matches(':focus-visible')) tip(c); });
    // Focus moving to nothing (a tap on plain text) is left to pointerdown below, so a tap's tooltip stays.
    body.addEventListener('focusout', e => { const to = e.relatedTarget as Element | null; if (to && !to.closest('.tm-cell')) tip(null); });
    body.addEventListener('keydown', e => { if (e.key === 'Escape') tip(null); });
    document.addEventListener('pointermove', e => { lastPointer = e.pointerType; }, { passive: true });
    document.addEventListener('pointerdown', e => { lastPointer = e.pointerType; if (!closest(e, '.tm-cell')) tip(null); });
    addEventListener('scroll', placeTip, { passive: true, capture: true });
    addEventListener('resize', () => tip(null));
    // Treemap colours and text are worked out from the theme's rating colours, so redraw when it changes.
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!$('#stats').hidden) void renderStats(); });
}

function bindMenu(): void {
    const menu = $('#menu');
    const btn = $('#menuBtn');
    const setOpen = (open: boolean) => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
    btn.onclick = e => { e.stopPropagation(); setOpen(menu.hidden); };
    document.addEventListener('click', e => { if (!closest(e, '#menuWrap')) setOpen(false); });
    const wrap = $('#menuWrap');
    // Esc closes the menu (and doesn't reach the global Esc, which clears the selection); so does tabbing out of it.
    wrap.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || menu.hidden) return;
        e.stopPropagation();
        setOpen(false);
        btn.focus();
    });
    wrap.addEventListener('focusout', e => { if (!wrap.contains(e.relatedTarget as Node | null)) setOpen(false); });
    menu.onclick = e => {
        const act = closest(e, 'button')?.dataset.act;
        if (!act) return;
        setOpen(false);
        switch (act) {
            case 'reload':
                // On the picker the last playlist is still open behind it, but the picker is what's being reloaded.
                if (S.source && !$('#work').hidden) void openSource(S.source.id, { refresh: true });
                else if (!$('#stats').hidden) void loadSources().then(renderStats).catch((e: unknown) => toast(messageOf(e)));
                else void loadSources().then(renderPicker).catch((e: unknown) => toast(messageOf(e)));
                break;
            case 'export': exportRatings(); break;
            case 'import': $('#importFile').click(); break;
            case 'sync': void setupSync(); break;
            case 'siri': void setupSiri(); break;
            // A fresh page stops playback and background syncs; signed out, it opens on setup, where the Client ID is changed.
            case 'signout': case 'clientid': signOut(); S.sdk?.disconnect(); location.reload(); break;
        }
    };
    const file = $<HTMLInputElement>('#importFile');
    file.onchange = () => {
        const f = file.files?.[0];
        if (f) void importRatings(f);
        file.value = '';
    };
}

function bindFilters(): void {
    let qTimer: number | undefined;
    $<HTMLInputElement>('#q').oninput = e => {
        clearTimeout(qTimer);
        const v = (e.target as HTMLInputElement).value;
        qTimer = window.setTimeout(() => { S.filter.q = v; renderList(); }, 150);
    };
    $('#chips').onclick = e => {
        const chip = closest(e, '.chip');
        const tag = chip?.dataset.tag as TagKey | undefined;
        if (tag) {
            const next = nextTagFilter(S.filter.tags.get(tag));
            if (next) S.filter.tags.set(tag, next); else S.filter.tags.delete(tag);
            renderList();
            return;
        }
        const k = chip?.dataset.r;
        if (!k) return;
        if (S.filter.ratings.has(k)) S.filter.ratings.delete(k);
        else S.filter.ratings.add(k);
        renderList();
    };
    $<HTMLSelectElement>('#sort').onchange = e => {
        S.filter.sort = (e.target as HTMLSelectElement).value as SortKey;
        S.filter.rev = false;
        if (S.filter.sort === 'shuffle') reshuffle(); // a fresh order each time it's chosen
        renderList();
    };
    // Clicking a segment of the progress bar filters to that group.
    $('#reshuffle').onclick = () => { reshuffle(); renderList(); };
    $('#reverse').onclick = () => { S.filter.rev = !S.filter.rev; renderList(); };
    $('#bar').onclick = e => {
        const k = closest(e, 'button')?.dataset.k;
        if (!k) return;
        S.filter.ratings.clear();
        S.filter.ratings.add(k);
        renderList();
    };
    $('#resumeBtn').onclick = () => {
        const t = resumeTarget();
        if (t) { S.queue = null; void playSong(t.id); }
    };
}

function bindList(): void {
    // Add the next batch of rows before the bottom comes into view.
    // Only on the song list: elsewhere the page is short, and every scroll would add rows to the hidden list.
    addEventListener('scroll', () => { if (!$('#work').hidden && innerHeight + scrollY > document.body.scrollHeight - 3000) showMore(); }, { passive: true });
    const list = $('#list');
    // The selection before a double-click's first click, which selects the row: the double-click puts it back.
    let before = { sel: new Set<string>(), anchor: null as string | null };
    list.addEventListener('click', e => {
        const row = closest(e, '.row');
        const id = row?.dataset.id;
        if (!id) return;
        const star = closest(e, '.star');
        if (star) {
            const v = Number(star.dataset.v);
            setRating([id], rOf(id) === v ? null : v);
            updateRow(id);
            renderSummary();
            ratingsChanged([id]);
            return;
        }
        if (closest(e, '.pbtn')) { S.queue = null; void playSong(id); return; }
        const target = e.target as HTMLElement;
        if (target.classList.contains('ck')) { toggleSel(id, (target as HTMLInputElement).checked, e.shiftKey); return; }
        if (e.detail > 1) return; // second click of a double-click: the dblclick handler takes over
        before = { sel: new Set(S.sel), anchor: S.anchor };
        clickSelect(id, e.ctrlKey || e.metaKey, e.shiftKey);
    });
    // Double-click plays the song and leaves the selection as it was before.
    list.addEventListener('dblclick', e => {
        const id = closest(e, '.row')?.dataset.id;
        if (!id || closest(e, 'button,input')) return;
        S.sel = before.sel;
        S.anchor = before.anchor;
        syncSelDom();
        S.queue = null;
        void playSong(id);
    });
    $<HTMLInputElement>('#master').onchange = e => {
        const on = (e.target as HTMLInputElement).checked;
        for (const t of S.view) on ? S.sel.add(t.id) : S.sel.delete(t.id);
        syncSelDom();
    };
}

function bindBulk(): void {
    // The list and toasts make room for the player and selection bars as they change size.
    const watch = new ResizeObserver(updateBarSpace);
    watch.observe($('#deck'));
    watch.observe($('.top'));
    watch.observe($('#bulk'));
    const stars = $('#bulkStars');
    stars.innerHTML = starsHtml(0);
    stars.onclick = e => {
        const s = closest(e, '.star');
        if (s) bulkRate([...S.sel], Number(s.dataset.v));
    };
    $('#selShown').onclick = () => { for (const t of S.view) S.sel.add(t.id); syncSelDom(); };
    $('#bulkClear').onclick = () => bulkRate([...S.sel], null);
    // A tag toggle adds the tag to the selection, or removes it if every selected song already has it.
    $('#bulkClear').insertAdjacentHTML('beforebegin', TAGS.map(t =>
        `<button class="btn ghost tag-toggle-btn" data-tag="${t.key}" aria-pressed="false" aria-label="${esc(t.label)}" title="${esc(t.label)} (${t.hotkey.toUpperCase()})">${t.icon}</button>`).join(''));
    $('#bulk').querySelectorAll<HTMLElement>('[data-tag]').forEach(btn => {
        btn.onclick = () => {
            const tag = btn.dataset.tag as TagKey;
            const ids = [...S.sel];
            const on = !ids.every(id => hasTag(id, tag));
            const prev = ids.map(id => [id, hasTag(id, tag)] as const);
            const refresh = () => { for (const id of ids) updateRow(id); renderSummary(); renderBulk(); renderDeck(); };
            setTag(ids, tag, on);
            refresh();
            const label = tagDef(tag).label.toLowerCase();
            toast(on ? `Marked ${plural(ids.length, 'song')} as ${label}` : `${plural(ids.length, 'song')} no longer marked ${label}`, {
                undo: () => { for (const [id, was] of prev) setTag([id], tag, was); refresh(); }
            });
        };
    });
    $('#bulkNone').onclick = () => { S.sel.clear(); syncSelDom(); };
    $('#bulkPlay').onclick = () => {
        const order = new Map(S.view.map((t, i) => [t.id, i]));
        S.queue = [...S.sel].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
        const first = S.queue.find(id => !(S.opts.skipRated && rOf(id))) || S.queue[0];
        toast(`Playing ${plural(S.queue.length, 'selected song')} in order.`);
        void playSong(first);
    };
    $('#bulkRemove').onclick = () => { void removeTracks([...S.sel]); };
}

function bindDeck(): void {
    $('#playBtn').onclick = togglePlay;
    $('#nextBtn').onclick = goNext;
    $('#prevBtn').onclick = goPrev;
    $('#fwdBtn').onclick = () => seekBy(15000);
    $('#backBtn').onclick = () => seekBy(-15000);
    $('#dStars').onclick = e => {
        const s = closest(e, '.star');
        if (!s) return;
        const v = Number(s.dataset.v);
        rateCurrent(rOf(S.pb.cur) === v ? null : v);
    };
    const seek = $<HTMLInputElement>('#seek');
    seek.oninput = () => setDragging(true);
    seek.onchange = () => { setDragging(false); seekToFraction(Number(seek.value) / 1000); };
    $<HTMLInputElement>('#optSkip').onchange = e => { S.opts.skipRated = (e.target as HTMLInputElement).checked; saveOpts(); };
    $<HTMLInputElement>('#optAdvance').onchange = e => { S.opts.autoAdvance = (e.target as HTMLInputElement).checked; saveOpts(); };
    $<HTMLInputElement>('#optWait').onchange = e => {
        S.opts.waitForRating = (e.target as HTMLInputElement).checked;
        saveOpts();
        prefsChanged();
    };
}

function bindDialogs(): void {
    $('#cullMax').onchange = refreshCull;
    $('#keepMin').onchange = refreshCull;
    $('#cullClose').onclick = () => $<HTMLDialogElement>('#cullDlg').close();
    $('#cullReview').onclick = reviewCull;
    $('#cullGo').onclick = () => {
        const ids = cullIds();
        $<HTMLDialogElement>('#cullDlg').close();
        void removeTracks(ids);
    };
    $('#keepGo').onclick = () => { void saveKeepers(); };
}

function bindKeys(): void {
    document.addEventListener('keydown', e => {
        // Held keys repeat ~30 times a second: each a seek, a rating or a play sent to Spotify.
        if (e.repeat || $('#work').hidden || document.querySelector('dialog[open]')) return;
        const t = e.target as HTMLElement;
        if (t.matches('input[type=search],input[type=text],select,textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === '/') { e.preventDefault(); $('#q').focus(); return; }
        if (/^[1-5]$/.test(e.key)) { e.preventDefault(); rateCurrent(Number(e.key)); return; }
        const tag = TAGS.find(t => t.hotkey === e.key.toLowerCase());
        if (tag) { toggleTagCurrent(tag.key); return; }
        if (e.key === '0' || e.key === 'Backspace') { e.preventDefault(); rateCurrent(null); return; }
        if (e.key === ' ' && !t.matches('button,input[type=checkbox]')) { e.preventDefault(); togglePlay(); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); if (e.shiftKey) goNext(); else seekBy(15000); return; }
        if (e.key === 'ArrowLeft') { e.preventDefault(); if (e.shiftKey) goPrev(); else seekBy(-15000); return; }
        if (e.key.toLowerCase() === 'n') goNext();
        if (e.key.toLowerCase() === 'm') seekToFraction(0.5);
        if (e.key === 'Escape' && S.sel.size) { S.sel.clear(); syncSelDom(); }
    });
}

async function loadSources(): Promise<void> {
    S.me = await getMe();
    S.sources = await getSources(S.me);
}

async function init(): Promise<void> {
    bindSetup(); bindMenu(); bindFilters(); bindList(); bindBulk(); bindDeck(); bindDialogs(); bindStats(); bindKeys();
    addEventListener('beforeunload', flushRatings);
    // Phones don't send beforeunload; they freeze the page, and may close it, once it's hidden.
    addEventListener('pagehide', flushRatings);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushRatings(); else syncSoon(); });
    onRatingsEdited(syncSoon);
    // Another tab saved ratings (this event only fires in other tabs): show them, rather than saving over them later.
    addEventListener('storage', e => {
        if (e.key !== KEY.ratings) return;
        reloadRatings();
        if (S.source) { renderList(); renderDeck(); }
        if (!$('#stats').hidden) void renderStats();
    });

    let siriToken: string | null = null;
    try { siriToken = await handleRedirect(); } catch (e) { toast(messageOf(e)); }
    if (!getClientId() || !hasToken()) return showSetup();

    try {
        await loadSources();
    } catch (e) {
        if (e instanceof SignedOutError) return showSetup();
        show('picker');
        $('#srcGrid').innerHTML = `<div class="empty">${esc(messageOf(e))}</div>`;
        return;
    }
    // In the background: a sync can take minutes (a first upload), and redraws the list itself if it brings anything in.
    const missing = missingLists();
    if (!missing.length) {
        void sync().then(({ pulled }) => { if (pulled) toast(`Synced ${plural(pulled, 'song')} from Spotify.`); });
    } else if (missing.length < LISTS.length) {
        toast(`Rating sync is off: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} missing. Choose Sync ratings with Spotify to fix it.`);
    }
    if (siriToken) void showShortcutSettings(siriToken);

    // Test mode has no browser player, so it plays on the simulated speaker the way phones use the Spotify app.
    if (MOCK) $('#mockBadge').hidden = false;

    // Spotify's browser player doesn't run on phones; they play through the Spotify app instead.
    // iPads say they're Macs, but Macs have no touch screen.
    const phone = /iPhone|iPad|iPod|Android/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    if (!MOCK && !phone) void loadSDK();
    if (MOCK || phone) {
        loopIfWaiting();
        followSpotify(); // show what Spotify is already playing
        // Checks weren't made while hidden, so check now rather than up to 2.5 s from now.
        document.addEventListener('visibilitychange', () => { if (!document.hidden) { loopIfWaiting(); followSpotify(); } });
    }
    $('[data-act="clientid"]').hidden = !!BUILT_IN_ID;

    const last = LS.get<string | null>(KEY.lastSource, null);
    if (last && S.sources.some(s => s.id === last && s.readable)) void openSource(last);
    else renderPicker();
}

// Ask the browser not to evict ratings/cache under storage pressure (matters on iOS).
void navigator.storage?.persist?.();
void init();

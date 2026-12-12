import { describe, expect, it, vi } from 'vitest';

window.scrollTo = () => {}; // jsdom has none

vi.mock('../src/cache', async importOriginal => ({ ...(await importOriginal<typeof import('../src/cache')>()), loadAllCached: vi.fn(async () => []) }));
import { openStats } from '../src/dashboard';
import { show } from '../src/views';
import { reset, track } from './helpers';

describe('the "This playlist" button', () => {
    it('shows when opened from a playlist', () => {
        reset([track('a')]);
        show('work');
        openStats();
        expect(document.querySelector<HTMLElement>('#scopeList')!.hidden).toBe(false);
    });
    it('is hidden when opened from the picker, though the last playlist is still loaded', () => {
        reset([track('a')]);
        show('picker');
        openStats();
        expect(document.querySelector<HTMLElement>('#scopeList')!.hidden).toBe(true);
    });
});

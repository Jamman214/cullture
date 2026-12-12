/**
 * The "rate this song" reminder sound. The beep is one looping audio buffer, so it keeps
 * time on the audio clock and isn't slowed down when the tab is in the background.
 */
let ctx: AudioContext | null = null;
let loop: AudioBufferSourceNode | null = null;

/** Browsers only allow sound after a click or key press, so call this from one. */
export function primeBeeper(): void {
    try {
        ctx ??= new AudioContext();
        // Not just 'suspended': iPhones leave it 'interrupted' after the app has been in the background.
        if (ctx.state !== 'running') void ctx.resume().catch(() => { /* needs a tap first */ });
    } catch { /* no audio available */ }
}
// Any tap or key re-unlocks sound once it exists: iPhones interrupt it in the background, and rating or Next don't prime it.
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { if (ctx) primeBeeper(); }, { capture: true, passive: true });

/** 2.5 seconds of audio: a short rising two-note chirp, then silence. */
function chirp(c: AudioContext): AudioBuffer {
    const sr = c.sampleRate;
    const buf = c.createBuffer(1, Math.round(sr * 2.5), sr);
    const data = buf.getChannelData(0);
    const tone = (start: number, secs: number, freq: number) => {
        const s0 = Math.round(start * sr);
        const n = Math.round(secs * sr);
        for (let i = 0; i < n; i++) {
            const fade = Math.min(1, i / (0.005 * sr), (n - i) / (0.03 * sr)); // avoid clicks
            data[s0 + i] += 0.25 * fade * Math.sin((2 * Math.PI * freq * i) / sr);
        }
    };
    tone(0, 0.12, 880);
    tone(0.16, 0.12, 1175);
    return buf;
}

function startBeeping(): void {
    primeBeeper();
    if (!ctx || loop) return;
    loop = ctx.createBufferSource();
    loop.buffer = chirp(ctx);
    loop.loop = true;
    loop.connect(ctx.destination);
    loop.start();
}

/** Beeps while `on`. Safe to call repeatedly; the player calls it on every redraw. */
export function setBeeping(on: boolean): void {
    if (on) startBeeping();
    else stopBeeping();
}

function stopBeeping(): void {
    if (!loop) return;
    try { loop.stop(); } catch { /* already stopped */ }
    loop.disconnect();
    loop = null;
}

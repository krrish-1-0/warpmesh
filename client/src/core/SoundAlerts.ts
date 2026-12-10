/**
 * Zero-dependency Web Audio API synthesized sound alerts.
 * Generates subtle, pleasant notification tones with smooth gain envelopes
 * and safely degrades when AudioContext is unavailable or suspended.
 */

interface ToneStep {
  frequencyHz: number;
  startOffsetSec: number;
  durationSec: number;
  gain: number;
  type: OscillatorType;
}

let sharedContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;

  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx) return null;

  if (!sharedContext || sharedContext.state === 'closed') {
    try {
      sharedContext = new AudioCtx();
    } catch {
      return null;
    }
  }

  return sharedContext;
}

function playSequence(steps: ToneStep[]): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const schedule = (): void => {
    try {
      const now = ctx.currentTime + 0.01;
      for (const step of steps) {
        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();

        osc.type = step.type;
        osc.frequency.setValueAtTime(step.frequencyHz, now + step.startOffsetSec);

        const t0 = now + step.startOffsetSec;
        const attackEnd = t0 + Math.min(0.015, step.durationSec * 0.2);
        const tEnd = t0 + step.durationSec;

        gainNode.gain.setValueAtTime(0.0001, t0);
        gainNode.gain.exponentialRampToValueAtTime(step.gain, attackEnd);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, tEnd);

        osc.connect(gainNode);
        gainNode.connect(ctx.destination);

        osc.start(t0);
        osc.stop(tEnd + 0.02);
      }
    } catch {
      // Ignore audio scheduling errors in restricted environments
    }
  };

  if (ctx.state === 'suspended') {
    ctx
      .resume()
      .then(() => {
        if (ctx.state === 'running') {
          schedule();
        }
      })
      .catch(() => {
        // Autoplay policy blocked before user gesture; fail silently
      });
    return;
  }

  if (ctx.state === 'running') {
    schedule();
  }
}

/**
 * Subtle two-note ascending chime played when an incoming transfer offer arrives.
 */
export function playOfferChime(): void {
  playSequence([
    { frequencyHz: 659.25, startOffsetSec: 0, durationSec: 0.14, gain: 0.06, type: 'sine' }, // E5
    { frequencyHz: 880.0, startOffsetSec: 0.11, durationSec: 0.22, gain: 0.07, type: 'sine' }, // A5
  ]);
}

/**
 * Warm three-note major triad arpeggio played when a transfer batch completes.
 */
export function playCompleteChime(): void {
  playSequence([
    { frequencyHz: 523.25, startOffsetSec: 0, durationSec: 0.14, gain: 0.055, type: 'triangle' }, // C5
    { frequencyHz: 659.25, startOffsetSec: 0.09, durationSec: 0.15, gain: 0.06, type: 'triangle' }, // E5
    { frequencyHz: 783.99, startOffsetSec: 0.18, durationSec: 0.28, gain: 0.065, type: 'sine' }, // G5
  ]);
}

/**
 * Crisp, gentle double-ping played when a remote peer authenticates into the room.
 */
export function playPeerJoinChime(): void {
  playSequence([
    { frequencyHz: 783.99, startOffsetSec: 0, durationSec: 0.1, gain: 0.045, type: 'sine' }, // G5
    { frequencyHz: 987.77, startOffsetSec: 0.08, durationSec: 0.16, gain: 0.05, type: 'sine' }, // B5
  ]);
}

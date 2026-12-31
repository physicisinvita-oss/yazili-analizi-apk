/**
 * Çevrimdışı Web Audio Bip Sesleri & Mobil Titreşim (Haptic) Geri Bildirimi.
 * Harici ses dosyası gerektirmez.
 */

let audioCtx = null;

function getAudioContext() {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playTone(freq, durationSec, type = 'sine', volume = 0.14, delaySec = 0) {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    const now = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(volume, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
  } catch {
    // Sessizce geç
  }
}

function triggerVibrate(pattern) {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(pattern);
    } catch {
      // iOS Safari desteklemez, sessizce geç
    }
  }
}

export function feedbackShutter({ sound = true, haptic = true } = {}) {
  if (sound) playTone(920, 0.045, 'triangle', 0.08, 0);
  if (haptic) triggerVibrate(18);
}

export function feedbackAutoSaved({ sound = true, haptic = true } = {}) {
  if (sound) {
    playTone(660, 0.10, 'sine', 0.14, 0);
    playTone(990, 0.15, 'sine', 0.16, 0.09);
  }
  if (haptic) triggerVibrate(45);
}

export function feedbackQuickConfirm({ sound = true, haptic = true } = {}) {
  if (sound) {
    playTone(740, 0.11, 'sine', 0.12, 0);
  }
  if (haptic) triggerVibrate([25, 45, 25]);
}

export function feedbackWarning({ sound = true, haptic = true } = {}) {
  if (sound) {
    playTone(340, 0.14, 'sawtooth', 0.10, 0);
    playTone(280, 0.18, 'sawtooth', 0.10, 0.15);
  }
  if (haptic) triggerVibrate([80, 60, 80]);
}

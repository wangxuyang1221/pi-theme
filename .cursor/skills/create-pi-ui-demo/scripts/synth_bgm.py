#!/usr/bin/env python3
"""Procedural BGM + synchronized UI SFX synthesizer for Pi UI product demos (48kHz stereo WAV).

Supports two built-in styles:
- `pulse` (default, 122 BPM, D minor / F major): 7-section minimalist tech-pulse arrangement designed for 30-90s demos without repetitive 4-bar looping.
- `epiano` (112 BPM, C major / A minor): warm Rhodes-style electric piano & soft groove loop for compact teasers.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, sosfilt

SR = 48000


def midi_to_hz(m: float) -> float:
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))


def lp_filter(sig: np.ndarray, cutoff_hz: float, order: int = 3) -> np.ndarray:
    c = float(np.clip(cutoff_hz, 40.0, SR * 0.45))
    sos = butter(order, c / (SR / 2.0), btype="low", output="sos")
    return sosfilt(sos, sig)


def bp_filter(sig: np.ndarray, lo_hz: float, hi_hz: float, order: int = 2) -> np.ndarray:
    lo = float(np.clip(lo_hz, 30.0, SR * 0.42))
    hi = float(np.clip(hi_hz, lo + 20.0, SR * 0.46))
    sos = butter(order, [lo / (SR / 2.0), hi / (SR / 2.0)], btype="bandpass", output="sos")
    return sosfilt(sos, sig)


def hp_filter(sig: np.ndarray, cutoff_hz: float, order: int = 2) -> np.ndarray:
    c = float(np.clip(cutoff_hz, 30.0, SR * 0.45))
    sos = butter(order, c / (SR / 2.0), btype="high", output="sos")
    return sosfilt(sos, sig)


def add_stereo(buf: np.ndarray, start_s: float, sig: np.ndarray, pan: float = 0.0, gain: float = 1.0) -> None:
    total = len(buf)
    idx = int(round(start_s * SR))
    if idx >= total or idx + len(sig) <= 0:
        return
    src_start = max(0, -idx)
    dst_start = max(0, idx)
    length = min(len(sig) - src_start, total - dst_start)
    if length <= 0:
        return
    chunk = sig[src_start : src_start + length] * gain
    if chunk.ndim == 2:
        buf[dst_start : dst_start + length] += chunk
    else:
        angle = (float(np.clip(pan, -1.0, 1.0)) + 1.0) * 0.25 * np.pi
        buf[dst_start : dst_start + length, 0] += chunk * np.cos(angle)
        buf[dst_start : dst_start + length, 1] += chunk * np.sin(angle)


# ---------------------------------------------------------------------------
# Style 1: Warm Electric Piano (112 BPM, C major / A minor)
# ---------------------------------------------------------------------------
def synth_epiano_note(freq: float, dur: float, vel: float = 0.7) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    env = np.exp(-t * 2.1) * (1.0 - np.exp(-t * 240.0))
    tine_env = np.exp(-t * 18.0) * (1.0 - np.exp(-t * 450.0))
    vib = 1.0 + 0.0018 * np.sin(2 * np.pi * 4.2 * t)
    ph = 2 * np.pi * freq * np.cumsum(vib) / SR
    sig = (
        0.72 * np.sin(ph) * env
        + 0.18 * np.sin(2 * ph) * np.exp(-t * 3.8) * (1.0 - np.exp(-t * 240.0))
        + 0.08 * np.sin(3 * ph) * tine_env
        + 0.05 * np.sin(7 * ph) * np.exp(-t * 34.0)
    )
    fade = np.linspace(1.0, 0.0, min(len(sig), int(0.05 * SR)))
    sig[-len(fade) :] *= fade
    return sig * vel


def synth_pluck(freq: float, dur: float, vel: float = 0.5) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    env = np.exp(-t * 6.5) * (1.0 - np.exp(-t * 500.0))
    return (
        0.78 * np.sin(2 * np.pi * freq * t)
        + 0.22 * np.sin(2 * np.pi * freq * 2.0 * t) * np.exp(-t * 14.0)
        + 0.10 * np.sin(2 * np.pi * freq * 3.98 * t) * np.exp(-t * 28.0)
    ) * env * vel


def synth_pad_chord(freqs: list[float], dur: float, vel: float = 0.16) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    env = np.minimum(1.0, t / 0.45) * np.minimum(1.0, np.maximum(0.0, dur - t) / 0.65)
    left = np.zeros_like(t)
    right = np.zeros_like(t)
    for i, f in enumerate(freqs):
        d = 0.0025 * (i % 2 * 2 - 1)
        left += np.sin(2 * np.pi * f * (1 + d) * t) + 0.25 * np.sin(2 * np.pi * f * 2 * (1 - d) * t)
        right += np.sin(2 * np.pi * f * (1 - d) * t) + 0.25 * np.sin(2 * np.pi * f * 2 * (1 + d) * t)
    sos = butter(3, 1400 / (SR / 2), btype="low", output="sos")
    return np.stack([sosfilt(sos, left), sosfilt(sos, right)], axis=1) * (env[:, None] * vel / len(freqs))


def synth_bass(freq: float, dur: float, vel: float = 0.30) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    env = np.exp(-t * 2.0) * (1.0 - np.exp(-t * 120.0))
    sig = (0.8 * np.sin(2 * np.pi * freq * t) + 0.2 * np.sin(2 * np.pi * freq * 2 * t)) * env
    fade = np.linspace(1.0, 0.0, min(len(sig), int(0.03 * SR)))
    sig[-len(fade) :] *= fade
    return sig * vel


def synth_soft_kick() -> np.ndarray:
    t = np.arange(int(0.18 * SR)) / SR
    ph = 2 * np.pi * np.cumsum(48.0 + 95.0 * np.exp(-t * 36.0)) / SR
    return np.sin(ph) * np.exp(-t * 17.0) * (1.0 - np.exp(-t * 700.0)) * 0.48


def synth_soft_hat(rng: np.random.Generator, open_hat: bool = False) -> np.ndarray:
    dur = 0.11 if open_hat else 0.042
    t = np.arange(int(dur * SR)) / SR
    filt = bp_filter(rng.standard_normal(len(t)), 6500.0, 14500.0, order=3)
    env = np.exp(-t * (22.0 if open_hat else 78.0)) * (1.0 - np.exp(-t * 1500.0))
    return filt * env * (0.14 if open_hat else 0.09)


def synth_rim_click(rng: np.random.Generator) -> np.ndarray:
    t = np.arange(int(0.055 * SR)) / SR
    tone = np.sin(2 * np.pi * 840.0 * t) * np.exp(-t * 68.0)
    snap = hp_filter(rng.standard_normal(len(t)), 2600.0, order=2) * np.exp(-t * 110.0)
    return (tone * 0.4 + snap * 0.22) * 0.24


def add_stereo_reverb(stereo: np.ndarray) -> np.ndarray:
    out = stereo.copy()
    for delay_s, gl, gr in [(0.031, 0.19, 0.12), (0.053, 0.11, 0.17), (0.089, 0.13, 0.09), (0.137, 0.08, 0.11), (0.211, 0.06, 0.05)]:
        d = int(delay_s * SR)
        if d < len(stereo):
            out[d:, 0] += stereo[:-d, 0] * gl + stereo[:-d, 1] * (gr * 0.45)
            out[d:, 1] += stereo[:-d, 1] * gr + stereo[:-d, 0] * (gl * 0.45)
    return out


# ---------------------------------------------------------------------------
# Style 2: Minimalist Tech-Pulse (122 BPM, D minor / F major, 7-Section Arc)
# ---------------------------------------------------------------------------
def synth_analog_bass(freq: float, dur: float, vel: float = 0.45, bright: float = 1.0) -> np.ndarray:
    n = max(1, int(dur * SR))
    t = np.arange(n) / SR
    saw = np.zeros(n, dtype=np.float64)
    for h in range(1, 11):
        if freq * h < SR * 0.42:
            saw += (1.0 / h) * np.sin(2.0 * np.pi * freq * h * t)
    sub = np.sin(2.0 * np.pi * freq * t)
    dark = lp_filter(saw, 210.0 * bright, order=3)
    punch = lp_filter(saw, 920.0 * bright, order=3)
    f_env = np.exp(-t * 14.0)
    amp_env = (1.0 - np.exp(-t * 280.0)) * np.exp(-t * (1.8 if dur > 0.35 else 4.2))
    sig = (0.58 * sub + 0.44 * dark + 0.32 * punch * f_env) * amp_env
    fade = np.linspace(1.0, 0.0, min(n, int(0.018 * SR)))
    sig[-len(fade) :] *= fade
    return sig * vel


def synth_glass_pluck(freq: float, dur: float, vel: float = 0.32, brightness: float = 1.0) -> np.ndarray:
    n = max(1, int(dur * SR))
    t = np.arange(n) / SR
    attack = 1.0 - np.exp(-t * 650.0)
    body_env = np.exp(-t * 8.5)
    harm_env = np.exp(-t * 22.0)
    ping_env = np.exp(-t * 58.0)
    fm = 0.32 * brightness * np.sin(2.0 * np.pi * freq * 2.0 * t) * ping_env
    sig = (
        0.72 * np.sin(2.0 * np.pi * freq * t + fm) * body_env
        + 0.22 * brightness * np.sin(2.0 * np.pi * freq * 2.0 * t) * harm_env
        + 0.09 * brightness * np.sin(2.0 * np.pi * freq * 3.0 * t) * ping_env
        + 0.04 * brightness * np.sin(2.0 * np.pi * freq * 5.0 * t) * np.exp(-t * 85.0)
    ) * attack
    sig = lp_filter(sig, 3800.0 + 1800.0 * brightness, order=2)
    fade = np.linspace(1.0, 0.0, min(n, int(0.015 * SR)))
    sig[-len(fade) :] *= fade
    return sig * vel


def synth_bell_lead(freq: float, dur: float, vel: float = 0.18) -> np.ndarray:
    n = max(1, int(dur * SR))
    t = np.arange(n) / SR
    vib = 1.0 + 0.0014 * np.sin(2.0 * np.pi * 4.8 * t) * np.minimum(1.0, t / 0.25)
    ph = 2.0 * np.pi * freq * np.cumsum(vib) / SR
    env = (1.0 - np.exp(-t * 140.0)) * np.exp(-t * 2.8)
    sig = (
        0.78 * np.sin(ph)
        + 0.16 * np.sin(2.0 * ph) * np.exp(-t * 7.0)
        + 0.06 * np.sin(4.0 * ph) * np.exp(-t * 16.0)
    ) * env
    fade = np.linspace(1.0, 0.0, min(n, int(0.04 * SR)))
    sig[-len(fade) :] *= fade
    return sig * vel


def synth_prophet_pad(freqs: list[float], dur: float, vel: float = 0.16, cutoff: float = 1050.0) -> np.ndarray:
    n = max(1, int(dur * SR))
    t = np.arange(n) / SR
    att = np.minimum(1.0, t / 0.55)
    rel = np.minimum(1.0, np.maximum(0.0, dur - t) / 0.75)
    env = (att ** 1.3) * (rel ** 1.2)
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)
    for i, f in enumerate(freqs):
        det = 0.0028 * (1 if i % 2 == 0 else -1) * (1.0 + 0.25 * (i // 2))
        lfo = 1.0 + 0.0008 * np.sin(2.0 * np.pi * (0.28 + 0.07 * i) * t)
        ph_l = 2.0 * np.pi * f * (1.0 + det) * np.cumsum(lfo) / SR
        ph_r = 2.0 * np.pi * f * (1.0 - det) * np.cumsum(lfo) / SR
        left += 0.75 * np.sin(ph_l) + 0.18 * np.sin(2.0 * ph_l) + 0.07 * np.sin(3.0 * ph_l)
        right += 0.75 * np.sin(ph_r) + 0.18 * np.sin(2.0 * ph_r) + 0.07 * np.sin(3.0 * ph_r)
    left = lp_filter(left, cutoff, order=3)
    right = lp_filter(right, cutoff, order=3)
    return np.stack([left, right], axis=1) * (env[:, None] * vel / max(1, len(freqs)))


def synth_tech_kick() -> np.ndarray:
    n = int(0.145 * SR)
    t = np.arange(n) / SR
    freq_env = 44.0 + 108.0 * np.exp(-t * 48.0)
    ph = 2.0 * np.pi * np.cumsum(freq_env) / SR
    body = np.sin(ph) * np.exp(-t * 21.0) * (1.0 - np.exp(-t * 950.0))
    click = np.sin(2.0 * np.pi * 1650.0 * t) * np.exp(-t * 240.0) * 0.16
    return (body + click) * 0.44


def synth_minimal_snap(rng: np.random.Generator) -> np.ndarray:
    n = int(0.068 * SR)
    t = np.arange(n) / SR
    wood = np.sin(2.0 * np.pi * 1020.0 * t) * np.exp(-t * 82.0) * 0.32
    air = bp_filter(rng.standard_normal(n), 2200.0, 7400.0, order=2) * np.exp(-t * 64.0) * 0.46
    flam = np.zeros(n, dtype=np.float64)
    shift = int(0.006 * SR)
    flam[shift:] = air[:-shift] * 0.48
    return (wood + air + flam) * 0.24


def synth_micro_hat(rng: np.random.Generator, accent: bool = False, open_hat: bool = False) -> np.ndarray:
    dur = 0.095 if open_hat else 0.030
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = bp_filter(rng.standard_normal(n), 7800.0, 15200.0, order=3)
    decay = 28.0 if open_hat else (88.0 if accent else 125.0)
    env = np.exp(-t * decay) * (1.0 - np.exp(-t * 1800.0))
    gain = 0.105 if open_hat else (0.078 if accent else 0.045)
    return noise * env * gain


def synth_riser(rng: np.random.Generator, dur: float = 1.8, gain: float = 0.11) -> np.ndarray:
    n = int(dur * SR)
    t = np.arange(n) / SR
    u = t / dur
    noise = rng.standard_normal(n)
    lo = bp_filter(noise, 350.0, 1600.0, order=2)
    hi = bp_filter(noise, 1800.0, 6400.0, order=2)
    env = (u ** 2.2) * np.minimum(1.0, (1.0 - u) / 0.08)
    sig = (lo * (1.0 - 0.65 * u) + hi * (0.65 * u)) * env * gain
    return np.stack([sig * 0.96, sig * 1.04], axis=1)


def add_ping_pong_delay(stereo: np.ndarray, delay_s: float, feedback: float = 0.34, mix: float = 0.28) -> np.ndarray:
    d = int(round(delay_s * SR))
    if d <= 0 or d >= len(stereo):
        return stereo
    wet = np.zeros_like(stereo)
    for step in range(1, 5):
        shift = d * step
        if shift >= len(stereo):
            break
        atten = feedback ** step
        src_l = lp_filter(stereo[:-shift, 0], max(1100.0, 4200.0 * (0.72 ** step)), order=2)
        src_r = lp_filter(stereo[:-shift, 1], max(1100.0, 4200.0 * (0.72 ** step)), order=2)
        if step % 2 == 1:
            wet[shift:, 0] += src_r * atten
            wet[shift:, 1] += src_l * atten
        else:
            wet[shift:, 0] += src_l * atten
            wet[shift:, 1] += src_r * atten
    return stereo + wet * mix


def add_plate_reverb(stereo: np.ndarray, wet_scale: float = 0.80) -> np.ndarray:
    src = np.stack([hp_filter(stereo[:, 0], 190.0), hp_filter(stereo[:, 1], 190.0)], axis=1)
    wet = np.zeros_like(stereo)
    for delay_s, gl, gr in [(0.023, 0.16, 0.10), (0.041, 0.10, 0.15), (0.067, 0.12, 0.08), (0.103, 0.07, 0.10), (0.157, 0.06, 0.05), (0.229, 0.04, 0.04)]:
        d = int(delay_s * SR)
        if d < len(src):
            wet[d:, 0] += src[:-d, 0] * gl + src[:-d, 1] * (gr * 0.42)
            wet[d:, 1] += src[:-d, 1] * gr + src[:-d, 0] * (gl * 0.42)
    wet[:, 0] = lp_filter(wet[:, 0], 5400.0, order=2)
    wet[:, 1] = lp_filter(wet[:, 1], 5400.0, order=2)
    return stereo + wet * wet_scale


def apply_subtle_pump(buf: np.ndarray, kick_times: list[float], depth: float = 0.26, release_s: float = 0.19) -> None:
    n = len(buf)
    env = np.ones(n, dtype=np.float64)
    rel_n = int(release_s * SR)
    att_n = int(0.008 * SR)
    shape = np.concatenate([np.linspace(1.0, 1.0 - depth, att_n), 1.0 - depth * np.exp(-np.linspace(0.0, 4.5, rel_n))])
    s_len = len(shape)
    for kt in kick_times:
        idx = int(round(kt * SR))
        if 0 <= idx < n:
            end = min(n, idx + s_len)
            env[idx:end] = np.minimum(env[idx:end], shape[: end - idx])
    buf *= env[:, None]


# ---------------------------------------------------------------------------
# Event-Driven UI SFX
# ---------------------------------------------------------------------------
def sfx_key_tap(rng: np.random.Generator, pitch_mul: float = 1.0) -> np.ndarray:
    t = np.arange(int(0.030 * SR)) / SR
    body = np.sin(2 * np.pi * (440.0 * pitch_mul) * t) * np.exp(-t * 145.0)
    click = bp_filter(rng.standard_normal(len(t)), 1900.0, 6500.0, order=2) * np.exp(-t * 220.0)
    return (body * 0.44 + click * 0.88) * 0.24


def sfx_whoosh(rng: np.random.Generator, dur: float = 0.42, up: bool = True) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    noise = rng.standard_normal(len(t))
    env = np.sin(np.pi * (t / dur)) ** 1.6
    lo = bp_filter(noise, 300.0, 1450.0, order=2)
    hi = bp_filter(noise, 1000.0, 3600.0, order=2)
    blend = (t / dur) if up else (1.0 - t / dur)
    return (lo * (1.0 - 0.56 * blend) + hi * (0.56 * blend)) * env * 0.20


def sfx_ui_pop(f0: float = 520.0, f1: float = 880.0, dur: float = 0.11) -> np.ndarray:
    t = np.arange(int(dur * SR)) / SR
    ph = 2 * np.pi * np.cumsum(f0 + (f1 - f0) * (1.0 - np.exp(-t * 34.0))) / SR
    return np.sin(ph) * np.exp(-t * 29.0) * (1.0 - np.exp(-t * 640.0)) * 0.25


def sfx_chime(notes: list[float], step: float = 0.065, gain: float = 0.26, transpose: float = 0.0, bell: bool = False) -> np.ndarray:
    out = np.zeros(int((step * len(notes) + 0.9) * SR))
    for i, m in enumerate(notes):
        hz = midi_to_hz(m + transpose)
        s = synth_bell_lead(hz, 0.78, vel=0.72) if bell else synth_epiano_note(hz, 0.85, vel=0.75)
        st = int(i * step * SR)
        end = min(len(out), st + len(s))
        out[st:end] += s[: end - st]
    return out * gain


def _render_sfx(n: int, rng: np.random.Generator, events: list[dict], transpose: float, bell: bool) -> np.ndarray:
    sfx = np.zeros((n, 2), dtype=np.float64)
    for ev in events:
        kind = ev.get("type")
        t = float(ev.get("t", 0.0))
        pan = float(ev.get("pan", 0.0))
        gain = float(ev.get("gain", 1.0))
        if kind == "whoosh":
            add_stereo(sfx, t, sfx_whoosh(rng, dur=float(ev.get("dur", 0.42)), up=bool(ev.get("up", True))), pan=pan, gain=gain)
        elif kind == "pop":
            add_stereo(sfx, t, sfx_ui_pop(float(ev.get("f0", 520.0)), float(ev.get("f1", 880.0)), float(ev.get("dur", 0.11))), pan=pan, gain=gain)
        elif kind == "chime":
            notes = [float(x) for x in ev.get("notes", [72, 76, 79])]
            add_stereo(sfx, t, sfx_chime(notes, step=float(ev.get("step", 0.06)), gain=float(ev.get("gain", 0.26)), transpose=transpose, bell=bell), pan=pan, gain=1.0)
        elif kind == "typing":
            count = int(ev.get("count", 16))
            dur = float(ev.get("dur", 1.4))
            for k in range(count):
                kt = t + k * (dur / max(1, count)) + (rng.random() - 0.5) * 0.012
                add_stereo(sfx, kt, sfx_key_tap(rng, 0.94 + 0.14 * rng.random()), pan=pan, gain=gain)
    return sfx


def render_audio_epiano(duration: float, bpm: float, outro_at: float | None, events: list[dict], seed: int) -> np.ndarray:
    n = int(round(SR * duration))
    rng = np.random.default_rng(seed)
    bgm = np.zeros((n, 2), dtype=np.float64)

    beat = 60.0 / bpm
    bar_sec = 4.0 * beat
    resolve_t = outro_at if outro_at is not None else max(0.0, duration - 3.9)
    chords = [
        ([53, 60, 64, 69, 72], 41),  # Fmaj7
        ([55, 62, 64, 67, 71], 43),  # G6
        ([52, 59, 62, 67, 71], 40),  # Em7
        ([57, 60, 64, 67, 71], 45),  # Am9
    ]
    melody = [
        [(0.0, 76), (1.0, 79), (1.5, 76), (2.5, 72), (3.5, 74)],
        [(0.0, 74), (1.0, 76), (2.0, 79), (3.0, 81), (3.5, 79)],
        [(0.0, 76), (1.0, 74), (1.5, 71), (2.5, 72), (3.5, 74)],
        [(0.0, 76), (1.5, 79), (2.5, 84), (3.5, 81)],
    ]

    kick = synth_soft_kick()
    bar = 0
    while bar * bar_sec < resolve_t - 0.15:
        bar_t = bar * bar_sec
        notes, bass_m = chords[bar % 4]
        active_groove = bar >= 1 and (bar_t + bar_sec <= resolve_t + 0.4)

        add_stereo(bgm, bar_t, synth_pad_chord([midi_to_hz(m) for m in notes[:4]], 4.15 * beat, vel=0.14))
        for idx, m in enumerate(notes):
            add_stereo(bgm, bar_t + idx * 0.045, synth_epiano_note(midi_to_hz(m), 2.2 * beat, vel=0.22), pan=-0.35 + 0.17 * idx)
        if active_groove:
            for idx, m in enumerate(notes[1:]):
                add_stereo(bgm, bar_t + 2.5 * beat + idx * 0.03, synth_epiano_note(midi_to_hz(m), 1.4 * beat, vel=0.14), pan=0.25 - 0.15 * idx)
            add_stereo(bgm, bar_t, synth_bass(midi_to_hz(bass_m), 2.3 * beat, vel=0.26))
            add_stereo(bgm, bar_t + 2.5 * beat, synth_bass(midi_to_hz(bass_m + 7), 1.2 * beat, vel=0.17))
            for b_off, m in melody[bar % 4]:
                add_stereo(bgm, bar_t + b_off * beat, synth_pluck(midi_to_hz(m), 0.75, vel=0.23), pan=0.22 if b_off % 1 else -0.22)
            add_stereo(bgm, bar_t, kick, gain=0.82)
            add_stereo(bgm, bar_t + 2.5 * beat, kick, gain=0.68)
            add_stereo(bgm, bar_t + beat, synth_rim_click(rng), pan=-0.12, gain=0.75)
            add_stereo(bgm, bar_t + 3.0 * beat, synth_rim_click(rng), pan=0.12, gain=0.75)
            for eighth in range(8):
                is_open = eighth == 7 and (bar % 2 == 1)
                add_stereo(bgm, bar_t + eighth * 0.5 * beat, synth_soft_hat(rng, open_hat=is_open), pan=0.28 if eighth % 2 == 0 else -0.28, gain=0.72 if eighth % 2 == 0 else 0.52)
        bar += 1

    for i, m in enumerate([60, 64, 67, 71, 74, 79]):
        add_stereo(bgm, resolve_t + i * 0.055, synth_epiano_note(midi_to_hz(m), 3.6, vel=0.26), pan=-0.35 + 0.14 * i)
    add_stereo(bgm, resolve_t, synth_bass(midi_to_hz(48), 3.5, vel=0.24))

    bgm = add_stereo_reverb(bgm)
    fade_in_n = min(n, int(0.35 * SR))
    bgm[:fade_in_n] *= np.linspace(0.0, 1.0, fade_in_n)[:, None]
    fade_out_start = max(0, int((duration - 1.8) * SR))
    bgm[fade_out_start:] *= np.linspace(1.0, 0.0, n - fade_out_start)[:, None]

    sfx = _render_sfx(n, rng, events, transpose=0.0, bell=False)
    mix = bgm + sfx
    peak = float(np.max(np.abs(mix))) if len(mix) else 0.0
    if peak > 0.0:
        mix = mix / max(peak, 0.95) * 0.88
    mix = np.tanh(mix * 1.05) / np.tanh(1.05) * 0.92
    return (mix * 32767.0).astype(np.int16)


def render_audio_pulse(duration: float, bpm: float, outro_at: float | None, events: list[dict], seed: int) -> np.ndarray:
    """7-section proportional minimalist tech-pulse arc (scales cleanly to any 30-90s duration)."""
    n = int(round(SR * duration))
    rng = np.random.default_rng(seed)

    pads = np.zeros((n, 2), dtype=np.float64)
    plucks = np.zeros((n, 2), dtype=np.float64)
    leads = np.zeros((n, 2), dtype=np.float64)
    bass_bus = np.zeros((n, 2), dtype=np.float64)
    drums = np.zeros((n, 2), dtype=np.float64)

    beat = 60.0 / bpm
    sixteenth = beat / 4.0
    bar_sec = 4.0 * beat
    resolve_t = outro_at if outro_at is not None else max(0.0, duration - 3.9)

    prog_a = [
        ([50, 57, 60, 64, 69], 38),  # Dm9
        ([46, 53, 57, 62, 65], 34),  # Bbmaj7
        ([53, 57, 60, 64, 67], 41),  # Fmaj9
        ([48, 55, 60, 62, 64], 36),  # C(add9)
    ]
    prog_b = [
        ([46, 53, 57, 60, 62], 34),  # Bbmaj9
        ([48, 55, 60, 62, 67], 36),  # Csus2
        ([50, 57, 60, 64, 69], 38),  # Dm9
        ([53, 57, 60, 64, 69], 45),  # Fmaj7/A
    ]

    motif_intro = [(0, 1, 12), (3, 2, 12), (6, 3, 12), (8, 4, 12), (11, 2, 12), (14, 3, 12)]
    motif_groove_1 = [(0, 1, 12), (2, 2, 12), (3, 3, 12), (6, 4, 12), (8, 2, 12), (10, 3, 12), (12, 4, 12), (14, 3, 12)]
    motif_groove_2 = [(0, 2, 12), (3, 4, 12), (5, 3, 12), (6, 2, 12), (8, 1, 12), (10, 3, 12), (13, 4, 12), (15, 2, 12)]
    motif_peak = [(0, 1, 12), (2, 3, 12), (4, 4, 12), (6, 2, 12), (8, 3, 12), (10, 4, 12), (12, 2, 24), (14, 4, 12)]
    motif_inspect = [(0, 1, 12), (4, 3, 12), (8, 4, 12), (12, 2, 12)]

    peak_bells = [
        [(0.0, 81), (1.5, 79), (2.5, 77), (3.5, 74)],
        [(0.0, 76), (1.0, 79), (2.0, 81), (3.0, 84)],
        [(0.0, 81), (1.5, 77), (2.5, 76), (3.5, 74)],
        [(0.0, 77), (1.5, 81), (2.5, 86), (3.5, 84)],
    ]

    kick = synth_tech_kick()
    kick_times: list[float] = []
    total_bars = max(1, int((resolve_t - 0.12) / bar_sec))

    bar = 0
    while bar * bar_sec < resolve_t - 0.12:
        bar_t = bar * bar_sec
        frac = bar / max(1, total_bars)
        if frac < 0.13:
            sec = "intro"
        elif frac < 0.42:
            sec = "groove"
        elif frac < 0.58:
            sec = "lift"
        elif frac < 0.74:
            sec = "peak"
        elif frac < 0.82:
            sec = "inspect"
        elif frac < 0.90:
            sec = "bash"
        else:
            sec = "glide"

        prog = prog_b if sec in ("peak", "bash") else prog_a
        voicing, bass_m = prog[bar % 4]

        pad_cutoff = {"intro": 780.0, "groove": 1020.0, "lift": 1240.0, "peak": 1520.0, "inspect": 880.0, "bash": 1280.0, "glide": 960.0}[sec]
        pad_vel = 0.15 if sec in ("intro", "inspect", "glide") else 0.18
        add_stereo(pads, bar_t, synth_prophet_pad([midi_to_hz(m) for m in voicing[:4]], bar_sec * 1.06, vel=pad_vel, cutoff=pad_cutoff))

        if sec == "intro":
            motif, p_vel, p_bright = motif_intro, 0.21, 0.85
        elif sec == "inspect":
            motif, p_vel, p_bright = motif_inspect, 0.22, 0.90
        elif sec == "peak":
            motif, p_vel, p_bright = motif_peak, 0.26, 1.25
        elif sec == "glide":
            motif = motif_intro if bar >= total_bars - 2 else motif_groove_1
            p_vel, p_bright = (0.18 if bar >= total_bars - 2 else 0.23), 0.92
        else:
            motif = motif_groove_2 if (bar % 2 == 1) else motif_groove_1
            p_vel = 0.24 if sec == "groove" else 0.26
            p_bright = 1.05 if sec == "groove" else 1.18

        for idx, (step16, note_i, oct_shift) in enumerate(motif):
            nt = bar_t + step16 * sixteenth
            if nt >= resolve_t - 0.08:
                continue
            midi_n = voicing[note_i % len(voicing)] + oct_shift
            pan = -0.34 if idx % 2 == 0 else 0.34
            accent = 1.12 if step16 in (0, 6, 12) else 0.86
            add_stereo(plucks, nt, synth_glass_pluck(midi_to_hz(midi_n), 0.36, vel=p_vel * accent, brightness=p_bright), pan=pan)

        if sec == "intro":
            if bar >= 2:
                add_stereo(bass_bus, bar_t, synth_analog_bass(midi_to_hz(bass_m), 2.8 * beat, vel=0.28, bright=0.75))
        elif sec == "inspect":
            add_stereo(bass_bus, bar_t, synth_analog_bass(midi_to_hz(bass_m), 3.6 * beat, vel=0.30, bright=0.68))
        elif sec in ("lift", "peak", "bash"):
            for s16, offset, bvel in [(0, 0, 0.38), (3, 0, 0.28), (6, 0, 0.34), (8, 12, 0.30), (10, 0, 0.32), (12, 0, 0.36), (14, 7 if sec == "bash" else 12, 0.27)]:
                bt = bar_t + s16 * sixteenth
                if bt < resolve_t - 0.08:
                    add_stereo(bass_bus, bt, synth_analog_bass(midi_to_hz(bass_m + offset), 0.28, vel=bvel, bright=1.18 if sec != "lift" else 1.0))
        else:
            for s16, offset, dur_b, bvel in [(0, 0, 1.4, 0.37), (6, 0, 0.9, 0.31), (10, 12, 0.7, 0.26), (12, 0, 0.9, 0.32)]:
                bt = bar_t + s16 * sixteenth
                if bt < resolve_t - 0.08:
                    add_stereo(bass_bus, bt, synth_analog_bass(midi_to_hz(bass_m + offset), dur_b * beat, vel=bvel, bright=0.95))

        if sec == "peak":
            for b_off, bm in peak_bells[bar % 4]:
                lt = bar_t + b_off * beat
                if lt < resolve_t - 0.15:
                    add_stereo(leads, lt, synth_bell_lead(midi_to_hz(bm), 1.05, vel=0.19), pan=0.28 if b_off >= 2.0 else -0.28)
        elif sec == "groove" and frac >= 0.26:
            for b_off, bm in peak_bells[bar % 4][:2]:
                add_stereo(leads, bar_t + b_off * beat, synth_bell_lead(midi_to_hz(bm), 0.85, vel=0.10), pan=-0.22 if b_off == 0 else 0.24)

        if sec == "intro":
            if bar >= 2:
                for b_idx in (0.0, 2.0):
                    kt = bar_t + b_idx * beat
                    add_stereo(drums, kt, kick, gain=0.58)
                    kick_times.append(kt)
        elif sec == "inspect":
            add_stereo(drums, bar_t, kick, gain=0.52)
            kick_times.append(bar_t)
            for s16 in range(0, 16, 4):
                add_stereo(drums, bar_t + s16 * sixteenth, synth_micro_hat(rng, accent=(s16 == 0)), pan=0.22 if s16 % 8 == 0 else -0.22, gain=0.65)
        elif sec == "glide" and bar >= total_bars - 2:
            add_stereo(drums, bar_t, kick, gain=0.48)
            kick_times.append(bar_t)
        else:
            kick_beats = [0.0, 1.0, 2.0, 3.0] if sec in ("peak", "bash") else [0.0, 1.5, 2.0, 3.5]
            for kb in kick_beats:
                kt = bar_t + kb * beat
                if kt < resolve_t - 0.1:
                    add_stereo(drums, kt, kick, gain=0.88 if kb in (0.0, 2.0) else 0.66)
                    kick_times.append(kt)
            for sb, sp in [(1.0, -0.10), (3.0, 0.12)]:
                st = bar_t + sb * beat
                if st < resolve_t - 0.1:
                    add_stereo(drums, st, synth_minimal_snap(rng), pan=sp, gain=0.82 if sec in ("peak", "bash") else 0.68)
            for s16 in range(16):
                ht = bar_t + s16 * sixteenth
                if ht >= resolve_t - 0.1:
                    continue
                if sec == "groove" and s16 % 2 == 1 and s16 not in (7, 15):
                    continue
                is_open = (s16 == 14) and (bar % 2 == 1) and sec in ("lift", "peak", "bash")
                add_stereo(drums, ht, synth_micro_hat(rng, accent=(s16 % 4 == 2), open_hat=is_open), pan=0.30 if s16 % 2 == 0 else -0.30, gain=0.82 if sec in ("peak", "bash") else 0.70)

        bar += 1

    # Subtle risers before groove & peak sections
    if resolve_t > 12.0:
        add_stereo(pads, max(0.0, resolve_t * 0.13 - 1.8), synth_riser(rng, dur=1.8, gain=0.10))
        add_stereo(pads, max(0.0, resolve_t * 0.58 - 1.8), synth_riser(rng, dur=1.8, gain=0.12))

    # Resolving Fmaj9 outro chord
    outro_notes = [53, 60, 64, 67, 69, 72, 76]
    add_stereo(pads, resolve_t - 0.1, synth_prophet_pad([midi_to_hz(m) for m in outro_notes[:5]], 3.85, vel=0.22, cutoff=1450.0))
    for i, m in enumerate(outro_notes):
        add_stereo(leads, resolve_t + i * 0.055, synth_bell_lead(midi_to_hz(m), 3.4, vel=0.18), pan=-0.42 + 0.14 * i)
    add_stereo(bass_bus, resolve_t, synth_analog_bass(midi_to_hz(41), 3.4, vel=0.30, bright=0.72))

    dotted_8th = 0.75 * beat
    plucks = add_ping_pong_delay(plucks, delay_s=dotted_8th, feedback=0.36, mix=0.32)
    leads = add_ping_pong_delay(leads, delay_s=dotted_8th, feedback=0.40, mix=0.36)

    apply_subtle_pump(pads, kick_times, depth=0.28, release_s=0.19)
    apply_subtle_pump(plucks, kick_times, depth=0.16, release_s=0.14)

    melodic = add_plate_reverb(pads + plucks + leads, wet_scale=0.80)
    bgm = melodic + bass_bus + drums

    fade_in_n = min(n, int(0.32 * SR))
    bgm[:fade_in_n] *= np.linspace(0.0, 1.0, fade_in_n)[:, None]
    fade_out_start = max(0, int((duration - 1.9) * SR))
    bgm[fade_out_start:] *= np.linspace(1.0, 0.0, n - fade_out_start)[:, None]

    sfx = _render_sfx(n, rng, events, transpose=5.0, bell=True)
    mix = bgm + sfx * 0.92
    peak = float(np.max(np.abs(mix))) if len(mix) else 0.0
    if peak > 0.0:
        mix = mix / max(peak, 0.95) * 0.89
    mix = np.tanh(mix * 1.08) / np.tanh(1.08) * 0.92
    return (mix * 32767.0).astype(np.int16)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=(
            "Synthesize 48kHz stereo BGM + synced UI SFX WAV.\n"
            "Events JSON is a list of objects with keys: "
            "{type: 'whoosh'|'pop'|'chime'|'typing', t: seconds, ...}."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--style", choices=["pulse", "epiano"], default="pulse", help="BGM style: 7-section 'pulse' (default) or 'epiano'.")
    parser.add_argument("--duration", type=float, default=38.0, help="Total audio duration in seconds.")
    parser.add_argument("--bpm", type=float, help="BGM tempo in BPM (default: 122 for pulse, 112 for epiano).")
    parser.add_argument("--outro-at", type=float, help="Timestamp for resolving outro chord (default: duration - 3.9).")
    parser.add_argument("--events", help="Path to JSON file listing synced SFX events.")
    parser.add_argument("--seed", type=int, default=20261128, help="Deterministic PRNG seed.")
    parser.add_argument("--out", required=True, help="Output WAV file path.")
    args = parser.parse_args()

    bpm = args.bpm if args.bpm is not None else (122.0 if args.style == "pulse" else 112.0)
    events = json.loads(Path(args.events).read_text()) if args.events else []
    if args.style == "pulse":
        pcm = render_audio_pulse(args.duration, bpm, args.outro_at, events, args.seed)
    else:
        pcm = render_audio_epiano(args.duration, bpm, args.outro_at, events, args.seed)
    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(str(out_path), SR, pcm)
    print(f"Synthesized {out_path} ({args.style}, {args.duration:.1f}s, {bpm:.0f} BPM, {SR}Hz stereo, {out_path.stat().st_size / 1024 / 1024:.2f} MB)")


if __name__ == "__main__":
    main()

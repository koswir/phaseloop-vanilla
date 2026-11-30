// src/lib/mpc-project-exporter.js
//
// Builds an Akai MPC project (.xpj + "<name>_[ProjectData]" folder) from PhaseLoop scenes:
// every PhaseLoop track becomes an MPC audio track, every scene a Clip Matrix row, every
// assigned loop a looping audio clip whose length (in whole bars) comes from the audio length
// and the project tempo.
//
// The .xpj format is not documented by Akai. It is a gzipped text file: five header lines
// ("ACVS", firmware version, "SerialisableProjectData", "json", "Linux") followed by JSON.
// This exporter edits an empty project saved by MPC OS 3.10.1.12 and inserts tracks and clips
// copied from a project made by hand on the same firmware (see ./mpc/templates.js).
// It has been checked on that firmware only.
//
// The JSON is read and written losslessly (numbers keep their original text) because the
// template holds 64-bit integers that a JavaScript number cannot represent.

import pako from 'pako';
import { EMPTY_PROJECT_XPJ_B64, PROJECT_PARTS_JSON_GZ_B64 } from './mpc/templates.js';

export const PPQ = 960;                       // MPC pulses per quarter note
const CLIP_VOLUME = '0.5011872053146362';     // MPC's default clip level (-6 dB)
const MAX_SCENES = 8;                         // scene rows in the empty template

// ---------------------------------------------------------------------------------------------
// Lossless JSON: numbers are kept as RawNumber holding their source text.

export class RawNumber {
    constructor(text) { this.text = text; }
    static int(n) { return new RawNumber(String(Math.round(n))); }
    static float(x) {
        if (!Number.isFinite(x)) throw new Error(`invalid number ${x}`);
        const s = String(x);
        return new RawNumber(/[.eE]/.test(s) ? s : `${s}.0`);
    }
    get value() { return Number(this.text); }
}

export function parseJsonLossless(text) {
    let i = 0;
    const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
    const value = () => {
        ws();
        const c = text[i];
        if (c === '{') {
            i++; const obj = {}; ws();
            if (text[i] === '}') { i++; return obj; }
            for (;;) {
                ws(); const key = string(); ws();
                if (text[i++] !== ':') throw new Error(`':' expected at ${i}`);
                obj[key] = value(); ws();
                const d = text[i++];
                if (d === '}') return obj;
                if (d !== ',') throw new Error(`',' or '}' expected at ${i}`);
            }
        }
        if (c === '[') {
            i++; const arr = []; ws();
            if (text[i] === ']') { i++; return arr; }
            for (;;) {
                arr.push(value()); ws();
                const d = text[i++];
                if (d === ']') return arr;
                if (d !== ',') throw new Error(`',' or ']' expected at ${i}`);
            }
        }
        if (c === '"') return string();
        if (text.startsWith('true', i)) { i += 4; return true; }
        if (text.startsWith('false', i)) { i += 5; return false; }
        if (text.startsWith('null', i)) { i += 4; return null; }
        const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 40));
        if (!m) throw new Error(`unexpected character at ${i}`);
        i += m[0].length;
        return new RawNumber(m[0]);
    };
    const string = () => {
        if (text[i] !== '"') throw new Error(`string expected at ${i}`);
        let j = i + 1;
        while (text[j] !== '"') { if (text[j] === '\\') j++; j++; }
        const s = JSON.parse(text.slice(i, j + 1));
        i = j + 1;
        return s;
    };
    const v = value(); ws();
    if (i !== text.length) throw new Error('trailing data');
    return v;
}

// Same layout as the MPC writes: one value per line, no indentation.
export function stringifyMpcJson(v) {
    if (v instanceof RawNumber) return v.text;
    if (Array.isArray(v)) return v.length ? `[\n${v.map(stringifyMpcJson).join(',\n')}\n]` : '[]';
    if (v !== null && typeof v === 'object') {
        const keys = Object.keys(v);
        return keys.length ? `{\n${keys.map(k => `${JSON.stringify(k)}: ${stringifyMpcJson(v[k])}`).join(',\n')}\n}` : '{}';
    }
    if (typeof v === 'number') throw new Error('plain JS number in MPC JSON; use RawNumber');
    return JSON.stringify(v);
}

const b64ToBytes = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

function loadTemplates() {
    const raw = pako.ungzip(b64ToBytes(EMPTY_PROJECT_XPJ_B64), { to: 'string' });
    const split = raw.indexOf('{');
    const parts = parseJsonLossless(pako.ungzip(b64ToBytes(PROJECT_PARTS_JSON_GZ_B64), { to: 'string' }));
    return { header: raw.slice(0, split), project: parseJsonLossless(raw.slice(split)), parts };
}

// Deep copy that keeps RawNumber values (they are immutable, so they can be shared).
function deepCopy(o) {
    if (o instanceof RawNumber || o === null || typeof o !== 'object') return o;
    if (Array.isArray(o)) return o.map(deepCopy);
    const out = {};
    for (const k of Object.keys(o)) out[k] = deepCopy(o[k]);
    return out;
}

// ---------------------------------------------------------------------------------------------
// Tempo helpers

export function bpmFromName(name) {
    const m = /(\d+(?:[.,]\d+)?)\s*BPM/i.exec(name || '');
    return m ? parseFloat(m[1].replace(',', '.')) : null;
}

export function barsFor(seconds, bpm, beatsPerBar = 4) {
    return Math.max(1, Math.round(seconds * bpm / 60 / beatsPerBar));
}

/** Worst distance (in bars) of any loop from a whole number of bars at this tempo. */
export function barError(secondsList, bpm, beatsPerBar = 4) {
    return Math.max(...secondsList.map(s => {
        const b = s * bpm / 60 / beatsPerBar;
        return Math.abs(b - Math.max(1, Math.round(b)));
    }));
}

/**
 * Guess the tempo at which every loop is a whole number of bars (powers of two preferred).
 * Half and double tempo always fit equally well, so the caller must let the user confirm.
 */
export function inferBpm(secondsList, beatsPerBar = 4, lo = 70, hi = 180) {
    let best = null;
    for (const s of secondsList) {
        for (const bars of [1, 2, 4, 8, 16, 32, 64, 3, 6, 12, 24, 48]) {
            let bpm = bars * beatsPerBar * 60 / s;
            if (bpm < lo || bpm > hi) continue;
            bpm = Math.round(bpm * 100) / 100;
            const err = barError(secondsList, bpm, beatsPerBar);
            const pow2 = secondsList.every(x => { const n = barsFor(x, bpm, beatsPerBar); return (n & (n - 1)) === 0; });
            const key = [Math.round(err * 1000), pow2 ? 0 : 1, Math.abs(bpm - Math.round(bpm))];
            if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && (key[1] < best.key[1] || (key[1] === best.key[1] && key[2] < best.key[2])))) {
                best = { key, bpm, err };
            }
        }
    }
    return best ? { bpm: best.bpm, errorBars: best.err } : null;
}

// ---------------------------------------------------------------------------------------------
// Project builder

/**
 * @param {object} p
 * @param {number} p.bpm                project tempo
 * @param {number} p.trackCount         number of audio tracks (PhaseLoop: 8)
 * @param {Array<{name: string, clips: Array<{track: number, sample: object}>}>} p.scenes
 *        `track` is 0-based; `sample` = {stem, frames, sampleRate} and is shared (same object)
 *        between clips that use the same audio.
 * @returns {{xpjText: string, samples: object[], summary: string[]}}
 */
export function buildMpcProject({ bpm, trackCount, scenes, beatsPerBar = 4 }) {
    if (!(bpm > 0)) throw new Error('tempo missing');
    if (scenes.length > MAX_SCENES) throw new Error(`The MPC export supports up to ${MAX_SCENES} scenes (got ${scenes.length}).`);
    const { header, project, parts } = loadTemplates();
    const d = project.data;

    const samples = [];
    for (const sc of scenes) for (const c of sc.clips) if (!samples.includes(c.sample)) samples.push(c.sample);
    for (const s of samples) s.bars = barsFor(s.frames / s.sampleRate, bpm, beatsPerBar);

    const sampleRef = (s) => ({
        version: RawNumber.int(1), name: s.stem, path: `${s.stem}.wav`, loadImpl: RawNumber.int(0),
        metadata: { tempo: RawNumber.float(bpm), rootNote: RawNumber.int(60), tune: RawNumber.float(0), key: 'C Major' },
    });

    const trackNames = Array.from({ length: trackCount }, (_, i) => `Audio ${String(i + 1).padStart(3, '0')}`);
    const colours = parts.trackColours;
    const newTracks = trackNames.map((tn, i) => {
        const t = deepCopy(parts.audioTrack);
        t.name = tn;
        t.program.name = tn;
        t.colour = colours[i % colours.length];
        const onTrack = [];
        for (const sc of scenes) for (const c of sc.clips) if (c.track === i && !onTrack.includes(c.sample)) onTrack.push(c.sample);
        t.program.samples = onTrack.map(sampleRef);
        return t;
    });
    d.tracks = [...newTracks, ...d.tracks];
    d.samples = samples.map(sampleRef);

    scenes.forEach((sc, n) => {
        const row = d.sharedClipMatrixData[n];
        row.name = sc.name;
        row.clips = [...sc.clips].sort((a, b) => a.track - b.track).map(c => {
            const pulses = RawNumber.int(c.sample.bars * beatsPerBar * PPQ);
            const clip = deepCopy(parts.matrixClip);
            Object.assign(clip, {
                startPulses: RawNumber.int(0), endPulses: pulses, loopStartPulses: RawNumber.int(0), loopEndPulses: pulses,
                loop: true, name: `${trackNames[c.track]} ${n + 1}`,
            });
            Object.assign(clip.eventList.events[0].audio, {
                sample: sampleRef(c.sample), name: c.sample.stem, tempo: RawNumber.float(bpm),
                volume: new RawNumber(CLIP_VOLUME), sliceStart: RawNumber.int(0), sliceEnd: RawNumber.int(c.sample.frames - 1),
                warpEnable: true, length: pulses,
            });
            return { key: trackNames[c.track], value: clip };
        });
    });

    const allNames = d.tracks.map(t => t.name).sort();
    const seq = deepCopy(parts.sequence);
    seq.value.bpm = RawNumber.float(bpm);
    seq.value.trackClipMaps = [allNames.map(nm => {
        const c = deepCopy(parts.sequenceClip);
        c.name = nm;
        return { key: nm, value: c };
    })];
    d.sequences = [seq];
    d.clipPlayerData.trackClipTransportMap = allNames.map(nm => ({ key: nm, value: [{ key: RawNumber.int(0), value: RawNumber.int(0) }] }));

    const summary = scenes.map(sc => `${sc.name}: ` +
        [...sc.clips].sort((a, b) => a.track - b.track).map(c => `T${c.track + 1}=${c.sample.bars} bars`).join(', '));
    return { xpjText: header + stringifyMpcJson(project), samples, summary };
}

/** gzip the project text the way MPC stores it. */
export function gzipXpj(xpjText) {
    return pako.gzip(new TextEncoder().encode(xpjText));
}

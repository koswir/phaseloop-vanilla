// Node test for the MPC exporter: node tests/mpc-exporter.test.mjs [reference.xpj]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pako from 'pako';
import { parseJsonLossless, stringifyMpcJson, buildMpcProject, inferBpm, bpmFromName, barsFor } from '../src/lib/mpc-project-exporter.js';
import { EMPTY_PROJECT_XPJ_B64 } from '../src/lib/mpc/templates.js';

// 1. lossless round trip of the template
const raw = pako.ungzip(Uint8Array.from(atob(EMPTY_PROJECT_XPJ_B64), c => c.charCodeAt(0)), { to: 'string' });
const body = raw.slice(raw.indexOf('{'));
assert.equal(stringifyMpcJson(parseJsonLossless(body)), body, 'template round trip must be byte-identical');
console.log('ok  template round trip byte-identical');

// 2. tempo helpers
assert.equal(bpmFromName('realigned_1 HQ - loop - Audio In - 118BPM - 2026.wav'), 118);
assert.equal(bpmFromName('0-66bpm-2026.wav'), 66);
assert.equal(bpmFromName('0-20260811.020124-#cb19a-loop.wav'), null);
const loopy = [7.27275, 14.545479, 29.0909375];
assert.equal(inferBpm(loopy).bpm, 132);
assert.equal(barsFor(16.271145833, 118), 8);
console.log('ok  tempo helpers (inferBpm gives 132 for the 66 BPM jam: caller must confirm)');

// 3. Miracje: same scenes as the hand-made project
const mk = (stem, frames) => ({ stem, frames, sampleRate: 48000 });
const s1 = mk('realigned_1 HQ - loop - Audio In - 118BPM - 2026-11-15-02-26', 781015);
const s2 = mk('realigned_2 HQ - thatindiegirl - Audio In - 118BPM - 2026-11-15-02-28', 781015);
const s3 = mk('realigned_3 HQ - loop - Highpass - 118BPM - 2026-11-15-02-25', 195253);
const s5 = mk('realigned_5 HQ - loop - Audio In - 118BPM - 2026-11-15-02-28', 781015);
const s7 = mk('realigned_7 HQ - thatindiegirl - Audio In - 118BPM - 2026-11-15-02-29', 781015);
const s6 = mk('realigned_6 HQ - loop - Audio In - 118BPM - 2026-11-15-02-36', 1562032);
const res = buildMpcProject({ bpm: 118, trackCount: 8, scenes: [
    { name: 'Scene 1', clips: [{ track: 0, sample: s1 }, { track: 1, sample: s2 }, { track: 2, sample: s3 }, { track: 4, sample: s5 }, { track: 6, sample: s7 }] },
    { name: 'Scene 2', clips: [{ track: 0, sample: s1 }, { track: 2, sample: s3 }, { track: 4, sample: s5 }, { track: 5, sample: s6 }] },
]});
console.log('ok  built:', res.summary.join(' | '));
assert.equal(res.samples.length, 6);

// 4. compare with the Python converter output that played correctly on the MPC
const ref = process.argv[2];
if (ref) {
    const refText = pako.ungzip(fs.readFileSync(ref), { to: 'string' });
    const a = JSON.parse(res.xpjText.slice(res.xpjText.indexOf('{')));
    const b = JSON.parse(refText.slice(refText.indexOf('{')));
    const diffs = [];
    const walk = (x, y, p) => {
        if (typeof x === 'number' && typeof y === 'number') { if (Math.abs(x - y) > 1e-9 * Math.max(1, Math.abs(y))) diffs.push(`${p}: ${x} vs ${y}`); return; }
        if (x && y && typeof x === 'object' && typeof y === 'object') {
            const ks = new Set([...Object.keys(x), ...Object.keys(y)]);
            for (const k of ks) { if (!(k in x) || !(k in y)) diffs.push(`${p}/${k} missing`); else walk(x[k], y[k], `${p}/${k}`); }
            return;
        }
        if (x !== y) diffs.push(`${p}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
    };
    walk(a, b, '');
    assert.equal(res.xpjText.slice(0, res.xpjText.indexOf('{')), refText.slice(0, refText.indexOf('{')), 'header');
    if (diffs.length) { console.log(diffs.slice(0, 20).join('\n')); }
    assert.equal(diffs.length, 0, 'project must match the Python converter output');
    console.log('ok  identical to the Python converter output (which plays on the MPC)');
}

// src/controllers/mpcProjectExporterController.js
//
// "Export MPC": writes a .zip holding an Akai MPC project (MPC OS 3.10):
//   <name>.xpj
//   <name>_[ProjectData]/realigned_*.wav   (16-bit, one file per distinct loop)
// Unzip it on the MPC's drive and open the .xpj. Tracks map to MPC audio tracks 1-8, scenes to
// Clip Matrix rows, and every loop becomes a looping clip whose length in bars comes from the
// audio length and the tempo the user confirms.

import JSZip from 'jszip';
import { getScenes, getActiveScene, getGlobal, getGroup, getTracks, dom } from '../state/data.js';
import { createRealignedBuffer, bufferToWav } from '../audio.js';
import { showError } from '../ui/globalUI.js';
import { buildMpcProject, gzipXpj, bpmFromName, inferBpm, barError } from '../lib/mpc-project-exporter.js';

function suggestTempo(scenes) {
    for (const scene of scenes) {
        for (const audioData of scene.audioAssignments.values()) {
            const bpm = bpmFromName(audioData.name);
            if (bpm) return { bpm, note: 'taken from the file names' };
        }
    }
    const durations = [];
    for (const scene of scenes) for (const a of scene.audioAssignments.values()) durations.push(a.audioBuffer.duration);
    const guess = inferBpm(durations);
    if (guess) {
        return { bpm: guess.bpm, note: `guessed from the loop lengths. ${guess.bpm / 2} and ${guess.bpm * 2} BPM fit equally well` };
    }
    return { bpm: null, note: 'not found in the file names' };
}

/**
 * Turns a name into one that is safe as an MPC project name and as a file and folder name on
 * FAT/exFAT drives: plain ASCII letters, digits, spaces and - _ ( ) [ ]. Dots become "-":
 * the project name is the .xpj file name without its extension and also names the
 * "<name>_[ProjectData]" folder.
 */
export function sanitizeProjectName(name) {
    return name
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')    // ą -> a, é -> e ...
        .replace(/ł/g, 'l').replace(/Ł/g, 'L')
        .replace(/\./g, '-')
        .replace(/[^A-Za-z0-9 _()\[\]-]+/g, ' ')            // plain ASCII only, to be safe on the MPC
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40)
        .trim();
}

const defaultProjectName = (scenes, exportSelectedOnly, bpm) => sanitizeProjectName(
    `${exportSelectedOnly ? scenes[0].name : 'PhaseLoop'} ${bpm ? String(bpm).replace('.', '-') + 'bpm' : ''}`);

/**
 * Shows the export settings dialog (tempo and project name).
 * @returns {Promise<{bpm: number, name: string} | null>} null when cancelled.
 */
function showExportDialog({ suggestion, scenes, exportSelectedOnly }) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.id = 'mpc-export-dialog';
        overlay.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4';
        overlay.innerHTML = `
            <form class="w-full max-w-md bg-gray-800 text-white rounded-xl shadow-2xl p-6 space-y-4" novalidate>
                <h2 class="text-xl font-bold">Export MPC project</h2>
                <label class="block space-y-1">
                    <span class="text-sm text-gray-300">Project name</span>
                    <input name="name" type="text" maxlength="60" autocomplete="off"
                        class="w-full rounded-lg bg-gray-900 border border-gray-600 px-3 py-2 focus:outline-none focus:border-[#e81f40]">
                    <span class="block text-xs text-gray-400" data-role="name-note"></span>
                </label>
                <label class="block space-y-1">
                    <span class="text-sm text-gray-300">Tempo (BPM)</span>
                    <input name="bpm" type="text" inputmode="decimal" autocomplete="off"
                        class="w-full rounded-lg bg-gray-900 border border-gray-600 px-3 py-2 focus:outline-none focus:border-[#e81f40]">
                    <span class="block text-xs text-gray-400" data-role="bpm-note"></span>
                </label>
                <p class="text-sm text-rose-400 hidden" data-role="error"></p>
                <div class="flex items-center justify-end space-x-3 pt-2">
                    <span class="mr-auto text-xs text-gray-500">MPC export v3</span>
                    <button type="button" data-role="cancel" class="bg-gray-600 hover:bg-gray-500 font-bold py-2 px-4 rounded-lg">Cancel</button>
                    <button type="submit" class="bg-[#e81f40] hover:bg-[#c8102e] font-bold py-2 px-4 rounded-lg">Export</button>
                </div>
            </form>`;
        const form = overlay.querySelector('form');
        const bpmInput = form.elements.bpm;
        const nameInput = form.elements.name;
        const nameNote = form.querySelector('[data-role="name-note"]');
        const error = form.querySelector('[data-role="error"]');
        form.querySelector('[data-role="bpm-note"]').textContent =
            suggestion.bpm ? `Suggested ${suggestion.bpm} BPM, ${suggestion.note}.` : `Tempo ${suggestion.note}.`;

        const readBpm = () => parseFloat(bpmInput.value.replace(',', '.'));
        let nameEdited = false;
        const updateNameNote = () => {
            const clean = sanitizeProjectName(nameInput.value);
            nameNote.textContent = clean
                ? `Saved as "${clean}.xpj" with the folder "${clean}_[ProjectData]". Rename it on the MPC with Save As, not by renaming the file.`
                : 'Enter a name.';
        };
        bpmInput.value = suggestion.bpm ? String(suggestion.bpm) : '';
        nameInput.value = defaultProjectName(scenes, exportSelectedOnly, suggestion.bpm);
        updateNameNote();

        bpmInput.addEventListener('input', () => {
            if (!nameEdited) nameInput.value = defaultProjectName(scenes, exportSelectedOnly, readBpm() || null);
            updateNameNote();
        });
        nameInput.addEventListener('input', () => { nameEdited = true; updateNameNote(); });

        const close = (result) => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            resolve(result);
        };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(null); } e.stopPropagation(); };
        document.addEventListener('keydown', onKey, true);   // keeps Space from toggling playback while typing
        form.querySelector('[data-role="cancel"]').addEventListener('click', () => close(null));
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            const bpm = readBpm();
            const name = sanitizeProjectName(nameInput.value);
            const fail = (msg) => { error.textContent = msg; error.classList.remove('hidden'); };
            if (!(bpm >= 20 && bpm <= 400)) return fail('Enter a tempo between 20 and 400 BPM.');
            if (!name) return fail('Enter a project name.');
            close({ bpm, name });
        });

        document.body.appendChild(overlay);
        nameInput.focus();
        nameInput.select();
    });
}

async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function handleMpcProjectExport() {
    const button = dom.exportMpcBtn;
    const buttonText = dom.exportMpcBtnText;
    if (!button || !buttonText) return;

    const exportSelectedOnly = getGlobal('exportSelectedOnly');
    let scenes = exportSelectedOnly ? [getActiveScene()] : getScenes();
    scenes = scenes.filter(s => s && s.audioAssignments.size > 0);
    const tracks = getTracks();
    if (scenes.length === 0) return;

    const originalText = buttonText.textContent;
    try {
        const settings = await showExportDialog({ suggestion: suggestTempo(scenes), scenes, exportSelectedOnly });
        if (!settings) return;
        const { bpm, name: projectName } = settings;

        button.disabled = true;
        buttonText.textContent = 'Building...';

        const audioContext = getGlobal('audioContext');
        const byHash = new Map();
        const usedStems = new Set();
        const mpcScenes = [];

        for (const scene of scenes) {
            const group = getGroup(scene.groupId);
            const clips = [];
            for (const [trackId, audioData] of scene.audioAssignments.entries()) {
                const track = tracks.findIndex(t => t.id === trackId);
                if (track === -1) continue;

                // Written at the rate the browser decoded it (44.1 or 48 kHz); the MPC plays both.
                const realigned = createRealignedBuffer(audioData, group.loopStart, audioContext);
                const wavBytes = new Uint8Array(await bufferToWav(realigned).arrayBuffer());
                const hash = await sha256Hex(wavBytes);

                let sample = byHash.get(hash);
                if (!sample) {
                    const base = `realigned_${audioData.name.replace(/\.[^/.]+$/, '')}`.replace(/[\\/:*?"<>|]/g, '_');
                    let stem = base;
                    for (let k = 2; usedStems.has(stem.toLowerCase()); k++) stem = `${base}_${k}`;
                    usedStems.add(stem.toLowerCase());
                    sample = { stem, frames: realigned.length, sampleRate: realigned.sampleRate, wavBytes, seconds: realigned.duration };
                    byHash.set(hash, sample);
                }
                clips.push({ track, sample });
            }
            mpcScenes.push({ name: scene.name, clips });
        }

        const samples = [...byHash.values()];
        const err = barError(samples.map(s => s.seconds), bpm);
        if (err > 0.05 && !window.confirm(
            `At ${bpm} BPM some loops are not a whole number of bars (off by up to ${(err * 100).toFixed(0)}% of a bar). ` +
            'Their clip lengths will be rounded. Export anyway?')) {
            return;
        }

        const { xpjText } = buildMpcProject({ bpm, trackCount: tracks.length, scenes: mpcScenes });

        const zip = new JSZip();
        zip.file(`${projectName}.xpj`, gzipXpj(xpjText));
        const dataFolder = zip.folder(`${projectName}_[ProjectData]`);
        for (const s of samples) dataFolder.file(`${s.stem}.wav`, s.wavBytes);
        const zipBlob = await zip.generateAsync({ type: 'blob' });

        const a = document.createElement('a');
        a.href = URL.createObjectURL(zipBlob);
        a.download = `${projectName}_MPC.zip`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(a.href);
    } catch (err) {
        console.error('Error creating MPC project:', err);
        showError(`Failed to create the MPC project: ${err.message || err}`);
    } finally {
        button.disabled = false;
        buttonText.textContent = originalText;
    }
}

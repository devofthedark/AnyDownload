const ORIGIN = chrome.runtime.getURL('').slice(0, -1);
const iframeNode = createNode('iframe');

const statusEl = document.getElementById('status');
const startBtn = document.getElementById('start');
const cancelBtn = document.getElementById('cancel');
const progressWrap = document.getElementById('progress-wrap');
const progressEl = document.getElementById('progress');
const filesEl = document.getElementById('files');
const closeBtn = document.getElementById('close');
const videoSel = document.getElementById('video-format');
const audioSel = document.getElementById('audio-format');
const loadFormatsBtn = document.getElementById('load-formats');
const outputSel = document.getElementById('output-format');
const outputWarning = document.getElementById('output-warning');
const cookiesBox = document.getElementById('use-cookies');
const memoryNote = document.getElementById('memory-note');
const subtitlesWarning = document.getElementById('subtitles-warning');
// What goes into the file besides the media, see MediabunnyEmbedPP in dl.py
const embedBoxes = {
    metadata: document.getElementById('embed-metadata'),
    thumbnail: document.getElementById('embed-thumbnail'),
    subtitles: document.getElementById('embed-subtitles'),
};
document.getElementById('version').textContent = `v${chrome.runtime.getManifest().version}`;
const NS = 'ytx';
// whether the worker has said it's ready, and why it failed for good if it did (see fail())
let ready = false;
let failure = null;
iframeNode.handle("dl", async (params, {signal}) => {
    console.debug("dl file");
    const {name, file} = params;
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    
    const li = document.createElement('li');
    li.textContent = `Saved: ${name}`;
    filesEl.appendChild(li);
    // revoking straight after click() can cancel the download before it starts reading
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
});

iframeNode.handle("status", async ({ text }) => {
    statusEl.textContent = text;
});

iframeNode.handle("muxProgress", async (params, {signal}) => {
    progressWrap.classList.add('active');
    progressEl.value = params.progress;
    statusEl.textContent = `${params.label ?? 'Merging'}… ${Math.round(params.progress * 100)}%`;
});

function formatBytes(n) {
    if (n == null || !isFinite(n)) return null;
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatEta(s) {
    if (s == null || !isFinite(s)) return null;
    s = Math.max(0, Math.round(s));
    const m = Math.floor(s / 60), sec = s % 60;
    return m > 0 ? `${m}m ${sec}s` : `${sec}s`;
}

iframeNode.handle("dl_progress", async (params, {signal}) => {
    const { status, filename, stream, downloaded_bytes, total_bytes, total_bytes_estimate, speed, eta,
        fragment_index, fragment_count } = params;
    const total = total_bytes ?? total_bytes_estimate;
    // "video stream (1080p)" / "audio stream" when they're fetched separately, else the file name
    const name = stream ?? (filename ? filename.split('/').pop() : '');

    if (status === 'downloading') {
        progressWrap.classList.add('active');
        if (total) {
            progressEl.value = downloaded_bytes / total;
        } else {
            progressEl.removeAttribute('value');
        }

        const parts = [];
        if (total) parts.push(`${Math.round((downloaded_bytes / total) * 100)}%`);
        else if (downloaded_bytes != null) parts.push(formatBytes(downloaded_bytes));
        if (fragment_count) parts.push(`fragment ${fragment_index ?? 0}/${fragment_count}`);
        const speedStr = formatBytes(speed);
        if (speedStr) parts.push(`${speedStr}/s`);
        const etaStr = formatEta(eta);
        if (etaStr) parts.push(`ETA ${etaStr}`);

        statusEl.textContent = `Downloading ${name} — ${parts.join(' • ')}`;
    } else if (status === 'finished') {
        progressEl.value = 1;
        statusEl.textContent = `Downloaded ${name}`;
    } else if (status === 'error') {
        statusEl.textContent = `Error downloading ${name}`;
    }
});

// containers the worker can write, split by whether the download has a video track
let outputFormats = { video: [], audio: [] };

function fillOutputs() {
    const prev = outputSel.value;
    const exts = videoSel.value === 'none' ? outputFormats.audio : outputFormats.video;
    while (outputSel.options.length > 1) outputSel.remove(1);
    for (const ext of exts) outputSel.add(new Option(`.${ext}`, ext));
    // falls back to "default" if the previous choice isn't offered for this mode
    outputSel.value = exts.includes(prev) ? prev : 'default';
    outputWarning.classList.toggle('active', outputSel.value !== 'default');
}
outputSel.addEventListener('change', () => {
    outputWarning.classList.toggle('active', outputSel.value !== 'default');
});
videoSel.addEventListener('change', fillOutputs);

iframeNode.handle("ready", async ({ outputs, inMemory } = {}) => {
    ready = true;
    if (outputs) outputFormats = outputs;
    fillOutputs();
    // the worker has no OPFS here (e.g. a Firefox private window), see memory-fs.js
    memoryNote.classList.toggle('active', !!inMemory);
    setBusy(false);
    statusEl.textContent = 'Ready to download';
});

const hasCodec = (c) => c != null && c !== 'none';
let formatsById = new Map();

// The labels leave out yt-dlp's format IDs, which mean nothing to people; each option's value is its ID
function videoLabel(f) {
    const parts = [];
    if (f.height) parts.push(`${f.height}p`);
    else if (f.note) parts.push(f.note);
    if (f.fps) parts.push(`${Math.round(f.fps)}fps`);
    parts.push(f.ext);
    if (hasCodec(f.vcodec)) parts.push(f.vcodec.split('.')[0]);
    if (hasCodec(f.acodec)) parts.push('+ audio');
    const size = formatBytes(f.filesize);
    if (size) parts.push(`~${size}`);
    return parts.join(' ');
}

function audioLabel(f) {
    const parts = [];
    const br = f.abr ?? f.tbr;
    if (br) parts.push(`${Math.round(br)}k`);
    parts.push(f.ext);
    if (hasCodec(f.acodec)) parts.push(f.acodec.split('.')[0]);
    if (f.note) parts.push(f.note);
    const size = formatBytes(f.filesize);
    if (size) parts.push(`~${size}`);
    return parts.join(' ');
}

function fillSelect(sel, formats, label) {
    // keep the "default" and "none" options, drop any previously loaded formats
    while (sel.options.length > 2) sel.remove(2);
    // until formats are loaded, an unselectable hint says how to get them
    if (!formatsLoaded) {
        const hint = new Option('Click "Load available formats" to pick a quality');
        hint.disabled = true;
        sel.add(hint);
    }
    // yt-dlp sorts worst -> best
    for (const f of [...formats].reverse()) {
        sel.add(new Option(label(f), f.id));
    }
}

// Build a yt-dlp format selector from the dropdowns.
// undefined means "let yt-dlp decide", i.e. the original behaviour.
function formatSelector() {
    const v = videoSel.value, a = audioSel.value;
    if (v === 'default' && a === 'default') return undefined;
    // Sites that don't serve audio and video separately only have formats with both, so fall back
    // to those; the worker then drops the unwanted track (see onlyTrack)
    if (v === 'none') return a === 'default' ? 'ba/b' : a;
    if (a === 'none') return v === 'default' ? 'bv/b' : v;
    // without a video of its own to add the audio to, all there is comes with audio already
    if (v === 'default') return `bv+${a}/b`;
    // A format that already carries audio doesn't need a second track merged in. Many sites don't say
    // whether theirs do: with no separate audio to be had, it's the format alone.
    if (a === 'default') return hasCodec(formatsById.get(v)?.acodec) ? v : `${v}+ba/${v}`;
    return `${v}+${a}`;
}

// which track to keep when the other one was set to "None", or undefined for both
function onlyTrack() {
    if (videoSel.value === 'none') return 'audio';
    if (audioSel.value === 'none') return 'video';
    return undefined;
}

function updateStartEnabled() {
    startBtn.disabled = !!failure || (videoSel.value === 'none' && audioSel.value === 'none');
}
videoSel.addEventListener('change', updateStartEnabled);
audioSel.addEventListener('change', updateStartEnabled);

// formats are only loaded once, until something changes what's on offer (see resetFormats)
let formatsLoaded = false;

// The formats loaded before don't count any more and can be loaded again
function resetFormats() {
    if (!formatsLoaded) return;
    formatsLoaded = false;
    formatsById = new Map();
    // a loaded format that was picked goes back to "default"
    fillSelect(videoSel, [], videoLabel);
    fillSelect(audioSel, [], audioLabel);
    loadFormatsBtn.textContent = 'Load available formats';
    loadFormatsBtn.disabled = busy;
    fillOutputs();
    updateSubtitlesEnabled();
    updateStartEnabled();
}
// what's on offer depends on the cookies (on YouTube even the client asked differs, see dl.py)
cookiesBox.addEventListener('change', resetFormats);
// The page turned into another one, e.g. another video on YouTube, with the panel still open (see content.js)
let pagesSeen = 0;
iframeNode.handle("navigated", async () => {
    pagesSeen++;
    resetFormats();
});

// The "Embed" boxes are remembered from one panel to the next, unlike "Use Cookies"
const EMBED_KEY = 'embed';
const embedChoices = () => Object.fromEntries(Object.entries(embedBoxes).map(([key, box]) => [key, box.checked]));
// the boxes start out as iframe.html has them, which is also what's remembered until one is changed
chrome.storage.local.get({ [EMBED_KEY]: embedChoices() }).then(({ [EMBED_KEY]: saved }) => {
    for (const [key, box] of Object.entries(embedBoxes)) box.checked = saved[key] ?? box.checked;
    updateSubtitlesWarning();
});
for (const box of Object.values(embedBoxes)) {
    box.addEventListener('change', () => chrome.storage.local.set({ [EMBED_KEY]: embedChoices() }));
}

// While the worker loads formats or downloads, the choices are locked and Cancel takes Download's place
let busy = true;
function setBusy(value) {
    busy = value;
    startBtn.hidden = busy;
    cancelBtn.hidden = !busy;
    cancelBtn.disabled = false;
    cancelBtn.textContent = 'Cancel';
    for (const el of [videoSel, audioSel, outputSel, cookiesBox, ...Object.values(embedBoxes)]) el.disabled = busy;
    loadFormatsBtn.disabled = busy || formatsLoaded;
    updateSubtitlesEnabled();
    updateStartEnabled();
}

// an audio-only download has nowhere to put subtitles, so dl.py doesn't fetch any for one
function updateSubtitlesEnabled() {
    const audioOnly = videoSel.value === 'none';
    embedBoxes.subtitles.disabled = busy || !!failure || audioOnly;
    embedBoxes.subtitles.parentElement.title = audioOnly
        ? "Audio-only downloads can't hold subtitles"
        : 'The subtitles, as a track you can turn on in the player';
    updateSubtitlesWarning();
}
videoSel.addEventListener('change', updateSubtitlesEnabled);

// Mediabunny embeds subtitles as WebVTT, which in MP4 and Matroska few players read (FFmpeg can't, as of
// 9.0); WebM's they do. "Auto" may well end up .mp4, so it gets the warning too. MOV can't take them at all,
// so dl.py saves them as a file of their own there.
function updateSubtitlesWarning() {
    const wanted = embedBoxes.subtitles.checked && videoSel.value !== 'none';
    subtitlesWarning.classList.toggle('active', wanted && !['webm', 'mov'].includes(outputSel.value));
}
outputSel.addEventListener('change', updateSubtitlesWarning);
embedBoxes.subtitles.addEventListener('change', updateSubtitlesWarning);

// A worker call that can take a while, offering Cancel meanwhile. A cancelled one throws an AbortError.
async function workerJob(method, params) {
    setBusy(true);
    progressWrap.classList.remove('active');
    try {
        return await iframeNode.call('worker', method, params, { timeout: 0 });
    } catch (e) {
        // the bar would otherwise stay wherever the failed or cancelled job left it
        progressWrap.classList.remove('active');
        throw e;
    } finally {
        // after fail() everything stays off
        if (!failure) setBusy(false);
    }
}
const wasCancelled = (e) => e.name === 'AbortError';

// What the site hands over can depend on the cookies either way (on YouTube even the client yt-dlp asks
// differs, see dl.py), so a failure suggests trying again with "Use Cookies" the other way round. Not for
// dl.py's own refusals, e.g. of a playlist, which cookies don't change (see NotSupported there).
function failedStatus(prefix, e, usedCookies) {
    if (e.name === 'UnsupportedPageError') return `${prefix}${e.message}`;
    return `${prefix}${e.message.replace(/\.$/, '')}. Try again with "Use Cookies" ${usedCookies ? 'unchecked' : 'checked'}.`;
}

// `warning` is what didn't stop the job but may have cost it some formats (see _solver_problem in dl.py)
const withWarning = (text, warning) => warning ? `${text}. ${warning}` : text;

// The worker stops at the next point it checks, then the job's call ends with an AbortError
cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cancelling…';
    iframeNode.notify('worker', 'cancel', {});
});

loadFormatsBtn.addEventListener('click', async () => {
    statusEl.textContent = 'Loading formats…';
    const cookies = cookiesBox.checked;
    const page = pagesSeen;
    try {
        // a playlist fails here, as it does for Download (see PlaylistNotSupported in dl.py)
        const { formats, warning } = await workerJob('formats', { cookies });
        if (page !== pagesSeen) {
            statusEl.textContent = 'The page changed while its formats were loading. Load them again to pick one.';
            return;
        }
        formatsLoaded = true;
        loadFormatsBtn.disabled = true;
        formatsById = new Map(formats.map((f) => [f.id, f]));
        fillSelect(videoSel, formats.filter((f) => f.vcodec !== 'none'), videoLabel);
        // only "none" rules audio out: an unknown acodec can still be audio, e.g. HLS audio renditions
        fillSelect(audioSel, formats.filter((f) => f.vcodec === 'none' && f.acodec !== 'none'), audioLabel);
        loadFormatsBtn.textContent = `${formats.length} formats loaded`;
        statusEl.textContent = withWarning('Ready to download', warning);
    } catch (e) {
        // after fail() the status already says what went wrong
        if (failure) return;
        statusEl.textContent = wasCancelled(e) ? 'Cancelled' : failedStatus('Error loading formats: ', e, cookies);
    }
});

let worker = new Worker("/core/worker/worker.js");
iframeNode.connect("worker", workerLink(worker));

// The worker is gone or never got going, so nothing can be downloaded any more: the controls stay
// off and the status keeps saying why.
function fail(message) {
    if (failure) return;
    failure = message;
    // fails the formats/start call still waiting on the worker, if any
    iframeNode.disconnect('worker');
    worker.terminate();
    startBtn.hidden = false;
    cancelBtn.hidden = true;
    for (const el of [startBtn, videoSel, audioSel, outputSel, cookiesBox, loadFormatsBtn, ...Object.values(embedBoxes)]) {
        el.disabled = true;
    }
    progressWrap.classList.remove('active');
    statusEl.textContent = `Error: ${message.replace(/\.$/, '')}. Close this panel and open it again to retry.`;
}
// the browser's or Pyodide's own message alone (e.g. "NetworkError") doesn't say what failed
const startFailed = (why) => fail(why ? `couldn't start the downloader (${why.replace(/\.$/, '')})` : "couldn't start the downloader");
// the worker caught its own startup failing (see main() in worker.js)
iframeNode.handle("failed", async ({ message }) => startFailed(message));
// An error the worker didn't catch. Before it's ready, that means it never got going, e.g. a library
// failed to load. Once it's ready, calls report their own errors, so this is only logged.
worker.addEventListener('error', (e) => {
    if (ready) return;
    e.preventDefault();
    startFailed(e.message);
});

// The content script sends us its end of a private channel (see content.js). The page is our parent
// window too and can post here as well, so only take a port whose token content stored for us.
window.addEventListener('message', async function bridgeHandshake(e) {
    if (e.source !== window.parent || e.data?.[NS] !== 'bridge' || !e.ports[0]) return;
    const key = `bridge:${e.data.token}`;
    const { [key]: valid } = await chrome.storage.local.get(key);
    if (!valid) return;
    window.removeEventListener('message', bridgeHandshake);
    await chrome.storage.local.remove(key);
    iframeNode.connect('content', messagePortLink(e.ports[0]));
    // give the worker and the content script a direct channel of their own
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ [NS]: 'bridge', to: 'content' }, [port1]);
    iframeNode.notify('content', 'bridge', { port: port2 }, { transfer: [port2] });
});
iframeNode.route("sw", "content");

// The page can reach the sandbox frame through window.frames and navigate it to a page of its own,
// so whatever loads there has to prove it's the sandbox: it answers with the secret from its URL,
// which no other document can read.
const sandboxSecret = crypto.getRandomValues(new Uint32Array(4)).join('-');
const sandbox_iframe = document.createElement("iframe");
sandbox_iframe.src = chrome.runtime.getURL(`/core/sandbox/sandbox.html#${sandboxSecret}`);
sandbox_iframe.sandbox = "allow-scripts";
sandbox_iframe.style.display = "none";
sandbox_iframe.addEventListener('load', () => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (e) => {
        port1.onmessage = null;
        if (e.data?.[NS] !== 'sandbox' || e.data.secret !== sandboxSecret) {
            port1.close();
            return;
        }
        iframeNode.connect("sandbox", messagePortLink(port1));
    };
    // the sandbox has an opaque origin, so it can't be addressed by one
    sandbox_iframe.contentWindow.postMessage({ [NS]: 'sandbox' }, '*', [port2]);
}, { once: true });
document.body.appendChild(sandbox_iframe);

closeBtn.addEventListener('click', () => {
    iframeNode.notify('content', 'close', {});
});

// Drag the panel by its header. The iframe can't move itself, so send the offset since
// the drag started to the content script. Screen coordinates stay put while the iframe
// moves under the cursor, unlike client coordinates.
const header = document.querySelector('header');
let dragStart = null;
header.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('#close')) return;
    dragStart = { x: e.screenX, y: e.screenY };
    header.setPointerCapture(e.pointerId);
    header.classList.add('dragging');
    iframeNode.notify('content', 'dragStart', {});
});
header.addEventListener('pointermove', (e) => {
    if (!dragStart) return;
    iframeNode.notify('content', 'drag', { dx: e.screenX - dragStart.x, dy: e.screenY - dragStart.y });
});
const endDrag = () => {
    dragStart = null;
    header.classList.remove('dragging');
};
header.addEventListener('pointerup', endDrag);
header.addEventListener('pointercancel', endDrag);

// Download stays available afterwards, however it went, to download again or with other choices
startBtn.addEventListener('click', async () => {
    statusEl.textContent = 'Starting download…';
    const output = outputSel.value === 'default' ? undefined : outputSel.value;
    const cookies = cookiesBox.checked;
    try {
        const { saved, warning } = await workerJob('start', {
            cookies, format: formatSelector(), output, only: onlyTrack(), embed: embedChoices(),
        });
        statusEl.textContent = withWarning(`Finished, saved ${saved.length} file${saved.length === 1 ? '' : 's'}`, warning);
    } catch (e) {
        if (failure) return;
        statusEl.textContent = wasCancelled(e) ? 'Cancelled' : failedStatus('Error: ', e, cookies);
    }
});

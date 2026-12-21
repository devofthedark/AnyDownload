// End-to-end check: loads the unpacked extension into a real browser, opens a local page with an
// ffmpeg-made stream (separate video + mono AAC audio), and runs one download through the panel.
//   --media dash      DASH, video and audio as separate adaptation sets
//   --media hls       HLS, the audio in an EXT-X-MEDIA rendition, which yt-dlp gives no acodec
//   --media playlist  a page with both of the above, which yt-dlp extracts as a playlist; passes if the
//                     panel refuses it without downloading anything
// --formats clicks "Load available formats" first and logs what it found.
// --break <how> damages the copied extension (see BREAKS) and passes if the panel reports that it
// failed to start, rather than hanging. --root tests the extension in another directory (e.g. an
// older checkout) instead of this one. --stall headers|body makes the server hang on the first media
// segment (see serve()), which the download has to time out and retry; --cross serves the media from
// a second origin, so the worker fetches it instead of the content script.
// --cancel clicks Cancel while the download is stuck on a stalled segment (--stall body unless
// given), checks the panel comes back, then downloads again. --close closes the panel there instead,
// which has to end the stalled request at once. --media none is a page with no video,
// which passes if the panel says so in one line rather than a traceback. --badge (Firefox only)
// clicks the toolbar button, as far as a script can, on a page the extension can't run on.
// --agree clicks the toolbar button before the terms are accepted, which has to open them rather than the
// panel, then accepts them there and downloads. Without it they count as accepted from the start.
// --youtube page|embed (Chromium only) tests that the chrome-store build refuses YouTube, so --root defaults
// to dist/chrome-store, against a stand-in for youtube.com, with no access to the real one: page clicks the
// button on YouTube itself, which has to show the notice instead of the panel, embed on a page with a YouTube
// video in it, which the panel has to refuse without asking YouTube for anything.
// --updater <case> (Chromium only) tests the chrome build's update checker, so --root defaults to
// dist/chrome (see `npm run package`), against a stand-in for GitHub (see serveGithub()) whose latest
// release is 9.9.9: newer (the panel offers it and the update page downloads it), same (the release is
// this version), rc-tag (its tag is "9.9.9rc1"), bad-digest (the zip doesn't match its checksum),
// no-asset (it has no chrome zip), rate-limited (GitHub refuses), replace / reload (newer, then Reload,
// with the manifest's version changed as replacing the files would, or without).
// --url <page> downloads from a real site instead (e.g. a YouTube video), with nothing served locally,
// and passes on one saved file with the tracks picked, which default to both as the page comes. Only the
// extension's own console is logged then, without its console.debug. --profile <dir> keeps the browser
// profile in <dir>/<browser> rather than a throwaway one, so a site can stay signed in: --login opens it
// at --url (YouTube unless given) with no extension and no automation, for signing in by hand, and returns
// once the browser quits. --cookies checks the panel's "Use Cookies" first. --clients <a,b,...> sets the
// YouTube clients yt-dlp asks, instead of dl.py's (visionos, or web_embedded with --cookies; "default" is
// yt-dlp's own choice, which depends on being signed in), and --verbose turns on
// yt-dlp's debug output. --min-height <n> needs the saved video, and with --formats the formats offered,
// to go up to at least <n>p. --formats-only stops once the formats are loaded and judges only those.
// --log <file> writes what's logged to <file> as well. --watch <regex> (Chromium only) logs the headers the
// browser really sent with each request whose URL matches, cookies and credentials redacted, and what came
// back, e.g. --watch youtubei/v1/player for the YouTube client and the playability of each player request.
// --rewrite-headers ua,hints,referer,client-data,fetch-meta,embed-referer (Chromium only, an experiment) puts the named
// headers of the requests --watch matches back the way yt-dlp would send them (see REWRITES), to find which
// of what the browser adds YouTube objects to. --dump <dir> saves the raw request and response bodies of
// the requests --watch matches into <dir>, for replaying them elsewhere. They aren't redacted, so they hold
// the session's identifiers (and a signed-in profile's account ones).
// --embed <list> sets the panel's "Embed" boxes to just the ones named (metadata,thumbnail,subtitles, or none),
// and gives the local page a poster (the thumbnail, --thumb-format webp|jpg|png) and a subtitle track
// (--sub-format vtt|srt). Passes if each one named ends up in the file, as a cover art stream or a subtitle
// track, or is saved as a file of its own where the output's container can't hold it, and the others don't.
// --theme light|dark|system sets the browser's own light/dark setting (Chromium's appearance mode, Firefox's
// website appearance; system leaves it to follow the OS), on a test page that asks for the other one, and
// passes if the panel and the welcome page follow the browser, not the page. --screenshots <dir> saves what
// they looked like there.
//
// Usage: node scripts/e2e.mjs [--browser chromium|firefox] [--media dash|hls|playlist|none] [--formats]
//                             [--video default|none|<id>] [--audio default|none|<id>]
//                             [--output default|mp3|flac|opus|...] [--source-audio aac|opus|...] [--headed] [--keep]
//                             [--break worker-script|pyodide|bridge] [--root <dir>] [--quiet]
//                             [--stall headers|body] [--cross] [--cancel] [--close] [--badge] [--agree]
//                             [--youtube page|embed]
//                             [--updater newer|same|rc-tag|bad-digest|no-asset|rate-limited|replace|reload]
//                             [--url <page>] [--profile <dir>] [--login] [--cookies] [--clients default|<a,b,...>]
//                             [--verbose] [--min-height <n>] [--formats-only] [--log <file>] [--watch <regex>]
//                             [--rewrite-headers ua,hints,referer,client-data,fetch-meta,embed-referer] [--anonymous] [--dump <dir>]
//                             [--theme light|dark|system] [--screenshots <dir>]
//                             [--embed none|metadata,thumbnail,subtitles] [--thumb-format webp|jpg|png] [--sub-format vtt|srt]
//
// Needs `npm install` (libs/ and the devDependencies) and ffmpeg/ffprobe on PATH. Chromium runs
// Playwright's Chrome for Testing (`npx playwright-core install chromium`) or CHROME_PATH: branded Chrome
// ignores --load-extension, and a plain Chromium build can't decode AAC. Firefox runs FIREFOX_PATH, or
// else `firefox` from PATH, driven over WebDriver BiDi. scripts/e2e-suite.mjs runs the sets of these CI does.
//
// The panel is opened as a user would, by the toolbar button: in Firefox through the button's own action, in
// Chromium by sending the extension the event a click does (see clickButton). The extension is copied to a temp
// dir first, for the options that change something in it.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { format, parseArgs } from 'node:util';

const ROOT = path.join(import.meta.dirname, '..');

const { values: opts } = parseArgs({
    options: {
        browser: { type: 'string', default: 'chromium' },
        media: { type: 'string', default: 'dash' },
        formats: { type: 'boolean', default: false },
        'formats-only': { type: 'boolean', default: false },
        'probe-headers': { type: 'boolean', default: false },
        'want-header': { type: 'string', multiple: true },
        video: { type: 'string' },
        audio: { type: 'string' },
        output: { type: 'string' },
        // the test stream's audio codec, e.g. opus to make an m4a output re-encode it to AAC
        'source-audio': { type: 'string', default: 'aac' },
        // the test stream's length, e.g. a few minutes to time converting it
        seconds: { type: 'string', default: '5' },
        headed: { type: 'boolean', default: false },
        keep: { type: 'boolean', default: false },
        break: { type: 'string' },
        root: { type: 'string' },
        // drop the browser's console output, which on Firefox is mostly its own and ~100 KB a run
        quiet: { type: 'boolean', default: false },
        stall: { type: 'string' },
        cross: { type: 'boolean', default: false },
        cancel: { type: 'boolean', default: false },
        close: { type: 'boolean', default: false },
        badge: { type: 'boolean', default: false },
        agree: { type: 'boolean', default: false },
        youtube: { type: 'string' },
        updater: { type: 'string' },
        url: { type: 'string' },
        log: { type: 'string' },
        profile: { type: 'string' },
        login: { type: 'boolean', default: false },
        cookies: { type: 'boolean', default: false },
        clients: { type: 'string' },
        verbose: { type: 'boolean', default: false },
        'min-height': { type: 'string' },
        watch: { type: 'string' },
        'rewrite-headers': { type: 'string' },
        anonymous: { type: 'boolean', default: false },
        dump: { type: 'string' },
        theme: { type: 'string' },
        screenshots: { type: 'string' },
        embed: { type: 'string' },
        'thumb-format': { type: 'string', default: 'webp' },
        'sub-format': { type: 'string', default: 'vtt' },
    },
});
// the local media is downloaded as audio only, a real page as it comes
opts.video ??= opts.url ? 'default' : 'none';
opts.audio ??= 'default';
opts.output ??= opts.url ? 'default' : 'mp3';
if (opts['formats-only']) opts.formats = true;
// --embed: which of the panel's "Embed" boxes to check, the rest unchecked
const EMBEDS = ['metadata', 'thumbnail', 'subtitles'];
const embed = opts.embed === undefined ? null : new Set(opts.embed === 'none' ? [] : opts.embed.split(','));
for (const what of embed ?? []) {
    if (!EMBEDS.includes(what)) throw new Error(`unknown --embed ${what}, expected some of ${EMBEDS.join(',')} or none`);
}
if (opts['rewrite-headers'] && !opts.watch) throw new Error('--rewrite-headers needs --watch <regex> for the requests to rewrite');
// these need the local server or the extension's own pages
if (opts.url && (opts.stall || opts.cross || opts.cancel || opts.close || opts.updater || opts.badge || opts.youtube)) {
    throw new Error("--url can't be combined with --stall, --cross, --cancel, --close, --updater, --badge or --youtube");
}
// cancelling is tested where the download can't get on by itself
if ((opts.cancel || opts.close) && !opts.stall) opts.stall = 'body';
if (opts.theme && !['light', 'dark', 'system'].includes(opts.theme)) throw new Error(`unknown --theme ${opts.theme}`);
// only the chrome build has the update checker
if (opts.updater && !opts.root) opts.root = path.join(ROOT, 'dist', 'chrome');
if (opts.youtube) {
    if (!['page', 'embed'].includes(opts.youtube)) throw new Error(`unknown --youtube ${opts.youtube}`);
    // only the chrome-store build refuses it
    opts.root ??= path.join(ROOT, 'dist', 'chrome-store');
    // the embedded video is all there is on the page
    opts.media = 'none';
}

const READY_TIMEOUT = 5 * 60_000; // Pyodide + wheels on a cold profile
const DOWNLOAD_TIMEOUT = 10 * 60_000;
// a broken start has to be reported well before this; the worker gives up on the page after 30 s
const BREAK_TIMEOUT = 90_000;
// a stalled request costs one 20 s timeout, so a download that isn't done by then is stuck
const STALL_TIMEOUT = 2 * 60_000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anydownload-e2e-'));
// --profile: kept across runs, one per browser; a leading ~ is the home directory
const profileDir = () => opts.profile
    ? path.join(path.resolve(opts.profile.replace(/^~(?=$|\/)/, os.homedir())), opts.browser)
    : path.join(tmp, 'profile');
// --log <file>: what's logged here goes there too, as a verbose run's output is long enough to get cut short
const logFile = opts.log && fs.openSync(opts.log, 'w');
const stamp = (args) => format(`[e2e ${((performance.now()) / 1000).toFixed(1)}s]`, ...args);
const log = (...args) => {
    const line = stamp(args);
    console.log(line);
    if (logFile) fs.writeSync(logFile, `${line}\n`);
};
// the browser's console, which --quiet keeps out of the output but not out of --log's file
const logBrowser = (...args) => {
    if (!opts.quiet) return log(...args);
    if (logFile) fs.writeSync(logFile, `${stamp(args)}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, timeout, interval = 500) {
    const end = Date.now() + timeout;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(interval);
    }
}

function run(cmd, args) {
    const res = spawnSync(cmd, args, { encoding: 'utf8' });
    if (res.error) throw new Error(`${cmd}: ${res.error.message}`);
    if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${res.stderr}`);
    return res.stdout;
}

// 5 s (or --seconds) of 320x240 video and mono 44.1 kHz AAC (or --source-audio)
const SOURCE = [
    '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=25:duration=${opts.seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${opts.seconds}`,
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', opts['source-audio'], '-ac', '1', '-b:a', '96k',
];

// as separate DASH adaptation sets
function makeDash(dir) {
    fs.mkdirSync(dir, { recursive: true });
    run('ffmpeg', [...SOURCE,
        '-adaptation_sets', 'id=0,streams=v id=1,streams=a',
        '-f', 'dash', path.join(dir, 'stream.mpd'),
    ]);
    return 'stream.mpd';
}

// as an HLS video variant whose audio is an EXT-X-MEDIA rendition, in MPEG-TS segments
function makeHls(dir) {
    fs.mkdirSync(dir, { recursive: true });
    run('ffmpeg', [...SOURCE,
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes',
        '-master_pl_name', 'master.m3u8',
        '-hls_segment_filename', path.join(dir, '%v_%03d.ts'),
        path.join(dir, '%v.m3u8'),
    ]);
    return 'master.m3u8';
}

// --embed: a poster for the page's videos in --thumb-format, and an English subtitle track in --sub-format
const SUBTITLE_CUES = [['00:00:00.500', '00:00:02.000', 'First line'], ['00:00:02.500', '00:00:04.000', 'Second line']];
function makeExtras(media) {
    fs.mkdirSync(media, { recursive: true });
    const thumb = `thumb.${opts['thumb-format']}`;
    run('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90', '-frames:v', '1', path.join(media, thumb)]);
    const sub = `subs.${opts['sub-format']}`;
    const srt = opts['sub-format'] === 'srt';
    const cues = SUBTITLE_CUES.map(([from, to, text], i) => srt
        ? `${i + 1}\n${from.replace('.', ',')} --> ${to.replace('.', ',')}\n${text}\n`
        : `${from} --> ${to}\n${text}\n`);
    fs.writeFileSync(path.join(media, sub), (srt ? '' : 'WEBVTT\n\n') + cues.join('\n'));
    return {
        attributes: ` poster="/media/${thumb}"`,
        tracks: `<track kind="subtitles" src="/media/${sub}" srclang="en" label="English">`,
    };
}

// --youtube: a made-up video's ID, which are 11 characters
const YOUTUBE_ID = 'AnyDownload';

// `mediaOrigin` is where the page points for its media: '' for the page's own origin
function makeMedia(mediaOrigin = '') {
    const media = path.join(tmp, 'site', 'media');
    const videos = [];
    if (opts.media === 'dash' || opts.media === 'playlist') videos.push(`${mediaOrigin}/media/dash/${makeDash(path.join(media, 'dash'))}`);
    if (opts.media === 'hls' || opts.media === 'playlist') videos.push(`${mediaOrigin}/media/hls/${makeHls(path.join(media, 'hls'))}`);
    if (!videos.length && opts.media !== 'none') throw new Error(`unknown --media ${opts.media}`);
    fs.mkdirSync(path.join(tmp, 'site'), { recursive: true });
    // --theme: a page with a theme of its own, the other one, which the panel mustn't take after
    const pageTheme = { light: 'dark', dark: 'light' }[opts.theme];
    // --embed: the thumbnail and subtitles yt-dlp finds for a <video> are its poster and <track>s
    const extras = embed ? makeExtras(media) : { attributes: '', tracks: '' };
    fs.writeFileSync(path.join(tmp, 'site', 'index.html'),
        '<!doctype html><meta charset="utf-8"><title>AnyDownload e2e</title>\n' +
        (pageTheme ? `<style>:root { color-scheme: ${pageTheme}; background: ${pageTheme === 'dark' ? '#000' : '#fff'}; }</style>\n` : '') +
        videos.map((src) => `<video controls src="${src}"${extras.attributes}>${extras.tracks}</video>\n`).join('') +
        (opts.youtube === 'embed' ? `<iframe src="https://www.youtube.com/embed/${YOUTUBE_ID}"></iframe>\n` : ''));
}

const TYPES = {
    '.html': 'text/html', '.mpd': 'application/dash+xml', '.m4s': 'video/iso.segment', '.mp4': 'video/mp4',
    '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t',
    '.vtt': 'text/vtt', '.srt': 'application/x-subrip', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png',
};

// --stall: the first media segment asked for gets no response at all ("headers") or half its body
// ("body"), and then nothing, so only a timeout gets the download going again. Shared by both servers.
let stalledPath = null;
// when the browser closed the stalled request's connection
let stallEndedAt = null;
// media segments the extension asked for, from either server: only downloading asks for these, extracting
// reads the manifests
let segmentRequests = 0;
// --want-header: what each of the extension's manifest and segment requests arrived with
const mediaRequests = [];
// --formats: what the panel said once "Load available formats" was done, and the tallest video offered
let formatsStatus = null;
let formatsMaxHeight = null;
// --embed: whether the panel warned that subtitles in .mp4/.mkv don't show in many players
let subtitlesWarned = null;

// --updater: the release the stand-in for GitHub offers, and what it was asked
const REPO = 'devofthedark/AnyDownload';
const UPDATE_VERSION = '9.9.9';
const UPDATE_ZIP = crypto.randomBytes(300_000); // the update page only checks its size and hash
const UPDATE_ETAG = '"e2e-release"';
const RATE_LIMIT_RESET = Math.floor(Date.now() / 1000) + 3600;
const githubRequests = [];
let extVersion; // the tested extension's, see makeExtension()

function releaseFor(base) {
    const tag = { same: extVersion, 'rc-tag': `${UPDATE_VERSION}rc1` }[opts.updater] ?? UPDATE_VERSION;
    const name = `anydownload-${tag}-chrome.zip`;
    const sha256 = opts.updater === 'bad-digest' ? '0'.repeat(64) : crypto.createHash('sha256').update(UPDATE_ZIP).digest('hex');
    return {
        tag_name: tag,
        name: tag,
        draft: false,
        prerelease: false,
        html_url: `${base}/gh/${REPO}/releases/tag/${tag}`,
        published_at: '2026-10-05T12:00:00Z',
        // as GitHub renders the notes' Markdown for the application/vnd.github.html+json the update check asks for
        body_html: '<p>A release for testing.</p>\n<ul>\n<li>one change</li>\n<li>another change</li>\n</ul>',
        assets: opts.updater === 'no-asset' ? [] : [{
            name,
            size: UPDATE_ZIP.length,
            digest: `sha256:${sha256}`,
            browser_download_url: `${base}/gh/${REPO}/releases/download/${tag}/${name}`,
        }],
    };
}

// GitHub's API under /gh-api and its site under /gh, where makeExtension() points the update check
function serveGithub(req, res, p) {
    const base = `http://${req.headers.host}`;
    if (p === `/gh-api/repos/${REPO}/releases/latest`) {
        const ifNoneMatch = req.headers['if-none-match'] ?? null;
        githubRequests.push({ path: p, ifNoneMatch });
        if (opts.updater === 'rate-limited') {
            res.writeHead(403, { 'Content-Type': 'application/json', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(RATE_LIMIT_RESET) });
            res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        } else if (ifNoneMatch === UPDATE_ETAG) {
            res.writeHead(304, { ETag: UPDATE_ETAG }).end();
        } else {
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: UPDATE_ETAG });
            res.end(JSON.stringify(releaseFor(base)));
        }
        return;
    }
    // GitHub sends release downloads on to another host; this sends them to another path
    const download = new RegExp(`^/gh/${REPO}/releases/download/[^/]+/([^/]+)$`).exec(p);
    if (download) {
        githubRequests.push({ path: p });
        res.writeHead(302, { Location: `/gh-assets/${download[1]}` }).end();
    } else if (p.startsWith('/gh-assets/')) {
        githubRequests.push({ path: p });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': UPDATE_ZIP.length });
        res.end(UPDATE_ZIP);
    } else {
        res.writeHead(404).end();
    }
}

function serve(label = 'page') {
    const site = path.join(tmp, 'site');
    const server = http.createServer((req, res) => {
        const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        if (opts.updater && p.startsWith('/gh')) return serveGithub(req, res, p);
        // --probe-headers: what each probe request arrived with, exactly
        const echo = /^\/echo\/(.+)$/.exec(p);
        if (echo) {
            echoed.set(echo[1], req.rawHeaders);
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
            res.end('ok');
            return;
        }
        const file = path.join(site, p === '/' ? 'index.html' : p);
        if (!file.startsWith(site) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
            res.writeHead(404).end();
            return;
        }
        const type = TYPES[path.extname(file)] || 'application/octet-stream';
        // which of the extension's fetches asked: the page's (content script) or the extension's own
        const from = `origin ${req.headers.origin ?? '-'}, referer ${req.headers.referer ?? '-'}`;
        // With --cross the content script asks first, as the page's Origin, and fails CORS straight away;
        // the worker then asks itself, with no Origin. Stall the worker's request, as that's the one tested.
        const target = !opts.cross || !req.headers.origin;
        // not the page's own <video>s, which Chrome plays HLS in itself
        const dest = req.headers['sec-fetch-dest'];
        if (/\.(ts|m4s)$/.test(p) && dest !== 'video' && dest !== 'audio') segmentRequests++;
        // the extension's requests (fetch's, not the page's own <video>s), for --want-header
        if (p.startsWith('/media/') && dest === 'empty') mediaRequests.push({ path: p, headers: req.headers, server: label });
        if (opts.stall && !stalledPath && target && /\.(ts|m4s)$/.test(p)) {
            stalledPath = p;
            log(`server: stalling ${p} (${opts.stall}; ${from})`);
            if (opts.stall === 'body') {
                const data = fs.readFileSync(file);
                res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
                res.write(data.subarray(0, data.length >> 1));
            }
            req.socket.on('close', () => {
                stallEndedAt ??= performance.now();
                log(`server: the client gave up on the stalled ${p}`);
            });
            return;
        }
        if (p === stalledPath) log(`server: ${p} asked for again (${from})`);
        res.writeHead(200, { 'Content-Type': type });
        fs.createReadStream(file).pipe(res);
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function patch(file, from, to) {
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes(from)) throw new Error(`${file} no longer contains ${JSON.stringify(from)}`);
    fs.writeFileSync(file, src.replace(from, to));
}

// ways to break the copied extension so the panel can't start
const BREAKS = {
    // a library the worker loads up front is missing, so its script stops with an uncaught error
    'worker-script': (ext) => fs.rmSync(path.join(ext, 'libs/mediabunny/mediabunny-mp3-encoder.js')),
    // Pyodide can't load its standard library, so the worker's async startup rejects
    'pyodide': (ext) => fs.rmSync(path.join(ext, 'libs/pyodide/python_stdlib.zip')),
    // the content script hands the panel a token it never stored, so the panel never gets the page's channel
    'bridge': (ext) => patch(path.join(ext, 'core/content/content.js'),
        '{ ytx: "bridge", token }', '{ ytx: "bridge", token: "not-the-stored-one" }'),
};

// a copy of the extension, changed only as the options ask
function makeExtension(origin) {
    const ext = path.join(tmp, 'extension');
    const root = opts.root ? path.resolve(opts.root) : path.join(ROOT, 'src');
    // src/ gets the generated libs/ from the top of the repo, as scripts/package.mjs builds it, not any
    // old src/libs/ left from before libs/ moved there. A build (dist/<target>) or checkout has its own.
    const libs = opts.root && fs.existsSync(path.join(root, 'libs')) ? path.join(root, 'libs') : path.join(ROOT, 'libs');
    const skip = new Set(['node_modules', 'scripts', 'package.json', 'package-lock.json', 'libs']);
    const skipped = (name) => name.startsWith('.') || skip.has(name);
    if (!fs.existsSync(path.join(libs, 'vendor.js'))) {
        throw new Error('libs/ is missing or incomplete; run `npm install` first');
    }
    fs.cpSync(root, ext, {
        recursive: true,
        dereference: true,
        filter: (src) => !skipped(path.relative(root, src).split(path.sep)[0]),
    });
    fs.cpSync(libs, path.join(ext, 'libs'), { recursive: true, dereference: true });
    log(`libs: ${Object.entries(JSON.parse(fs.readFileSync(path.join(libs, 'vendor.js'), 'utf8')
        .replace(/^[^]*?self\.VENDOR = /, '').replace(/;\s*$/, '')).versions ?? {})
        .filter(([name]) => ['mediabunny', 'yt-dlp', 'pyodide'].includes(name)).map((e) => e.join(' ')).join(', ')}`);
    if (opts.break) {
        if (!BREAKS[opts.break]) throw new Error(`unknown --break ${opts.break}`);
        BREAKS[opts.break](ext);
    }
    if (opts.updater) {
        const check = path.join(ext, 'updater', 'check.js');
        if (!fs.existsSync(check)) throw new Error(`${root} has no update checker; --updater needs the chrome build (npm run package)`);
        patch(check, "const API = 'https://api.github.com';", `const API = '${origin}/gh-api';`);
        patch(check, "const SITE = 'https://github.com';", `const SITE = '${origin}/gh';`);
    }
    const dlPy = path.join(ext, 'core/worker/dl.py');
    if (opts.clients) {
        // "default" works here too: yt-dlp takes it for its own choice, as if nothing was pinned
        patch(dlPy, '"player_client": [YT_PLAYER_CLIENT[use_cookies]]', `"player_client": ${JSON.stringify(opts.clients.split(','))}`);
    }
    if (opts.verbose) patch(dlPy, '"progress_with_newline": True,', '"progress_with_newline": True, "verbose": True,');
    // --anonymous (an experiment): with --cookies yt-dlp still reads them, but every request goes without them
    if (opts.anonymous) {
        patch(path.join(ext, 'core/worker/worker.js'), 'const credentials = sameOrigin && useCookies ?', 'const credentials = false ?');
    }
    // --want-header: every request asks for these, as an extractor would (a JSON object is a Python dict too)
    if (opts['want-header']) {
        patch(dlPy, '        _check_cancelled()\n        new_headers = {}',
            `        _check_cancelled()\n        request.headers.update(${JSON.stringify(wantedHeaders())})\n        new_headers = {}`);
    }
    extVersion = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8')).version;
    return ext;
}

// --agree: the toolbar button before the terms are accepted opens them and not the panel, until they're
// accepted there. Written once for both drivers: `agreementPages` returns the open tabs with the terms, each
// with an evaluate() and a close(), and `panelOpen` whether the test page has the panel.
async function agreeFirst({ click, agreementPages, panelOpen }) {
    const opened = (what) => waitFor(what, async () => {
        const pages = await agreementPages();
        return pages.length > 0 && pages;
    }, 30_000);
    // installing opens them too (see onInstalled in background.js)
    for (const page of await opened('the terms to open on installing')) await page.close();
    await waitFor('the terms to close', async () => !(await agreementPages()).length, 10_000);

    await click();
    const [page] = await opened('the button to open the terms');
    await sleep(1000);
    if (await panelOpen()) throw new Error('the panel opened before the terms were accepted');
    const terms = async () => JSON.parse(await page.evaluate(`(async () => JSON.stringify({
        canAccept: !document.getElementById('accept').disabled,
        accepted: !document.getElementById('accepted').hidden,
        stored: (await chrome.storage.local.get({ agree: false })).agree,
    }))()`));
    const expectTerms = async (when, want) => {
        const got = await waitFor(`the terms ${when}`, async () => {
            const now = await terms();
            return Object.entries(want).every(([k, v]) => now[k] === v) && now;
        }, 5000).catch(async () => { throw new Error(`${when}, the terms are ${JSON.stringify(await terms())}, expected ${JSON.stringify(want)}`); });
        log(`${when}, the terms are ${JSON.stringify(got)}`);
    };
    await expectTerms('before checking the box', { canAccept: false, accepted: false, stored: false });
    await page.evaluate(`document.getElementById('check').click()`);
    await expectTerms('after checking the box', { canAccept: true, accepted: false, stored: false });
    await page.evaluate(`document.getElementById('accept').click()`);
    await expectTerms('after accepting', { accepted: true, stored: true });
}
const ACCEPT_TERMS = 'chrome.storage.local.set({ agree: true })';
const TERMS_PAGE = /-extension:.*\/pages\/agreement\/index\.html/;

// --profile: which cookies it has for the page, by name only, and whether yt-dlp would take them for a
// YouTube sign-in (as _has_auth_cookies in its youtube/_base.py does). Tells whether --login's sign-in
// carried over.
function logProfileCookies(names, url, what = 'profile') {
    const signedIn = names.includes('LOGIN_INFO')
        && ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'].some((name) => names.includes(name));
    log(`${what}: ${names.length} cookies for ${new URL(url).hostname}${signedIn ? ', signed in' : ', not signed in'}: ${names.join(' ')}`);
}

// Which cookies --login's browser saved for `url`, read from its cookie store: their names aren't encrypted
async function savedCookieNames(profile, url) {
    const { DatabaseSync } = await import('node:sqlite');
    const [file, query] = opts.browser === 'chromium'
        ? [path.join(profile, 'Default', 'Cookies'), 'SELECT host_key AS host, name FROM cookies']
        : [path.join(profile, 'cookies.sqlite'), 'SELECT host, name FROM moz_cookies'];
    if (!fs.existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        const host = new URL(url).hostname;
        return db.prepare(query).all()
            .filter((c) => `.${host}`.endsWith(`.${c.host.replace(/^\./, '')}`))
            .map((c) => c.name);
    } finally {
        db.close();
    }
}

// --want-header 'Name: value', lowercased as the server sees them
const wantedHeaders = () => Object.fromEntries((opts['want-header'] ?? []).map((h) => {
    const [name, ...value] = h.split(':');
    return [name.trim().toLowerCase(), value.join(':').trim()];
}));

// Whether every manifest and segment request the extension sent arrived with the wanted headers, and the
// segments with the Accept-Encoding: identity yt-dlp's HTTP downloader asks for itself. Requests from the
// worker and the page's are counted apart: with --cross the page's go to the media server as CORS
// requests, so with an Origin, and the worker's then go without one.
function wantedHeadersVerdict() {
    const wanted = { ...wantedHeaders() };
    let ok = true;
    const fromWorker = (r) => r.server === 'media' && !r.headers.origin;
    for (const [name, value] of Object.entries(wanted)) {
        const missing = mediaRequests.filter((r) => r.headers[name] !== value);
        console.log(`${name}: ${mediaRequests.length - missing.length}/${mediaRequests.length} requests had "${value}"`
            + ` (${mediaRequests.filter(fromWorker).length} from the worker)`);
        for (const r of missing.slice(0, 3)) console.log(`  ${r.path}${fromWorker(r) ? ' (worker)' : ''}: ${JSON.stringify(r.headers[name] ?? null)}`);
        if (missing.length || !mediaRequests.length) ok = false;
    }
    for (const r of mediaRequests) {
        log(`want-header: ${r.path} site=${r.headers['sec-fetch-site']} origin=${r.headers.origin ?? '-'} referer=${r.headers.referer ?? '-'}`);
    }
    const segments = mediaRequests.filter((r) => /\.(ts|m4s)$/.test(r.path));
    const identity = segments.filter((r) => r.headers['accept-encoding'] === 'identity');
    console.log(`accept-encoding: ${identity.length}/${segments.length} segment requests had "identity"`);
    if (identity.length !== segments.length || !segments.length) ok = false;
    return ok;
}

function probe(file) {
    const info = JSON.parse(run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
    return {
        file: path.basename(file),
        bytes: fs.statSync(file).size,
        format: info.format?.format_name,
        duration: Number(info.format?.duration),
        // Matroska's comes as e.g. MOVIE/TITLE, after the tag's target, and Ogg's on its audio stream
        ...(() => {
            for (const tags of [info.format?.tags, ...(info.streams ?? []).filter((st) => st.codec_type === 'audio').map((st) => st.tags)]) {
                const key = Object.keys(tags ?? {}).find((k) => /(^|\/)title$/i.test(k));
                if (key) return { title: tags[key] };
            }
            return {};
        })(),
        streams: (info.streams ?? []).map((s) => ({
            // MP4's WebVTT track (ISO 14496-30), which FFmpeg demuxes but can't read
            ...(s.codec_tag_string === 'wvtt' ? { type: 'subtitle', codec: 'wvtt' } : { type: s.codec_type, codec: s.codec_name }), channels: s.channels, sampleRate: s.sample_rate,
            ...(s.width ? { size: `${s.width}x${s.height}` } : {}),
            // cover art: a picture stream in MP4/MP3/FLAC, an attachment in Matroska
            ...(s.disposition?.attached_pic || (s.codec_type === 'attachment' && /^image\//.test(s.tags?.mimetype ?? ''))
                ? { cover: true } : {}),
            ...(s.tags?.language ? { language: s.tags.language } : {}),
        })),
    };
}

// --cancel: Cancel is clicked while the download waits on the stalled segment, which nothing else
// would end. The panel has to say so promptly and offer Download again, which is then clicked: only
// the first request for a segment stalls, so that download goes through.
const CANCEL_TIMEOUT = 15_000;
// until the download is well into waiting on the stalled segment
async function waitForStall(status) {
    await waitFor('the server to stall a segment', async () => {
        if (stalledPath) return true;
        // the download ended before it got that far, so there's nothing to interrupt
        const t = await status();
        if (/^(Finished|Error)/.test(t)) throw new Error(`the download ended before any segment stalled: ${JSON.stringify(t)}`);
        return false;
    }, DOWNLOAD_TIMEOUT, 250);
    await sleep(2000);
}

async function cancelAndRetry(evaluate, status) {
    await waitForStall(status);
    log(`cancelling; the panel says ${JSON.stringify(await status())}`);
    const clicked = performance.now();
    await evaluate(`document.getElementById('cancel').click()`);
    const text = await waitFor('the panel to stop', async () => {
        const t = await status();
        return /^(Cancelled|Finished|Error)/.test(t) && t;
    }, CANCEL_TIMEOUT, 100).catch(async (e) => {
        throw new Error(`${e.message}; the panel still says ${JSON.stringify(await status())}`);
    });
    const took = ((performance.now() - clicked) / 1000).toFixed(1);
    const controls = JSON.parse(await evaluate(`JSON.stringify({
        downloadShown: !document.getElementById('start').hidden,
        downloadEnabled: !document.getElementById('start').disabled,
        cancelHidden: document.getElementById('cancel').hidden,
        choicesEnabled: !document.getElementById('video-format').disabled,
    })`));
    log(`${took}s after Cancel the panel says ${JSON.stringify(text)}, controls ${JSON.stringify(controls)}`);
    if (text !== 'Cancelled') throw new Error(`expected "Cancelled", got ${JSON.stringify(text)}`);
    const off = Object.entries(controls).filter(([, ok]) => !ok).map(([name]) => name);
    if (off.length) throw new Error(`after cancelling, not as expected: ${off.join(', ')}`);
    log('downloading again');
    await evaluate(`document.getElementById('start').click()`);
}

// --close: the panel is closed (✕) while the download waits on the stalled segment. The worker goes with
// it, so the content script has to end the request itself, well before any timeout would. Returns how
// long the stalled request outlived the panel, or null if it was still open by CLOSE_TIMEOUT.
const CLOSE_TIMEOUT = 5_000;
async function closePanel(evaluate, status) {
    await waitForStall(status);
    log(`closing the panel; it says ${JSON.stringify(await status())}`);
    const clicked = performance.now();
    await evaluate(`document.getElementById('close').click()`);
    await waitFor('the stalled request to end', async () => stallEndedAt !== null, CLOSE_TIMEOUT, 100).catch(() => {});
    return stallEndedAt === null ? null : (stallEndedAt - clicked) / 1000;
}

// What the panel does after the page loads, written once for both drivers: `evaluate` runs an
// expression in the panel iframe and returns its value.
async function drivePanel(evaluate) {
    const status = () => evaluate(`document.getElementById('status').textContent`);
    if (opts.break) {
        // the verdict is main()'s: whatever the panel says by the deadline
        let text = '';
        await waitFor('the panel to report the failure', async () => /^Error/.test(text = await status()),
            BREAK_TIMEOUT, 1000).catch(() => {});
        return text;
    }
    await waitFor('the panel to be ready', async () => /^Ready/.test(await status()), READY_TIMEOUT, 1000);
    log('panel ready');
    if (opts.cookies) {
        // an older checkout (--root) has no such box, and always uses the cookies
        const box = await evaluate(`(() => {
            const box = document.getElementById('use-cookies');
            if (!box) return 'missing';
            box.click();
            return box.checked ? 'checked' : 'unchecked';
        })()`);
        if (box === 'unchecked') throw new Error('"Use Cookies" didn\'t check');
        log(box === 'missing' ? 'no "Use Cookies" here; this checkout always uses the cookies' : '"Use Cookies" checked');
    }

    if (opts.formats) {
        await evaluate(`document.getElementById('load-formats').click()`);
        // while loading the button is disabled; afterwards it's renamed, or re-enabled on an error
        await waitFor('the formats to load', () => evaluate(`(() => {
            const btn = document.getElementById('load-formats');
            return btn.textContent !== 'Load available formats' || !btn.disabled;
        })()`), DOWNLOAD_TIMEOUT, 1000);
        const found = await evaluate(`JSON.stringify({
            status: document.getElementById('status').textContent,
            button: document.getElementById('load-formats').textContent,
            video: [...document.getElementById('video-format').options].map((o) => o.textContent),
            audio: [...document.getElementById('audio-format').options].map((o) => o.textContent),
        })`);
        const formats = JSON.parse(found);
        formatsStatus = formats.status;
        // the labels start with the height, e.g. "1080p 30fps mp4 avc1 ~12 MB" (see videoLabel in iframe.js)
        formatsMaxHeight = Math.max(0, ...formats.video.map((label) => Number(/^(\d+)p/.exec(label)?.[1] ?? 0)));
        log(`formats: ${JSON.stringify(formats, null, 2)}`);
        // --formats-only: what's offered is the verdict (see main()), so nothing gets downloaded
        if (opts['formats-only']) return formatsStatus;
    }

    if (embed) {
        const boxes = await evaluate(`(() => {
            const wanted = ${JSON.stringify([...embed])};
            const states = {};
            for (const what of ${JSON.stringify(EMBEDS)}) {
                const box = document.getElementById('embed-' + what);
                if (!box) return 'missing';
                if (box.checked !== wanted.includes(what)) box.click();
                states[what] = box.checked;
            }
            return JSON.stringify(states);
        })()`);
        if (boxes === 'missing') throw new Error('this checkout has no "Embed" boxes');
        log(`embed: ${boxes}`);
    }

    const picked = await evaluate(`(() => {
        const set = (id, value) => {
            const sel = document.getElementById(id);
            if (![...sel.options].some((o) => o.value === value)) {
                return id + ' has no option ' + JSON.stringify(value) + ' (has ' + [...sel.options].map((o) => o.value).join(', ') + ')';
            }
            sel.value = value;
            sel.dispatchEvent(new Event('change'));
            return null;
        };
        return set('video-format', ${JSON.stringify(opts.video)})
            ?? set('audio-format', ${JSON.stringify(opts.audio)})
            ?? set('output-format', ${JSON.stringify(opts.output)});
    })()`);
    if (picked) throw new Error(picked);
    if (embed) {
        subtitlesWarned = await evaluate(`document.getElementById('subtitles-warning')?.classList.contains('active') ?? null`);
        log(`subtitles warning ${subtitlesWarned ? 'shown' : subtitlesWarned === false ? 'hidden' : 'missing'}`);
    }
    log(`picked video=${opts.video} audio=${opts.audio} output=${opts.output}; starting`);
    // every status line from here, timed by the panel itself rather than by polling it (see timingSummary)
    await evaluate(`(() => {
        const el = document.getElementById('status');
        const log = window.__statusLog = { start: Date.now(), changes: [] };
        new MutationObserver(() => log.changes.push([Date.now() - log.start, el.textContent]))
            .observe(el, { childList: true, characterData: true, subtree: true });
        document.getElementById('start').click();
    })()`);
    // the panel is gone after this, so there's nothing more to read from it
    if (opts.close) return await closePanel(evaluate, status);
    if (opts.cancel) await cancelAndRetry(evaluate, status);

    let last = '';
    const final = await waitFor('the download to finish', async () => {
        const text = await status();
        if (text !== last && !/^Downloading/.test(text)) log(`status: ${text}`);
        last = text;
        return /^(Finished|Error)/.test(text) && text;
    }, opts.stall ? STALL_TIMEOUT : DOWNLOAD_TIMEOUT, 1000).catch((e) => {
        throw new Error(`${e.message}; the panel still says ${JSON.stringify(last)}`);
    });
    statusTimeline = JSON.parse(await evaluate(`JSON.stringify(window.__statusLog?.changes ?? null)`));
    // long, so with --quiet only in --log's file
    logBrowser(`status timeline (ms after Download): ${JSON.stringify(statusTimeline)}`);
    return final;
}

// How long each part of a download took, from the panel's own timeline of its status line (ms after
// Download was clicked): extracting until the first download starts, downloading until merging, converting
// or saving starts, and the rest. The rate is the saved file's size over the downloading part.
let statusTimeline = null;
function timingSummary(bytes) {
    if (!statusTimeline) return null;
    const at = (re, after = 0) => statusTimeline.find(([t, text]) => t >= after && re.test(text))?.[0];
    const finished = at(/^Finished/);
    const downloading = at(/^(Starting download of|Downloading )/);
    if (finished == null || downloading == null) return null;
    const after = at(/^(Merging|Converting|Fixing|Removing|Writing|Saving|Deleting)/, downloading) ?? finished;
    const s = (ms) => `${(ms / 1000).toFixed(1)}s`;
    const mb = bytes / 1e6;
    return `total ${s(finished)} = extracting ${s(downloading)} + downloading ${s(after - downloading)}`
        + ` + after ${s(finished - after)}; ${mb.toFixed(1)} MB at ${(mb / ((after - downloading) / 1000)).toFixed(1)} MB/s`;
}

// --probe-headers: which request headers a declarativeNetRequest rule can set or remove. Each gets a rule
// of its own (an invalid one is refused on its own), on its own URL, which is then fetched from the page
// and from the panel: the page's requests stand for the content script's, the panel's for its worker's.
// The echo server records what really arrived. Requests are POSTs, so that Origin and Content-Length are
// sent at all.
const echoed = new Map();
const PROBES = {
    'user-agent': 'AnyDownload-Probe/1.0', referer: 'https://www.reddit.com/', origin: 'https://example.com',
    cookie: 'probe=2', 'accept-encoding': 'identity', 'accept-charset': 'utf-8', 'accept-language': 'xx',
    accept: 'text/probe', host: 'example.com', connection: 'close', 'keep-alive': 'timeout=5',
    'content-length': '0', 'transfer-encoding': 'identity', te: 'trailers', trailer: 'x-probe',
    upgrade: 'probe/1', expect: '100-continue', date: 'Thu, 01 Jan 2026 00:00:00 GMT', dnt: '1', via: '1.1 probe',
    'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document',
    'sec-ch-ua': '"Probe";v="1"', 'sec-ch-ua-platform': '"Probe"', authorization: 'Bearer probe',
    'proxy-authorization': 'Basic cHJvYmU=', 'cache-control': 'max-age=7', pragma: 'probe',
    'if-none-match': '"probe"', 'if-modified-since': 'Thu, 01 Jan 2026 00:00:00 GMT', range: 'bytes=0-0',
    priority: 'u=7', 'x-client-data': 'probe', 'x-anydownload-probe': 'probe',
};
async function probeHeaders(evaluateRules, evaluatePanel, evaluatePage, origin) {
    // --url: a real site, for headers a browser only sends to some (e.g. Chrome's X-Client-Data, only to
    // Google's), taken from what the browser reports it sent (see chromiumRun), as no echo server sees them
    const probes = opts.url
        ? Object.fromEntries(['user-agent', 'accept-encoding', 'priority', 'x-client-data'].map((h) => [h, PROBES[h]]))
        : PROBES;
    const base = opts.url ? `${origin}/robots.txt?anydownload-probe=` : `${origin}/echo/`;
    const init = opts.url ? `{}` : `{ method: 'POST', body: 'probe' }`;
    await evaluatePage(`document.cookie = 'probe=1; path=/'`);
    // rules from an extension page with the API (Firefox gives none to the panel): one call each, so a refused one says which
    const errors = JSON.parse(await evaluateRules(`(async () => {
        const api = (globalThis.browser ?? globalThis.chrome).declarativeNetRequest;
        if (!api) return JSON.stringify({ '*': 'no declarativeNetRequest there' });
        const errors = {};
        let id = 1000;
        for (const [header, value] of Object.entries(${JSON.stringify(probes)})) {
            for (const op of ['set', 'remove']) {
                const rule = {
                    id: ++id, priority: 1,
                    action: { type: 'modifyHeaders', requestHeaders: [op === 'set' ? { header, operation: 'set', value } : { header, operation: 'remove' }] },
                    condition: { urlFilter: '|${base}' + op + '-' + header + '-', resourceTypes: ['xmlhttprequest'] },
                };
                try {
                    await api.updateSessionRules({ addRules: [rule] });
                } catch (e) {
                    errors[op + ' ' + header] = String(e.message ?? e);
                }
            }
        }
        return JSON.stringify(errors);
    })()`));
    // a request that never gets an answer (e.g. a body it was told to wait for) gives up
    const fetchAll = (where) => `(async () => {
        const names = ['baseline', ...Object.keys(${JSON.stringify(probes)}).flatMap((h) => ['set-' + h, 'remove-' + h])];
        await Promise.all(names.map((name) => fetch('${base}' + name + '-${where}', {
            ...${init}, credentials: 'include', signal: AbortSignal.timeout(10000),
        }).catch(() => {})));
        return 'done';
    })()`;
    await evaluatePage(fetchAll('page'));
    await evaluatePanel(fetchAll('panel'));
    await evaluateRules(`(async () => {
        const api = (globalThis.browser ?? globalThis.chrome).declarativeNetRequest;
        await api?.updateSessionRules({ removeRuleIds: (await api.getSessionRules()).map((r) => r.id).filter((id) => id > 1000) });
        return 'done';
    })()`);
    // the browser reports what it sent once each response is in
    if (opts.url) await sleep(1000);
    const received = (name) => {
        const raw = echoed.get(name);
        if (!raw) return null;
        const headers = {};
        for (let i = 0; i < raw.length; i += 2) {
            const k = raw[i].toLowerCase();
            headers[k] = k in headers ? `${headers[k]}, ${raw[i + 1]}` : raw[i + 1];
        }
        return headers;
    };
    const verdict = (header, op, where) => {
        if (errors[`${op} ${header}`]) return 'refused';
        const got = received(`${op}-${header}-${where}`);
        if (!got) return 'broke the request';
        if (op === 'set') return got[header] === PROBES[header] ? 'yes' : `no (${got[header] ?? 'absent'})`;
        if (!(header in (received(`baseline-${where}`) ?? {}))) return 'n/a (not sent)';
        return header in got ? 'no' : 'yes';
    };
    const table = Object.keys(probes).map((header) => ({
        header,
        'set, page': verdict(header, 'set', 'page'), 'set, panel': verdict(header, 'set', 'panel'),
        'remove, page': verdict(header, 'remove', 'page'), 'remove, panel': verdict(header, 'remove', 'panel'),
    }));
    log(`probe: rules refused: ${JSON.stringify(errors, null, 2)}`);
    log(`probe: baseline page ${JSON.stringify(received('baseline-page'))}`);
    log(`probe: baseline panel ${JSON.stringify(received('baseline-panel'))}`);
    return table;
}

// --updater: what the panel's update notice says, or null when it isn't showing
const NOTICE = `(() => {
    const el = document.getElementById('update-notice');
    return el?.classList.contains('active') ? el.querySelector('span').textContent : null;
})()`;
// what the update page says
const UPDATE_PAGE = `JSON.stringify({
    result: document.getElementById('result').hidden ? null : document.getElementById('result').textContent,
    status: document.getElementById('status').textContent,
    download: document.getElementById('download-status').textContent,
    steps: !document.getElementById('steps').hidden,
})`;
const offersUpdate = () => !['same', 'rc-tag', 'rate-limited'].includes(opts.updater);
const findPage = (context, re, not) => context.pages().find((p) => p !== not && !p.isClosed() && re.test(p.url()));

// --updater: the check made on installing, the panel's notice, then its Update button, the update page,
// and for replace/reload its Reload button. Returns what each said, for updaterVerdict().
async function updaterRun(context, panel, testPage, ext) {
    const seen = { requests: githubRequests };
    seen.check = await waitFor('the update check', () => panel.evaluate(
        `chrome.storage.local.get('updateCheck').then(({ updateCheck }) => updateCheck?.checkedAt ? updateCheck : null)`), 30_000);
    log(`stored by the check: ${JSON.stringify(seen.check)}`);
    seen.versionLink = await panel.evaluate(`document.querySelector('#version a')?.getAttribute('href') ?? null`);
    if (!offersUpdate()) {
        await sleep(2000); // the notice follows the stored check, maybe a moment later
        seen.notice = await panel.evaluate(NOTICE);
        log(`panel notice: ${JSON.stringify(seen.notice)}`);
        return seen;
    }
    seen.notice = await waitFor('the update notice', () => panel.evaluate(NOTICE), 10_000).catch(() => null);
    log(`panel notice: ${JSON.stringify(seen.notice)}`);
    if (!seen.notice) return seen;

    // from the moment the page opens: from the local server, the zip can be saved before it's found
    const downloads = [];
    context.on('page', (p) => p.on('download', (d) => downloads.push(d)));
    // a real click: a scripted one opening a tab would be taken for a popup
    await panel.locator('#update-notice a').click();
    const page = await waitFor('the update page', async () => findPage(context, /\/updater\/update\.html/), 10_000);
    seen.page = await waitFor('the update page to finish', async () => {
        const s = JSON.parse(await page.evaluate(UPDATE_PAGE));
        return (s.steps || /Couldn't|no Chrome zip/.test(s.download)) && s;
    }, 30_000);
    log(`update page: ${JSON.stringify(seen.page)}`);
    if (seen.page.steps) {
        const d = await waitFor('the browser download', async () => downloads[0], 10_000);
        const out = path.join(tmp, 'downloads', d.suggestedFilename());
        fs.mkdirSync(path.dirname(out), { recursive: true });
        await d.saveAs(out);
        seen.saved = { name: d.suggestedFilename(), matches: fs.readFileSync(out).equals(UPDATE_ZIP) };
        log(`saved: ${JSON.stringify(seen.saved)}`);

        await page.click('#open-extensions');
        seen.extensionsPage = (await waitFor('the extensions page', async () => findPage(context, /^chrome:\/\/extensions/), 10_000)
            .catch(() => null))?.url() ?? null;
        log(`extensions page: ${seen.extensionsPage}`);
    } else {
        await sleep(1000);
        seen.downloads = downloads.length;
    }
    if (opts.updater !== 'replace' && opts.updater !== 'reload') return seen;

    if (opts.updater === 'replace') {
        // as far as the version goes, what replacing the files with the release's does
        const manifestFile = path.join(ext, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        manifest.version = UPDATE_VERSION;
        fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    }
    // the page goes away with the extension
    await page.click('#reload', { noWaitAfter: true }).catch(() => {});
    const after = await waitFor('the update page to open again', async () => findPage(context, /\/updater\/update\.html/, page), 30_000);
    seen.after = await waitFor('it to say how the update went', async () => {
        const s = JSON.parse(await after.evaluate(UPDATE_PAGE));
        return s.result && !/^Checking/.test(s.status) && s;
    }, 30_000);
    seen.firstPageClosed = page.isClosed();
    log(`after Reload: ${JSON.stringify(seen.after)}, first update page closed: ${seen.firstPageClosed}`);

    // The panel opened before the reload lost its extension and is stuck, which the update page warns
    // about. Its close button still works, and the toolbar button (as near as a script gets) opens a
    // new one.
    const panels = () => testPage.evaluate(`[...document.documentElement.children].filter((el) => el.shadowRoot).length`);
    const oldPanel = testPage.frames().find((f) => /\/core\/iframe\/iframe\.html/.test(f.url()));
    await oldPanel?.click('#close', { timeout: 5000 }).catch(() => {});
    await sleep(1000);
    seen.oldPanelClosed = (await panels()) === 0;
    seen.reopen = await after.evaluate(`(async () => {
        const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(new URL(testPage.url()).origin + '/*')} });
        try {
            await chrome.scripting.executeScript({
                target: { tabId: tab.id }, files: ['/rpc.js', '/core/content/content.js'], injectImmediately: true, world: 'ISOLATED',
            });
            return 'injected';
        } catch (e) {
            return String(e.message ?? e);
        }
    })()`);
    seen.livePanel = !!(await waitFor('a working panel', async () => {
        for (const f of testPage.frames()) {
            if (!/\/core\/iframe\/iframe\.html/.test(f.url())) continue;
            const status = await f.evaluate(`document.getElementById('status')?.textContent`).catch(() => null);
            if (status) return status;
        }
        return null;
    }, 30_000).catch(() => null));
    log(`the old panel closed: ${seen.oldPanelClosed}, reopening: ${seen.reopen}, a working one: ${seen.livePanel}`);
    return seen;
}

// whether what updaterRun() saw is right for the case, logging what isn't
function updaterVerdict(seen) {
    const { check, notice, page, saved, after } = seen;
    const apiRequests = seen.requests.filter((r) => r.path.startsWith('/gh-api/'));
    const expect = {
        'the check got an answer': opts.updater === 'rate-limited' ? /HTTP 403/.test(check.error) : !check.error,
        'the footer version links to the update page': seen.versionLink === '/updater/update.html',
        [offersUpdate() ? `the panel offers ${UPDATE_VERSION}` : 'the panel offers nothing']:
            offersUpdate() ? notice === `AnyDownload ${UPDATE_VERSION} is available.` : notice === null,
    };
    if (opts.updater === 'same') expect['the check found this version'] = check.latest?.version === extVersion;
    if (opts.updater === 'rc-tag') expect['the check found nothing to update to'] = check.latest === null;
    if (opts.updater === 'rate-limited') {
        expect['the next check waits for the rate limit'] = check.nextCheck === RATE_LIMIT_RESET * 1000;
        expect['GitHub was asked once'] = apiRequests.length === 1;
    }
    if (opts.updater === 'bad-digest') {
        expect['the update page refuses the zip'] = /checksum/.test(page?.download) && !page.steps && seen.downloads === 0;
    }
    if (opts.updater === 'no-asset') {
        expect['the update page points to the release'] = /no Chrome zip/.test(page?.download) && seen.downloads === 0;
    }
    if (['newer', 'replace', 'reload'].includes(opts.updater)) {
        expect['the update page offers it'] = new RegExp(`^AnyDownload ${UPDATE_VERSION} is available`).test(page?.status);
        expect['its check got "unchanged" from GitHub'] = apiRequests[1]?.ifNoneMatch === UPDATE_ETAG;
        expect['the zip was saved whole'] = saved?.name === `anydownload-${UPDATE_VERSION}-chrome.zip` && saved.matches;
        expect['the extensions page opens'] = /^chrome:\/\/extensions\/\?id=/.test(seen.extensionsPage);
    }
    if (opts.updater === 'replace') expect['after Reload it says it updated'] = new RegExp(`updated to ${UPDATE_VERSION}`).test(after?.result);
    if (opts.updater === 'reload') expect['after Reload it says nothing changed'] = /still version/.test(after?.result) && after.steps;
    if (after) {
        expect['the panel from before Reload still closes'] = seen.oldPanelClosed;
        expect['a panel opens again after Reload'] = seen.livePanel;
    }
    const failed = Object.entries(expect).filter(([, ok]) => !ok).map(([what]) => what);
    for (const what of failed) console.log(`not as expected: ${what}`);
    return !failed.length;
}

// --watch: what a matching request carried and what came back. The headers are the ones the browser sent,
// not the ones asked for, which is the point: fetch drops or adds some. Of the body, only a YouTube
// player request's client and its response's playability, which is what tells a client's outcome.
const REDACTED_HEADERS = ['cookie', 'authorization', 'x-goog-visitor-id', 'x-goog-pageid'];
// A JSON body's shape, to compare with what yt-dlp sends on its own: values that identify the browser or
// the account, and any other long string, become their length
const REDACTED_FIELDS = ['remoteHost', 'visitorData', 'rolloutToken', 'deviceExperimentId', 'appInstallData',
    'coldConfigData', 'coldHashData', 'hotHashData', 'datasyncId', 'poToken', 'encryptedHostFlags'];
function bodyShape(value, key = '') {
    if (Array.isArray(value)) return value.map((v) => bodyShape(v));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bodyShape(v, k)]));
    }
    if (typeof value === 'string' && (REDACTED_FIELDS.includes(key) || value.length > 80)) return `<${value.length} chars>`;
    return value;
}
let dumped = 0;
async function watchResponse(response) {
    const request = response.request();
    if (!new RegExp(opts.watch).test(request.url())) return;
    const headers = Object.fromEntries(Object.entries(await request.allHeaders().catch(() => ({})))
        .map(([k, v]) => [k, REDACTED_HEADERS.includes(k) ? `<${v.length} chars>` : v]));
    let client = null, body = null;
    try {
        body = JSON.parse(request.postData() ?? '');
        const c = body.context?.client;
        client = c && { clientName: c.clientName, clientVersion: c.clientVersion, userAgent: c.userAgent };
    } catch { /* not JSON */ }
    let playability = null;
    try {
        const p = (await response.json()).playabilityStatus;
        playability = p && { status: p.status, reason: p.reason };
    } catch { /* not JSON, or no body */ }
    if (opts.dump) {
        fs.mkdirSync(opts.dump, { recursive: true });
        const name = `${++dumped}-${request.method()}-${new URL(request.url()).pathname.replace(/\W+/g, '_')}`;
        if (request.postData()) fs.writeFileSync(path.join(opts.dump, `${name}.request`), request.postData());
        fs.writeFileSync(path.join(opts.dump, `${name}.response`), await response.body().catch(() => Buffer.alloc(0)));
    }
    const from = request.frame()?.url().replace(/^chrome-extension:\/\/[^/]+/, '') ?? 'a worker';
    // a YouTube media URL's format and the client it was handed to, which are past where the URL is cut
    const query = URL.parse(request.url())?.searchParams;
    const media = ['itag', 'c'].filter((k) => query?.has(k)).map((k) => `${k}=${query.get(k)}`).join(' ');
    log(`watch: ${request.method()} ${request.url().slice(0, 120)}${media ? ` (${media})` : ''} from ${from} -> ${response.status()}`
        + `\n  client: ${JSON.stringify(client)}\n  playability: ${JSON.stringify(playability)}`
        + `\n  sent: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')}`
        + (body ? `\n  body: ${JSON.stringify(bodyShape(body), null, 2).replace(/\n/g, '\n  ')}` : ''));
}

// --rewrite-headers: each of the browser's own additions, undone as yt-dlp's own request handlers would
// have sent the request: its User-Agent is the one the request's innertube client names, and the rest
// isn't sent at all
const REWRITES = {
    ua: (headers, client) => { if (client?.userAgent) headers['user-agent'] = client.userAgent; },
    hints: (headers) => { for (const k in headers) if (k.startsWith('sec-ch-')) delete headers[k]; },
    referer: (headers) => { delete headers.referer; },
    'client-data': (headers) => { delete headers['x-client-data']; },
    'fetch-meta': (headers) => { for (const k in headers) if (k.startsWith('sec-fetch-')) delete headers[k]; },
    // The embed page yt-dlp reads the web_embedded client's config from, which it asks for as embedded on
    // another site (see _fix_embedded_ytcfg in its youtube/_base.py). Fetch can't send a cross-origin
    // Referer, so the browser sends the page's own instead.
    'embed-referer': (headers, client, request) => {
        if (/\/embed\//.test(new URL(request.url()).pathname)) headers.referer = 'https://www.reddit.com/';
    },
};
async function rewriteHeaders(route, request) {
    let client = null;
    try {
        client = JSON.parse(request.postData() ?? '').context?.client ?? null;
    } catch { /* not JSON */ }
    // the page's own player is the WEB client, and left alone
    if (client?.clientName === 'WEB') return route.continue();
    const headers = await request.allHeaders();
    for (const k in headers) if (k.startsWith(':')) delete headers[k]; // HTTP/2 pseudo-headers
    const { referer } = headers;
    for (const what of opts['rewrite-headers'].split(',')) REWRITES[what](headers, client, request);
    if (headers.referer === referer) return route.continue({ headers });
    // Chromium sets the Referer itself and ignores one given to continue() (the server never sees it), so
    // this request goes out as Playwright's own instead, with the context's cookies rather than these
    log(`rewrite: re-sending ${request.url().slice(0, 80)} with referer ${headers.referer ?? 'none'}`);
    delete headers.cookie;
    await route.fulfill({ response: await route.fetch({ headers }) });
}

async function chromiumPath() {
    const { chromium } = await import('playwright-core');
    const executablePath = process.env.CHROME_PATH || chromium.executablePath();
    if (!fs.existsSync(executablePath)) {
        throw new Error(`no Chrome for Testing at ${executablePath}; run \`npx playwright-core install chromium\` or set CHROME_PATH`);
    }
    return executablePath;
}

// Clicks the extension's toolbar button with `page` in front, as near as a script gets: by sending the
// background the event a click does, with the page's tab.
async function clickButton(background, page) {
    await background.evaluate(async (url) => {
        const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
        if (!tab) throw new Error(`no tab at ${url}`);
        chrome.action.onClicked.dispatch(tab);
    }, page.url());
}

// --youtube: youtube.com's stand-in, and what was asked of it
const YOUTUBE_SITE = /^https?:\/\/([^/]+\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com|ytimg\.com|googlevideo\.com)(:\d+)?\//;
const youtubeRequests = [];
async function serveYouTube(context) {
    context.on('request', (request) => {
        if (YOUTUBE_SITE.test(request.url())) youtubeRequests.push({ type: request.resourceType(), url: request.url() });
    });
    await context.route(YOUTUBE_SITE, (route) => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Not YouTube</title>',
    }));
}

// --youtube page: what the button opened there, before and after closing it, and once clicked again. The
// notice is in a shadow root, as the panel's frame is.
async function noticeRun(page, click) {
    const shown = async () => ({
        notice: await page.evaluate(`[...document.documentElement.children]
            .map((el) => el.shadowRoot?.querySelector('.notice p')?.textContent).filter(Boolean)`),
        panel: page.frames().some((f) => /\/core\/iframe\/iframe\.html/.test(f.url())),
    });
    const settled = async () => {
        await waitFor('something to open', async () => {
            const { notice, panel } = await shown();
            return notice.length || panel;
        }, 30_000);
        await sleep(1000); // for a panel opening as well
        return await shown();
    };
    await click();
    const seen = { first: await settled() };
    await page.evaluate(`[...document.documentElement.children]
        .map((el) => el.shadowRoot?.querySelector('.notice button')).find(Boolean)?.click()`);
    seen.closed = await shown();
    await click();
    seen.again = await settled();
    return seen;
}

async function chromiumRun(url, ext) {
    const { chromium } = await import('playwright-core');
    const executablePath = await chromiumPath();
    log(`chromium: ${executablePath}`);
    // --theme: the appearance mode in Chrome's settings, which pages see as prefers-color-scheme, with
    // Playwright's own (light) left out; system is the default
    if (opts.theme && opts.theme !== 'system') {
        const prefs = path.join(profileDir(), 'Default', 'Preferences');
        const current = fs.existsSync(prefs) ? JSON.parse(fs.readFileSync(prefs, 'utf8')) : {};
        current.browser = { ...current.browser, theme: { ...current.browser?.theme, color_scheme2: opts.theme === 'light' ? 1 : 2 } };
        fs.mkdirSync(path.dirname(prefs), { recursive: true });
        fs.writeFileSync(prefs, JSON.stringify(current));
    }

    const context = await chromium.launchPersistentContext(profileDir(), {
        executablePath,
        headless: !opts.headed,
        ...(opts.theme && { colorScheme: null }),
        // a real page's own player may start playing
        args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--mute-audio',
            // --youtube: only the stand-in answers, whoever asks
            ...(opts.youtube ? ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] : []),
            ...(process.env.E2E_CHROME_ARGS?.split(' ').filter(Boolean) ?? [])],
        acceptDownloads: true,
    });
    const downloads = [];
    try {
        if (opts.updater) {
            // Developer mode, as anyone loading it unpacked has: without it a reloaded extension is disabled
            // as an unsupported developer extension. It's a protected pref, so set it as its switch does.
            const extensions = await context.newPage();
            await extensions.goto('chrome://extensions');
            await extensions.evaluate(`chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })`);
            await extensions.close();
        }
        // With --url only the extension's own console, as the site logs plenty of its own, and not its
        // console.debug (RPC and OPFS chatter). The panel's worker logs through the page too.
        const logConsole = (msg) => {
            const source = msg.worker()?.url() || msg.location()?.url || '';
            if (opts.url && (!source.startsWith('chrome-extension://') || msg.type() === 'debug')) return;
            const where = msg.location()?.url?.replace(/^chrome-extension:\/\/[^/]+/, '') || '?';
            logBrowser(`console.${msg.type()} [${where}] ${msg.text()}`);
        };
        // the background, e.g. minting a PO token
        for (const sw of context.serviceWorkers()) sw.on('console', logConsole);
        context.on('serviceworker', (sw) => sw.on('console', logConsole));
        const page = await context.newPage();
        page.on('console', logConsole);
        page.on('pageerror', (err) => log(`pageerror: ${err.stack || err}`));
        // the page navigating takes the panel with it, which a real site can do by itself
        page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) log(`page navigated to ${frame.url()}`); });
        page.on('worker', (w) => log(`worker started: ${w.url().replace(/^chrome-extension:\/\/[^/]+/, '')}`));
        page.on('download', (d) => downloads.push(d));

        if (opts.watch) context.on('response', watchResponse);
        if (opts['rewrite-headers']) await context.route(new RegExp(opts.watch), rewriteHeaders);
        if (opts.youtube) await serveYouTube(context);
        // before the page sets any of its own
        if (opts.profile) logProfileCookies((await context.cookies(url)).map((c) => c.name), url);
        await page.goto(url);
        const background = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 30_000 });
        const click = () => clickButton(background, page);
        const findPanel = () => page.frames().find((f) => /^chrome-extension:.*\/core\/iframe\/iframe\.html/.test(f.url()));
        if (opts.agree) {
            await agreeFirst({
                click,
                agreementPages: async () => context.pages().filter((p) => !p.isClosed() && TERMS_PAGE.test(p.url())),
                panelOpen: async () => !!findPanel(),
            });
        } else {
            await background.evaluate(ACCEPT_TERMS);
        }
        // the click looks for updates too, so let the look on installing finish, or GitHub gets asked twice
        if (opts.updater) {
            await waitFor('the update check', () => background.evaluate(
                `chrome.storage.local.get('updateCheck').then(({ updateCheck }) => !!updateCheck?.checkedAt)`), 30_000);
        }
        if (opts.youtube === 'page') {
            return { browser: `chromium ${context.browser()?.version() ?? ''}`.trim(), final: await noticeRun(page, click), files: [] };
        }
        await click();
        const frame = await waitFor('the panel iframe', async () => findPanel(), 60_000);
        if (opts.theme) {
            const welcome = await waitFor('the welcome page',
                async () => context.pages().find((p) => /^chrome-extension:.*\/pages\/welcome\/index\.html/.test(p.url())), 30_000);
            const final = await themeCheck({
                page: (expr) => page.evaluate(expr),
                panel: (expr) => frame.evaluate(expr),
                welcome: (expr) => welcome.evaluate(expr),
            }, (name, which) => ({ page, welcome })[which].screenshot({ path: path.join(opts.screenshots, `${name}.png`) }));
            return { browser: `chromium ${context.browser()?.version() ?? ''}`.trim(), final, files: [] };
        }
        if (opts.updater) {
            const final = await updaterRun(context, frame, page, ext);
            return { browser: `chromium ${context.browser()?.version() ?? ''}`.trim(), final, files: [] };
        }
        if (opts['probe-headers']) {
            // --url: no echo server there, so what the browser says it sent (see probeHeaders)
            if (opts.url) context.on('requestfinished', async (request) => {
                const name = URL.parse(request.url())?.searchParams.get('anydownload-probe');
                if (name) echoed.set(name, Object.entries(await request.allHeaders()).flat());
            });
            const panel = (expr) => frame.evaluate(expr);
            const table = await probeHeaders(panel, panel, (expr) => page.evaluate(expr), new URL(url).origin);
            return { browser: `chromium ${context.browser()?.version() ?? ''}`.trim(), final: table, files: [] };
        }
        const final = await drivePanel((expr) => frame.evaluate(expr));

        const files = [];
        if (/^Finished/.test(final)) {
            await waitFor('the browser download', async () => downloads.length > 0, 30_000);
            for (const d of downloads) {
                const out = path.join(tmp, 'downloads', d.suggestedFilename());
                fs.mkdirSync(path.dirname(out), { recursive: true });
                await d.saveAs(out);
                files.push(out);
            }
        }
        return { browser: `chromium ${context.browser()?.version() ?? ''}`.trim(), final, files };
    } finally {
        await context.close();
    }
}

// a minimal WebDriver BiDi client
class Bidi {
    constructor(ws) {
        this.ws = ws;
        this.id = 0;
        this.pending = new Map();
        this.listeners = [];
        ws.addEventListener('message', (e) => {
            const msg = JSON.parse(e.data);
            if (msg.id != null && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.type === 'error') reject(new Error(`${msg.error}: ${msg.message}`));
                else resolve(msg.result);
            } else if (msg.type === 'event') {
                for (const fn of this.listeners) fn(msg);
            }
        });
    }
    static async connect(url) {
        const ws = new WebSocket(url);
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)), { once: true });
        });
        return new Bidi(ws);
    }
    send(method, params = {}) {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }
    on(fn) { this.listeners.push(fn); }
}

// --theme: which scheme the browser says it prefers in the page, the panel and the welcome page, and the
// background the panel and the welcome page got from it (see iframe.html and pages.css), once the panel's
// ready. shoot(name, which) saves a screenshot of the page or the welcome page as <name>.png in --screenshots.
const THEME_BACKGROUNDS = { light: 'rgb(255, 255, 255)', dark: 'rgb(30, 31, 34)' };
async function themeCheck({ page, panel, welcome }, shoot) {
    await waitFor('the panel to be ready', async () => /^Ready/.test(await panel(`document.getElementById('status').textContent`)),
        READY_TIMEOUT, 1000);
    const scheme = `matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'`;
    const look = `JSON.stringify({ scheme: ${scheme}, background: getComputedStyle(document.body).backgroundColor })`;
    const seen = { page: await page(scheme), panel: JSON.parse(await panel(look)), welcome: JSON.parse(await welcome(look)) };
    if (opts.screenshots) {
        fs.mkdirSync(opts.screenshots, { recursive: true });
        await shoot(`${opts.browser}-${opts.theme}-panel`, 'page');
        await shoot(`${opts.browser}-${opts.theme}-welcome`, 'welcome');
    }
    return seen;
}

// --badge: the toolbar button after a click on a page the extension can't run on, then once it should
// have cleared. A script can't click the button, so this calls its handler through the background
// page, from the extension's welcome page: one such page itself, as extensions can't script their own.
// (The panel can't do this: an extension page framed in a web page gets no tabs API in Firefox.)
const BADGE_CLEARS_AFTER = 10_000;
async function badgeCheck(evaluate) {
    const read = async () => JSON.parse(await evaluate(`(async () => {
        const { id } = await browser.tabs.getCurrent();
        return JSON.stringify({
            text: await browser.action.getBadgeText({ tabId: id }),
            title: await browser.action.getTitle({ tabId: id }),
        });
    })()`));
    await evaluate(`(async () => {
        await browser.storage.local.set({ agree: true });
        const background = await browser.runtime.getBackgroundPage();
        await background.openPanel(await browser.tabs.getCurrent());
    })()`);
    const shown = await read();
    log(`button after the click: ${JSON.stringify(shown)}`);
    await sleep(BADGE_CLEARS_AFTER);
    const later = await read();
    log(`button ${BADGE_CLEARS_AFTER / 1000} s later: ${JSON.stringify(later)}`);
    return { shown, later };
}

function firefoxPath() {
    if (process.env.FIREFOX_PATH) {
        if (!fs.existsSync(process.env.FIREFOX_PATH)) throw new Error(`no Firefox at FIREFOX_PATH, ${process.env.FIREFOX_PATH}`);
        return process.env.FIREFOX_PATH;
    }
    const found = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
        .map((dir) => path.join(dir, 'firefox')).find((p) => fs.existsSync(p));
    if (!found) throw new Error('no `firefox` on PATH; set FIREFOX_PATH');
    return found;
}

// the profile, with the prefs every run needs, and where it saves downloads
function firefoxProfile() {
    const profile = profileDir();
    const downloadDir = path.join(tmp, 'downloads');
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });
    const prefs = {
        'browser.download.folderList': 2,
        'browser.download.dir': downloadDir,
        'browser.download.useDownloadDir': true,
        'browser.download.always_ask_before_handling_new_types': false,
        'browser.download.alwaysOpenPanel': false,
        'browser.shell.checkDefaultBrowser': false,
        'browser.aboutwelcome.enabled': false,
        'datareporting.policy.dataSubmissionEnabled': false,
        'toolkit.telemetry.reportingpolicy.firstRun': false,
        'toolkit.telemetry.enabled': false,
        'datareporting.healthreport.uploadEnabled': false,
        // a pending update would be applied on launch, which restarts Firefox before BiDi is up
        'app.update.disabledForTesting': true,
        // BiDi doesn't report content-script and worker consoles; this copies them to stdout
        'devtools.console.stdout.content': true,
        // a real page's own player may start playing: silenced (like --mute-audio in chromiumRun) rather
        // than blocked, which YouTube may not take well
        'media.volume_scale': '0.0',
        // Light, as Playwright makes Chromium say. YouTube reloads itself (&themeRefresh=1) when the page's
        // theme isn't the one the browser asks for, as on a fresh profile under a dark system theme, which
        // takes the panel with it.
        // --theme sets it as Firefox's website appearance setting does: dark, light or the browser's theme
        'layout.css.prefers-color-scheme.content-override': { dark: 0, light: 1, system: 2 }[opts.theme] ?? 1,
    };
    fs.writeFileSync(path.join(profile, 'user.js'),
        Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n');
    return { profile, downloadDir };
}

// Even with --profile, Firefox reads the user's own Firefox data directories, and won't start if it can't
// (e.g. where the OS only lets an app at them when the user opened it); point it at temp dirs instead
const firefoxEnv = () => ({
    ...process.env,
    MOZ_APP_DATA: path.join(tmp, 'appdata'),
    MOZ_LOCAL_APP_DATA: path.join(tmp, 'localappdata'),
});

async function firefoxRun(url, ext) {
    const { profile, downloadDir } = firefoxProfile();
    const bin = firefoxPath();
    log(`firefox: ${bin}`);
    const args = ['--no-remote', '--profile', profile, '--remote-debugging-port=0'];
    if (!opts.headed) args.unshift('--headless');
    // BiDi only runs scripts in the browser's window and the extension's own pages with this, and newer Firefox
    // wants the variable too
    args.push('-remote-allow-system-access');
    const env = { ...firefoxEnv(), MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' };
    const ff = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        const wsUrl = await new Promise((resolve, reject) => {
            let buf = '';
            const onData = (chunk) => {
                buf += chunk;
                const m = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(buf);
                if (m) resolve(m[1]);
            };
            ff.stdout.on('data', onData);
            ff.stderr.on('data', onData);
            ff.on('exit', (code) => reject(new Error(`firefox exited (${code}) before BiDi was up:\n${buf}`)));
        });
        const bidi = await Bidi.connect(`${wsUrl}/session`);
        ff.stdout.on('data', (chunk) => {
            // with --url, not console.debug (see logConsole in chromiumRun); which page logged can't be told here
            for (const line of String(chunk).split('\n')) {
                if (/^console\./.test(line) && !(opts.url && /^console\.debug/.test(line))) logBrowser(`stdout ${line}`);
            }
        });
        const session = await bidi.send('session.new', { capabilities: {} });
        const version = `firefox ${session.capabilities.browserVersion}`;
        log(version);

        bidi.on((msg) => {
            if (msg.method !== 'log.entryAdded') return;
            const p = msg.params;
            // the site's own; the extension's come through stdout above
            if (opts.url) return;
            const where = p.source?.context ? '' : ' (no context)';
            logBrowser(`console.${p.method ?? p.level}${where} ${p.text}${p.stackTrace ? '\n' + JSON.stringify(p.stackTrace.callFrames?.slice(0, 3)) : ''}`);
        });
        await bidi.send('session.subscribe', { events: ['log.entryAdded'] });
        // the page navigating takes the panel with it, which a real site can do by itself
        let topContext = null;
        bidi.on((msg) => {
            if (msg.method === 'browsingContext.navigationStarted' && msg.params.context === topContext) {
                log(`page navigating to ${msg.params.url}`);
            }
        });
        await bidi.send('session.subscribe', { events: ['browsingContext.navigationStarted'] });

        const { extension } = await bidi.send('webExtension.install', { extensionData: { type: 'path', path: ext } });
        log(`installed extension ${extension}`);

        const { contexts } = await bidi.send('browsingContext.getTree', { maxDepth: 0 });
        const top = topContext = contexts[0].context;
        // before the page sets any of its own
        if (opts.profile) {
            const { cookies } = await bidi.send('storage.getCookies', {});
            const host = new URL(url).hostname;
            logProfileCookies(cookies.filter((c) => `.${host}`.endsWith(`.${c.domain.replace(/^\./, '')}`)).map((c) => c.name), url);
        }
        await bidi.send('browsingContext.navigate', { context: top, url, wait: 'complete' });

        const findPanel = (nodes) => {
            for (const n of nodes ?? []) {
                if (/^moz-extension:.*\/core\/iframe\/iframe\.html/.test(n.url)) return n;
                const found = findPanel(n.children);
                if (found) return found;
            }
            return null;
        };
        const panelNode = async () => findPanel((await bidi.send('browsingContext.getTree', { root: top })).contexts);
        const evaluateIn = (context, where) => async (expression) => {
            const res = await bidi.send('script.evaluate', {
                expression, target: { context }, awaitPromise: true, resultOwnership: 'none',
            });
            if (res.type === 'exception') throw new Error(`in ${where}: ${res.exceptionDetails.text}`);
            return res.result.value ?? null;
        };
        const tabsAt = async (re) => (await bidi.send('browsingContext.getTree', { maxDepth: 0 })).contexts.filter((c) => re.test(c.url));
        // installing opened the welcome page in a tab of its own (see onInstalled in background.js)
        const welcome = await waitFor('the welcome page',
            async () => (await tabsAt(/^moz-extension:.*\/pages\/welcome\/index\.html/))[0], 30_000);

        // the toolbar button's own action, from the browser window's scripts, on the test page's tab
        const { contexts: windows } = await bidi.send('browsingContext.getTree', { 'moz:scope': 'chrome', maxDepth: 0 });
        const browserWindow = windows.find((c) => c.url === 'chrome://browser/content/browser.xhtml');
        if (!browserWindow) throw new Error(`no browser window among ${windows.map((c) => c.url).join(', ')}`);
        const click = async () => {
            await bidi.send('browsingContext.activate', { context: top });
            await evaluateIn(browserWindow.context, 'the browser window')(`(() => {
                const { ExtensionParent } = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
                const { extension } = WebExtensionPolicy.getByID(${JSON.stringify(extension)});
                ExtensionParent.apiManager.global.browserActionFor(extension).triggerAction(window);
            })()`);
        };
        if (opts.agree) {
            await agreeFirst({
                click,
                agreementPages: async () => (await tabsAt(TERMS_PAGE)).map(({ context }) => ({
                    evaluate: evaluateIn(context, 'the terms'),
                    close: () => bidi.send('browsingContext.close', { context }),
                })),
                panelOpen: async () => !!(await panelNode()),
            });
        } else {
            await evaluateIn(welcome.context, 'welcome page')(ACCEPT_TERMS);
        }
        await click();
        const panel = await waitFor('the panel iframe', panelNode, 60_000);

        if (opts.badge) {
            const final = await badgeCheck(evaluateIn(welcome.context, 'welcome page'));
            await bidi.send('session.end').catch(() => {});
            return { browser: version, final, files: [] };
        }
        if (opts.theme) {
            const final = await themeCheck({
                page: evaluateIn(top, 'page'),
                panel: evaluateIn(panel.context, 'panel'),
                welcome: evaluateIn(welcome.context, 'welcome page'),
            }, async (name, which) => {
                // BiDi won't capture the extension's own pages ("browsing contexts in privileged scope")
                if (which !== 'page') return log(`no screenshot of the ${which} page in Firefox`);
                const { data } = await bidi.send('browsingContext.captureScreenshot', { context: top });
                fs.writeFileSync(path.join(opts.screenshots, `${name}.png`), Buffer.from(data, 'base64'));
            });
            await bidi.send('session.end').catch(() => {});
            return { browser: version, final, files: [] };
        }
        if (opts['probe-headers']) {
            // the panel, framed in a web page, gets no declarativeNetRequest in Firefox: the welcome page has it
            const table = await probeHeaders(evaluateIn(welcome.context, 'welcome page'), evaluateIn(panel.context, 'panel'),
                evaluateIn(top, 'page'), new URL(url).origin);
            await bidi.send('session.end').catch(() => {});
            return { browser: version, final: table, files: [] };
        }
        const final = await drivePanel(evaluateIn(panel.context, 'panel'));

        let files = [];
        if (/^Finished/.test(final)) {
            // Firefox writes <name>.part and renames it when done
            files = await waitFor('the browser download', async () => {
                const names = fs.readdirSync(downloadDir);
                if (!names.length || names.some((n) => n.endsWith('.part'))) return null;
                return names.map((n) => path.join(downloadDir, n));
            }, 30_000);
        }
        await bidi.send('session.end').catch(() => {});
        return { browser: version, final, files };
    } finally {
        // wait for it to be gone, or it would still be writing to its profile while main() deletes that
        const running = () => ff.exitCode === null && ff.signalCode === null;
        ff.kill();
        await waitFor('Firefox to quit', async () => !running(), 10_000, 100).catch(() => ff.kill('SIGKILL'));
    }
}

// --login: the --profile browser at --url, for signing in by hand. Without automation, as Google refuses
// to sign in a browser that says it's automated, and without the extension, which isn't needed for it.
async function login() {
    if (!opts.profile) throw new Error('--login needs --profile <dir>, to keep the sign-in in');
    const url = opts.url ?? 'https://www.youtube.com/';
    let bin, args, env = process.env;
    if (opts.browser === 'chromium') {
        bin = await chromiumPath();
        const profile = profileDir();
        fs.mkdirSync(profile, { recursive: true });
        // The keychain switches are Playwright's (see chromiumRun): Chrome encrypts the profile's cookies
        // with a key from the keychain they pick, so without them the test runs couldn't read the sign-in
        args = [`--user-data-dir=${profile}`, '--use-mock-keychain', '--password-store=basic',
            '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', url];
    } else if (opts.browser === 'firefox') {
        bin = firefoxPath();
        args = ['--no-remote', '--profile', firefoxProfile().profile, url];
        env = firefoxEnv();
    } else {
        throw new Error(`unknown --browser ${opts.browser}`);
    }
    log(`opened ${path.basename(bin)} on ${profileDir()}: sign in, then quit it, as closing the window may not`);
    const browser = spawn(bin, args, { env, stdio: 'ignore' });
    const code = await new Promise((resolve, reject) => {
        browser.on('error', reject);
        browser.on('exit', resolve);
    });
    log(`the browser quit (${code})`);
    // what the test runs will find; if the sign-in isn't there, it wasn't saved before the browser quit
    logProfileCookies(await savedCookieNames(profileDir(), url), url, 'saved');
    return true;
}

async function main() {
    if (opts.updater && opts.browser !== 'chromium') throw new Error('--updater tests the chrome build, so it needs --browser chromium');
    if (opts.youtube && opts.browser !== 'chromium') throw new Error('--youtube tests the chrome-store build, so it needs --browser chromium');
    const unknown = opts['rewrite-headers']?.split(',').filter((what) => !(what in REWRITES)) ?? [];
    if (unknown.length) throw new Error(`unknown --rewrite-headers ${unknown.join(', ')}`);
    if (opts.login) return await login();
    log(`working in ${tmp}`);
    // --url: the page is a real site's, so nothing is served here
    const server = opts.url ? null : await serve();
    const origin = opts.url ? new URL(opts.url).origin : `http://127.0.0.1:${server.address().port}`;
    // --cross: the media comes from another origin (another port), so the worker fetches it itself
    const mediaServer = opts.cross ? await serve('media') : null;
    if (!opts.url) makeMedia(mediaServer ? `http://127.0.0.1:${mediaServer.address().port}` : '');
    const ext = makeExtension(origin);
    const pageUrl = opts.url ?? (opts.youtube === 'page' ? `https://www.youtube.com/watch?v=${YOUTUBE_ID}` : `${origin}/`);
    let result;
    try {
        if (opts.browser === 'chromium') result = await chromiumRun(pageUrl, ext);
        else if (opts.browser === 'firefox') result = await firefoxRun(pageUrl, ext);
        else throw new Error(`unknown --browser ${opts.browser}`);
    } finally {
        for (const s of [server, mediaServer]) {
            if (!s) continue;
            s.close();
            // a stalled response would otherwise keep the server open
            s.closeAllConnections();
        }
    }
    if (opts.break) {
        const ok = /^Error: .*open it again/.test(result.final);
        console.log(`${result.browser}, --break ${opts.break}: the panel says ${JSON.stringify(result.final)}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.updater) {
        console.log(`${result.browser}, --updater ${opts.updater}: ${JSON.stringify(result.final, null, 2)}`);
        const ok = updaterVerdict(result.final);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.badge) {
        // flagged with the reason, then back to normal
        const { shown, later } = result.final;
        const ok = shown.text === '!' && /can't run on this page/.test(shown.title)
            && later.text === '' && !/can't run/.test(later.title);
        console.log(`${result.browser}, --badge: ${JSON.stringify(result.final)}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.close) {
        // the request ended because the panel closed, not after the 20 s timeouts
        const took = result.final;
        const ok = took !== null && took < CLOSE_TIMEOUT / 1000;
        console.log(`${result.browser}, --close --stall ${opts.stall}${opts.cross ? ' --cross' : ''}: the stalled request `
            + (took === null ? `was still open ${CLOSE_TIMEOUT / 1000}s after the panel closed` : `ended ${took.toFixed(2)}s after the panel closed`));
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.theme) {
        // the page asked for the other scheme, so following it would show here
        const { page, panel, welcome } = result.final;
        const want = opts.theme === 'system' ? page : opts.theme;
        const ok = page === want
            && [panel, welcome].every((seen) => seen.scheme === want && seen.background === THEME_BACKGROUNDS[want]);
        console.log(`${result.browser}, --theme ${opts.theme}: ${JSON.stringify(result.final)}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts['probe-headers']) {
        // findings, not a test: what a rule changed on the wire
        console.log(`${result.browser}, which request headers a declarativeNetRequest rule can change:`);
        console.table(result.final);
        return true;
    }
    if (opts['formats-only']) {
        const minHeight = Number(opts['min-height'] ?? 0);
        const ok = /^Ready/.test(result.final) && formatsMaxHeight >= minHeight;
        console.log(`${result.browser}: the formats offered go up to ${formatsMaxHeight}p`
            + `${minHeight ? `, expected at least ${minHeight}p` : ''}; the panel says ${JSON.stringify(result.final)}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.youtube === 'page') {
        const { first, closed, again } = result.final;
        const noticeOnly = ({ notice, panel }) => notice.length === 1 && /Downloading from YouTube is not supported/.test(notice[0]) && !panel;
        const ok = noticeOnly(first) && !closed.notice.length && !closed.panel && noticeOnly(again);
        console.log(`${result.browser}, on YouTube: ${JSON.stringify(result.final, null, 2)}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.youtube === 'embed') {
        // the page's own frame is a document; anything else asked of YouTube would be the extension's
        const asked = youtubeRequests.filter(({ type }) => type !== 'document');
        const embedded = youtubeRequests.length > asked.length;
        const refused = (text) => /downloading from YouTube isn't supported/.test(text ?? '');
        const ok = embedded && !asked.length && /^Error: /.test(result.final) && refused(result.final) && !result.files.length
            && (!opts.formats || /^Error loading formats: /.test(formatsStatus) && refused(formatsStatus));
        console.log(`${result.browser}, a page with a YouTube video: the panel says ${JSON.stringify(result.final)}`
            + `${opts.formats ? ` (formats: ${JSON.stringify(formatsStatus)})` : ''}, asked of YouTube: ${JSON.stringify(asked)}`
            + `${embedded ? '' : ", but the page's own YouTube frame never loaded"}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.media === 'none') {
        // nothing to download, which the panel has to say in one line, not as a traceback
        const ok = /^Error: \S/.test(result.final) && !/Traceback|File "/.test(result.final) && !result.final.includes('\n');
        console.log(`${result.browser}, a page with no video: the panel says ${JSON.stringify(result.final)}`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    if (opts.media === 'playlist') {
        // refused before any of its videos is downloaded, see PlaylistNotSupported in dl.py
        const refused = (text) => /Downloading playlists isn't supported/.test(text ?? '');
        const ok = /^Error: /.test(result.final) && refused(result.final) && !result.files.length && !segmentRequests
            && (!opts.formats || /^Error loading formats: /.test(formatsStatus) && refused(formatsStatus));
        console.log(`${result.browser}, a playlist page: the panel says ${JSON.stringify(result.final)}`
            + `${opts.formats ? ` (formats: ${JSON.stringify(formatsStatus)})` : ''}, saved ${result.files.length} files`
            + `, ${segmentRequests} media segments asked for`);
        console.log(ok ? 'PASS' : 'FAIL');
        return ok;
    }
    const summary = { ...result, files: result.files.map(probe) };
    console.log(JSON.stringify(summary, null, 2));
    const timing = timingSummary(summary.files.reduce((sum, f) => sum + f.bytes, 0));
    if (timing) console.log(`timing: ${timing}`);

    // each saved file needs exactly the tracks picked: a file can finish fine yet have lost one
    const audioOutput = ['m4a', 'mp3', 'opus', 'ogg', 'flac', 'wav', 'aac'].includes(opts.output);
    const want = [opts.audio !== 'none' && 'audio', opts.video !== 'none' && !audioOutput && 'video']
        .filter(Boolean).join('+');
    let ok = /^Finished/.test(result.final);
    const minHeight = Number(opts['min-height'] ?? 0);
    // --embed: what should be in the file, and what saved next to it as its own file
    const container = path.extname(summary.files.find((f) => f.streams.some((s) => s.type === 'audio'))?.file ?? '').slice(1);
    const COVER_CONTAINERS = ['mp4', 'm4a', 'mkv', 'mka', 'webm', 'mp3', 'flac', 'ogg', 'opus', 'wav', 'aac'];
    const SUBTITLE_CONTAINERS = ['mp4', 'webm', 'mkv'];
    const hasVideo = want.includes('video');
    const sidecars = [];
    if (embed) {
        const media = summary.files.find((f) => f.streams.some((s) => s.type === 'audio'));
        const covers = media?.streams.filter((s) => s.cover).length ?? 0;
        const subtitles = media?.streams.filter((s) => s.type === 'subtitle') ?? [];
        const coverIn = embed.has('thumbnail') && COVER_CONTAINERS.includes(container);
        const subsIn = embed.has('subtitles') && hasVideo && SUBTITLE_CONTAINERS.includes(container);
        if (embed.has('thumbnail') && !coverIn) sidecars.push('thumbnail');
        if (embed.has('subtitles') && hasVideo && !subsIn) sidecars.push('subtitles');
        // shown for .mp4/.mkv, which "Auto" (the panel's "default") may end up as
        const warn = embed.has('subtitles') && hasVideo && !['webm', 'mov'].includes(opts.output);
        const checks = {
            [`the panel ${warn ? 'warned' : "didn't warn"} about subtitles in .mp4/.mkv`]: subtitlesWarned === warn,
            [`metadata ${embed.has('metadata') ? 'in' : 'not in'} the file`]: !!media?.title === embed.has('metadata'),
            [`${coverIn ? 'one cover' : 'no cover'} in the file`]: covers === (coverIn ? 1 : 0),
            [`${subsIn ? 'an English subtitle track' : 'no subtitles'} in the file`]: subsIn
                ? subtitles.length === 1 && subtitles[0].language === 'eng' : subtitles.length === 0,
        };
        for (const [check, passed] of Object.entries(checks)) {
            console.log(`${passed ? 'ok' : 'NOT OK'}: ${check}`);
            ok &&= passed;
        }
        if (sidecars.length) console.log(`expected saved on their own: ${sidecars.join(', ')}`);
    }
    for (const f of summary.files) {
        // a thumbnail or subtitles saved on their own (see sidecars) aren't media
        if (!f.streams.some((s) => s.type === 'audio')) continue;
        // cover art and subtitles aren't the tracks picked
        const has = [...new Set(f.streams.filter((s) => !s.cover && s.type !== 'subtitle' && s.type !== 'attachment').map((s) => s.type))].sort().join('+');
        if (has !== want) {
            console.log(`${f.file} has ${has || 'no tracks'}, expected ${want}`);
            ok = false;
        }
        const height = Math.max(0, ...f.streams.map((s) => Number(s.size?.split('x')[1] ?? 0)));
        if (height < minHeight) {
            console.log(`${f.file} is ${height}p, expected at least ${minHeight}p`);
            ok = false;
        }
    }
    if (minHeight && opts.formats && !(formatsMaxHeight >= minHeight)) {
        console.log(`the formats offered go up to ${formatsMaxHeight}p, expected at least ${minHeight}p`);
        ok = false;
    }
    if (opts['want-header']) ok = wantedHeadersVerdict() && ok;
    if (summary.files.length !== 1 + sidecars.length) {
        console.log(`saved ${summary.files.length} files, expected ${1 + sidecars.length}`);
        ok = false;
    }
    console.log(ok ? 'PASS' : 'FAIL');
    return ok;
}

main().then((ok) => {
    // the browser's last processes can still be on their way out
    if (!opts.keep) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    process.exit(ok ? 0 : 1);
}, (err) => {
    console.error(err);
    console.log(`FAIL (temp files kept in ${tmp})`);
    process.exit(1);
});

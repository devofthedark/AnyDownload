import contextlib, errno, functools, io, json, os, re, sys, traceback
from types import NoneType
import yt_dlp, js
from pyodide.ffi import to_js, run_sync, JsException
from collections.abc import Iterable
from yt_dlp.utils import DownloadCancelled

def _opts(**kw):
    return to_js(kw, dict_converter=js.Object.fromEntries)

def _may_have(fmt, key) -> bool:
    """Whether a format may carry the track its `key` ("vcodec"/"acodec") describes. Only "none" rules
    one out: like yt-dlp's own merger, an unknown codec still counts, as plenty of formats don't report
    one (e.g. HLS audio renditions never get an acodec)"""
    return fmt.get(key) != 'none'

def _check_cancelled():
    """Stops right here if the panel's Cancel was clicked (see `job` in worker.js). yt-dlp lets
    DownloadCancelled through everything that would otherwise retry or skip a failed step"""
    if js.cancelled():
        raise DownloadCancelled('Cancelled')

class FetchStream:
    """File-like over a fetch `ReadableStream`. Only .read/.close are needed."""
    def __init__(self, js_reader):
        self._reader = js_reader
        self._buf = bytearray()
        self._eof = False
        self.closed = False

    def _pump(self):
        try:
            # gives up when Cancel is clicked, or when no data comes for the request's timeout (see
            # read_chunk and timedReader), which Response.read() turns into a TransportError yt-dlp retries
            chunk = run_sync(js.read_chunk(self._reader))
        except JsException:
            _check_cancelled()
            raise
        if chunk.done:
            self._eof = True
        else:
            self._buf += bytes(chunk.value.to_py())

    def read(self, amt=None) -> bytes:
        if amt is None or amt < 0:
            while not self._eof:
                self._pump()
            out, self._buf = bytes(self._buf), bytearray()
            return out
        while len(self._buf) < amt and not self._eof:
            self._pump()
        out = bytes(self._buf[:amt])
        del self._buf[:amt]
        return out

    def close(self):
        # Don't wait for the cancel: yt-dlp's Response closes this from IOBase.__del__, so it runs whenever
        # Python happens to garbage collect, e.g. while JS has called into Python synchronously. run_sync
        # can't suspend there, and the SuspendError it can throw isn't a Python exception, so it escaped
        # the except below and left the download hanging.
        # The catch keeps a stream that already errored from being reported as an unhandled rejection.
        if not self.closed:
            self.closed = True
            try:
                self._reader.cancel().catch(lambda _: None)
            except Exception:
                pass


from yt_dlp.networking.common import RequestHandler, Response, Request, register_rh
from yt_dlp.networking.exceptions import HTTPError, TransportError
from yt_dlp.utils import int_or_none, parse_http_range

def _hidden_content_range(request, headers):
    """The Content-Range of a partial (206) response that has none to see. The page's fetch hides it from
    another site's responses unless they expose it (CORS), and without it yt-dlp takes the rest of a file it's
    resuming for the whole file, so only that would get saved. A 206 is for the range asked for, and
    Content-Length is never hidden, so those say what it was. None if no range was asked for"""
    start, end, _ = parse_http_range(request.headers.get('Range'))
    if start is None:
        return None
    length = int_or_none(headers.get('content-length'))
    if not length:
        return f'bytes {start}-{"" if end is None else end}'
    last = start + length - 1
    # asked for the rest of the file, or for more than there was: either way it ends there
    total = last + 1 if end is None or last < end else '*'
    return f'bytes {start}-{last}/{total}'

@register_rh
class FetchRH(RequestHandler):
    """Use the `fetch` api instad of some library"""
    RN_NAME = "nativeFetch"
    _SUPPORTED_URL_SCHEMES = ('http', 'https')
    _SUPPORTED_PROXY_SCHEMES = None
    _SUPPORTED_ENCODINGS = ('gzip', 'br')

    def _send(self, request: Request):
        """The browser sends the cookies, not yt-dlp: fetch can't set a Cookie header. It does so only
        for requests to the page's origin, and only with the panel's "Use Cookies" checked, see
        python_fetch in worker.js. yt-dlp's cookie jar then holds the same cookies (the cookiefile
        option, see _ydl_opts) so extractors can see them, but it isn't sent."""
        _check_cancelled()
        new_headers = {}
        proxy = False
        NO_SET_HEADERS = ["accept-encoding", "cookie", "cookie2", "origin", "referer", "sec-fetch-mode", "user-agent"]
        # fetch can't set Origin or Referer, so requests that need them are sent from the page instead,
        # which gives them the page's. Some CDNs (e.g. bilibili's) refuse requests without a Referer.
        PROXY_INDICATOR_HEADERS = ["origin", "referer"]
        referrer = None
        for k, v in request.headers.items():
            if k.lower() not in NO_SET_HEADERS:
                new_headers[k] = v
            if k.lower() in PROXY_INDICATOR_HEADERS:
                proxy = True
            if k.lower() == "referer":
                referrer = v
        # normalize request.data to just bytes or None (js will deal with none just fine)
        js_compat_body = request.data
        if isinstance(js_compat_body, bytearray | memoryview):
            js_compat_body = bytes(js_compat_body)
        elif hasattr(js_compat_body, "read"):
            content = js_compat_body.read()
            js_compat_body = content if isinstance(content, bytes) else bytes(content)
        js_compat_request = {
            "method": request.method,
            "url": request.url,
            "headers": new_headers,
            "body": js_compat_body,
            # seconds, like yt-dlp's own handlers: socket_timeout, unless the request sets its own
            "timeout": self._calculate_timeout(request),
        }
        if referrer:
            # fetch only sends one from the page's origin, so the background sets any other (see proxyfetch in
            # content.js, and workerFetch in worker.js for when the page can't make the request)
            js_compat_request["referrer"] = referrer
        # js.console.debug("Sending HTTP request:", js_compat_request, "proxy", proxy)


        try:
            response = run_sync(js.python_fetch(to_js(js_compat_request, dict_converter=js.Object.fromEntries), proxy))
        except Exception as e:
            # cancelling aborts the request, which mustn't look like a failure worth retrying
            _check_cancelled()
            # network failure, CORS rejection, etc. yt-dlp retries on TransportError
            raise TransportError(cause=e) from e
        r_headers = {}
        for k, v in response.headers:
            r_headers[k] = v
        if response.status == 206 and 'content-range' not in r_headers:
            content_range = _hidden_content_range(request, r_headers)
            if content_range:
                r_headers['content-range'] = content_range
        res = Response(
            # no body for e.g. HEAD requests
            fp = FetchStream(response.reader) if response.reader else io.BytesIO(),
            # where any redirects ended up, like yt-dlp's own handlers report
            url = response.url or request.url,
            headers = r_headers,
            status = response.status
        )
        # like yt-dlp's own handlers: without this an error page gets saved as the video
        if not 200 <= res.status < 300:
            raise HTTPError(res)
        return res

# JS Challenge

from yt_dlp.extractor.youtube.jsc.provider import (
    JsChallengeProviderError,
    register_provider,
    register_preference
)
from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP

# Why YouTube's JavaScript challenges couldn't be solved, if they couldn't, for run_for_worker to tell the
# panel: yt-dlp itself only warns on the console, and goes on without the formats that needed them
SOLVER_ERRORS = []

@register_provider
class NativeJSEngineJCP(EJSBaseJCP):
    JS_RUNTIME_NAME = "yt-dlp-web-sandbox-runner"
    PROVIDER_VERSION = "0.0.1"
    BUG_REPORT_LOCATION = "https://github.com/devofthedark/AnyDownload/issues?q="
    def _real_bulk_solve(self, requests):
        try:
            for response in super()._real_bulk_solve(requests):
                if response.error:
                    SOLVER_ERRORS.append(str(response.error))
                yield response
        except Exception as err:
            SOLVER_ERRORS.append(str(err))
            raise
    def _run_js_runtime(self, stdin):
        try:
            return run_sync(js.jsc(stdin))
        except JsException as err:
            _check_cancelled()
            raise JsChallengeProviderError(str(err).removeprefix('Error: ')) from err
    @functools.cache
    def is_available(self):
        return True

@register_preference(NativeJSEngineJCP)
def preference(*_) -> int:
    return 999_999_999

# PO token provider, basically just yoink from the browser

from yt_dlp.extractor.youtube.pot.provider import (
    PoTokenRequest,
    PoTokenContext,
    PoTokenProvider,
    PoTokenResponse,
    register_provider,
    register_preference
)
from yt_dlp.extractor.youtube.pot.utils import get_webpo_content_binding, WEBPO_CLIENTS


@register_provider
class NativeExtractorPTP(PoTokenProvider):
    PROVIDER_VERSION = "0.0.1"
    PROVIDER_NAME = "NativeBrowserExtractor"
    BUG_REPORT_LOCATION = "https://github.com/devofthedark/AnyDownload/"

    _SUPPORTED_CLIENTS = WEBPO_CLIENTS

    _SUPPORTED_CONTEXTS = (
        PoTokenContext.GVS,
        PoTokenContext.PLAYER,
        PoTokenContext.SUBS
    )

    @functools.cache
    def is_available(self):
        return True
    def _real_request_pot(self, request: PoTokenRequest):
        bind = get_webpo_content_binding(request)
        tok = run_sync(js.mint_potoken([bind[0], None if bind[1] is None else str(bind[1])], False, False)) # jank
        return PoTokenResponse(po_token=tok)

# Patch file writes over OPFS to avoid wasm 4GB memory limit. Firefox's private windows have no OPFS,
# so there the worker hands us an in-memory stand-in with the same API instead (see memory-fs.js).

# yt-dlp handles file errors with `except OSError` (and retries some errnos), but OPFS failures
# arrive as JsException, which would skip all of that. Name of the DOMException -> OSError to raise.
_OPFS_ERRORS = {
    "NotFoundError": (FileNotFoundError, errno.ENOENT),
    "TypeMismatchError": (IsADirectoryError, errno.EISDIR),
    # the file is locked, e.g. still open through another sync access handle
    "NoModificationAllowedError": (PermissionError, errno.EACCES),
    "InvalidModificationError": (PermissionError, errno.EACCES),
    "QuotaExceededError": (OSError, errno.ENOSPC),
}

@contextlib.contextmanager
def _os_errors(path):
    try:
        yield
    except JsException as e:
        name = getattr(e, "name", None) or str(e).split(":", 1)[0]
        cls, code = _OPFS_ERRORS.get(name, (OSError, errno.EIO))
        raise cls(code, f"{name}: {getattr(e, 'message', None) or e}", path) from e

class OPFSFile(io.RawIOBase):
    """
    File-like access for OPFS files

    @param store: The owner of this file. Essentially just a representation the parent directory
    @param name: file name
    @param mode: open mode
    """
    def __init__(self, store: OPFSStore, name, mode):
        self._store = store
        if "x" in mode and store.exists(name):
            raise FileExistsError(errno.EEXIST, "File exists", name)
        # like open(): reading ("r", "r+") needs the file to be there already
        self._handle = store._sync_handle(name, create=any(c in mode for c in "wax"))
        self.name = name
        self.mode = mode
        self._scratch = js.Uint8Array.new(1 << 20) # 1MB buffer before read/write to disk, can change with requested view size
        if "w" in mode:
            self._handle.truncate(0)
            self._pos = 0
        elif "a" in mode:
            self._pos = self._handle.getSize()
        else:
            self._pos = 0
        # always bytes: a text mode gets an io.TextIOWrapper on top (see OPFSStore._wrap)
        js.console.debug(f'[OPFS translation layer] OPFSFile.__init__(name="{name}", mode="{mode}")')

    

    def _view(self, n: int) -> js.Uint8Array:
        if n > self._scratch.length:
            self._scratch = js.Uint8Array.new(max(n, self._scratch.length * 2))
        return self._scratch.subarray(0, n)

    def writable(self) -> bool:
        js.console.debug(f'[OPFS translation layer] OPFSFile(name="{self.name}").writable()')
        return any(c in self.mode for c in "wax+")
    def readable(self) -> bool:
        js.console.debug(f'[OPFS translation layer] OPFSFile(name="{self.name}").readable()')
        return "r" in self.mode or "+" in self.mode
    def seekable(self) -> bool:
        return True

    def write(self, b: bytes | bytearray | memoryview) -> int:
        js.console.debug(f'[OPFS translation layer] OPFSFile(name="{self.name}").write([len {len(b)}])')
        n = len(b)
        if not n:
            return 0
        view = self._view(n)
        view.assign(b)
        with _os_errors(self.name):
            written = self._handle.write(view, _opts(at=self._pos))
        if written != n:
            raise OSError(f"Small write to {self.name}: {written}/{n}")
        self._pos += written
        return written

    def readinto(self, buf: bytearray) -> int:
        n = len(buf)
        view = self._view(n)
        with _os_errors(self.name):
            got = self._handle.read(view, _opts(at=self._pos))
        if got:
            view.subarray(0, got).assign_to(memoryview(buf)[:got])
            self._pos += got
        return got

    def read(self, size: int =-1) -> bytes:
        if size is None or size < 0:
            size = max(0, self._handle.getSize() - self._pos)
        buf = bytearray(size)
        got = self.readinto(buf)
        return bytes(buf[:got])

    def seek(self, offset, whence=os.SEEK_SET):
        if whence == os.SEEK_SET:
            self._pos = offset
        elif whence == os.SEEK_CUR:
            self._pos += offset
        else:
            self._pos = self._handle.getSize() + offset
        return self._pos

    def tell(self):
        return self._pos

    def flush(self):
        if not self.closed:
            self._handle.flush()

    def close(self):
        if self.closed:
            return
        try:
            super().close()
        finally:
            self._handle.close()
            self._store._forget(self)

class OPFSStore:
    """Owner of an OPFS dir"""

    def __init__(self, dir_handle):
        self._dir = dir_handle
        self._live: dict[str, io.BufferedRandom | io.BufferedReader | io.BufferedWriter | io.TextIOWrapper] = {}
        self._live_raw = {}

    @classmethod
    def open(cls, subdir=None):
        js.console.debug(f'[OPFS translation layer] OPFSStore.open({subdir})')
        root = run_sync(js.storage_root())
        if subdir:
            root = run_sync(root.getDirectoryHandle(subdir, _opts(create=True)))
        return cls(root)

    @staticmethod
    def _key(path):
        return os.path.basename(path)

    def _file_handle(self, name, create=True):
        with _os_errors(name):
            return run_sync(self._dir.getFileHandle(name, _opts(create=create)))

    def _sync_handle(self, name, create=True):
        handle = self._file_handle(name, create=create)
        with _os_errors(name):
            return run_sync(handle.createSyncAccessHandle())

    def _forget(self, raw: OPFSFile):
        # only if it's still the registered one, not an older handle closed late
        if self._live_raw.get(raw.name) is raw:
            del self._live_raw[raw.name]
            del self._live[raw.name]

    def close_all(self):
        """Close every file still open, e.g. after a download failed halfway"""
        for f in list(self._live.values()):
            try:
                f.close()
            except Exception as e:
                js.console.warn(f'[OPFS translation layer] could not close {f}: {e}')

    def _wrap(self, raw: OPFSFile, mode):
        if raw.readable() and raw.writable():
            buf = io.BufferedRandom(raw, 1 << 20)
        elif raw.readable():
            buf = io.BufferedReader(raw, 1 << 20)
        else:
            buf = io.BufferedWriter(raw, 1 << 20)

        if "b" in mode:
            return buf
        return io.TextIOWrapper(buf, encoding="utf-8", newline="")

    def open_file(self, path, mode="rb"):
        js.console.debug(f'[OPFS translation layer] OPFSStore.open_file("{path}", mode="{mode}")')
        name = self._key(path)
        # A file can only have one sync access handle at a time, so a second open() of the same
        # file closes the first instead of failing. Callers get a handle in the mode they asked for.
        existing = self._live.get(name)
        if existing is not None and not existing.closed:
            js.console.debug(f'[OPFS translation layer] "{name}" is already open, closing it first')
            existing.close()
        f = OPFSFile(self, name, mode)
        self._live_raw[name] = f
        self._live[name] = self._wrap(f, mode)
        return self._live[name]

    def size(self, path):
        js.console.debug(f'[OPFS translation layer] OPFSStore.size("{path}")')
        name = self._key(path)
        live = self._live_raw.get(name)
        if live and not live.closed:
            return live._handle.getSize()
        handle = self._file_handle(name, create=False)
        with _os_errors(path):
            return run_sync(handle.getFile()).size

    def exists(self, path):
        name = self._key(path)
        if name in self._live:
            return True
        try:
            self._file_handle(name, create=False)
            return True
        except OSError:
            return False

    def rename(self, src, dst):
        # Chrome and Firefox both support this, at least for moving single files
        # not sure why theres nothing on MDN documenting any of this
        # https://caniuse.com/mdn-api_filesystemhandle_move
        # keep a lookout for any changes

        src_name, dst_name = self._key(src), self._key(dst)
        if src_name == dst_name:
            return
        handle = self._file_handle(src_name, create=False)
        # os.replace() overwrites the destination; move() isn't guaranteed to
        if self.exists(dst_name):
            self.remove(dst_name)
        with _os_errors(src):
            run_sync(handle.move(dst_name))

    def remove(self, path):
        with _os_errors(path):
            run_sync(self._dir.removeEntry(self._key(path)))


OPFS_PREFIX = "/OPFS"
import yt_dlp.utils as ytu
orig = ytu.sanitize_open
# STORE_DIR is this panel's own OPFS directory, set by worker.js before it runs this file
dir_store = OPFSStore.open(STORE_DIR)

def sanitize_open(filename, open_mode):
    js.console.debug(f'[OPFS translation layer] sanitize_open("{filename}", "{open_mode}")')
    if filename == "-":
        return sys.stdout.buffer, filename
    return dir_store.open_file(filename, open_mode), filename

for mod in list(sys.modules.values()):
    if getattr(mod, "__name__", "").startswith("yt_dlp"):
        try:
            if getattr(mod, "sanitize_open", None) is orig:
                mod.sanitize_open = sanitize_open
        except Exception:
            pass
ytu.sanitize_open = sanitize_open

def _in_opfs(p):
    return os.fspath(p).startswith(OPFS_PREFIX + "/")

_getsize = os.path.getsize
def size(p):
    return dir_store.size(os.fspath(p)) if _in_opfs(p) else _getsize(p)
os.path.getsize = size

_exists = os.path.exists
def exists(p):
    return dir_store.exists(os.fspath(p)) if _in_opfs(p) else _exists(p)
os.path.exists = exists

# the store only holds files, so anything in it that exists is a file
_isfile = os.path.isfile
def isfile(p):
    return dir_store.exists(os.fspath(p)) if _in_opfs(p) else _isfile(p)
os.path.isfile = isfile

_replace = os.replace
def replace(src, dist, *args, **kwargs):
    return dir_store.rename(os.fspath(src), os.fspath(dist)) if _in_opfs(src) else _replace(src, dist, *args, **kwargs)
os.replace = replace

_rename = os.rename
def rename(src, dist, *args, **kwargs):
    return dir_store.rename(os.fspath(src), os.fspath(dist)) if _in_opfs(src) else _rename(src, dist, *args, **kwargs)
os.rename = rename

_remove = os.remove
def remove(p, *args, **kwargs):
    return dir_store.remove(os.fspath(p)) if _in_opfs(p) else _remove(p, *args, **kwargs)
os.remove = remove

_unlink = os.unlink
def unlink(p, *args, **kwargs):
    return dir_store.remove(os.fspath(p)) if _in_opfs(p) else _unlink(p, *args, **kwargs)
os.unlink = unlink

os.utime = lambda *a, **k: None

# yt-dlp writes some files with open() rather than sanitize_open(): thumbnails, and subtitles it already
# has the text of. Those belong in the store too.
import builtins
_open = builtins.open
def _opfs_open(file, mode="r", *args, **kwargs):
    path = os.fspath(file) if isinstance(file, (str, os.PathLike)) else None
    if isinstance(path, str) and _in_opfs(path):
        # the store's text files are always UTF-8, as yt-dlp asks for anyway
        return dir_store.open_file(path, mode)
    return _open(file, mode, *args, **kwargs)
builtins.open = _opfs_open


#Patch FFmpeg post-processors to use MediaBunny instead

from yt_dlp.postprocessor import PostProcessor
from yt_dlp.utils import PostProcessingError
import mb_bridge

AUDIO_TARGETS = {
    'mp3': ('mp3', 'mp3'),
    'aac': ('aac', 'aac'),
    'm4a': ('m4a', 'aac'),
    'opus': ('opus', 'opus'),
    'vorbis': ('ogg', 'vorbis'),
    'flac': ('flac', 'flac'),
    'wav': ('wav', 'pcm-s16')
}

COPY_TARGETS = {
    'aac': 'm4a',
    'mp3': 'mp3',
    'opus': 'opus',
    'vorbis': 'ogg',
    'flac': 'flac',
    'ac3': 'mka',
    'eac3': 'mka'
}

_VBR_BITRATES = [256, 224, 192, 160, 128, 112, 96, 80, 64, 56, 48]

def _bitrate(quality):
    if quality is None:
        return None
    text = str(quality).strip()
    if text[-1:] in ('k', 'K'):
        try:
            return int(float(text[:-1]) * 1000)
        except ValueError:
            return None
    try:
        value = float(text)
    except ValueError:
        return None
    if 0 <= value <= 10 and value == int(value):
        return _VBR_BITRATES[int(value)] * 1000
    return int(value)

def _tags_for(info):
    """Map info_dict onto Mediabunny's MetadataTags shape."""
    tags = {}
 
    def first(target, *keys):
        for key in keys:
            value = info.get(key)
            if value:
                tags[target] = value
                return
 
    first('title', 'track', 'title')
    first('artist', 'artist', 'creator', 'uploader')
    first('album', 'album')
    first('albumArtist', 'album_artist')
    first('genre', 'genre')
    first('comment', 'description')
    first('description', 'description')
 
    if info.get('track_number'):
        tags['trackNumber'] = info['track_number']
 
    date = info.get('upload_date') or info.get('release_date')
    if date and len(str(date)) == 8:
        date = str(date)
        tags['date'] = f'{date[0:4]}-{date[4:6]}-{date[6:8]}'

    return tags

# The panel's "Embed" boxes, set by download() for each download: what goes into the file besides the
# media. These are the defaults, for any the panel doesn't name.
EMBED = {'metadata': True, 'thumbnail': False, 'subtitles': False}
EMBED_DEFAULTS = dict(EMBED)

# Containers Mediabunny writes cover art into that players read it from: MP4's covr, Matroska's attachments,
# MP3's ID3 APIC, FLAC's and Ogg's picture blocks, and an ID3 tag for WAV (in an "id3 " chunk, see formatFor in
# mediabunny-merge.js) and ADTS AAC (ahead of the stream). Neither of those last two formats has a place of its
# own for pictures, so fewer players show them. MOV gets it as an mdta "covr" key, which isn't QuickTime's own
# for artwork, so FFmpeg doesn't see it.
COVER_CONTAINERS = {'mp4', 'm4a', 'mkv', 'mka', 'webm', 'mp3', 'flac', 'ogg', 'opus', 'wav', 'aac'}

# Subtitle files the merger can embed: Mediabunny reads WebVTT, and the merger turns SRT into it
EMBED_SUB_EXTS = ('vtt', 'srt')

def _thumbnail_path(info):
    """The thumbnail yt-dlp wrote next to the download (writethumbnail), if any"""
    for thumb in reversed(info.get('thumbnails') or []):
        if thumb.get('filepath'):
            return thumb['filepath']
    return None

def _language_code(lang):
    """yt-dlp's subtitle language (e.g. "en", "en-US", "pt-BR") as Mediabunny's three-letter ISO 639-2/T code"""
    base = lang.split('-')[0].lower()
    if re.fullmatch(r'[a-z]{3}', base):
        return base
    return yt_dlp.utils.ISO639Utils.short2long(base) if re.fullmatch(r'[a-z]{2}', base) else None

def _subtitle_tracks(store, info):
    """The subtitles yt-dlp wrote next to the download (writesubtitles) that the merger can embed, as
    (path, the merger's track) pairs"""
    tracks = []
    for lang, sub in (info.get('requested_subtitles') or {}).items():
        path = sub.get('filepath')
        if not path or sub.get('ext') not in EMBED_SUB_EXTS or not store.exists(path):
            continue
        track = {'name': store._key(path), 'format': sub['ext'], 'label': sub.get('name') or lang}
        code = _language_code(lang)
        if code:
            track['languageCode'] = code
        tracks.append((path, track))
    return tracks

class _MediabunnyPP(PostProcessor):
    store = dir_store
    bridge = mb_bridge

    @property
    def available(self):
        return True

    def _mux(self, info, sources, out_path, container, tags=None, label=None, subtitles=None, keep_all=False):
        """Muxes `sources` into `out_path`. `tags` is what _maybe_tags gives, `subtitles` the merger's
        subtitle tracks (see _subtitle_tracks). Fails rather than lose all the video or audio asked for, and
        with `keep_all` rather than lose any track (see checkTracks in mediabunny-merge.js): that's for
        rewriting a file that's fine as it is"""
        store, bridge = self.store, self.bridge

        if not bridge.supports(container):
            raise PostProcessingError(f'Mediabunny cannot write .{container}')

        names = [s['name'] for s in sources] + [s['name'] for s in subtitles or []]
        if tags and tags.get('coverFrom'):
            tags = dict(tags, coverFrom=store._key(tags['coverFrom']))
            names.append(tags['coverFrom'])
        for name in names:
            live = store._live.get(name)
            if live is not None and not live.closed:
                live.close()

        payload = {
            'sources': [_opts(**s) for s in sources],
            'outputName': store._key(out_path),
            'container': container,
            'jobId': store._key(out_path),
            'label': label,
            'keepAllTracks': keep_all
        }
        if tags:
            payload['tags'] = _opts(**tags)
        if subtitles:
            payload['subtitles'] = [_opts(**s) for s in subtitles]
        if label:
            js.set_status(f'{label}…')

        try:
            result = run_sync(bridge.mux(_opts(**payload)))
        except Exception as err:
            # cancelling stops the mux too (see mediabunny-merge.js)
            _check_cancelled()
            raise PostProcessingError(str(err)) from err

        info['__mb_muxed'] = True
        # Each mux writes only the tags it's given, none of its sources', so this is what the file holds
        # now. MediabunnyEmbedPP adds whatever's missing.
        info['__mb_embedded'] = {'metadata': EMBED['metadata'], 'cover': bool(result.cover)}
        return out_path

    def _maybe_tags(self, info, container):
        """The tags the panel's "Embed" boxes ask for, for a mux into `container`: the metadata, and the
        thumbnail as cover art"""
        tags = _tags_for(info) if EMBED['metadata'] else {}
        cover = _thumbnail_path(info) if EMBED['thumbnail'] and container in COVER_CONTAINERS else None
        if cover:
            tags['coverFrom'] = cover
        return tags or None

class MediabunnyMergerPP(_MediabunnyPP):

    def can_merge(self) -> bool:
        return True

    def run(self, info):
        to_merge = info['__files_to_merge']
        formats = info.get("requested_formats") or []

        sources = []
        for fmt, fallback in zip(formats, to_merge):
            path = fmt.get("filepath") or fallback
            sources.append({
                'name': self.store._key(path),
                'video': _may_have(fmt, "vcodec"),
                'audio': _may_have(fmt, "acodec")
            })
        target = info['filepath']
        self.to_screen(f'merging formats into "{target}"')
        self._mux(info, sources, target, info['ext'], self._maybe_tags(info, info['ext']),
                  label=f'Merging video and audio into .{info["ext"]}')
        return to_merge, info

class MediabunnyExtractAudioPP(_MediabunnyPP):
    def __init__(self, downloader=None, preferredcodec=None, preferredquality=None, nopostoverwrites=False):
        super().__init__(downloader)
        self._codec = preferredcodec or 'best'
        self._quality = preferredquality
        self._nopostoverwrites = nopostoverwrites

    def _target(self, name):
        if self._codec != 'best':
            target = AUDIO_TARGETS.get(self._codec)
            if target is None:
                raise PostProcessingError(
                    f'Mediabunny cannot encode audio as "{self._codec}". '
                    f'Available: {", ".join(sorted(AUDIO_TARGETS))}'
                )
            return target

        probe = run_sync(self.bridge.probeAudio(name))
        if probe is None:
            raise PostProcessingError('no audio track to extract')
        codec = probe.codec
        return COPY_TARGETS.get(codec, 'mka'), None

    def run(self, info):
        path = info['filepath']
        name = self.store._key(path)

        live = self.store._live.get(name)
        if live is not None and not live.closed:
            live.close()

        ext, codec = self._target(name)
        target = f'{path.rsplit(".", 1)[0]}.{ext}'

        if target == path:
            self.to_screen(f'Not extracting audio, already in target format {ext}')
            return [], info

        source = {'name': name, 'video': False, 'audio': True}
        if codec:
            source['audioCodec'] = codec
            bitrate = _bitrate(self._quality)
            if bitrate:
                source['audioBitrate'] = bitrate

        self.to_screen(f'Extracting audio to "{target}"')
        verb = 'Converting' if codec else 'Extracting'
        self._mux(info, [source], target, ext, self._maybe_tags(info, ext), label=f'{verb} audio to .{ext}')

        info['filepath'] = target
        info['ext'] = ext
        return [path], info
        
def _has_track(pp, info, kind):
    """Whether the downloaded file has a `kind` ("video"/"audio") track. Asks the file itself:
    plenty of sites don't report codecs, so the info dict can't be trusted for this"""
    name = pp.store._key(info['filepath'])
    live = pp.store._live.get(name)
    if live is not None and not live.closed:
        live.close()
    try:
        return bool(getattr(run_sync(pp.bridge.probeTracks(name)), kind))
    except Exception as err:
        raise PostProcessingError(f'could not read the tracks of "{name}": {err}') from err

# "Audio only" / "video only" fall back to formats with both tracks on sites that don't serve them
# separately (see formatSelector in iframe.js), so these drop the track that wasn't asked for.

class MediabunnyAudioOnlyPP(MediabunnyExtractAudioPP):
    def run(self, info):
        if not _has_track(self, info, 'video'):
            return [], info
        return super().run(info)

class MediabunnyVideoOnlyPP(_MediabunnyPP):

    def __init__(self, downloader=None, preferedformat=None):
        super().__init__(downloader)
        self._format = preferedformat

    def run(self, info):
        if not _has_track(self, info, 'audio'):
            return [], info
        path = info['filepath']
        name = self.store._key(path)
        ext = self._format or info['ext']
        if not self.bridge.supports(ext):
            ext = 'mkv'  # takes any codec
        target = f'{path.rsplit(".", 1)[0]}.{ext}'
        source = {'name': name, 'video': True, 'audio': False}

        self.to_screen(f'Removing the audio track from "{path}"')
        label = 'Removing the audio track'
        if target == path:
            temp = f'{name}.video'
            self._mux(info, [source], temp, ext, self._maybe_tags(info, ext), label=label)
            self.store.remove(name)
            self.store.rename(temp, name)
            return [], info
        self._mux(info, [source], target, ext, self._maybe_tags(info, ext), label=label)
        info['filepath'] = target
        info['ext'] = ext
        return [path], info

class MediabunnyVideoRemuxerPP(_MediabunnyPP):

    def __init__(self, downloader=None, preferedformat=None):
        super().__init__(downloader)
        self._formats = [f for f in (preferedformat or '').split('/') if f]

    def run(self, info):
        path = info['filepath']
        current = info['ext']

        wanted = None
        for candidate in self._formats:
            if candidate == current:
                self.to_screen(f'Not remuxing, already {current}')
                return [], info
            if self.bridge.supports(candidate):
                wanted = candidate
                break
        if wanted is None:
            raise PostProcessingError(f"Mediabunny cannot write any of: {"/".join(self._formats)}")

        target = f'{path.rsplit(".", 1)[0]}.{wanted}'
        source = {'name': self.store._key(path), 'video': True, 'audio': True}

        self.to_screen(f'Remuxing video into {wanted}')
        self._mux(info, [source], target, wanted, self._maybe_tags(info, wanted), label=f'Converting .{current} to .{wanted}')

        info['filepath'] = target
        info['ext'] = wanted
        return [path], info

class MediabunnyMetadataPP(_MediabunnyPP):
 
    def __init__(self, downloader=None, add_metadata=True,
                 add_chapters=True, add_infojson='if_exists'):
        super().__init__(downloader)
        self._add_metadata = add_metadata
        self._add_chapters = add_chapters
 
    def run(self, info):
        if not self._add_metadata:
            return [], info
 
        if info.get('__mb_muxed'):
            self.to_screen('Metadata already written during muxing')
            return [], info
 
        if self._add_chapters and info.get('chapters'):
            self.report_warning('Chapters are not supported by Mediabunny')
 
        path = info['filepath']
        name = self.store._key(path)
        temp = f'{name}.meta'
 
        self.to_screen(f'Adding metadata to "{path}"')
        source = {'name': name, 'video': True, 'audio': True}
        self._mux(info, [source], temp, info['ext'], _tags_for(info), label='Writing metadata', keep_all=True)
 
        self.store.remove(name)
        self.store.rename(temp, name)
        return [], info

class MediabunnyRemuxFixupPP(_MediabunnyPP):
    """Rewrites a download whose container may be off, e.g. MPEG-TS in an .mp4. If that fails, the download
    is kept as it came, which most players can still play, rather than thrown away"""

    def run(self, info):
        path = info['filepath']
        name = self.store._key(path)
        temp = f'{name}.remux'
 
        self.to_screen(f'Fixing container of "{path}"')
        source = {'name': name, 'video': True, 'audio': True}
        try:
            self._mux(info, [source], temp, info['ext'], self._maybe_tags(info, info['ext']),
                      label=f'Fixing up the .{info["ext"]} container', keep_all=True)
        except PostProcessingError as err:
            self.report_warning(f'Could not fix the container of "{path}": {err}')
            if self.store.exists(temp):
                self.store.remove(temp)
            return [], info

        self.store.remove(name)
        self.store.rename(temp, name)
        return [], info

class MediabunnyEmbedPP(_MediabunnyPP):
    """The panel's "Embed" boxes, after every other post-processor: puts the subtitles and thumbnail yt-dlp
    wrote next to the download into it, along with the metadata, unless a mux on the way already did. What the
    container can't hold stays next to it, so it's saved as a file of its own, as it is if embedding fails"""

    def run(self, info):
        path, ext = info['filepath'], info['ext']
        name = self.store._key(path)
        done = info.get('__mb_embedded') or {}
        subtitles = _subtitle_tracks(self.store, info) if EMBED['subtitles'] and self.bridge.supportsSubtitles(ext) else []
        cover = EMBED['thumbnail'] and ext in COVER_CONTAINERS and _thumbnail_path(info)
        missing = [what for what, wanted in (
            ('metadata', EMBED['metadata'] and not done.get('metadata')),
            ('thumbnail', cover and not done.get('cover')),
            ('subtitles', subtitles),
        ) if wanted]
        if missing and not self.bridge.supports(ext):
            self.report_warning(f'Mediabunny cannot write .{ext}, so nothing was embedded in "{path}"')
            missing = []
        if missing:
            # everything goes in again, as a mux writes only what it's given (see _mux)
            things = [what for what, wanted in (
                ('metadata', EMBED['metadata']), ('thumbnail', cover), ('subtitles', subtitles)) if wanted]
            temp = f'{name}.embed'
            self.to_screen(f'Embedding {_join(things)} in "{path}"')
            try:
                self._mux(info, [{'name': name, 'video': True, 'audio': True}], temp, ext,
                          self._maybe_tags(info, ext), label=f'Embedding {_join(things)}',
                          subtitles=[track for _, track in subtitles], keep_all=True)
            except PostProcessingError as err:
                self.report_warning(f'Could not embed {_join(missing)} in "{path}": {err}')
                if self.store.exists(temp):
                    self.store.remove(temp)
                return [], info
            self.store.remove(name)
            self.store.rename(temp, name)
        # what's in the file now isn't needed next to it too
        embedded = [p for p, _ in subtitles] if missing else []
        if cover and (info.get('__mb_embedded') or {}).get('cover'):
            embedded.append(cover)
        return embedded, info

def _join(things):
    """["a", "b", "c"] -> "a, b and c" """
    return things[0] if len(things) == 1 else f'{", ".join(things[:-1])} and {things[-1]}'


class _NoopPP(PostProcessor):

    @property
    def available(self):
        return True

    def run(self, info):
        return [], info

def _rebind(name, replacement):
    count = 0
    for module in list(sys.modules.values()):
        if not getattr(module, "__name__", '').startswith('yt_dlp'):
            continue
        # check the module's own namespace: getattr() would trigger the lazy __getattr__
        # of yt_dlp.compat passthrough modules, which try to import `name` as a submodule
        if isinstance(vars(module).get(name), type):
            setattr(module, name, replacement)
            count += 1
    return count

replacements = {
    'FFmpegMergerPP': MediabunnyMergerPP,
    'FFmpegExtractAudioPP': MediabunnyExtractAudioPP,
    'FFmpegVideoRemuxerPP': MediabunnyVideoRemuxerPP,
    'FFmpegMetadataPP': MediabunnyMetadataPP,
    # Stretched/Timestamp/Duration rewrite metadata Mediabunny already
    # writes correctly from the source tracks.
    'FFmpegFixupStretchedPP': _NoopPP,
    'FFmpegFixupTimestampPP': _NoopPP,
    'FFmpegFixupDurationPP': _NoopPP,
    'FFmpegFixupM3u8PP': MediabunnyRemuxFixupPP,
    'FFmpegFixupM4aPP': MediabunnyRemuxFixupPP,
}

for name, cls in replacements.items():
    _rebind(name, cls)

_SCREEN_LINE = re.compile(r'\[(?P<tag>[^\]]+)\] (?P<msg>.+)', re.DOTALL)

def _describe(message):
    """Tidy a yt-dlp console line (e.g. "[youtube] dQw4w9WgXcQ: Downloading webpage") for the status line"""
    message = message.strip()
    m = _SCREEN_LINE.fullmatch(message)
    if not m:
        return message
    # our post-processors print as e.g. "[MediabunnyMerger]"; show them like yt-dlp's own
    tag, msg = m['tag'].removeprefix('Mediabunny'), m['msg']
    if tag == 'download' and msg.startswith('Destination: '):
        return f'Starting download of {os.path.basename(msg.removeprefix("Destination: "))}'
    # extractor lines are prefixed with the video id, which isn't useful to show
    msg = re.sub(r'^[^\s:]+: ', '', msg)
    return f'{tag}: {msg}'

class NotSupported(yt_dlp.utils.YoutubeDLError):
    """A page AnyDownload refuses, whatever the cookies. The panel suggests trying again with "Use Cookies"
    the other way round after any other failure, but not after these (see run_for_worker). yt-dlp lets
    them through as they are, as they aren't ExtractorErrors"""

class PlaylistNotSupported(NotSupported):
    msg = "Downloading playlists isn't supported. Open a single video to download it."

class BrowserYDL(yt_dlp.YoutubeDL):
    @functools.cached_property
    def _request_director(self):
        return self.build_request_director([FetchRH])

    def to_screen(self, message, *args, **kwargs):
        super().to_screen(message, *args, **kwargs)
        js.set_status(_describe(message))

    def process_ie_result(self, ie_result, download=True, extra_info=None):
        """Refuses playlists, channels and pages with several videos as soon as they're extracted, before
        yt-dlp goes through any of their entries. Every result comes through here, including ones that
        another page led to. A video opened from a playlist is just the video, see noplaylist"""
        if ie_result.get('_type') in ('playlist', 'multi_video'):
            raise PlaylistNotSupported()
        return super().process_ie_result(ie_result, download, extra_info)

def _stream_label(info):
    """Which part of the download this is, when yt-dlp is fetching video and audio separately"""
    video, audio = _may_have(info, 'vcodec'), _may_have(info, 'acodec')
    if video and not audio:
        return f'video stream ({info["height"]}p)' if info.get('height') else 'video stream'
    if audio and not video:
        return 'audio stream'
    return None

def progress_hook(d):
    _check_cancelled()
    run_sync(js.progress_hook(d | {'stream': _stream_label(d.get('info_dict') or {})}))



ydl_opts = {
    "paths": {"home": OPFS_PREFIX},
    "progress_with_newline": True,
    "hls_prefer_native": True,
    "external_downloader": {'dash': 'native', 'm3u8': 'native'},
    "postprocessors": [],
    "_no_ytdl_file": True,
    # a video opened from a playlist (e.g. YouTube's watch?v=...&list=...) is the video, not the playlist
    "noplaylist": True,
    "progress_hooks": [progress_hook],
    "retries": 10,
    "fragment_retries": 10,
    "file_access_retries": 3
}

COOKIE_FILE = "/cookies.txt"

# The YouTube client yt-dlp emulates, by whether "Use Cookies" is checked. visionos gets the best
# formats signed out, but yt-dlp skips it with cookies, as it doesn't support them. Of the clients
# yt-dlp picks signed in instead, tv_downgraded fails here and web only gets 360p, so web_embedded.
YT_PLAYER_CLIENT = {False: "visionos", True: "web_embedded"}

def _ydl_opts(use_cookies):
    """ydl_opts for one call, with the page's cookies or without any"""
    return ydl_opts | {
        "cookiefile": COOKIE_FILE if use_cookies else None,
        "extractor_args": {"youtube": {"player_client": [YT_PLAYER_CLIENT[use_cookies]]}},
    }

# This file is only run once per session; the functions below are called by the worker

def list_formats(use_cookies=False):
    """Extract the current page and return its formats for the UI. `use_cookies` is the panel's
    "Use Cookies", as for download()"""
    with BrowserYDL(_ydl_opts(use_cookies)) as ydl:
        info = ydl.extract_info(run_sync(js.cur_url()), download=False, process=True)
    formats = []
    for fmt in info.get("formats") or []:
        formats.append({
            "id": fmt.get("format_id"),
            "ext": fmt.get("ext"),
            "vcodec": fmt.get("vcodec"),
            "acodec": fmt.get("acodec"),
            "height": fmt.get("height"),
            "fps": fmt.get("fps"),
            "abr": fmt.get("abr"),
            "tbr": fmt.get("tbr"),
            "filesize": fmt.get("filesize") or fmt.get("filesize_approx"),
            "note": fmt.get("format_note"),
        })
    return formats

def download(use_cookies=False, fmt=None, output=None, only=None, embed=None):
    """Download the current page. `use_cookies` is the panel's "Use Cookies": whether yt-dlp gets
    the page's cookies (see _ydl_opts). `fmt` is a yt-dlp format selector; empty means yt-dlp's default.
    `output` is the container extension to end up with; empty keeps whatever yt-dlp picks.
    `only` is "audio" or "video" to drop the other track if the downloaded format has both.
    `embed` is the panel's "Embed" boxes as JSON, e.g. {"metadata": true, "thumbnail": false, "subtitles": false}"""
    # the worker deletes the store dir after each download, so get a fresh handle
    dir_store._dir = OPFSStore.open(STORE_DIR)._dir
    wanted = json.loads(embed) if embed else {}
    for key, default in EMBED_DEFAULTS.items():
        EMBED[key] = bool(wanted.get(key, default))
    opts = _ydl_opts(use_cookies)
    if fmt:
        opts["format"] = fmt
    audio_codec = next((k for k, (ext, _) in AUDIO_TARGETS.items() if ext == output), None)
    if output and not audio_codec:
        opts["merge_output_format"] = output
    if EMBED["thumbnail"]:
        opts["writethumbnail"] = True
    # Audio alone has nowhere to put subtitles. yt-dlp picks one language, English if there is one; only the
    # site's own subtitles, not any captions it generates
    if EMBED["subtitles"] and only != "audio" and not audio_codec:
        opts["writesubtitles"] = True
        opts["subtitlesformat"] = "vtt/srt/best"
    ydl = BrowserYDL(opts)
    # added directly: yt-dlp's postprocessor registry still maps the FFmpeg keys to the FFmpeg classes
    if only == "audio" and not audio_codec:  # converting to an audio format drops the video anyway
        ydl.add_post_processor(MediabunnyAudioOnlyPP(ydl), when="post_process")
    elif only == "video":
        # straight into `output`, so the remuxer below finds nothing left to do
        ydl.add_post_processor(MediabunnyVideoOnlyPP(ydl, preferedformat=output), when="post_process")
    if audio_codec:
        ydl.add_post_processor(MediabunnyExtractAudioPP(ydl, preferredcodec=audio_codec), when="post_process")
    elif output:
        # merges already land in `output`; this covers single-file downloads
        ydl.add_post_processor(MediabunnyVideoRemuxerPP(ydl, preferedformat=output), when="post_process")
    if any(EMBED.values()):
        # last, so it sees the file as it ends up
        ydl.add_post_processor(MediabunnyEmbedPP(ydl), when="post_process")
    try:
        ydl.download([run_sync(js.cur_url())])
    finally:
        # a file left open (say the download failed halfway) keeps its lock, and the worker then
        # can't clear the directory before the next download, so its leftovers would get saved too
        dir_store.close_all()

def _error_message(err):
    """What went wrong, as one line for the panel's status"""
    # yt-dlp's own errors read "ERROR: [extractor] id: what happened"
    if isinstance(err, yt_dlp.utils.YoutubeDLError):
        message = str(err).removeprefix('ERROR: ')
    else:
        message = f'{type(err).__name__}: {err}'
    # yt-dlp's advice to report it on its own tracker and update with `yt-dlp -U` doesn't apply here
    message = re.split(r'[;.]?\s*please report this issue on\b', message, maxsplit=1, flags=re.IGNORECASE)[0]
    return _describe(message)

def _solver_problem():
    """Why YouTube's JavaScript challenge couldn't be solved, as one line for the panel, or None if it could"""
    if not SOLVER_ERRORS:
        return None
    why = (SOLVER_ERRORS[0].strip() or 'unknown error').splitlines()[0]
    return f"YouTube's JavaScript challenge couldn't be solved: {why}"

def run_for_worker(name, *args):
    """Runs list_formats or download for the worker. Pyodide would hand it an exception as a whole
    traceback, so it gets JSON instead: {"value": ...} or {"error": "<one line for the panel>"}, with
    the traceback going to the console, and "unsupported": true if it's one of our refusals (see NotSupported).
    "warning" comes with a value that may be missing something"""
    fn = {"list_formats": list_formats, "download": download}[name]
    SOLVER_ERRORS.clear()
    try:
        value = fn(*args)
        problem = _solver_problem()
        return json.dumps({"value": value, "warning": problem and f"Some formats may be missing. {problem}"})
    except Exception as err:
        # cancelling makes whatever was running fail somehow, which is no news (see _check_cancelled)
        if not js.cancelled():
            traceback.print_exc()
        unsupported = isinstance(err, NotSupported)
        message, problem = _error_message(err), _solver_problem()
        if problem and not unsupported:
            message = f'{message.removesuffix(".")}. {problem}'
        return json.dumps({"error": message, "unsupported": unsupported})

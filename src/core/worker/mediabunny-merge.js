(function (global) {
    'use strict';

    function mb() {
        var ns = global.Mediabunny;
        if (!ns) {
            throw new Error(
                'error'
            );
        }
        return ns;
    }
    var CONTAINER_FORMATS = {
        mp4: 'Mp4OutputFormat',
        m4a: 'Mp4OutputFormat',
        mov: 'MovOutputFormat',
        webm: 'WebMOutputFormat',
        mkv: 'MkvOutputFormat',
        mka: 'MkvOutputFormat',
        mp3: 'Mp3OutputFormat',
        wav: 'WavOutputFormat',
        ogg: 'OggOutputFormat',
        opus: 'OggOutputFormat',
        flac: 'FlacOutputFormat',
        aac: 'AdtsOutputFormat',
    };

    // withCover: WAV's own tags (a LIST/INFO chunk) are text only, so for cover art they go in an "id3 "
    // chunk instead, as foobar2000, Mp3tag and FFmpeg read them. Without a cover WAV keeps INFO, which more
    // programs read.
    function formatFor(container, withCover) {
        var name = CONTAINER_FORMATS[container];
        if (!name) return null;
        var Ctor = mb()[name];
        if (!Ctor) return null;
        return name === 'WavOutputFormat' && withCover ? new Ctor({ metadataFormat: 'id3' }) : new Ctor();
    }

    function createMerger(dirName, options) {
        dirName = dirName || 'downloads';
        var onProgress = (options || {}).onProgress;
        // where dirName lives: OPFS's root, unless the caller keeps its files elsewhere (see memory-fs.js)
        var getRoot = (options || {}).getRoot || function () { return navigator.storage.getDirectory(); };
        // an AbortSignal to stop the mux under way when it aborts, if the caller has one
        var getSignal = (options || {}).getSignal || function () { return null; };
        var extrasRegistered = false;

        async function dir() {
            var root = await getRoot();
            return root.getDirectoryHandle(dirName, { create: true });
        }

        async function registerExtras() {
            if (extrasRegistered) return;
            extrasRegistered = true;
            var M = mb();
            try {
                if (global.MediabunnyMp3Encoder && !(await M.canEncodeAudio('mp3'))) {
                    global.MediabunnyMp3Encoder.registerMp3Encoder();
                }
                if (global.MediabunnyAacEncoder && !(await M.canEncodeAudio('aac'))) {
                    global.MediabunnyAacEncoder.registerAacEncoder();
                }
                if (global.MediabunnyFlacEncoder && !(await M.canEncodeAudio('flac'))) {
                    global.MediabunnyFlacEncoder.registerFlacEncoder();
                }
            } catch (e) {
                console.warn('[mb] encoder extension registration failed', e);
            }
        }

        async function openInput(handle, name) {
            var M = mb();
            var fileHandle = await handle.getFileHandle(name);
            var file = await fileHandle.getFile();
            return new M.Input({
                source: new M.BlobSource(file),
                formats: M.ALL_FORMATS,
            });
        }

        // MP4 only takes JPEG or PNG cover art, and sites' thumbnails are often WebP, so anything else becomes
        // a JPEG. Told apart by their bytes: files in OPFS have no type.
        async function coverImage(file) {
            var data = new Uint8Array(await file.arrayBuffer());
            if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { data: data, mimeType: 'image/jpeg' };
            if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
                return { data: data, mimeType: 'image/png' };
            }
            var bitmap = await createImageBitmap(new Blob([data]));
            var canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
            var ctx = canvas.getContext('2d');
            // JPEG has no transparency, which would otherwise come out black
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(bitmap, 0, 0);
            bitmap.close();
            var jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
            return { data: new Uint8Array(await jpeg.arrayBuffer()), mimeType: 'image/jpeg' };
        }

        async function buildTags(handle, tags) {
            var out = {};
            for (var k in tags) {
                if (k !== 'date' && k !== 'coverFrom' && tags[k] != null) out[k] = tags[k];
            }
            if (tags.date) {
                var d = new Date(tags.date);
                if (!isNaN(d.getTime())) out.date = d;
            }
            if (tags.coverFrom) {
                try {
                    var fh = await handle.getFileHandle(tags.coverFrom);
                    var image = await coverImage(await fh.getFile());
                    out.images = [{ data: image.data, mimeType: image.mimeType, kind: 'coverFront' }];
                } catch (e) {
                    // left out: dl.py then keeps the thumbnail as a file of its own
                    console.warn('[mb] cover art unavailable:', tags.coverFrom, e);
                }
            }
            return out;
        }

        // SRT is WebVTT but for the header and the comma before the milliseconds
        function srtToVtt(text) {
            return 'WEBVTT\n\n' + text.replace(/\r\n?/g, '\n').replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2');
        }

        // The subtitle files `subtitles` names (see _subtitle_tracks in dl.py) as tracks of `output`, with
        // their text to add once it has started
        async function addSubtitleTracks(M, handle, output, subtitles) {
            var tracks = [];
            for (var i = 0; i < subtitles.length; i++) {
                var sub = subtitles[i];
                var file = await (await handle.getFileHandle(sub.name)).getFile();
                var text = (await file.text()).replace(/^\uFEFF/, '');
                var source = new M.TextSubtitleSource('webvtt');
                var meta = { name: sub.label };
                if (sub.languageCode) meta.languageCode = sub.languageCode;
                output.addSubtitleTrack(source, meta);
                tracks.push({ source: source, text: sub.format === 'srt' ? srtToVtt(text) : text });
            }
            return tracks;
        }

        // Throws if the output wouldn't have what it's supposed to: Mediabunny leaves out a track it can't
        // write, e.g. as it doesn't know its codec, and a composable conversion always counts as valid, even
        // with no tracks left. With `keepAllTracks` none may go missing; without, that's fine as long as
        // there's another of its type, e.g. an MP3 only takes the first of a file's audio tracks.
        async function checkTracks(conversions, container, keepAllTracks) {
            var kept = conversions.flatMap(function (c) { return c.utilizedTracks; });
            var lost = conversions.flatMap(function (c) { return c.discardedTracks; }).filter(function (d) {
                return d.reason !== 'discarded_by_user'
                    && (keepAllTracks || !kept.some(function (t) { return t.type === d.track.type; }));
            });
            if (lost.length) {
                var what = await Promise.all(lost.map(async function (d) {
                    var codec = await d.track.getCodec() || await d.track.getInternalCodecId();
                    return d.track.type + (typeof codec === 'string' ? ' (' + codec + ')' : '') + ': ' + d.reason.replace(/_/g, ' ');
                }));
                throw new Error('cannot write every track to .' + container + ' — ' + what.join('; '));
            }
            if (!kept.length) throw new Error('found no track to write to .' + container);
        }

        // After a failed mux, let go of everything it holds. Above all the output file: while its
        // writable is open the file stays locked, so the worker can't clear the directory and this
        // job's leftovers would get saved along with the next download.
        async function abandon(output, conversions, writable) {
            await Promise.all(conversions.map(function (c) { return c.cancel().catch(function () {}); }));
            if (output) await output.cancel().catch(function () {});
            // only does anything if the output never started, as then nothing has taken the stream
            await writable.abort().catch(function () {});
        }

        return {
            supports: function (container) {
                return formatFor(container) !== null;
            },

            // whether `container` can hold the subtitle tracks mux() writes, which are WebVTT
            supportsSubtitles: function (container) {
                var format = formatFor(container);
                return !!format && format.getSupportedSubtitleCodecs().includes('webvtt');
            },

            capabilities: async function () {
                await registerExtras();
                var M = mb();
                var containers = Object.keys(CONTAINER_FORMATS).filter(function (c) {
                    return formatFor(c) !== null;
                });
                return {
                    containers: containers,
                    audioCodecs: await M.getEncodableAudioCodecs(),
                    videoCodecs: await M.getEncodableVideoCodecs(),
                };
            },

            probeTracks: async function (name) {
                var input = await openInput(await dir(), name);
                return {
                    video: !!(await input.getPrimaryVideoTrack()),
                    audio: !!(await input.getPrimaryAudioTrack()),
                };
            },

            probeAudio: async function (name) {
                var handle = await dir();
                var input = await openInput(handle, name);
                var track = await input.getPrimaryAudioTrack();
                if (!track) return null;
                return {
                    codec: track.codec,
                    sampleRate: track.sampleRate,
                    numberOfChannels: track.numberOfChannels,
                };
            },

            mux: async function (opts) {
                await registerExtras();
                var M = mb();
                var sources = opts.sources;
                var outputName = opts.outputName;

                if (!formatFor(opts.container)) {
                    throw new Error('no Mediabunny output format for ".' + opts.container + '"');
                }
                for (var s = 0; s < sources.length; s++) {
                    if (sources[s].name === outputName) {
                        throw new Error('output "' + outputName + '" collides with an input');
                    }
                }

                var signal = getSignal();
                if (signal) signal.throwIfAborted();

                var handle = await dir();
                var outHandle = await handle.getFileHandle(outputName, { create: true });
                var writable = await outHandle.createWritable();
                var output = null;
                var conversions = [];
                // cancelling the conversions makes execute() below throw, which abandons the output
                function stop() {
                    conversions.forEach(function (c) { c.cancel().catch(function () {}); });
                }
                if (signal) signal.addEventListener('abort', stop);

                try {
                    var tags = opts.tags ? await buildTags(handle, opts.tags) : null;
                    var format = formatFor(opts.container, !!(tags && tags.images));
                    output = new M.Output({
                        format: format,
                        target: new M.StreamTarget(writable, { chunked: true }),
                    });
                    if (tags) output.setMetadataTags(tags);

                    var progress = new Array(sources.length).fill(0);
                    var reencoding = [];
                    function report(p) {
                        if (onProgress) {
                            onProgress({ jobId: opts.jobId, label: opts.label, reencoding: reencoding, progress: p });
                        }
                    }

                    for (var i = 0; i < sources.length; i++) {
                        var src = sources[i];
                        var audioOpts = { discard: !src.audio };
                        if (src.audio && src.audioCodec) audioOpts.codec = src.audioCodec;
                        if (src.audio && src.audioBitrate) audioOpts.bitrate = src.audioBitrate;

                        var videoOpts = { discard: !src.video };
                        if (src.video && src.videoCodec) videoOpts.codec = src.videoCodec;

                        var conversion = await M.Conversion.init({
                            input: await openInput(handle, src.name),
                            output: output,
                            composable: true, // this conversion does not own the Output
                            video: videoOpts,
                            audio: audioOpts,
                        });
                        conversions.push(conversion);

                        // Mediabunny copies a track as-is unless its codec doesn't fit the container
                        // or we ask for a different codec/bitrate; mirror that check so the UI can tell
                        // a quick remux apart from a slow re-encode.
                        for (var t = 0; t < conversion.utilizedTracks.length; t++) {
                            var track = conversion.utilizedTracks[t];
                            var trackOpts = track.type === 'video' ? videoOpts : audioOpts;
                            var supported = track.type === 'video'
                                ? format.getSupportedVideoCodecs()
                                : format.getSupportedAudioCodecs();
                            var codec = await track.getCodec();
                            if (!supported.includes(codec) || (trackOpts.codec && trackOpts.codec !== codec) || trackOpts.bitrate) {
                                reencoding.push({ type: track.type, from: codec, to: trackOpts.codec || null });
                            }
                        }

                        if (onProgress) {
                            (function (index) {
                                conversion.onProgress = function (p) {
                                    progress[index] = p;
                                    var total = progress.reduce(function (a, b) { return a + b; }, 0);
                                    report(total / progress.length);
                                };
                            })(i);
                        }
                    }

                    await checkTracks(conversions, opts.container, opts.keepAllTracks);

                    var subtitleTracks = await addSubtitleTracks(M, handle, output, opts.subtitles || []);

                    // aborted while setting up, when stop() could miss conversions made after it ran
                    if (signal) signal.throwIfAborted();
                    report(0);
                    await output.start();

                    // added alongside the conversions rather than before them, in case the muxer holds the
                    // subtitles back until the other tracks catch up
                    var subtitlesAdded = Promise.all(subtitleTracks.map(function (t) {
                        return t.source.add(t.text).then(function () { t.source.close(); });
                    }));
                    // awaited below, unless a conversion fails first, which mustn't leave this unhandled
                    subtitlesAdded.catch(function () {});

                    for (var until = 1; ; until += 1) {
                        await Promise.all(
                            conversions.map(function (c) { return c.execute({ until: until }); })
                        );
                        var done = conversions.every(function (c) { return c.state === 'done'; });
                        if (done) break;
                    }

                    await subtitlesAdded;
                    await output.finalize();
                } catch (err) {
                    await abandon(output, conversions, writable);
                    throw err;
                } finally {
                    if (signal) signal.removeEventListener('abort', stop);
                }

                var written = await (await handle.getFileHandle(outputName)).getFile();
                // whether the cover art went in, which dl.py needs to know to drop the thumbnail's file
                return { size: written.size, cover: !!(tags && tags.images) };
            },
        };
    }

    global.createMerger = createMerger;
})(globalThis);
// ==UserScript==
// @name         Jellyfin ALAC → FLAC
// @namespace    local.jellyfin.alac-flac
// @version      1.0.0
// @description  Transcode ALAC sources to FLAC in Jellyfin Web, without changing other playback behavior.
// @match        http://local.server:8096/*
// @run-at       document-start
// @sandbox      MAIN
// @grant        none
// ==/UserScript==

(() => {
    'use strict';

    const TAG = '[Jellyfin ALAC→FLAC]';

    // Item codec cache: itemId -> Promise<codec|null>
    const codecCache = new Map();

    // Avoid duplicate lookups for the same item.
    const MAX_CACHE_SIZE = 500;

    function log(...args) {
        console.info(TAG, ...args);
    }

    function warn(...args) {
        console.warn(TAG, ...args);
    }

    function getUrl(raw) {
        try {
            if (raw instanceof Request) {
                return new URL(raw.url);
            }
            return new URL(String(raw), location.href);
        } catch {
            return null;
        }
    }

    function getAudioId(url) {
        const match = url.pathname.match(
            /\/Audio\/([^/]+)\/universal\/?$/i
        );
        return match ? decodeURIComponent(match[1]) : null;
    }

    function getItemApiUrl(audioId, audioUrl) {
        const userId = audioUrl.searchParams.get('UserId');
        const apiKey = audioUrl.searchParams.get('ApiKey');

        if (!userId || !apiKey) return null;

        const url = new URL(
            `/Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(audioId)}`,
            location.origin
        );

        // Reuse the authentication key from the original playback URL.
        url.searchParams.set('api_key', apiKey);

        return url;
    }

    async function getCodec(audioId, audioUrl) {
        if (codecCache.has(audioId)) {
            return codecCache.get(audioId);
        }

        const apiUrl = getItemApiUrl(audioId, audioUrl);
        if (!apiUrl) return null;

        const promise = (async () => {
            try {
                const apiKey = audioUrl.searchParams.get('ApiKey');

                if (!apiKey) {
                    warn('No ApiKey found in playback URL.');
                    return null;
                }

                const response = await originalFetch.call(
                    window,
                    apiUrl.href,
                    {
                        method: 'GET',
                        credentials: 'same-origin',
                        headers: {
                            'Accept': 'application/json',
                            'Authorization': `MediaBrowser Token="${apiKey}"`,
                        }
                    }
                );

                if (!response.ok) {
                    warn('Item API failed:', response.status);
                    return null;
                }

                const item = await response.json();

                // Prefer the actual media source streams.
                const sources = item.MediaSources || [];

                for (const source of sources) {
                    const streams = source.MediaStreams || [];

                    const audio = streams.find(
                        stream => stream.Type === 'Audio'
                    );

                    if (audio?.Codec) {
                        return audio.Codec.toLowerCase();
                    }
                }

                // Fallback to top-level MediaStreams.
                const audio = (item.MediaStreams || []).find(
                    stream => stream.Type === 'Audio'
                );

                return audio?.Codec?.toLowerCase() || null;

            } catch (error) {
                warn('Codec lookup failed:', error);
                return null;
            }
        })();

        codecCache.set(audioId, promise);

        if (codecCache.size > MAX_CACHE_SIZE) {
            const oldestKey = codecCache.keys().next().value;
            codecCache.delete(oldestKey);
        }

        return promise;
    }

    async function rewriteUrl(raw, source) {
        const url = getUrl(raw);
        if (!url) return raw;

        const audioId = getAudioId(url);
        if (!audioId) return raw;

        // Already FLAC or another explicit codec: don't touch it.
        const currentCodec = url.searchParams.get('AudioCodec');

        if (!currentCodec || currentCodec.toLowerCase() !== 'aac') {
            return raw;
        }

        const codec = await getCodec(audioId, url);

        if (codec !== 'alac') {
            return raw;
        }

        url.searchParams.set('AudioCodec', 'flac');

        log('ALAC detected; changed output codec to FLAC:', audioId);

        if (raw instanceof Request) {
            return new Request(url.href, raw);
        }

        return url.href;
    }

    // --------------------------------------------------
    // fetch interception
    // --------------------------------------------------

    const originalFetch = window.fetch;

    window.fetch = async function (...args) {
        const original = args[0];

        try {
            args[0] = await rewriteUrl(original, 'fetch');
        } catch (error) {
            warn('Fetch rewrite failed; using original request:', error);
            args[0] = original;
        }

        return originalFetch.apply(this, args);
    };

    // --------------------------------------------------
    // XMLHttpRequest interception
    // --------------------------------------------------

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    const xhrState = new WeakMap();

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        xhrState.set(this, {
            method,
            url,
            rest
        });

        return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        const xhr = this;
        const state = xhrState.get(xhr);

        if (!state) {
            return originalSend.apply(xhr, args);
        }

        const url = getUrl(state.url);

        if (!url || !getAudioId(url) ||
            url.searchParams.get('AudioCodec')?.toLowerCase() !== 'aac') {
            return originalSend.apply(xhr, args);
        }

        // Preserve the original send arguments and defer only this request.
        getCodec(getAudioId(url), url)
            .then(codec => {
                if (codec === 'alac') {
                    url.searchParams.set('AudioCodec', 'flac');

                    log(
                        'XHR: ALAC detected; changed output codec to FLAC:',
                        getAudioId(url)
                    );

                    originalOpen.call(
                        xhr,
                        state.method,
                        url.href,
                        ...state.rest
                    );
                }

                originalSend.apply(xhr, args);
            })
            .catch(error => {
                warn('XHR rewrite failed; using original request:', error);
                originalSend.apply(xhr, args);
            });

        return undefined;
    };

    log('Installed. Monitoring Jellyfin audio requests.');
})();
// Bump the version suffix whenever the cached files change,
// so old caches are dropped on activate.
var CACHE_NAME = 'ipsmm-v11';
// Relative to this service worker's scope, so it works both at
// https://iamthe000.github.io/IPSMM/ and anywhere else.
// Only the app shell is precached; audio (about 20MB of BGM) is
// cached at runtime once played, not upfront.
var urlsToCache = [
    './',
    './index.html',
    './credit.html',
    './music.html',
    './tutorial.html',
    './src/script.js',
    './src/style.css',
    './manifest.json',
    './icon192x192.PNG'
];

self.addEventListener('install', function(event) {
    event.waitUntil(
        caches
            .open(CACHE_NAME)
            .then(function(cache) {
                return cache.addAll(urlsToCache);
            })
            .then(function() {
                return self.skipWaiting();
            })
    );
});

self.addEventListener('activate', function(event) {
    event.waitUntil(
        caches
            .keys()
            .then(function(keys) {
                return Promise.all(
                    keys
                        .filter(function(key) { return key !== CACHE_NAME; })
                        .map(function(key) { return caches.delete(key); })
                );
            })
            .then(function() {
                return self.clients.claim();
            })
    );
});

self.addEventListener('fetch', function(event) {
    if (event.request.method !== 'GET') return;
    // Rangeリクエスト（音声の部分取得）はSWで横取りしない
    if (event.request.headers.get('range')) return;
    var url = new URL(event.request.url);
    // Firebase Realtime Database（ランキング）はキャッシュせず素通しする。
    // キャッシュすると古いランキングが返ったり、接続が壊れたりするため。
    if (/\.firebasedatabase\.app$/.test(url.hostname)) return;
    var isAudio = event.request.destination === 'audio'
        || /\.(mp3|ogg|oga|m4a|wav)$/i.test(url.pathname);
    if (isAudio) {
        // 音声（BGM合計約20MB）はキャッシュ優先で再検証しない。
        // 毎回ネットワーク取得を走らせると通信量が大きいため。
        event.respondWith(
            caches.match(event.request).then(function(cached) {
                if (cached) return cached;
                return fetch(event.request).then(function(response) {
                    if (response && response.ok) {
                        var copy = response.clone();
                        caches.open(CACHE_NAME).then(function(cache) {
                            cache.put(event.request, copy);
                        });
                    }
                    return response;
                });
            })
        );
        return;
    }
    event.respondWith(
        caches.match(event.request).then(function(cached) {
            // Serve from cache immediately, refresh it in the background
            // so updates arrive on the next load.
            var network = fetch(event.request)
                .then(function(response) {
                    if (response && (response.ok || response.type === 'opaque')) {
                        var copy = response.clone();
                        caches.open(CACHE_NAME).then(function(cache) {
                            cache.put(event.request, copy);
                        });
                    }
                    return response;
                })
                .catch(function() {
                    // Offline: fall back to the cached page for navigations.
                    if (event.request.mode === 'navigate') {
                        return caches.match('./index.html');
                    }
                    return cached;
                });
            return cached || network;
        })
    );
});

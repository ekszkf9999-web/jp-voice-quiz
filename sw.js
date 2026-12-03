/* 개초보 일본어 음성 퀴즈 서비스 워커 — 앱 껍데기와 롤플레이 웹툰 컷을 캐시해 비행기모드에서도 열립니다 */
const CACHE = 'jp-voice-quiz-v12';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './data.js',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

// 롤플레이 웹툰 컷 35장면 × (문제 ??? / 정답) = 70장
for (let i = 1; i <= 35; i++) {
  ASSETS.push(`./scenes/r${i}-quiz.webp`, `./scenes/r${i}-answer.webp`);
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      // HTTP 캐시를 건너뛰고 항상 지금 배포된 사본을 담습니다
      .then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 화면 이동은 네트워크 우선, 끊겼을 때만 캐시된 화면으로 대체
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('./index.html')));
    return;
  }

  // 파일은 캐시 먼저, 뒤에서 조용히 최신 사본으로 갱신
  e.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || network;
    })
  );
});

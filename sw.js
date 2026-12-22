
"use strict";

const CACHE_NAME = "coin-monitor-v22";

const APP_FILES = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icon.svg"
];

// 앱 설치 시 기본 파일 캐시
self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_FILES))
      .then(() => self.skipWaiting())
  );
});

// 새 버전 활성화
self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key =>
              key.startsWith("coin-monitor-") &&
              key !== CACHE_NAME
            )
            .map(key => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// 네트워크 및 캐시 관리
self.addEventListener("fetch", event => {
  const request = event.request;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // 업비트 API는 캐시하지 않음
  if (url.hostname === "api.upbit.com") return;

  // 외부 사이트는 처리하지 않음
  if (url.origin !== self.location.origin) return;

  // 페이지 이동 요청
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const copy = response.clone();

            event.waitUntil(
              caches.open(CACHE_NAME)
                .then(cache =>
                  cache.put("./index.html", copy)
                )
            );
          }

          return response;
        })
        .catch(async () => {
          return await caches.match("./index.html");
        })
    );

    return;
  }

  // CSS, JS, 이미지 등 앱 파일
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone();

          event.waitUntil(
            caches.open(CACHE_NAME)
              .then(cache => cache.put(request, copy))
          );
        }

        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);

        if (cached) return cached;

        return new Response(
          "오프라인 상태입니다. 인터넷 연결을 확인해 주세요.",
          {
            status: 503,
            headers: {
              "Content-Type": "text/plain; charset=utf-8"
            }
          }
        );
      })
  );
});

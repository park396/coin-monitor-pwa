
"use strict";

const API = "https://api.upbit.com/v1";

const DEFAULT_SETTINGS = {
  rsi_period: 14,
  buy_limit: 30,
  sell_limit: 70,
  scan_interval: 12
};

const REFRESH_INTERVAL = 12000;
const CANDLE_REFRESH_INTERVAL = 60 * 60 * 1000;
const REQUEST_INTERVAL = 1100;
const BATCH_SIZE = 100;
const ORIGIN_REQUEST_INTERVAL = 10500;

let settings = loadSettings();
let coins = loadCoins();

let favorites = new Set(
  JSON.parse(localStorage.getItem("favorites") || "[]")
);

let candleCache = new Map();

let currentFilter = "all";
let isScanning = false;
let scanController = null;
let timer = null;

let lastRequest = 0;
let requestQueue = Promise.resolve();

let scanErrors = 0;
let manualStop = false;

let nextRequestAt = 0;
let marketCache = null;
let lastRemainingReq = null

const $ = id => document.getElementById(id);

// ==============================
// 데이터 저장
// ==============================

function loadSettings() {
  try {
    return {
      ...DEFAULT_SETTINGS,
      ...JSON.parse(localStorage.getItem("settings") || "{}")
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveLocalSettings() {
  localStorage.setItem("settings", JSON.stringify(settings));
}

function loadCoins() {
  try {
    const data = JSON.parse(
      localStorage.getItem("lastCoins") || "[]"
    );

    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveCoins() {
  try {
    localStorage.setItem(
      "lastCoins",
      JSON.stringify(coins)
    );
  } catch (error) {
    console.error("시세 저장 실패", error);
  }
}

// ==============================
// 공통 함수
// ==============================

function number(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function money(value) {
  return number(value).toLocaleString("ko-KR", {
    maximumFractionDigits: 2
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("조회 중지", "AbortError"));
      return;
    }

    const id = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(id);
      reject(new DOMException("조회 중지", "AbortError"));
    }

    signal?.addEventListener("abort", onAbort, {
      once: true
    });
  });
}

// ==============================
// API 요청 순서 관리
// ==============================

async function reserveRequest(signal) {
  const slot = requestQueue.then(async () => {

    while (true) {
      if (signal?.aborted) {
        throw new DOMException(
          "조회 중지",
          "AbortError"
        );
      }

      const wait = Math.max(
        0,
        nextRequestAt - Date.now()
      );

      if (wait <= 0) break;

      await sleep(wait, signal);
    }

    if (signal?.aborted) {
      throw new DOMException(
        "조회 중지",
        "AbortError"
      );
    }

    nextRequestAt =
      Date.now() + ORIGIN_REQUEST_INTERVAL;
  });

  requestQueue = slot.catch(() => {});

  return slot;
}
// ==============================
// API 요청 및 재시도
// ==============================

async function apiGet(path, params = {}, signal) {

  const query = new URLSearchParams(params);

  const url = `${API}${path}?${query}`;

  const maxAttempts = 5;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {

    if (signal?.aborted) {
      throw new DOMException(
        "조회 중지",
        "AbortError"
      );
    }

    await reserveRequest(signal);

    try {

      const response = await fetch(url, {
        signal,
        headers: {
          Accept: "application/json"
        }
      });

      // 업비트 요청 잔여량 확인
      const remaining = response.headers.get(
        "Remaining-Req"
      );

      if (remaining) {
        lastRemainingReq = remaining;
        console.log("Upbit API:", remaining);
      }

      if (response.status === 429) {

        if (attempt === maxAttempts - 1) {
          throw new Error("API 요청 제한 초과");
        }

        const retryWait = Math.min(
          120000,
          30000 * (attempt + 1)
        );

        // 제한 시간 동안 다음 요청도 차단
        nextRequestAt = Math.max(
          nextRequestAt,
          Date.now() + retryWait
        );

        $("scanStatus").textContent =
          `429 발생 · ${retryWait / 1000}초 대기`;

        await sleep(retryWait, signal);

        continue;
      }

      if (response.status >= 500) {

        if (attempt === maxAttempts - 1) {
          throw new Error(
            `서버 오류 ${response.status}`
          );
        }

        await sleep(
          5000 * (attempt + 1),
          signal
        );

        continue;
      }

      if (!response.ok) {
        throw new Error(
          `API 오류 ${response.status}`
        );
      }

      return await response.json();

    } catch (error) {

      if (error.name === "AbortError") {
        throw error;
      }

      if (attempt === maxAttempts - 1) {
        throw error;
      }

      await sleep(
        5000 * (attempt + 1),
        signal
      );
    }
  }

  throw new Error("API 요청 실패");
}

// ==============================
// 마켓 조회
// ==============================

async function getMarkets(signal) {

  if (marketCache) {
    return marketCache;
  }

  const data = await apiGet(
    "/market/all",
    { isDetails: "false" },
    signal
  );

  if (!Array.isArray(data)) {
    throw new Error("마켓 응답 오류");
  }

  marketCache = data.filter(item =>
    item.market &&
    item.market.startsWith("KRW-")
  );

  return marketCache;
}
// ==============================
// 100개씩 시세 조회
// ==============================

async function getTickers(markets, signal) {
  const result = {};

  for (let i = 0; i < markets.length; i += BATCH_SIZE) {
    if (signal.aborted) {
      throw new DOMException("조회 중지", "AbortError");
    }

    const batch = markets.slice(i, i + BATCH_SIZE);

    $("scanStatus").textContent =
      `시세 조회 ${Math.min(i + BATCH_SIZE, markets.length)} / ${markets.length}`;

    const data = await apiGet(
      "/ticker",
      {
        markets: batch.map(item => item.market).join(",")
      },
      signal
    );

    if (!Array.isArray(data)) {
      throw new Error("시세 응답 오류");
    }

    for (const item of data) {
      result[item.market] = item;
    }
  }

  return result;
}

// ==============================
// 일봉 데이터 조회
// ==============================

async function getCandles(market, signal) {
  return await apiGet(
    "/candles/days",
    {
      market,
      count: 200
    },
    signal
  );
}

// ==============================
// Wilder RSI 계산
// ==============================

function calculateRSI(closes, period) {
  if (closes.length < period + 1) return null;

  const changes = [];

  for (let i = 1; i < closes.length; i++) {
    changes.push(closes[i] - closes[i - 1]);
  }

  const gains = changes.map(x => Math.max(x, 0));
  const losses = changes.map(x => Math.max(-x, 0));

  let avgGain = gains.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  let avgLoss = losses.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < changes.length; i++) {
    avgGain =
      (avgGain * (period - 1) + gains[i]) / period;

    avgLoss =
      (avgLoss * (period - 1) + losses[i]) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return 100 - (100 / (1 + rs));
}

// ==============================
// 매수 / 매도 신호
// ==============================

function getSignal(item) {
  const signals = [];

  if (item.live !== null && item.live !== undefined) {
    if (item.live <= settings.buy_limit) {
      signals.push("매수(실시간)");
    } else if (item.live >= settings.sell_limit) {
      signals.push("매도(실시간)");
    }
  }

  if (item.closed !== null && item.closed !== undefined) {
    if (item.closed <= settings.buy_limit) {
      signals.push("매수(확정)");
    } else if (item.closed >= settings.sell_limit) {
      signals.push("매도(확정)");
    }
  }

  return signals.length ? signals.join(" / ") : "대기";
}

// ==============================
// 코인 분석
// ==============================

function analyzeCoin(market, ticker, candles) {
  if (!Array.isArray(candles)) return null;

  const ordered = [...candles].reverse();

  if (ordered.length < settings.rsi_period + 2) {
    return null;
  }

  const closes = ordered.map(x => number(x.trade_price));

  if (closes.some(x => x <= 0)) return null;

  const currentPrice = number(
    ticker.trade_price,
    closes[closes.length - 1]
  );

  const liveCloses = [...closes];

  liveCloses[liveCloses.length - 1] = currentPrice;

  const live = calculateRSI(
    liveCloses,
    settings.rsi_period
  );

  const closed = calculateRSI(
    closes.slice(0, -1),
    settings.rsi_period
  );

  if (live === null || closed === null) return null;

  const item = {
    market: market.market,
    name: market.korean_name || market.market,
    price: currentPrice,
    changeRate: number(ticker.signed_change_rate) * 100,
    changePrice: number(ticker.signed_change_price),
    value24: number(ticker.acc_trade_price_24h),
    volume24: number(ticker.acc_trade_volume_24h),
    live,
    closed
  };

  item.signal = getSignal(item);

  return item;
}

// ==============================
// 진행 상태 표시
// ==============================

function updateProgress(current, total) {
  $("progressBar").style.width =
    `${total ? current / total * 100 : 0}%`;

  $("scanStatus").textContent =
    `분석 중 ${current} / ${total}`;
}

// ==============================
// 자동 갱신 예약
// ==============================

function scheduleNextScan(delay = REFRESH_INTERVAL) {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  if (!document.hidden && !manualStop) {
    timer = setTimeout(runScan, delay);
  }
}

// ==============================
// 전체 조회
// ==============================

async function runScan() {
  if (isScanning || document.hidden || manualStop) {
    return;
  }

  isScanning = true;
  scanErrors = 0;

  scanController = new AbortController();

  const signal = scanController.signal;

  $("scanButton").textContent = "조회 중지";
  $("scanStatus").textContent = "마켓 조회 중";
  $("connection").textContent = "CONNECTING";
  $("connection").className = "status offline";

  try {
    // 1. 전체 마켓 조회
    const markets = await getMarkets(signal);

    // 2. 100개씩 시세 조회
    const tickers = await getTickers(markets, signal);

    // 기존 정상 데이터 유지
    const resultMap = new Map(
      coins.map(item => [item.market, item])
    );

    let completed = 0;

    // 3. RSI 분석
    for (const market of markets) {
      if (signal.aborted) break;

      const ticker = tickers[market.market];

      if (!ticker) {
        scanErrors++;
        completed++;
        updateProgress(completed, markets.length);
        continue;
      }

      try {
        let candles;

        const cached = candleCache.get(market.market);

        const shouldRefresh =
          !cached ||
          Date.now() - cached.updatedAt >
          CANDLE_REFRESH_INTERVAL;

        if (shouldRefresh) {
          try {
            const newCandles = await getCandles(
              market.market,
              signal
            );

            if (
              Array.isArray(newCandles) &&
              newCandles.length > 0
            ) {
              candleCache.set(market.market, {
                data: newCandles,
                updatedAt: Date.now()
              });
            }

          } catch (error) {
            if (error.name === "AbortError") throw error;

            scanErrors++;

            console.error(
              market.market,
              "일봉 갱신 실패:",
              error.message
            );
          }
        }

        const latestCache = candleCache.get(market.market);

        candles = latestCache?.data;

        if (!candles) {
          completed++;
          updateProgress(completed, markets.length);
          continue;
        }

        const item = analyzeCoin(
          market,
          ticker,
          candles
        );

        if (item) {
          resultMap.set(item.market, item);
        } else {
          scanErrors++;
        }

      } catch (error) {
        if (error.name === "AbortError") break;

        scanErrors++;
        console.error(market.market, error);
      }

      completed++;

      updateProgress(completed, markets.length);

      if (completed % 5 === 0) {
        coins = [...resultMap.values()];
        saveCoins();
        render();
      }
    }

    if (signal.aborted) return;

    // 최종 정상 데이터 반영
    coins = [...resultMap.values()];

    saveCoins();
    render();

    $("connection").textContent = "ONLINE";
    $("connection").className = "status online";

    $("lastUpdated").textContent =
      `최근 조회: ${new Date().toLocaleTimeString("ko-KR")} · 실패 ${scanErrors}건`;

    $("scanStatus").textContent =
      `조회 완료 · ${coins.length}종목 · ${scanErrors}건 실패`;

  } catch (error) {
    if (error.name !== "AbortError") {
      $("scanStatus").textContent =
        "조회 오류 · 마지막 정상 데이터 유지";

      $("connection").textContent = "ERROR";
      $("connection").className = "status offline";

      console.error(error);
    }

  } finally {
    isScanning = false;
    scanController = null;

    $("scanButton").textContent = "조회 시작";

    if (!manualStop && !document.hidden) {
      scheduleNextScan(REFRESH_INTERVAL);
    }
  }
}

// ==============================
// 조회 중지
// ==============================

function stopScan(manual = true) {
  if (manual) {
    manualStop = true;
  }

  if (scanController) {
    scanController.abort();
  }

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  $("scanStatus").textContent = "조회 중지";
  $("scanButton").textContent = "조회 시작";
}

// ==============================
// 화면 출력
// ==============================

function render() {
  const keyword = $("searchInput").value
    .trim()
    .toLowerCase();

  let filtered = coins.filter(item => {
    const matched =
      item.name.toLowerCase().includes(keyword) ||
      item.market.toLowerCase().includes(keyword);

    if (!matched) return false;

    if (
      currentFilter === "favorite" &&
      !favorites.has(item.market)
    ) return false;

    if (
      currentFilter === "buy" &&
      !item.signal.includes("매수")
    ) return false;

    if (
      currentFilter === "sell" &&
      !item.signal.includes("매도")
    ) return false;

    return true;
  });

  filtered.sort((a, b) =>
    a.name.localeCompare(b.name, "ko")
  );

  const buyCount = coins.filter(
    x => x.signal.includes("매수")
  ).length;

  const sellCount = coins.filter(
    x => x.signal.includes("매도")
  ).length;

  $("totalCount").textContent = coins.length;
  $("buyCount").textContent = buyCount;
  $("sellCount").textContent = sellCount;

  const list = $("coinList");

  list.replaceChildren();

  if (!filtered.length) {
    const empty = document.createElement("div");

    empty.className = "empty";
    empty.textContent = "표시할 종목이 없습니다.";

    list.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();

  for (const item of filtered) {
    const card = document.createElement("article");

    card.className = "coin-card";

    const left = document.createElement("div");

    const title = document.createElement("div");

    title.className = "coin-title";

    const fav = document.createElement("button");

    fav.className = "favorite";

    fav.textContent =
      favorites.has(item.market) ? "★" : "☆";

    fav.setAttribute(
      "aria-label",
      "즐겨찾기 변경"
    );

    fav.addEventListener("click", () => {
      toggleFavorite(item.market);
    });

    const name = document.createElement("span");

    name.className = "coin-name";
    name.textContent = item.name;

    title.append(fav, name);

    const code = document.createElement("div");

    code.className = "coin-code";
    code.textContent = item.market;

    left.append(title, code);

    const middle = document.createElement("div");

    const price = document.createElement("div");

    price.className = "coin-price";
    price.textContent = money(item.price);

    const change = document.createElement("div");

    change.className =
      "coin-change " +
      (item.changeRate >= 0 ? "positive" : "negative");

    change.textContent =
      `${item.changeRate >= 0 ? "+" : ""}${item.changeRate.toFixed(2)}%`;

    middle.append(price, change);

    const right = document.createElement("div");

    const rsi = document.createElement("div");

    rsi.className = "coin-rsi";
    rsi.textContent = `RSI ${item.live.toFixed(2)}`;

    const signal = document.createElement("span");

    signal.className =
      "signal " +
      (item.signal.includes("매수")
        ? "buy"
        : item.signal.includes("매도")
          ? "sell"
          : "wait");

    signal.textContent = item.signal;

    right.append(rsi, signal);

    card.append(left, middle, right);

    fragment.appendChild(card);
  }

  list.appendChild(fragment);
}

// ==============================
// 즐겨찾기
// ==============================

function toggleFavorite(market) {
  if (favorites.has(market)) {
    favorites.delete(market);
  } else {
    favorites.add(market);
  }

  localStorage.setItem(
    "favorites",
    JSON.stringify([...favorites])
  );

  render();
}

// ==============================
// 환경설정 저장
// ==============================

function applySettings() {
  const next = {
    rsi_period: Number($("rsiPeriod").value),
    buy_limit: Number($("buyLimit").value),
    sell_limit: Number($("sellLimit").value),
    scan_interval: Number($("scanInterval").value)
  };

  if (
    !Number.isInteger(next.rsi_period) ||
    next.rsi_period < 2 ||
    next.rsi_period > 100
  ) {
    alert("RSI 기간은 2~100 사이여야 합니다.");
    return;
  }

  if (
    !Number.isFinite(next.buy_limit) ||
    next.buy_limit < 1 ||
    next.buy_limit >= 50
  ) {
    alert("매수 RSI는 1~49 사이여야 합니다.");
    return;
  }

  if (
    !Number.isFinite(next.sell_limit) ||
    next.sell_limit <= 50 ||
    next.sell_limit > 99 ||
    next.buy_limit >= next.sell_limit
  ) {
    alert("매도 RSI는 51~99이며 매수 기준보다 커야 합니다.");
    return;
  }

  if (
    !Number.isInteger(next.scan_interval) ||
    next.scan_interval < 10 ||
    next.scan_interval > 3600
  ) {
    alert("조회 간격은 10~3600초 사이여야 합니다.");
    return;
  }

  settings = next;

  saveLocalSettings();

  for (const item of coins) {
    item.signal = getSignal(item);
  }

  saveCoins();
  render();

  alert("환경설정이 저장되었습니다.");

  manualStop = false;

  if (isScanning) {
    stopScan(false);
  }

  scheduleNextScan(1000);
}

// ==============================
// 환경설정 화면
// ==============================

function loadSettingsUI() {
  $("rsiPeriod").value = settings.rsi_period;
  $("buyLimit").value = settings.buy_limit;
  $("sellLimit").value = settings.sell_limit;
  $("scanInterval").value = settings.scan_interval;
}

// ==============================
// 이벤트 등록
// ==============================

$("scanButton").addEventListener("click", () => {
  if (isScanning) {
    stopScan(true);
  } else {
    manualStop = false;
    runScan();
  }
});

$("searchInput").addEventListener("input", render);

$("saveSettings").addEventListener(
  "click",
  applySettings
);

document.querySelectorAll(".filter").forEach(button => {
  button.addEventListener("click", () => {
    currentFilter = button.dataset.filter;

    document.querySelectorAll(".filter")
      .forEach(x => x.classList.remove("active"));

    button.classList.add("active");

    render();
  });
});

// ==============================
// 백그라운드 조회 중지
// ==============================

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopScan(false);
  } else if (!manualStop) {
    scheduleNextScan(1000);
  }
});

// ==============================
// 초기 실행
// ==============================

loadSettingsUI();
render();

// ==============================
// PWA 서비스 워커
// ==============================

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js")
      .catch(error =>
        console.error("SW 등록 실패", error)
      );
  });
}

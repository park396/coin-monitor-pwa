
"use strict";

// ==========================================
// 1. 기본 설정
// ==========================================

const API = "https://api.upbit.com/v1";

const DEFAULT_SETTINGS = {
  rsi_period: 14,
  buy_limit: 30,
  sell_limit: 70,
  scan_interval: 12
};

// 브라우저 Origin 요청 제한 준수
const REQUEST_INTERVAL = 10500;

// 일봉 캐시 갱신 주기
const CANDLE_CACHE_TIME = 60 * 60 * 1000;

// 한 번의 스캔에서 갱신할 일봉 개수
const CANDLES_PER_SCAN = 1;

const $ = id => document.getElementById(id);

let settings = loadSettings();

let coins = loadCoins();

let favorites = new Set(
  JSON.parse(localStorage.getItem("favorites") || "[]")
);

let candleCache = loadCandleCache();

let marketCache = null;

let currentFilter = "all";

let isScanning = false;
let scanController = null;
let timer = null;

let requestQueue = Promise.resolve();
let nextRequestAt = 0;

let scanErrors = 0;
let manualStop = false;
let lastRemainingReq = "";
let lastUpdatedAt = 0;

// ==========================================
// 2. 설정 저장 및 불러오기
// ==========================================

function loadSettings() {
  try {
    return {
      ...DEFAULT_SETTINGS,
      ...JSON.parse(
        localStorage.getItem("settings") || "{}"
      )
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveLocalSettings() {
  localStorage.setItem(
    "settings",
    JSON.stringify(settings)
  );
}

// ==========================================
// 3. 이전 시세 데이터 불러오기
// ==========================================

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
    console.warn("시세 저장 실패", error);
  }
}

// ==========================================
// 4. 일봉 데이터 캐시
// ==========================================

function loadCandleCache() {
  try {
    const data = JSON.parse(
      localStorage.getItem("candleCache") || "{}"
    );

    return new Map(Object.entries(data));
  } catch {
    return new Map();
  }
}

function saveCandleCache() {
  try {
    const data = Object.fromEntries(candleCache);

    localStorage.setItem(
      "candleCache",
      JSON.stringify(data)
    );
  } catch (error) {
    console.warn("일봉 캐시 저장 실패", error);
  }
}

// ==========================================
// 5. 공통 함수
// ==========================================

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
      reject(
        new DOMException("조회 중지", "AbortError")
      );
      return;
    }

    const id = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(id);

      reject(
        new DOMException("조회 중지", "AbortError")
      );
    }

    signal?.addEventListener("abort", onAbort, {
      once: true
    });
  });
}

// ==========================================
// 6. 전체 API 요청 순서 관리
// ==========================================

function reserveRequest(signal) {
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

      const seconds = Math.ceil(wait / 1000);

      $("scanStatus").textContent =
        `API 요청 대기 ${seconds}초`;

      await sleep(wait, signal);
    }

    if (signal?.aborted) {
      throw new DOMException(
        "조회 중지",
        "AbortError"
      );
    }

    nextRequestAt = Date.now() + REQUEST_INTERVAL;
  });

  requestQueue = slot.catch(() => {});

  return slot;
}

// ==========================================
// 7. 업비트 API 요청 및 429 재시도
// ==========================================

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
        method: "GET",
        signal,
        headers: {
          Accept: "application/json"
        }
      });

      const remaining = response.headers.get(
        "Remaining-Req"
      );

      if (remaining) {
        lastRemainingReq = remaining;

        console.log(
          "Upbit Remaining-Req:",
          remaining
        );
      }

      if (response.status === 429) {

        if (attempt === maxAttempts - 1) {
          throw new Error("429 요청 제한 초과");
        }

        const retryWait = Math.min(
          120000,
          15000 * Math.pow(2, attempt)
        );

        nextRequestAt = Math.max(
          nextRequestAt,
          Date.now() + retryWait
        );

        $("scanStatus").textContent =
          `429 제한 발생 · ${Math.ceil(retryWait / 1000)}초 대기`;

        console.warn(
          "429 재시도 대기:",
          retryWait
        );

        continue;
      }

      if (response.status >= 500) {

        if (attempt === maxAttempts - 1) {
          throw new Error(
            `업비트 서버 오류 ${response.status}`
          );
        }

        nextRequestAt = Math.max(
          nextRequestAt,
          Date.now() + 5000 * (attempt + 1)
        );

        continue;
      }

      if (!response.ok) {
        throw new Error(
          `API 오류 ${response.status}`
        );
      }

      const data = await response.json();

      return data;

    } catch (error) {

      if (error.name === "AbortError") {
        throw error;
      }

      if (attempt === maxAttempts - 1) {
        throw error;
      }

      nextRequestAt = Math.max(
        nextRequestAt,
        Date.now() + 5000 * (attempt + 1)
      );

      console.warn(
        "API 재시도:",
        error.message
      );
    }
  }

  throw new Error("API 요청 실패");
}

// ==========================================
// 8. KRW 마켓 조회
// ==========================================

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

// ==========================================
// 9. KRW 전체 현재가 일괄 조회
// ==========================================

async function getAllTickers(signal) {

  const data = await apiGet(
    "/ticker/all",
    {
      quote_currencies: "KRW"
    },
    signal
  );

  if (!Array.isArray(data)) {
    throw new Error("전체 시세 응답 오류");
  }

  const result = {};

  for (const item of data) {
    if (item.market?.startsWith("KRW-")) {
      result[item.market] = item;
    }
  }

  return result;
}

// ==========================================
// 10. 일봉 조회
// ==========================================

async function getCandles(market, signal) {

  const data = await apiGet(
    "/candles/days",
    {
      market,
      count: 200
    },
    signal
  );

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("일봉 데이터 없음");
  }

  return data;
}

// ==========================================
// 11. Wilder RSI 계산
// ==========================================

function calculateRSI(closes, period) {

  if (closes.length < period + 1) {
    return null;
  }

  const changes = [];

  for (let i = 1; i < closes.length; i++) {
    changes.push(closes[i] - closes[i - 1]);
  }

  const gains = changes.map(
    x => Math.max(x, 0)
  );

  const losses = changes.map(
    x => Math.max(-x, 0)
  );

  let avgGain = gains
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  let avgLoss = losses
    .slice(0, period)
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

// ==========================================
// 12. 매수 / 매도 신호
// ==========================================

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

  return signals.length
    ? signals.join(" / ")
    : "대기";
}

// ==========================================
// 13. 코인 분석
// ==========================================

function analyzeCoin(market, ticker, candles) {

  if (!Array.isArray(candles)) return null;

  const ordered = [...candles].reverse();

  if (ordered.length < settings.rsi_period + 2) {
    return null;
  }

  const closes = ordered.map(
    x => number(x.trade_price)
  );

  if (closes.some(x => x <= 0)) {
    return null;
  }

  const currentPrice = number(
    ticker.trade_price,
    closes[closes.length - 1]
  );

  // 진행 중인 일봉을 현재가로 교체
  const liveCloses = [...closes];

  liveCloses[liveCloses.length - 1] =
    currentPrice;

  const live = calculateRSI(
    liveCloses,
    settings.rsi_period
  );

  // 확정 RSI는 진행 중인 일봉 제외
  const closed = calculateRSI(
    closes.slice(0, -1),
    settings.rsi_period
  );

  if (live === null || closed === null) {
    return null;
  }

  const item = {
    market: market.market,
    name: market.korean_name || market.market,
    price: currentPrice,

    changeRate:
      number(ticker.signed_change_rate) * 100,

    changePrice:
      number(ticker.signed_change_price),

    value24:
      number(ticker.acc_trade_price_24h),

    volume24:
      number(ticker.acc_trade_volume_24h),

    live,
    closed
  };

  item.signal = getSignal(item);

  return item;
}

// ==========================================
// 14. 시세만 업데이트
// ==========================================

function updateTickerOnly(tickerMap) {

  const existing = new Map(
    coins.map(item => [item.market, item])
  );

  for (const [market, ticker] of Object.entries(tickerMap)) {

    const old = existing.get(market);

    if (!old) continue;

    old.price = number(
      ticker.trade_price,
      old.price
    );

    old.changeRate =
      number(ticker.signed_change_rate) * 100;

    old.changePrice =
      number(ticker.signed_change_price);

    old.value24 =
      number(ticker.acc_trade_price_24h);

    old.volume24 =
      number(ticker.acc_trade_volume_24h);

    // RSI는 기존 일봉 데이터로 재계산
    const cached = candleCache.get(market);

    if (cached?.data) {

      const marketInfo = {
        market,
        korean_name: old.name
      };

      const updated = analyzeCoin(
        marketInfo,
        ticker,
        cached.data
      );

      if (updated) {
        existing.set(market, updated);
      }
    }
  }

  coins = [...existing.values()];
}

// ==========================================
// 15. 일봉 갱신 대상 선택
// ==========================================

function getStaleMarkets(markets) {

  const now = Date.now();

  return markets.filter(market => {

    const cached = candleCache.get(market.market);

    if (!cached) return true;

    return (
      now - cached.updatedAt >= CANDLE_CACHE_TIME
    );
  });
}

// ==========================================
// 16. 일봉 한 종목 갱신
// ==========================================

async function refreshOneCandle(markets, signal) {

  const stale = getStaleMarkets(markets);

  if (!stale.length) {
    return false;
  }

  // 아직 캐시가 없는 종목 우선
  const target =
    stale.find(market =>
      !candleCache.has(market.market)
    ) || stale[0];

  $("scanStatus").textContent =
    `일봉 갱신 중 · ${target.korean_name}`;

  try {

    const data = await getCandles(
      target.market,
      signal
    );

    candleCache.set(target.market, {
      data,
      updatedAt: Date.now()
    });

    saveCandleCache();

    console.log(
      "일봉 저장 완료:",
      target.market
    );

    return true;

  } catch (error) {

    if (error.name === "AbortError") {
      throw error;
    }

    scanErrors++;

    console.warn(
      "일봉 조회 실패:",
      target.market,
      error.message
    );

    return false;
  }
}

// ==========================================
// 17. 진행 상태
// ==========================================

function updateProgress(current, total) {

  $("progressBar").style.width =
    `${total ? current / total * 100 : 0}%`;

  $("scanStatus").textContent =
    `분석 중 ${current} / ${total}`;
}

// ==========================================
// 18. 자동 조회 예약
// ==========================================

function scheduleNextScan(delay) {

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  if (document.hidden || manualStop) {
    return;
  }

  timer = setTimeout(() => {
    runScan();
  }, delay);
}

// ==========================================
// 19. 전체 조회
// ==========================================

async function runScan() {

  if (
    isScanning ||
    document.hidden ||
    manualStop
  ) {
    return;
  }

  isScanning = true;
  scanErrors = 0;

  scanController = new AbortController();

  const signal = scanController.signal;

  $("scanButton").textContent = "조회 중지";

  $("scanStatus").textContent =
    "업비트 연결 중";

  $("connection").textContent =
    "CONNECTING";

  $("connection").className =
    "status offline";

  try {

    // 1. 마켓 목록
    const markets = await getMarkets(signal);

    if (signal.aborted) return;

    // 2. KRW 전체 시세 일괄 조회
    $("scanStatus").textContent =
      "전체 코인 시세 조회 중";

    const tickerMap = await getAllTickers(signal);

    if (signal.aborted) return;

    // 3. 기존 정상 시세 업데이트
    updateTickerOnly(tickerMap);

    // 4. 새 코인과 일봉 캐시가 없는 코인 분석
    const existing = new Map(
      coins.map(item => [item.market, item])
    );

    let completed = 0;

    for (const market of markets) {

      if (signal.aborted) return;

      const ticker = tickerMap[market.market];

      if (!ticker) {
        completed++;
        updateProgress(completed, markets.length);
        continue;
      }

      const cached = candleCache.get(market.market);

      if (cached?.data) {

        const item = analyzeCoin(
          market,
          ticker,
          cached.data
        );

        if (item) {
          existing.set(item.market, item);
        }
      }

      completed++;

      if (completed % 20 === 0) {
        updateProgress(completed, markets.length);
      }
    }

    coins = [...existing.values()];

    saveCoins();

    render();

    if (signal.aborted) return;

    // 5. 일봉 캐시가 부족하면 한 종목만 갱신
    const stale = getStaleMarkets(markets);

    if (stale.length > 0) {

      $("scanStatus").textContent =
        `시세 완료 · 일봉 대기 종목 ${stale.length}개`;

      await refreshOneCandle(
        markets,
        signal
      );

      if (signal.aborted) return;

      // 방금 갱신한 일봉 데이터 반영
      const refreshedMap = new Map(
        coins.map(item => [item.market, item])
      );

      for (const market of markets) {

        const ticker = tickerMap[market.market];
        const cached = candleCache.get(market.market);

        if (!ticker || !cached?.data) continue;

        const item = analyzeCoin(
          market,
          ticker,
          cached.data
        );

        if (item) {
          refreshedMap.set(item.market, item);
        }
      }

      coins = [...refreshedMap.values()];

      saveCoins();
      render();
    }

    // 6. 정상 완료
    $("connection").textContent = "ONLINE";

    $("connection").className =
      "status online";

    lastUpdatedAt = Date.now();

    $("lastUpdated").textContent =
      `최근 조회: ${new Date().toLocaleTimeString("ko-KR")} · 실패 ${scanErrors}건`;

    const staleCount =
      getStaleMarkets(markets).length;

    $("scanStatus").textContent =
      `조회 완료 · ${coins.length}종목 · 일봉 미수집 ${staleCount}개`;

  } catch (error) {

    if (error.name !== "AbortError") {

      $("scanStatus").textContent =
        `조회 실패 · 마지막 정상 데이터 유지 · ${error.message}`;

      $("connection").textContent = "ERROR";

      $("connection").className =
        "status offline";

      console.error("조회 오류:", error);
    }

  } finally {

    isScanning = false;
    scanController = null;

    $("scanButton").textContent = "조회 시작";

    if (!manualStop && !document.hidden) {

      const interval = Math.max(
        12,
        number(settings.scan_interval, 12)
      ) * 1000;

      scheduleNextScan(interval);
    }
  }
}

// ==========================================
// 20. 조회 중지
// ==========================================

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

  $("scanStatus").textContent =
    "조회 중지";

  $("scanButton").textContent =
    "조회 시작";
}

// ==========================================
// 21. 화면 출력
// ==========================================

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

    empty.textContent =
      "표시할 종목이 없습니다.";

    list.appendChild(empty);

    return;
  }

  const fragment =
    document.createDocumentFragment();

  for (const item of filtered) {

    const card = document.createElement("article");

    card.className = "coin-card";

    // 왼쪽: 코인 이름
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

    // 가운데: 가격 및 변동률
    const middle = document.createElement("div");

    const price = document.createElement("div");

    price.className = "coin-price";

    price.textContent = money(item.price);

    const change = document.createElement("div");

    change.className =
      "coin-change " +
      (item.changeRate >= 0
        ? "positive"
        : "negative");

    change.textContent =
      `${item.changeRate >= 0 ? "+" : ""}${item.changeRate.toFixed(2)}%`;

    middle.append(price, change);

    // 오른쪽: RSI 및 신호
    const right = document.createElement("div");

    const rsi = document.createElement("div");

    rsi.className = "coin-rsi";

    rsi.textContent =
      Number.isFinite(item.live)
        ? `RSI ${item.live.toFixed(2)}`
        : "RSI 준비 중";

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

// ==========================================
// 22. 즐겨찾기
// ==========================================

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

// ==========================================
// 23. 환경설정 저장
// ==========================================

function applySettings() {

  const next = {

    rsi_period:
      Number($("rsiPeriod").value),

    buy_limit:
      Number($("buyLimit").value),

    sell_limit:
      Number($("sellLimit").value),

    scan_interval:
      Number($("scanInterval").value)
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
    alert(
      "매도 RSI는 51~99이며 매수 기준보다 커야 합니다."
    );
    return;
  }

  if (
    !Number.isInteger(next.scan_interval) ||
    next.scan_interval < 12 ||
    next.scan_interval > 3600
  ) {
    alert("조회 간격은 12~3600초 사이여야 합니다.");
    return;
  }

  settings = next;

  saveLocalSettings();

  // 기존 RSI 신호 재계산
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

// ==========================================
// 24. 환경설정 화면
// ==========================================

function loadSettingsUI() {

  $("rsiPeriod").value =
    settings.rsi_period;

  $("buyLimit").value =
    settings.buy_limit;

  $("sellLimit").value =
    settings.sell_limit;

  $("scanInterval").value =
    settings.scan_interval;
}

// ==========================================
// 25. 조회 버튼
// ==========================================

$("scanButton").addEventListener("click", () => {

  if (isScanning) {

    stopScan(true);

  } else {

    manualStop = false;

    runScan();
  }
});

// ==========================================
// 26. 검색
// ==========================================

$("searchInput").addEventListener(
  "input",
  render
);

// ==========================================
// 27. 설정 저장 버튼
// ==========================================

$("saveSettings").addEventListener(
  "click",
  applySettings
);

// ==========================================
// 28. 필터
// ==========================================

document.querySelectorAll(".filter").forEach(button => {

  button.addEventListener("click", () => {

    currentFilter = button.dataset.filter;

    document.querySelectorAll(".filter")
      .forEach(item =>
        item.classList.remove("active")
      );

    button.classList.add("active");

    render();
  });
});

// ==========================================
// 29. 브라우저 백그라운드 처리
// ==========================================

document.addEventListener(
  "visibilitychange",
  () => {

    if (document.hidden) {

      stopScan(false);

    } else if (!manualStop) {

      scheduleNextScan(1000);
    }
  }
);

// ==========================================
// 30. 초기 실행
// ==========================================

loadSettingsUI();

render();

// ==========================================
// 31. PWA 서비스 워커
// ==========================================

if ("serviceWorker" in navigator) {

  window.addEventListener("load", () => {

    navigator.serviceWorker.register("./sw.js")
      .catch(error => {

        console.error(
          "서비스 워커 등록 실패:",
          error
        );
      });
  });
}

// ==========================================
// 32. 최초 자동 조회
// ==========================================

if (!document.hidden) {

  scheduleNextScan(1000);
}

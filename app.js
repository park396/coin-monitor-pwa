
"use strict";

const API = "https://api.upbit.com/v1";

const DEFAULT_SETTINGS = {
  rsi_period: 14,
  buy_limit: 30,
  sell_limit: 70,
  scan_interval: 300
};

let settings = loadSettings();
let coins = [];
let favorites = new Set(
  JSON.parse(localStorage.getItem("favorites") || "[]")
);

let currentFilter = "all";
let isScanning = false;
let scanController = null;
let timer = null;
let lastRequest = 0;


let requestQueue = Promise.resolve();

function reserveRequest(signal) {
  const slot = requestQueue.then(async () => {
    if (signal?.aborted) {
      throw new DOMException("조회 중지", "AbortError");
    }

    const wait = Math.max(
      0,
      11000 - (Date.now() - lastRequest)
    );

    if (wait > 0) {
      await new Promise((resolve, reject) => {
        const id = setTimeout(resolve, wait);

        signal?.addEventListener("abort", () => {
          clearTimeout(id);
          reject(new DOMException("조회 중지", "AbortError"));
        }, { once: true });
      });
    }

    if (signal?.aborted) {
      throw new DOMException("조회 중지", "AbortError");
    }

    lastRequest = Date.now();
  });

  requestQueue = slot.catch(() => {});
  return slot;
}


let scanErrors = 0;

const $ = id => document.getElementById(id);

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

function number(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function money(value) {
  return number(value).toLocaleString("ko-KR", {
    maximumFractionDigits: 2
  });
}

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

// 기존 Python 프로그램의 Wilder 방식 RSI 계산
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

// 업비트 API 요청 간격 및 재시도 관리
async function apiGet(path, params = {}, signal) {
  const query = new URLSearchParams(params);
  const url = `${API}${path}?${query}`;

  for (let attempt = 0; attempt < 3; attempt++) {

    if (signal?.aborted) {
      throw new DOMException("조회 중지", "AbortError");
    }

    await reserveRequest(signal);

    try {
      const response = await fetch(url, {
        signal,
        headers: {
          "Accept": "application/json"
        }
      });

      // 요청 제한 또는 서버 오류
      if (response.status === 429 || response.status >= 500) {

        if (attempt === 2) {
          throw new Error(`API 오류 ${response.status}`);
        }

        const waitTime = response.status === 429
          ? 15000 * (attempt + 1)
          : 3000 * (attempt + 1);

        await new Promise(resolve =>
          setTimeout(resolve, waitTime)
        );

        continue;
      }

      // 기타 API 오류
      if (!response.ok) {
        throw new Error(`API 오류 ${response.status}`);
      }

      return await response.json();

    } catch (error) {

      if (error.name === "AbortError") {
        throw error;
      }

      if (attempt === 2) {
        throw error;
      }

      await new Promise(resolve =>
        setTimeout(resolve, 2000 * (attempt + 1))
      );
    }
  }

  throw new Error("API 요청 실패");
}

async function getMarkets(signal) {
  const data = await apiGet(
    "/market/all",
    { isDetails: "false" },
    signal
  );

  if (!Array.isArray(data)) {
    throw new Error("마켓 응답 오류");
  }

  return data.filter(x =>
    x.market && x.market.startsWith("KRW-")
  );
}

async function getTickers(markets, signal) {
  const result = {};

  for (let i = 0; i < markets.length; i += 100) {
    const batch = markets.slice(i, i + 100);

    const data = await apiGet(
      "/ticker",
      { markets: batch.map(x => x.market).join(",") },
      signal
    );

    for (const item of data) {
      result[item.market] = item;
    }
  }

  return result;
}

async function getCandles(market, signal) {
  return await apiGet(
    "/candles/days",
    { market, count: 200 },
    signal
  );
}

function analyzeCoin(market, ticker, candles) {
  if (!Array.isArray(candles)) return null;

  // 업비트 일봉 데이터는 최신순으로 제공됨
  const ordered = [...candles].reverse();

  if (ordered.length < settings.rsi_period + 2) {
    return null;
  }

  const closes = ordered.map(x =>
    number(x.trade_price)
  );

  if (closes.some(x => x <= 0)) return null;

  const currentPrice = number(
    ticker.trade_price,
    closes[closes.length - 1]
  );

  // 실시간 RSI: 진행 중인 당일 종가를 현재가로 교체
  const liveCloses = [...closes];
  liveCloses[liveCloses.length - 1] = currentPrice;

  const live = calculateRSI(
    liveCloses,
    settings.rsi_period
  );

  // 확정 RSI: 진행 중인 당일 봉 제외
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

function updateProgress(current, total) {
  $("progressBar").style.width =
    `${total ? current / total * 100 : 0}%`;

  $("scanStatus").textContent =
    `분석 중 ${current} / ${total}`;
}

async function runScan() {
  if (isScanning) return;

  isScanning = true;
  scanErrors = 0;
  scanController = new AbortController();

  const signal = scanController.signal;

  $("scanButton").textContent = "조회 중지";
  $("scanStatus").textContent = "마켓 조회 중";
  $("connection").textContent = "CONNECTING";
  $("connection").className = "status offline";

  try {
    const markets = await getMarkets(signal);
    const tickers = await getTickers(markets, signal);

    const resultMap = new Map(
      coins.map(item => [item.market, item])
    );

    let nextIndex = 0;
    let completed = 0;

    // 요청 제한을 고려한 최대 4개 작업자
    async function worker() {
      while (nextIndex < markets.length) {
        if (signal.aborted) return;

        const index = nextIndex++;
        const market = markets[index];

        try {
          const candles = await getCandles(
            market.market,
            signal
          );

          const item = analyzeCoin(
            market,
            tickers[market.market] || {},
            candles
          );

          if (item) {
            resultMap.set(item.market, item);
          } else {
            scanErrors++;
          }

        } catch (error) {
          if (error.name === "AbortError") return;
          scanErrors++;
        }

        completed++;
        updateProgress(completed, markets.length);

        if (completed % 5 === 0) {
          coins = [...resultMap.values()];
          render();
        }
      }
    }

    await Promise.all(
      Array.from(
        { length: 1 },
        () => worker()
      )
    );

    if (signal.aborted) return;

    coins = [...resultMap.values()];

    render();

    $("connection").textContent = "ONLINE";
    $("connection").className = "status online";

    const now = new Date();

    $("lastUpdated").textContent =
      `최근 조회: ${now.toLocaleTimeString("ko-KR")} · 실패 ${scanErrors}건`;

    $("scanStatus").textContent =
      `조회 완료 · ${coins.length}종목`;

  } catch (error) {
    if (error.name !== "AbortError") {
      $("scanStatus").textContent =
        `조회 오류: ${error.message}`;

      $("connection").textContent = "ERROR";
      $("connection").className = "status offline";
    }

  } finally {
    isScanning = false;
    scanController = null;

    $("scanButton").textContent = "조회 시작";

    if (timer) clearTimeout(timer);

    if (!document.hidden) {
      timer = setTimeout(
        runScan,
        settings.scan_interval * 1000
      );
    }
  }
}

function stopScan() {
  if (scanController) {
    scanController.abort();
  }

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  $("scanStatus").textContent = "조회 중지";
}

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
    fav.textContent = favorites.has(item.market) ? "★" : "☆";
    fav.setAttribute("aria-label", "즐겨찾기 변경");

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
    change.className = "coin-change " +
      (item.changeRate >= 0 ? "positive" : "negative");

    change.textContent =
      `${item.changeRate >= 0 ? "+" : ""}${item.changeRate.toFixed(2)}%`;

    middle.append(price, change);

    const right = document.createElement("div");

    const rsi = document.createElement("div");
    rsi.className = "coin-rsi";
    rsi.textContent = `RSI ${item.live.toFixed(2)}`;

    const signal = document.createElement("span");

    signal.className = "signal " +
      (item.signal.includes("매수") ? "buy" :
       item.signal.includes("매도") ? "sell" : "wait");

    signal.textContent = item.signal;

    right.append(rsi, signal);

    card.append(left, middle, right);
    fragment.appendChild(card);
  }

  list.appendChild(fragment);
}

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
    next.scan_interval < 60 ||
    next.scan_interval > 3600
  ) {
    alert("조회 간격은 60~3600초 사이여야 합니다.");
    return;
  }

  settings = next;
  saveLocalSettings();

  // 기준 변경 후 신호 재계산
  for (const item of coins) {
    item.signal = getSignal(item);
  }

  render();
  alert("환경설정이 저장되었습니다.");

  if (timer) clearTimeout(timer);
  if (isScanning) stopScan();

  if (!document.hidden) {
    timer = setTimeout(runScan, 1000);
  }
}

function loadSettingsUI() {
  $("rsiPeriod").value = settings.rsi_period;
  $("buyLimit").value = settings.buy_limit;
  $("sellLimit").value = settings.sell_limit;
  $("scanInterval").value = settings.scan_interval;
}

$("scanButton").addEventListener("click", () => {
  if (isScanning) {
    stopScan();
  } else {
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

// 브라우저가 백그라운드로 이동하면 요청 중단
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopScan();
  }
});

loadSettingsUI();

// PWA 서비스 워커 등록
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js")
      .catch(error => console.error("SW 등록 실패", error));
  });
}

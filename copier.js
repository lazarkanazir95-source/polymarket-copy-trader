/**
 * Copy Trading Engine
 * Polls 11 Polymarket wallets and simulates copying their trades.
 */

const axios  = require('axios');
const https  = require('https');
const fs     = require('fs');
const path   = require('path');
const EventEmitter = require('events');

const httpsAgent = new https.Agent({ rejectUnauthorized: false });
const HTTP = axios.create({
  timeout: 15_000,
  httpsAgent,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    Referer: 'https://polymarket.com/',
  },
});

// ── Config ────────────────────────────────────────────────────────────────────

const WALLETS = [
  { address: '0x50c80ae7a66e49701dc9388bd13574ba03e0caa2', divisor: 40 },
  { address: '0x1f7105a18d9f36aef7c83e5df210e57cf487b2e4', divisor: 30 },
  { address: '0xec5723df1ef786d95b05b2941c89b45dcb560fa7', divisor: 10 },
  { address: '0xf80f5aae73656d89fb02f5bbc8f97a32dad034a9', divisor: 7  },
  { address: '0x2f9b8638f03af7d6053c512cc054ac733489a68c', divisor: 3  },
];

const STARTING_BALANCE = 1000;
const STATE_FILE       = path.join(__dirname, 'copier-state.json');
const CUTOFF_30D       = () => Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);

// ── Events ────────────────────────────────────────────────────────────────────

const events = new EventEmitter();

// ── State ─────────────────────────────────────────────────────────────────────

function freshWallet(cfg) {
  return {
    address:          cfg.address,
    divisor:          cfg.divisor,
    name:             'Anonymous',
    initialized:      false,
    lastSeen:         0,
    lastChecked:      null,
    walletPositions:  {},
    copyPositions:    {},
    trades:           [],
    realizedPnl:      0,
    totalCopied:      0,
  };
}

let state = {
  balance:         STARTING_BALANCE,
  startingBalance: STARTING_BALANCE,
  recentTrades:    [],
  wallets:         Object.fromEntries(WALLETS.map(w => [w.address, freshWallet(w)])),
};

// Load persisted state
try {
  if (fs.existsSync(STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state.balance      = saved.balance      ?? STARTING_BALANCE;
    state.recentTrades = saved.recentTrades ?? [];
    for (const w of WALLETS) {
      if (saved.wallets && saved.wallets[w.address]) {
        state.wallets[w.address] = { ...freshWallet(w), ...saved.wallets[w.address], divisor: w.divisor };
      }
    }
    console.log('[Copier] Loaded saved state — balance $' + state.balance.toFixed(2));
  }
} catch { console.log('[Copier] Starting fresh (no saved state)'); }

function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch {}
}

// ── Fetch helpers ─────────────────────────────────────────────────────────────

async function fetchActivity(address) {
  try {
    const { data } = await HTTP.get(
      `https://data-api.polymarket.com/activity?user=${address}&limit=500`
    );
    if (!Array.isArray(data)) return [];
    return data
      .filter(a => a.type === 'TRADE' && a.timestamp >= CUTOFF_30D())
      .sort((a, b) => a.timestamp - b.timestamp);
  } catch { return []; }
}

// ── Trade processing ──────────────────────────────────────────────────────────

function processTrade(address, trade) {
  const w     = state.wallets[address];
  const price = Number(trade.price) || 0;
  const size  = Number(trade.size)  || 0;
  const key   = trade.conditionId + ':' + (trade.outcomeIndex ?? 0);
  const title = trade.title || trade.market || 'Unknown Market';
  const outcome = trade.outcome || (trade.outcomeIndex === 0 ? 'Yes' : 'No');

  if (trade.side === 'BUY') {
    // Update tracked wallet position
    w.walletPositions[key] = (w.walletPositions[key] || 0) + size;

    // Skip invalid buy prices
    if (price < 0.002 || price > 0.998) return;

    const tradeUsdc = Number(trade.usdcSize) || 0;
    const spend = Math.min(tradeUsdc / w.divisor, state.balance);
    if (spend < 0.01) {
      console.log('[Copier] Skipped BUY — insufficient balance ($' + state.balance.toFixed(2) + ')');
      return;
    }

    const copyShares = spend / price;
    if (!w.copyPositions[key]) {
      w.copyPositions[key] = { shares: 0, totalCost: 0, title, outcome, conditionId: trade.conditionId, outcomeIndex: trade.outcomeIndex ?? 0 };
    }
    w.copyPositions[key].shares    += copyShares;
    w.copyPositions[key].totalCost += spend;
    state.balance  -= spend;
    w.totalCopied  += spend;

    const entry = {
      id: address + '-' + trade.timestamp + '-buy',
      wallet: address, walletName: w.name,
      side: 'BUY', key, title, outcome,
      price, copyShares, cost: spend, pnl: null,
      tradeUsdc, divisor: w.divisor,
      timestamp: trade.timestamp, copiedAt: Date.now(),
    };
    w.trades.unshift(entry);
    if (w.trades.length > 50) w.trades.pop();
    state.recentTrades.unshift(entry);
    if (state.recentTrades.length > 100) state.recentTrades.pop();

    console.log('[Copier] BUY  ' + address.slice(0,8) + '… "' + title.slice(0,40) + '" ' + outcome + ' @' + price.toFixed(3) + ' $' + spend.toFixed(2));
    events.emit('trade', entry);

  } else if (trade.side === 'SELL') {
    // Compute sell ratio against tracked wallet position
    const held = w.walletPositions[key] || 0;
    const sellRatio = held > 0 ? Math.min(1, size / held) : 1;
    w.walletPositions[key] = Math.max(0, held - size);

    if (!w.copyPositions[key] || w.copyPositions[key].shares < 0.0001) return;

    const pos           = w.copyPositions[key];
    const sharesToSell  = pos.shares * sellRatio;
    const costBasis     = pos.totalCost * sellRatio;
    const proceeds      = sharesToSell * Math.max(0, price);
    const pnl           = proceeds - costBasis;

    pos.shares    -= sharesToSell;
    pos.totalCost -= costBasis;
    if (pos.shares < 0.0001) delete w.copyPositions[key];

    state.balance  += proceeds;
    w.realizedPnl  += pnl;

    const entry = {
      id: address + '-' + trade.timestamp + '-sell',
      wallet: address, walletName: w.name,
      side: 'SELL', key, title, outcome,
      price, copyShares: sharesToSell, proceeds, costBasis, pnl,
      timestamp: trade.timestamp, copiedAt: Date.now(),
    };
    w.trades.unshift(entry);
    if (w.trades.length > 50) w.trades.pop();
    state.recentTrades.unshift(entry);
    if (state.recentTrades.length > 100) state.recentTrades.pop();

    const sign = pnl >= 0 ? '+' : '';
    console.log('[Copier] SELL ' + address.slice(0,8) + '… "' + title.slice(0,40) + '" @' + price.toFixed(3) + ' pnl ' + sign + '$' + pnl.toFixed(2));
    events.emit('trade', entry);
  }
}

// ── Poll one wallet ───────────────────────────────────────────────────────────

async function pollWallet(cfg) {
  const w          = state.wallets[cfg.address];
  const activities = await fetchActivity(cfg.address);
  w.lastChecked    = Date.now();

  if (!activities.length) return;

  // Extract name from any trade that has one
  const named = activities.find(a => a.pseudonym || a.name);
  if (named) w.name = named.pseudonym || named.name || w.name;

  if (!w.initialized) {
    // Build position snapshot from historical trades WITHOUT copying them
    for (const t of activities) {
      const key  = t.conditionId + ':' + (t.outcomeIndex ?? 0);
      const size = Number(t.size) || 0;
      if (t.side === 'BUY')  w.walletPositions[key] = (w.walletPositions[key] || 0) + size;
      if (t.side === 'SELL') w.walletPositions[key] = Math.max(0, (w.walletPositions[key] || 0) - size);
    }
    w.lastSeen    = activities.length ? activities[activities.length - 1].timestamp : 0;
    w.initialized = true;
    console.log('[Copier] Init ' + cfg.address.slice(0,8) + '… — ' + activities.length + ' historical trades');
    saveState();
    return;
  }

  const newTrades = activities.filter(a => a.timestamp > w.lastSeen);
  if (!newTrades.length) return;

  console.log('[Copier] ' + newTrades.length + ' new trade(s) from ' + cfg.address.slice(0,8) + '…');
  for (const t of newTrades) processTrade(cfg.address, t);
  w.lastSeen = newTrades[newTrades.length - 1].timestamp;
  saveState();
}

// ── Polling loop ──────────────────────────────────────────────────────────────

let pollIdx = 0;
function scheduleNext() {
  setTimeout(async () => {
    const cfg = WALLETS[pollIdx % WALLETS.length];
    pollIdx++;
    try { await pollWallet(cfg); } catch (e) { console.error('[Copier] Poll error:', e.message); }
    scheduleNext();
  }, 2000); // one wallet every 2 s → full cycle ~22 s
}
scheduleNext();
console.log('[Copier] Polling ' + WALLETS.length + ' wallets (1 per 2 s, full cycle ~' + (WALLETS.length * 2) + ' s)');

// ── Public API ────────────────────────────────────────────────────────────────

function getStatus() {
  const walletList = WALLETS.map(cfg => {
    const w = state.wallets[cfg.address];
    const openPositions = Object.values(w.copyPositions || {});
    const openCost = openPositions.reduce((s, p) => s + p.totalCost, 0);
    return {
      address:           cfg.address,
      name:              w.name,
      divisor:           cfg.divisor,
      initialized:       w.initialized,
      lastChecked:       w.lastChecked,
      copyPositions:     openPositions,
      openCost,
      trades:            (w.trades || []).slice(0, 15),
      realizedPnl:       w.realizedPnl || 0,
      totalCopied:       w.totalCopied || 0,
    };
  });

  const totalRealized = walletList.reduce((s, w) => s + w.realizedPnl, 0);
  const totalOpenCost = walletList.reduce((s, w) => s + w.openCost, 0);

  return {
    balance:         state.balance,
    startingBalance: state.startingBalance,
    totalRealized,
    totalOpenCost,
    portfolioValue:  state.balance + totalOpenCost,
    recentTrades:    (state.recentTrades || []).slice(0, 30),
    wallets:         walletList,
    lastUpdated:     new Date().toISOString(),
  };
}

module.exports = { getStatus, events };

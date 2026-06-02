/**
 * Polymarket Trader Dashboard – Express server
 * Run: node server.js
 * Open: http://localhost:3000
 */

const express    = require('express');
const axios      = require('axios');
const https      = require('https');
const path       = require('path');

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

const app  = express();
const PORT = process.env.PORT || 3000;

const THIRTY_DAYS_AGO = () => Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;

const HTTP = axios.create({
  timeout: 15_000,
  httpsAgent,
  headers: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    Referer: 'https://polymarket.com/',
  },
});

// ── API helpers ───────────────────────────────────────────────────────────────

async function getBuildId() {
  const { data: html } = await HTTP.get('https://polymarket.com/');
  const m = html.match(/"buildId"\s*:\s*"([^"]+)"/);
  if (!m) throw new Error('buildId not found');
  return m[1];
}

async function fetchLeaderboard(buildId) {
  const url = `https://polymarket.com/_next/data/${buildId}/leaderboard.json?locale=en`;
  const { data } = await HTTP.get(url);
  const queries = data?.pageProps?.dehydratedState?.queries || [];
  for (const q of queries) {
    const d = q?.state?.data;
    if (Array.isArray(d) && d.length && d[0]?.proxyWallet) return d;
    if (d?.pages) {
      const flat = d.pages.flat().filter(p => p?.proxyWallet);
      if (flat.length) return flat;
    }
  }
  return [];
}

async function walletsFromTrades(targetCount = 400) {
  const wallets  = new Map();
  const cutoff   = Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);
  let   offset   = 0;
  const limit    = 500;
  while (wallets.size < targetCount) {
    try {
      const { data } = await HTTP.get(
        `https://data-api.polymarket.com/trades?limit=${limit}&offset=${offset}`
      );
      if (!Array.isArray(data) || !data.length) break;
      let anyInWindow = false;
      for (const t of data) {
        if (t.timestamp && t.timestamp < cutoff) continue;
        anyInWindow = true;
        if (t.proxyWallet && !wallets.has(t.proxyWallet))
          wallets.set(t.proxyWallet, { wallet: t.proxyWallet, name: t.pseudonym || t.name || 'Anonymous', lbPnl: null });
      }
      if (!anyInWindow) break;
      offset += limit;
      await new Promise(r => setTimeout(r, 250));
    } catch { break; }
  }
  return [...wallets.values()];
}

async function fetchPositions(wallet) {
  try {
    const { data } = await HTTP.get(
      `https://data-api.polymarket.com/positions?user=${wallet}&limit=500`
    );
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

async function fetchActivity30d(wallet) {
  try {
    const { data } = await HTTP.get(
      `https://data-api.polymarket.com/activity?user=${wallet}&limit=500`
    );
    if (!Array.isArray(data)) return [];
    const cutoff = THIRTY_DAYS_AGO();
    return data.filter(a => a.type === 'TRADE' && a.timestamp >= cutoff);
  } catch { return []; }
}

function computeStats(positions, activity30d, lbPnl) {
  const activePositions = positions.length;
  const currentValue    = positions.reduce((s, p) => s + (Number(p.currentValue) || 0), 0);
  const posWithPnl      = positions.filter(p => typeof p.cashPnl === 'number');
  const winPos          = posWithPnl.filter(p => p.cashPnl > 0).length;
  const winRate         = posWithPnl.length > 0 ? winPos / posWithPnl.length : 0;
  const totalWins       = posWithPnl.reduce((s, p) => p.cashPnl > 0 ? s + p.cashPnl : s, 0);
  const markets         = {};
  for (const t of activity30d) {
    const id = t.conditionId;
    if (!markets[id]) markets[id] = { bought: 0, sold: 0 };
    if (t.side === 'BUY')  markets[id].bought += Number(t.usdcSize) || 0;
    if (t.side === 'SELL') markets[id].sold   += Number(t.usdcSize) || 0;
  }
  const pnl30d         = Object.values(markets).reduce((s, m) => s + (m.sold - m.bought), 0);
  const totalPositions = Object.keys(markets).length;
  const pnl            = lbPnl != null ? lbPnl : pnl30d;
  return { pnl, activePositions, currentValue, winRate, totalWins, totalPositions };
}

// ── Route: multi-filter screener ──────────────────────────────────────────────

app.get('/api/traders', async (req, res) => {
  try {
    const filters = {
      winRateMin:         parseFloat(req.query.winRateMin ?? '0.75'),
      pnlMin:             parseFloat(req.query.pnlMin     ?? '0'),
      pnlMax:             parseFloat(req.query.pnlMax     ?? '40000'),
      currentValueMin:    parseFloat(req.query.cvMin      ?? '0'),
      currentValueMax:    parseFloat(req.query.cvMax      ?? '20000'),
      activePositionsMax: parseInt(  req.query.apMax      ?? '9'),
      totalWinsMin:       parseFloat(req.query.twMin      ?? '0'),
      totalWinsMax:       parseFloat(req.query.twMax      ?? '20000'),
      totalPositionsMin:  parseInt(  req.query.tpMin      ?? '5'),
      totalPositionsMax:  parseInt(  req.query.tpMax      ?? '100'),
    };

    const buildId  = await getBuildId();
    const [lbData, tradeWallets] = await Promise.all([
      fetchLeaderboard(buildId),
      walletsFromTrades(400),
    ]);

    const walletMap = new Map();
    for (const w of tradeWallets) walletMap.set(w.wallet, w);
    for (const t of lbData) walletMap.set(t.proxyWallet, {
      wallet: t.proxyWallet,
      name:   t.name || t.pseudonym || 'Anonymous',
      lbPnl:  Number(t.pnl) || 0,
    });

    const candidates = [...walletMap.values()].filter(w =>
      w.lbPnl == null || (w.lbPnl >= filters.pnlMin && w.lbPnl <= filters.pnlMax)
    );

    const results = [];
    for (const { wallet, name, lbPnl } of candidates) {
      const [positions, activity] = await Promise.all([
        fetchPositions(wallet),
        fetchActivity30d(wallet),
      ]);
      const s = computeStats(positions, activity, lbPnl);

      if (
        s.winRate         >  filters.winRateMin        &&
        s.pnl             >= filters.pnlMin             &&
        s.pnl             <= filters.pnlMax             &&
        s.currentValue    >= filters.currentValueMin    &&
        s.currentValue    <= filters.currentValueMax    &&
        s.activePositions <= filters.activePositionsMax &&
        s.totalWins       >= filters.totalWinsMin       &&
        s.totalWins       <= filters.totalWinsMax       &&
        s.totalPositions  >= filters.totalPositionsMin  &&
        s.totalPositions  <= filters.totalPositionsMax
      ) {
        results.push({
          name, wallet,
          winRate:         s.winRate,
          pnl:             s.pnl,
          currentValue:    s.currentValue,
          activePositions: s.activePositions,
          totalWins:       s.totalWins,
          totalPositions:  s.totalPositions,
        });
      }

      await new Promise(r => setTimeout(r, 150));
    }

    results.sort((a, b) => b.pnl - a.pnl);
    res.json({ traders: results, scannedTotal: candidates.length, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Day-trader analysis helpers ──────────────────────────────────────────────

function analyseWallet(activity) {
  if (!activity.length) return null;
  const markets = {};
  for (const t of activity) {
    const id = t.conditionId;
    if (!markets[id]) markets[id] = { buys: [], sells: [] };
    if (t.side === 'BUY')  markets[id].buys.push(t);
    if (t.side === 'SELL') markets[id].sells.push(t);
  }
  let closedCount = 0, wins = 0, totalHoldSecs = 0, totalNetPnl = 0;
  for (const m of Object.values(markets)) {
    if (!m.sells.length) continue;
    const spent    = m.buys.reduce ((s, t) => s + (Number(t.usdcSize) || 0), 0);
    const received = m.sells.reduce((s, t) => s + (Number(t.usdcSize) || 0), 0);
    const firstBuy = m.buys.length
      ? Math.min(...m.buys.map(t => t.timestamp))
      : Math.min(...m.sells.map(t => t.timestamp));
    const lastSell = Math.max(...m.sells.map(t => t.timestamp));
    closedCount++;
    if (received > spent) wins++;
    totalHoldSecs += Math.max(0, lastSell - firstBuy);
    totalNetPnl   += received - spent;
  }
  if (!closedCount) return null;
  return {
    winRate:         wins / closedCount,
    avgHoldSec:      totalHoldSecs / closedCount,
    avgHoldHours:    (totalHoldSecs / closedCount) / 3600,
    closedPositions: closedCount,
    wins,
    losses:          closedCount - wins,
    netPnl30d:       totalNetPnl,
  };
}

// ── Route: day-trader scan ────────────────────────────────────────────────────

app.get('/api/daytraders', async (req, res) => {
  const winRateMin   = parseFloat(req.query.winRateMin   ?? '0.75');
  const maxHoldHours = parseFloat(req.query.maxHoldHours ?? '24');
  const minNetPnl    = parseFloat(req.query.minNetPnl    ?? '500');
  const maxHoldSec   = maxHoldHours * 3600;

  try {
    const wallets = await walletsFromTrades(500);
    const results = [];

    for (const { wallet, name } of wallets) {
      const activity = await fetchActivity30d(wallet);
      const stats    = analyseWallet(activity);
      if (!stats) { await new Promise(r => setTimeout(r, 120)); continue; }

      if (stats.winRate > winRateMin && stats.avgHoldSec < maxHoldSec && stats.netPnl30d > minNetPnl) {
        results.push({ name, wallet, ...stats });
      }
      await new Promise(r => setTimeout(r, 120));
    }

    results.sort((a, b) => b.winRate - a.winRate || a.avgHoldSec - b.avgHoldSec);
    res.json({ traders: results, scannedTotal: wallets.length, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Copy-trader routes ────────────────────────────────────────────────────────

const copier = require('./copier');

app.get('/api/copy-status', (_req, res) => {
  res.json(copier.getStatus());
});

// Server-Sent Events – push a ping whenever a new copy trade fires
app.get('/api/copy-feed', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const send = data => res.write('data: ' + JSON.stringify(data) + '\n\n');
  send({ type: 'connected' });
  copier.events.on('trade', send);
  req.on('close', () => copier.events.off('trade', send));
});

// ── Serve dashboard ───────────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Start ─────────────────────────────────────────────────────────────────────

const server = app.listen(PORT, () => {
  console.log(`\n  Polymarket Trader Dashboard running at http://localhost:${PORT}\n`);
});

// Prevent Node from closing long-running scan requests
server.setTimeout(10 * 60 * 1000);

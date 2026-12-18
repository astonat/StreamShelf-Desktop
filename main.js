const { app, BrowserWindow, ipcMain, session, Notification, shell, Tray, Menu, nativeImage, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { spawn } = require('child_process');

let mainWindow = null;
let tray = null;
let localServer = null;
let serverPort = 19420;

const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
let NATIVE_UA = '';

const netConfig = {
  adblockEnabled: true,
  dohMode: 'adguard',
  customHlsProxy: ''
};

// Live telemetry for Ad Shield & PurpleTV
const runtimeStats = {
  adsBlocked: 0,
  adSwaps: 0,
  pointsClaimed: 0
};

// Cache backup clean variant playlist URL per channel for instant ad-break swapping
const cleanBackupCache = new Map(); // channel -> { url, expiresAt }
const channelAdActive = new Map();  // channel -> boolean
const lastCleanSegment = new Map(); // channel -> { extinf, url }

const AD_BLOCK_PATTERNS = [
  /doubleclick\.net/i,
  /googlesyndication\.com/i,
  /googleadservices\.com/i,
  /adservice\.google\./i,
  /2mdn\.net/i,
  /amazon-adsystem\.com/i,
  /scorecardresearch\.com/i,
  /imrworldwide\.com/i,
  /edge\.ads\.twitch\.tv/i,
  /ads\.twitch\.tv/i,
  /spade\.twitch\.tv/i,
  /pubads\.g\.doubleclick\.net/i,
  /youtube\.com\/youtubei\/v1\/player\/ad_break/i,
  /youtube\.com\/api\/stats\/ads/i,
  /youtube\.com\/pagead\//i,
  /youtube\.com\/ptracking/i,
  /youtube\.com\/pcs\/activeview/i,
  /youtube\.com\/get_midroll_/i,
  /imasdk\.googleapis\.com/i,
  /adnxs\.com/i,
  /criteo\.com/i,
  /taboola\.com/i,
  /outbrain\.com/i,
  /youtube\.com\/api\/stats\/qoe\?.*adformat=/i,
  /countess\.twitch\.tv/i,
  /youtube\.com\/generate_204.*ad/i,
  /googlevideo\.com\/videoplayback.*[?&](oad|adformat)=/i,
  /youtube\.com\/api\/stats\/atr\?/i,
  /youtube\.com\/youtubei\/v1\/log_event.*ad/i,
  /googleads\.g\.doubleclick\.net/i,
  /static\.doubleclick\.net/i,
  /ad\.doubleclick\.net/i,
  /s0\.2mdn\.net/i
];

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('ignore-gpu-blocklist');

function applyDohConfig(mode) {
  netConfig.dohMode = mode || 'off';
  try {
    if (mode === 'adguard') {
      app.configureHostResolver({
        secureDnsMode: 'secure',
        secureDnsServers: ['https://dns.adguard-dns.com/dns-query']
      });
    } else if (mode === 'cloudflare') {
      app.configureHostResolver({
        secureDnsMode: 'secure',
        secureDnsServers: ['https://cloudflare-dns.com/dns-query']
      });
    } else {
      app.configureHostResolver({ secureDnsMode: 'automatic' });
    }
  } catch (_e) {}
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---------- VAFT-Style Dual-Stream Ad-Free Twitch HLS Engine ----------
async function getTwitchPlaybackToken(channel, playerType = 'embed') {
  const auth = await getAuthStatus();
  const headers = {
    'Client-ID': TWITCH_WEB_CLIENT_ID,
    'Content-Type': 'application/json',
    'User-Agent': NATIVE_UA
  };
  if (auth.twitch.deviceId) headers['X-Device-Id'] = auth.twitch.deviceId;
  if (auth.twitch.token && playerType === 'site') {
    headers['Authorization'] = `OAuth ${auth.twitch.token}`;
  }

  const query = `
    query PlaybackAccessToken($login: String!, $playerType: String!) {
      streamPlaybackAccessToken(channelName: $login, params: { platform: "web", playerBackend: "mediaplayer", playerType: $playerType }) {
        value
        signature
      }
    }
  `;

  const res = await fetchWithTimeout('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables: { login: channel.toLowerCase(), playerType } })
  }, 5500);
  const json = await res.json();
  return json?.data?.streamPlaybackAccessToken || null;
}

async function fetchViaHttpProxy(targetUrl, proxySpec, timeoutMs = 5000) {
  const clean = String(proxySpec || '').trim().replace(/^httpproxy:\/\//i, 'http://');
  const pUrl = new URL(clean.includes('://') ? clean : `http://${clean}`);
  const tUrl = new URL(targetUrl);
  const proxyHost = pUrl.hostname;
  const proxyPort = Number(pUrl.port || 80);
  const targetPort = Number(tUrl.port || 443);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { sock.destroy(); } catch (_e) {} reject(new Error('Proxy timeout')); }, timeoutMs);
    const sock = net.connect(proxyPort, proxyHost, () => {
      sock.write(`CONNECT ${tUrl.hostname}:${targetPort} HTTP/1.1\r\nHost: ${tUrl.hostname}:${targetPort}\r\n\r\n`);
    });
    sock.once('error', (err) => { clearTimeout(timer); reject(err); });
    sock.once('data', (chunk) => {
      const head = chunk.toString('utf8');
      if (!/^HTTP\/1\.[01] 200/i.test(head)) {
        clearTimeout(timer);
        sock.destroy();
        reject(new Error(`Proxy CONNECT failed: ${head.split('\r\n')[0]}`));
        return;
      }
      const tlsSock = tls.connect({ socket: sock, servername: tUrl.hostname }, () => {
        const req = https.request({
          hostname: tUrl.hostname,
          port: targetPort,
          path: tUrl.pathname + tUrl.search,
          method: 'GET',
          createConnection: () => tlsSock,
          headers: { 'User-Agent': NATIVE_UA, 'Host': tUrl.hostname }
        }, (res) => {
          let body = '';
          res.on('data', (d) => { body += d; });
          res.on('end', () => { clearTimeout(timer); resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => body }); });
        });
        req.on('error', (e) => { clearTimeout(timer); reject(e); });
        req.end();
      });
      tlsSock.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
  });
}

async function fetchUsherMaster(cleanCh, playerType, httpProxySpec = '') {
  const tok = await getTwitchPlaybackToken(cleanCh, playerType);
  if (!tok || !tok.value || !tok.signature) return null;
  const p = Math.floor(Math.random() * 9999999);
  const usherUrl =
    `https://usher.ttvnw.net/api/channel/hls/${cleanCh}.m3u8` +
    `?allow_source=true&allow_audio_only=true&fast_bread=true&player_backend=mediaplayer` +
    `&sig=${encodeURIComponent(tok.signature)}&token=${encodeURIComponent(tok.value)}&p=${p}`;
  const r = httpProxySpec
    ? await fetchViaHttpProxy(usherUrl, httpProxySpec, 5000)
    : await fetchWithTimeout(usherUrl, { headers: { 'User-Agent': NATIVE_UA } }, 5500);
  if (!r.ok) return null;
  const txt = await r.text();
  return txt.includes('#EXTM3U') ? txt : null;
}

// Resolve a clean backup variant URL (embed/popout/autoplay low-res first, then alternate proxies) used ONLY during an ad break
async function getCleanBackupVariantUrl(cleanCh, excludeHost = '') {
  const cached = cleanBackupCache.get(cleanCh);
  if (cached && cached.expiresAt > Date.now()) return cached.url;

  const candidates = [];
  for (const pType of ['embed', 'popout', 'autoplay']) {
    try {
      const master = await fetchUsherMaster(cleanCh, pType);
      if (!master) continue;
      const urls = master.split('\n').map(l => l.trim()).filter(l => l.startsWith('http'));
      if (urls.length > 0) {
        // Pick a reliable mid/lower quality stream (e.g. 480p/360p) which typically has zero prerolls/midrolls
        const pick = urls[Math.min(urls.length - 1, Math.max(0, urls.length - 2))];
        candidates.push(pick);
      }
    } catch (_e) {}
  }

  for (const pUrl of [
    `https://eu2.luminous.dev/live/${cleanCh}?allow_source=true&fast_bread=true&dt=2`,
    `https://as.luminous.dev/live/${cleanCh}?allow_source=true&fast_bread=true&dt=2`
  ]) {
    try {
      if (excludeHost && pUrl.includes(excludeHost)) continue;
      const r = await fetchWithTimeout(pUrl, { headers: { 'User-Agent': NATIVE_UA } }, 4000);
      if (r.ok) {
        const master = await r.text();
        if (master.includes('#EXTM3U')) {
          const urls = master.split('\n').map(l => l.trim()).filter(l => l.startsWith('http'));
          if (urls.length > 0) candidates.push(urls[Math.min(urls.length - 1, Math.max(0, urls.length - 2))]);
        }
      }
    } catch (_e) {}
  }

  for (const pick of candidates) {
    try {
      const r = await fetchWithTimeout(pick, { headers: { 'User-Agent': NATIVE_UA } }, 3500);
      if (!r.ok) continue;
      const raw = await r.text();
      const analyzed = analyzeAndStripTwitchAds(raw, pick);
      if (analyzed.keptSegments > 0) {
        cleanBackupCache.set(cleanCh, { url: pick, expiresAt: Date.now() + 90000 });
        return pick;
      }
    } catch (_e) {}
  }
  return null;
}

async function resolveTwitchMasterPlaylist(channel, useProxy = true) {
  const cleanCh = channel.toLowerCase().replace(/[^a-z0-9_]/g, '');
  let playlistText = null;
  let sourceUsed = 'direct';

  // Stage 1: ttv-lol-pro HTTP CONNECT proxies + Luminous Ad-Free Chain
  if (useProxy) {
    const custom = (netConfig.customHlsProxy || '').trim();
    if (custom && /^httpproxy:\/\//i.test(custom)) {
      try {
        const txt = await fetchUsherMaster(cleanCh, 'site', custom);
        if (txt) { playlistText = txt; sourceUsed = 'custom-ttvlol-proxy'; }
      } catch (_e) {}
    }

    if (!playlistText) {
      for (const ttvProxy of ['httpproxy://chromium.api.cdn-perfprod.com:2023', 'httpproxy://firefox.api.cdn-perfprod.com:2023']) {
        try {
          const txt = await fetchUsherMaster(cleanCh, 'site', ttvProxy);
          if (txt) { playlistText = txt; sourceUsed = 'ttvlol-perfprod'; break; }
        } catch (_e) {}
      }
    }

    if (!playlistText) {
      const proxyUrls = [];
      if (custom && !/^httpproxy:\/\//i.test(custom)) {
        proxyUrls.push(custom.includes('{channel}') ? custom.replace(/\{channel\}/g, cleanCh) : `${custom.replace(/\/$/, '')}/${cleanCh}`);
      }
      proxyUrls.push(
        `https://eu2.luminous.dev/live/${cleanCh}?allow_source=true&fast_bread=true&dt=2`,
        `https://eu.luminous.dev/live/${cleanCh}?allow_source=true&fast_bread=true&dt=2`,
        `https://as.luminous.dev/live/${cleanCh}?allow_source=true&fast_bread=true&dt=2`
      );

      for (const pUrl of proxyUrls) {
        try {
          const r = await fetchWithTimeout(pUrl, { headers: { 'User-Agent': NATIVE_UA } }, 5500);
          if (r.ok) {
            const txt = await r.text();
            if (txt.includes('#EXTM3U') && txt.includes('#EXT-X-STREAM-INF')) {
              playlistText = txt;
              sourceUsed = new URL(pUrl).hostname;
              break;
            }
          }
        } catch (_e) {}
      }
    }
  }

  // Stage 2: Direct Twitch Usher via embed -> popout -> site
  if (!playlistText) {
    for (const pType of ['embed', 'popout', 'site']) {
      try {
        const txt = await fetchUsherMaster(cleanCh, pType);
        if (txt) {
          playlistText = txt;
          sourceUsed = `twitch-${pType}`;
          break;
        }
      } catch (_e) {}
    }
  }

  if (!playlistText) return null;

  // Rewrite all variant playlists through local /api/hls-variant with channel tag for dual-stream ad swapping
  const rewritten = playlistText
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        return `http://localhost:${serverPort}/api/hls-variant?ch=${encodeURIComponent(cleanCh)}&url=${encodeURIComponent(trimmed)}`;
      }
      return line;
    })
    .join('\n');

  return { playlist: rewritten, source: sourceUsed };
}

function resolvePlaylistUrl(trimmed, baseUrl) {
  if (!baseUrl || /^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch (_e) {
    return trimmed;
  }
}

function findNextSegmentUrl(lines, extinfIndex) {
  for (let j = extinfIndex + 1; j < lines.length; j++) {
    const t = lines[j].trim();
    if (!t) continue;
    if (t.startsWith('#EXTINF')) return '';
    if (!t.startsWith('#')) return t;
  }
  return '';
}

// Detect & genuinely strip ALL Twitch SSAI ad segments (fixes v1.5.1 leak where .ts lines inside inAdRange passed through!)
function analyzeAndStripTwitchAds(m3u8Text, baseUrl = '') {
  const lines = m3u8Text.split('\n');
  const out = [];
  let inScte35Ad = false;
  let inDateRangeAd = false;
  let skipCurrentSegment = false;
  let justSkippedAd = false;
  let adDetected = false;
  let keptSegments = 0;

  const pushDiscontinuity = () => {
    for (let k = out.length - 1; k >= 0; k--) {
      const prev = out[k].trim();
      if (!prev) continue;
      if (prev === '#EXT-X-DISCONTINUITY') return;
      break;
    }
    out.push('#EXT-X-DISCONTINUITY');
  };

  // Quick check if the entire playlist contains Twitch SSAI ad markers
  const hasAdMarkers = /stitched-ad|stitched_ad|twitch-stitched-ad|twitch-ad|commercial|Amazon|midroll|preroll|ad-pod|ad_pod|X-TV-TWITCH-AD|#EXT-X-SCTE35-OUT|SCTE35-OUT=/i.test(m3u8Text);
  if (!hasAdMarkers) {
    let segCount = 0;
    for (const line of lines) {
      if (line.trim().startsWith('#EXTINF')) segCount++;
    }
    if (!baseUrl) return { text: m3u8Text, adDetected: false, keptSegments: segCount };
    const resolvedText = lines.map((line) => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) return resolvePlaylistUrl(trimmed, baseUrl);
      return line;
    }).join('\n');
    return { text: resolvedText, adDetected: false, keptSegments: segCount };
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('#EXT-X-DATERANGE')) {
      if (/stitched-ad|stitched_ad|twitch-ad|commercial|midroll|preroll|ad-pod|ad_pod|X-TV-TWITCH-AD|SCTE35-OUT=/i.test(trimmed)) {
        adDetected = true;
        inDateRangeAd = true;
        if (/SCTE35-OUT=/i.test(trimmed)) inScte35Ad = true;
        continue;
      }
      if (/SCTE35-IN=|CLASS="twitch-stream-source"/i.test(trimmed)) {
        inScte35Ad = false;
        inDateRangeAd = false;
        if (justSkippedAd) {
          pushDiscontinuity();
          justSkippedAd = false;
        }
      }
    }
    if (trimmed.startsWith('#EXT-X-SCTE35-OUT')) {
      adDetected = true;
      inScte35Ad = true;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-SCTE35-IN')) {
      inScte35Ad = false;
      inDateRangeAd = false;
      if (justSkippedAd) {
        pushDiscontinuity();
        justSkippedAd = false;
      }
      continue;
    }

    if (trimmed.startsWith('#EXTINF')) {
      // Detect ad segment either via EXTINF label (Amazon / stitched-ad / live-ad / |) OR active SCTE35/DATERANGE window
      const isTaggedAd = /Amazon|stitched-ad|stitched_ad|live-ad|midroll|preroll|ad-pod|ad_pod|\|.*ad/i.test(trimmed);
      const isCleanLiveExtinf = /^#EXTINF:[0-9.]+,\s*live\s*$/i.test(trimmed);
      const nextUrl = findNextSegmentUrl(lines, i);
      const nextUrlIsAd = /stitched|amazon|ad_|_ad\b|commercial/i.test(nextUrl);
      if (inDateRangeAd && !inScte35Ad && !isTaggedAd && !nextUrlIsAd && isCleanLiveExtinf) {
        inDateRangeAd = false;
      }
      if (isTaggedAd || nextUrlIsAd || inScte35Ad || inDateRangeAd) {
        adDetected = true;
        skipCurrentSegment = true;
        justSkippedAd = true;
        continue;
      }
      if (justSkippedAd) {
        pushDiscontinuity();
        justSkippedAd = false;
      }
      keptSegments++;
      out.push(line);
      continue;
    }

    if (skipCurrentSegment) {
      if (trimmed && !trimmed.startsWith('#')) {
        skipCurrentSegment = false;
      }
      continue;
    }

    if ((inScte35Ad || inDateRangeAd) && (trimmed.startsWith('#EXT-X-PROGRAM-DATE-TIME') || trimmed.startsWith('#EXT-X-TWITCH-PREFETCH'))) {
      continue;
    }

    // Strip prefetch ad segments
    if (trimmed.startsWith('#EXT-X-TWITCH-PREFETCH') && /stitched|amazon|commercial|ad-pod|ad_pod/i.test(trimmed)) {
      adDetected = true;
      continue;
    }

    if (trimmed && !trimmed.startsWith('#')) {
      out.push(resolvePlaylistUrl(trimmed, baseUrl));
      continue;
    }

    out.push(line);
  }

  return { text: out.join('\n'), adDetected, keptSegments };
}

// ---------- Local HTTP Server ----------
function startLocalServer() {
  return new Promise((resolve, reject) => {
    const srcDir = path.join(__dirname, 'src');
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon'
    };

    const server = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${serverPort}`);
      const reqPath = parsedUrl.pathname;

      if (reqPath.startsWith('/api/twitch-hls/') && reqPath.endsWith('.m3u8')) {
        const channel = reqPath.replace('/api/twitch-hls/', '').replace('.m3u8', '');
        const useProxy = parsedUrl.searchParams.get('proxy') !== '0';
        try {
          const resolved = await resolveTwitchMasterPlaylist(channel, useProxy);
          if (!resolved) {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Stream offline or unavailable');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
            'X-StreamShelf-Source': resolved.source,
            'Cache-Control': 'no-cache'
          });
          res.end(resolved.playlist);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          res.end(err.message);
        }
        return;
      }

      if (reqPath === '/api/hls-variant') {
        const target = parsedUrl.searchParams.get('url');
        const ch = (parsedUrl.searchParams.get('ch') || '').toLowerCase();
        if (!target || !/^https?:\/\//i.test(target)) { res.writeHead(400); res.end('Bad URL'); return; }
        try {
          const r = await fetchWithTimeout(target, { headers: { 'User-Agent': NATIVE_UA } }, 6000);
          const raw = await r.text();
          let finalPlaylist = raw;
          let swapped = false;

          if (netConfig.adblockEnabled) {
            const analyzed = analyzeAndStripTwitchAds(raw, target);
            if (analyzed.adDetected) {
              runtimeStats.adsBlocked++;
              // VAFT Dual-Stream Auto-Swap: if primary window is filled with ads, swap to clean backup stream!
              if (ch && analyzed.keptSegments < 2) {
                const tryFetchCleanBackup = async (bUrl) => {
                  if (!bUrl || bUrl === target) return null;
                  const br = await fetchWithTimeout(bUrl, { headers: { 'User-Agent': NATIVE_UA } }, 4500);
                  if (!br.ok) return null;
                  const bRaw = await br.text();
                  const bClean = analyzeAndStripTwitchAds(bRaw, bUrl);
                  return bClean.keptSegments > 0 ? bClean.text : null;
                };

                try {
                  const targetHost = new URL(target).hostname;
                  let backupUrl = await getCleanBackupVariantUrl(ch, targetHost);
                  let cleanText = await tryFetchCleanBackup(backupUrl);
                  if (!cleanText) {
                    cleanBackupCache.delete(ch);
                    backupUrl = await getCleanBackupVariantUrl(ch, targetHost);
                    cleanText = await tryFetchCleanBackup(backupUrl);
                  }
                  if (cleanText) {
                    // Add discontinuity before the first segment so hls.js transitions cleanly to 480p/360p
                    finalPlaylist = cleanText.replace(/(#EXTINF)/, '#EXT-X-DISCONTINUITY\n$1');
                    swapped = true;
                    runtimeStats.adSwaps++;
                  }
                } catch (_e) {}
              }

              if (!swapped) {
                // NEVER fall back to raw ad-filled playlist when Ad Shield is enabled
                finalPlaylist = analyzed.text;
                if (analyzed.keptSegments === 0 && ch && lastCleanSegment.has(ch)) {
                  const hold = lastCleanSegment.get(ch);
                  finalPlaylist = `${analyzed.text.trimEnd()}\n#EXT-X-DISCONTINUITY\n${hold.extinf}\n${hold.url}\n`;
                }
              }

              const shouldBlank = !swapped && analyzed.keptSegments === 0;
              if (shouldBlank && !channelAdActive.get(ch)) {
                channelAdActive.set(ch, true);
                mainWindow?.webContents.send('adshield:event', { channel: ch, active: true, stats: runtimeStats });
              } else if (!shouldBlank && channelAdActive.get(ch)) {
                channelAdActive.set(ch, false);
                mainWindow?.webContents.send('adshield:event', { channel: ch, active: false, stats: runtimeStats });
              }
            } else {
              if (ch) {
                const m = raw.match(/(#EXTINF:[^\r\n]+)\r?\n(https?:\/\/[^\r\n]+)/);
                if (m) lastCleanSegment.set(ch, { extinf: m[1], url: m[2] });
              }
              if (channelAdActive.get(ch)) {
                channelAdActive.set(ch, false);
                mainWindow?.webContents.send('adshield:event', { channel: ch, active: false, stats: runtimeStats });
              }
            }
          }

          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
            'X-StreamShelf-AdSwap': swapped ? '1' : '0',
            'Cache-Control': 'no-cache'
          });
          res.end(finalPlaylist);
        } catch (err) {
          res.writeHead(502);
          res.end(err.message);
        }
        return;
      }

      const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(srcDir, safePath);
      if (!fullPath.startsWith(srcDir) || !fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });

    const tryListen = (port) => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && port < 19450) tryListen(port + 1);
        else reject(err);
      });
      server.listen(port, '127.0.0.1', () => {
        serverPort = port;
        localServer = server;
        resolve(port);
      });
    };
    tryListen(19420);
  });
}

async function createWindow() {
  NATIVE_UA = session.defaultSession.getUserAgent();
  applyDohConfig(netConfig.dohMode);
  const port = await startLocalServer();

  mainWindow = new BrowserWindow({
    width: 1600,
    height: 950,
    minWidth: 1120,
    minHeight: 700,
    backgroundColor: '#000000',
    title: 'StreamShelf',
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      backgroundThrottling: false
    }
  });

  // Network AdSense, YouTube & Twitch Ad/Tracker Blocker
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    if (netConfig.adblockEnabled) {
      for (const rx of AD_BLOCK_PATTERNS) {
        if (rx.test(details.url)) {
          runtimeStats.adsBlocked++;
          callback({ cancel: true });
          return;
        }
      }
    }
    callback({ cancel: false });
  });

  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['*://player.twitch.tv/*', '*://*.twitch.tv/embed/*', '*://www.youtube.com/embed/*', '*://www.youtube-nocookie.com/embed/*'] },
    (details, callback) => {
      const responseHeaders = { ...details.responseHeaders };
      delete responseHeaders['x-frame-options'];
      delete responseHeaders['X-Frame-Options'];
      if (responseHeaders['content-security-policy']) {
        responseHeaders['content-security-policy'] = responseHeaders['content-security-policy'].map((csp) =>
          csp.replace(/frame-ancestors[^;]*;?/gi, '')
        );
      }
      callback({ responseHeaders });
    }
  );

  mainWindow.loadURL(`http://localhost:${port}/`);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('maximize', () => mainWindow?.webContents.send('window:maximized', true));
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window:maximized', false));
  mainWindow.on('closed', () => { mainWindow = null; });
}

function createTray() {
  const iconDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWklEQVR42mNgGAWjgP6AEY8YIwMDw38GBgYGRkZGBhQxRkZGBhQxRkZGBhQxRkZGBhQxRkZGBhQxRkZGBhQxRkZGBhQxRkZGBhQxRkZGBhQxRkZGBgYGAJw4Aw1fQ8K+AAAAAElFTkSuQmCC';
  const icon = nativeImage.createFromDataURL(iconDataUrl);
  tray = new Tray(icon);
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show StreamShelf', click: () => mainWindow?.show() },
    { type: 'separator' },
    { label: 'Quit StreamShelf', click: () => app.quit() }
  ]);
  tray.setToolTip('StreamShelf Studio v2.0');
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => mainWindow?.show());
}

// ---------- Persistent Auth + Cookie Importer ----------
async function getAuthStatus() {
  const [twitchUrlCookies, twitchDomCookies, ytUrlCookies, googleCookies] = await Promise.all([
    session.defaultSession.cookies.get({ url: 'https://www.twitch.tv' }),
    session.defaultSession.cookies.get({ domain: 'twitch.tv' }),
    session.defaultSession.cookies.get({ url: 'https://www.youtube.com' }),
    session.defaultSession.cookies.get({ domain: 'youtube.com' })
  ]);

  const twitchCookies = [...twitchUrlCookies, ...twitchDomCookies];
  const authToken = twitchCookies.find((c) => c.name === 'auth-token')?.value || null;
  const deviceId = twitchCookies.find((c) => c.name === 'unique_id')?.value || null;

  let twitchUser = twitchCookies.find((c) => c.name === 'login')?.value || null;
  if (!twitchUser) {
    const twilight = twitchCookies.find((c) => c.name === 'twilight-user')?.value;
    if (twilight) {
      try {
        const parsed = JSON.parse(decodeURIComponent(twilight));
        twitchUser = parsed.login || parsed.displayName || null;
      } catch (_e) {}
    }
  }

  const allYt = [...ytUrlCookies, ...googleCookies];
  const ytLoggedIn = allYt.some(
    (c) => c.name === 'SAPISID' || c.name === 'LOGIN_INFO' || c.name === '__Secure-3PAPISID' || c.name === 'SID'
  );

  return {
    twitch: {
      loggedIn: Boolean(authToken),
      username: twitchUser || (authToken ? 'TwitchUser' : null),
      token: authToken,
      deviceId
    },
    youtube: {
      loggedIn: ytLoggedIn
    }
  };
}

async function importYouTubeCookies(rawInput) {
  if (!rawInput || !rawInput.trim()) return { ok: false, error: 'Empty cookie input' };
  const text = rawInput.trim();
  let count = 0;

  try {
    if (text.startsWith('[')) {
      const arr = JSON.parse(text);
      for (const c of arr) {
        if (!c.name || typeof c.value !== 'string') continue;
        const domain = c.domain || '.youtube.com';
        const isSecure = c.secure !== false || c.name.startsWith('__Secure-') || c.name.startsWith('__Host-');
        const url = `https://${domain.replace(/^\./, '')}${c.path || '/'}`;
        const cookieObj = {
          url,
          name: c.name,
          value: c.value,
          path: c.path || '/',
          secure: isSecure,
          httpOnly: Boolean(c.httpOnly)
        };
        if (!c.name.startsWith('__Host-') && domain) cookieObj.domain = domain;
        if (c.expirationDate) cookieObj.expirationDate = Number(c.expirationDate);
        await session.defaultSession.cookies.set(cookieObj).catch(() => {});
        count++;
      }
    } else {
      const cleaned = text.replace(/^cookie:\s*/i, '');
      const pairs = cleaned.split(';');
      const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 180;
      for (const pair of pairs) {
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1).trim();
        if (!name || !value) continue;
        const isHost = name.startsWith('__Host-');
        for (const targetDom of ['.youtube.com', '.google.com']) {
          const cookieObj = {
            url: `https://www${targetDom}/`,
            name,
            value,
            path: '/',
            secure: true,
            expirationDate: exp
          };
          if (!isHost) cookieObj.domain = targetDom;
          await session.defaultSession.cookies.set(cookieObj).catch(() => {});
        }
        count++;
      }
    }

    const status = await getAuthStatus();
    mainWindow?.webContents.send('auth:updated', status);
    return { ok: status.youtube.loggedIn, imported: count, status };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function openLoginWindow(platform) {
  return new Promise((resolve) => {
    const isYt = platform === 'youtube';
    const url = isYt ? 'https://www.youtube.com/signin' : 'https://www.twitch.tv/login';

    const authWin = new BrowserWindow({
      width: 560,
      height: 750,
      parent: mainWindow,
      modal: false,
      backgroundColor: '#000000',
      title: isYt ? 'Sign In to YouTube — StreamShelf' : 'Sign In to Twitch — StreamShelf',
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    authWin.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true }
    }));

    authWin.loadURL(url);

    let resolved = false;
    const finish = async () => {
      if (resolved) return;
      resolved = true;
      const status = await getAuthStatus();
      mainWindow?.webContents.send('auth:updated', status);
      resolve(status);
    };

    authWin.webContents.on('did-navigate', async (_event, navUrl) => {
      if (!isYt && /^https:\/\/(www\.)?twitch\.tv\/?(\?.*)?$/i.test(navUrl)) {
        const st = await getAuthStatus();
        if (st.twitch.loggedIn) { authWin.close(); await finish(); }
      }
      if (isYt && /^https:\/\/(www\.)?youtube\.com\/?(\?.*)?$/i.test(navUrl)) {
        const st = await getAuthStatus();
        if (st.youtube.loggedIn) { authWin.close(); await finish(); }
      }
    });

    authWin.on('closed', finish);
  });
}

// ---------- Twitch GQL, Directory, VODs, Clips & PurpleTV Auto-Claim ----------
async function twitchGql(query, variables = {}, useAuth = false) {
  const headers = {
    'Client-ID': TWITCH_WEB_CLIENT_ID,
    'Content-Type': 'application/json',
    'User-Agent': NATIVE_UA
  };
  if (useAuth) {
    const auth = await getAuthStatus();
    if (auth.twitch.token) headers['Authorization'] = `OAuth ${auth.twitch.token}`;
    if (auth.twitch.deviceId) headers['X-Device-Id'] = auth.twitch.deviceId;
  }
  const res = await fetchWithTimeout('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables })
  }, 8000);
  return res.json();
}

function formatViewers(n) {
  const num = Number(n || 0);
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return String(num);
}

function normalizeStreamNode(s, sourceTag) {
  if (!s || !s.broadcaster) return null;
  const b = s.broadcaster;
  const ts = Math.floor(Date.now() / 60000);
  const rawThumb = s.previewImageURL || `https://static-cdn.jtvnw.net/previews-ttv/live_user_${b.login}-640x360.jpg`;
  return {
    id: b.login,
    platform: 'twitch',
    channel: b.login,
    displayName: b.displayName || b.login,
    avatar: b.profileImageURL || '',
    title: s.title || `${b.displayName || b.login} is live`,
    category: s.game?.displayName || s.game?.name || 'Just Chatting',
    viewersCount: Number(s.viewersCount || 0),
    viewers: formatViewers(s.viewersCount),
    createdAt: s.createdAt || '',
    thumb: `${rawThumb}${rawThumb.includes('?') ? '&' : '?'}t=${ts}`,
    source: sourceTag
  };
}

function mapUserWithStream(n) {
  const s = n?.stream;
  if (!n || !s) return null;
  const ts = Math.floor(Date.now() / 60000);
  const rawThumb = s.previewImageURL || `https://static-cdn.jtvnw.net/previews-ttv/live_user_${n.login}-640x360.jpg`;
  return {
    id: n.login,
    platform: 'twitch',
    channel: n.login,
    displayName: n.displayName || n.login,
    avatar: n.profileImageURL || '',
    title: s.title || `${n.displayName || n.login} Live`,
    category: s.game?.displayName || s.game?.name || 'Live',
    viewersCount: Number(s.viewersCount || 0),
    viewers: formatViewers(s.viewersCount),
    createdAt: s.createdAt || '',
    thumb: `${rawThumb}${rawThumb.includes('?') ? '&' : '?'}t=${ts}`,
    source: 'Followed'
  };
}

let followedSyncInFlight = null;
function scrapeFollowedViaBrowserSession() {
  if (followedSyncInFlight) return followedSyncInFlight;
  followedSyncInFlight = new Promise((resolve) => {
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    win.webContents.setAudioMuted(true);

    let done = false;
    const finish = (list) => {
      if (done) return;
      done = true;
      followedSyncInFlight = null;
      if (!win.isDestroyed()) win.destroy();
      resolve(list || []);
    };

    const timeout = setTimeout(() => finish([]), 15000);

    win.webContents.on('did-finish-load', async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        if (done || win.isDestroyed()) break;
        await new Promise((r) => setTimeout(r, 900));
        try {
          const items = await win.webContents.executeJavaScript(`
            (() => {
              const found = new Map();
              document.querySelectorAll('article').forEach(art => {
                const links = Array.from(art.querySelectorAll('a[href^="/"]'));
                const chanLinks = links.filter(a => /^\\/[a-zA-Z0-9_]{2,25}$/.test(a.getAttribute('href') || ''));
                if (chanLinks.length === 0) return;
                const login = chanLinks[0].getAttribute('href').slice(1).toLowerCase();
                if (['directory','videos','clips','settings','subscriptions','drops','inventory'].includes(login)) return;
                const nameLink = art.querySelector('[data-a-target="preview-card-channel-link"]') || chanLinks[chanLinks.length - 1];
                const titleEl = art.querySelector('h3, h4, [data-a-target="preview-card-title-link"]');
                const catLink = links.find(a => (a.getAttribute('href') || '').includes('/directory/category/'));
                const imgs = Array.from(art.querySelectorAll('img'));
                const thumbImg = imgs.find(i => (i.src || '').includes('live_user_')) || imgs[0];
                const avatarImg = imgs.find(i => (i.src || '').includes('user-profile') || i.className.includes('avatar'));
                const text = art.innerText || '';
                const vMatch = text.match(/([0-9]+(?:\\.[0-9]+)?[KM]?)\\s*viewers/i);
                const cleanDisp = ((nameLink?.textContent || login).replace(/Verified$/i, '').trim()) || login;
                found.set(login, {
                  id: login,
                  platform: 'twitch',
                  channel: login,
                  displayName: cleanDisp,
                  title: (titleEl?.textContent || login + ' Live').trim(),
                  category: (catLink?.textContent || 'Live').trim(),
                  viewers: vMatch ? vMatch[1] : 'LIVE',
                  thumb: thumbImg?.src || ('https://static-cdn.jtvnw.net/previews-ttv/live_user_' + login + '-640x360.jpg'),
                  avatar: avatarImg?.src || '',
                  source: 'Followed'
                });
              });

              document.querySelectorAll('[data-test-selector="followed-channel"], [data-a-target="side-nav-card"]').forEach(el => {
                const a = el.closest('a[href^="/"]') || el.querySelector('a[href^="/"]');
                if (!a) return;
                const login = (a.getAttribute('href') || '').slice(1).toLowerCase();
                if (!login || login.includes('/')) return;
                const isOffline = (el.innerText || '').toLowerCase().includes('offline');
                if (isOffline) return;
                if (!found.has(login)) {
                  const nameEl = el.querySelector('[data-a-target="side-nav-title"]');
                  const catEl = el.querySelector('[data-a-target="side-nav-game-title"]');
                  const vEl = el.querySelector('[data-a-target="side-nav-live-status"]');
                  const img = el.querySelector('img');
                  found.set(login, {
                    id: login,
                    platform: 'twitch',
                    channel: login,
                    displayName: (nameEl?.textContent || login).trim(),
                    title: (nameEl?.textContent || login).trim() + ' — Live',
                    category: (catEl?.textContent || 'Live').trim(),
                    viewers: (vEl?.textContent || 'LIVE').replace(/[^0-9.KM]/gi, '') || 'LIVE',
                    thumb: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_' + login + '-640x360.jpg?t=' + Math.floor(Date.now()/60000),
                    avatar: img?.src || '',
                    source: 'Followed'
                  });
                }
              });

              return Array.from(found.values());
            })()
          `);
          if (Array.isArray(items) && items.length > 0) {
            clearTimeout(timeout);
            finish(items);
            return;
          }
        } catch (_e) {}
      }
      clearTimeout(timeout);
      finish([]);
    });

    win.loadURL('https://www.twitch.tv/directory/following/live');
  });
  return followedSyncInFlight;
}

async function fetchFollowedLiveRobust(auth) {
  if (!auth.twitch.loggedIn || !auth.twitch.token) return { streams: [], error: null };

  try {
    const q1 = `
      query {
        currentUser {
          followedLiveUsers(first: 100) {
            edges {
              node {
                login displayName profileImageURL(width: 70)
                stream { title viewersCount createdAt previewImageURL(width: 640, height: 360) game { name } }
              }
            }
          }
        }
      }
    `;
    const j1 = await twitchGql(q1, {}, true);
    const edges1 = j1?.data?.currentUser?.followedLiveUsers?.edges;
    if (Array.isArray(edges1) && edges1.length > 0) {
      const live = edges1.map((e) => mapUserWithStream(e?.node)).filter(Boolean).sort((a, b) => b.viewersCount - a.viewersCount);
      if (live.length > 0) return { streams: live, error: null };
    }
  } catch (_e) {}

  try {
    const scraped = await scrapeFollowedViaBrowserSession();
    return { streams: scraped, error: null };
  } catch (err) {
    return { streams: [], error: err.message };
  }
}

async function fetchTwitchDirectory({ section = 'all', categoryName = '' } = {}) {
  const auth = await getAuthStatus();
  const result = {
    ok: true,
    loggedIn: auth.twitch.loggedIn,
    followed: [],
    topViewed: [],
    recommended: [],
    categoryStreams: [],
    categories: [],
    updatedAt: Date.now(),
    errors: []
  };

  const tasks = [];

  if (auth.twitch.loggedIn && (section === 'all' || section === 'followed')) {
    tasks.push((async () => {
      const res = await fetchFollowedLiveRobust(auth);
      result.followed = res.streams;
      if (res.error) result.errors.push(`followed: ${res.error}`);
    })());
  }

  if (section === 'all' || section === 'top') {
    tasks.push((async () => {
      try {
        const q = `
          query {
            streams(first: 24, options: { sort: VIEWER_COUNT }) {
              edges {
                node {
                  id title viewersCount createdAt previewImageURL(width: 640, height: 360)
                  broadcaster { id login displayName profileImageURL(width: 70) }
                  game { name displayName }
                }
              }
            }
          }
        `;
        const json = await twitchGql(q, {}, auth.twitch.loggedIn);
        const edges = json?.data?.streams?.edges || [];
        result.topViewed = edges.map((e) => normalizeStreamNode(e?.node, 'Top Live')).filter(Boolean).sort((a, b) => b.viewersCount - a.viewersCount);
      } catch (err) { result.errors.push(`top: ${err.message}`); }
    })());
  }

  if (section === 'all' || section === 'recommended') {
    tasks.push((async () => {
      try {
        const q = `
          query {
            streams(first: 24, options: { sort: RELEVANCE }) {
              edges {
                node {
                  id title viewersCount createdAt previewImageURL(width: 640, height: 360)
                  broadcaster { id login displayName profileImageURL(width: 70) }
                  game { name displayName }
                }
              }
            }
          }
        `;
        const json = await twitchGql(q, {}, auth.twitch.loggedIn);
        const edges = json?.data?.streams?.edges || [];
        result.recommended = edges.map((e) => normalizeStreamNode(e?.node, 'Recommended')).filter(Boolean);
      } catch (err) { result.errors.push(`recommended: ${err.message}`); }
    })());
  }

  if (section === 'all') {
    tasks.push((async () => {
      try {
        const q = `
          query {
            games(first: 16, options: { sort: VIEWER_COUNT }) {
              edges { node { id name displayName viewersCount } }
            }
          }
        `;
        const json = await twitchGql(q, {}, false);
        const edges = json?.data?.games?.edges || [];
        result.categories = edges.filter((e) => e?.node?.name).map((e) => ({
          name: e.node.name,
          displayName: e.node.displayName || e.node.name,
          viewers: formatViewers(e.node.viewersCount)
        }));
      } catch (err) { result.errors.push(`categories: ${err.message}`); }
    })());
  }

  if (section === 'category' && categoryName) {
    tasks.push((async () => {
      try {
        const q = `
          query($name: String!) {
            game(name: $name) {
              streams(first: 24, options: { sort: VIEWER_COUNT }) {
                edges {
                  node {
                    id title viewersCount createdAt previewImageURL(width: 640, height: 360)
                    broadcaster { id login displayName profileImageURL(width: 70) }
                    game { name displayName }
                  }
                }
              }
            }
          }
        `;
        const json = await twitchGql(q, { name: categoryName }, auth.twitch.loggedIn);
        const edges = json?.data?.game?.streams?.edges || [];
        result.categoryStreams = edges.map((e) => normalizeStreamNode(e?.node, categoryName)).filter(Boolean);
      } catch (err) { result.errors.push(`category: ${err.message}`); }
    })());
  }

  await Promise.all(tasks);
  return result;
}

// Fetch live metadata + VODs + Clips for any Twitch channel
async function fetchChannelExtras(login) {
  if (!login) return { ok: false, vods: [], clips: [], stream: null };
  const clean = login.toLowerCase();
  try {
    const q = `
      query($login: String!) {
        user(login: $login) {
          id
          login
          displayName
          profileImageURL(width: 70)
          stream {
            title
            viewersCount
            createdAt
            game { name }
          }
          videos(first: 10, type: ARCHIVE, sort: TIME) {
            edges {
              node {
                id
                title
                lengthSeconds
                viewCount
                createdAt
                previewThumbnailURL(width: 480, height: 270)
                game { name }
              }
            }
          }
          clips(first: 10, criteria: { period: LAST_WEEK }) {
            edges {
              node {
                id
                slug
                title
                viewCount
                durationSeconds
                thumbnailURL
                createdAt
                curator { displayName }
              }
            }
          }
        }
      }
    `;
    const json = await twitchGql(q, { login: clean }, false);
    const u = json?.data?.user;
    if (!u) return { ok: false, vods: [], clips: [], stream: null };

    const vods = (u.videos?.edges || []).filter(e => e?.node).map(e => {
      const v = e.node;
      const mins = Math.floor((v.lengthSeconds || 0) / 60);
      const hrs = Math.floor(mins / 60);
      const dur = hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
      return {
        id: v.id,
        type: 'vod',
        channel: u.login,
        displayName: u.displayName || u.login,
        title: v.title || 'Past Broadcast',
        duration: dur,
        views: formatViewers(v.viewCount),
        category: v.game?.name || 'VOD',
        thumb: v.previewThumbnailURL || ''
      };
    });

    const clips = (u.clips?.edges || []).filter(e => e?.node).map(e => {
      const c = e.node;
      return {
        id: c.slug || c.id,
        slug: c.slug,
        type: 'clip',
        channel: u.login,
        displayName: u.displayName || u.login,
        title: c.title || 'Clip',
        duration: `${Math.round(c.durationSeconds || 0)}s`,
        views: formatViewers(c.viewCount),
        curator: c.curator?.displayName || '',
        thumb: c.thumbnailURL || ''
      };
    });

    return {
      ok: true,
      channelId: u.id,
      displayName: u.displayName || u.login,
      avatar: u.profileImageURL || '',
      stream: u.stream ? {
        title: u.stream.title,
        viewersCount: u.stream.viewersCount,
        viewers: formatViewers(u.stream.viewersCount),
        createdAt: u.stream.createdAt,
        category: u.stream.game?.name || 'Live'
      } : null,
      vods,
      clips
    };
  } catch (err) {
    return { ok: false, error: err.message, vods: [], clips: [], stream: null };
  }
}

// Check live status for custom Pinned Favorites watchlist
async function checkFavoritesLive(logins = []) {
  const cleanList = [...new Set((logins || []).map(l => String(l).toLowerCase().trim()).filter(Boolean))].slice(0, 60);
  if (cleanList.length === 0) return [];
  try {
    const fields = cleanList.map((login, i) => `
      u${i}: user(login: "${login.replace(/[^a-z0-9_]/g, '')}") {
        login displayName profileImageURL(width: 70)
        stream { title viewersCount createdAt previewImageURL(width: 640, height: 360) game { name } }
      }
    `).join('\n');
    const json = await twitchGql(`query { ${fields} }`, {}, false);
    const data = json?.data || {};
    return Object.values(data).filter(Boolean).map(u => ({
      id: u.login,
      platform: 'twitch',
      channel: u.login,
      displayName: u.displayName || u.login,
      avatar: u.profileImageURL || '',
      isLive: Boolean(u.stream),
      title: u.stream?.title || 'Offline',
      category: u.stream?.game?.name || (u.stream ? 'Live' : 'Offline'),
      viewersCount: Number(u.stream?.viewersCount || 0),
      viewers: u.stream ? formatViewers(u.stream.viewersCount) : 'OFFLINE',
      createdAt: u.stream?.createdAt || '',
      thumb: u.stream?.previewImageURL || ''
    }));
  } catch (_e) {
    return [];
  }
}

// Real PurpleTV Channel Points Auto-Claim via GQL
async function tryAutoClaimChannelPoints(channelLogin) {
  const auth = await getAuthStatus();
  if (!auth.twitch.loggedIn || !auth.twitch.token || !channelLogin) {
    return { ok: false, claimed: false };
  }
  try {
    const q = `
      query($login: String!) {
        community: user(login: $login) {
          id
          channel {
            self {
              communityPoints {
                balance
                availableClaim { id }
              }
            }
          }
        }
      }
    `;
    const res = await twitchGql(q, { login: channelLogin.toLowerCase() }, true);
    const comm = res?.data?.community;
    const cp = comm?.channel?.self?.communityPoints;
    const claimId = cp?.availableClaim?.id;
    const balance = cp?.balance ?? null;

    if (claimId && comm?.id) {
      const m = `
        mutation($input: ClaimCommunityPointsInput!) {
          claimCommunityPoints(input: $input) {
            currentPoints
            error { code }
          }
        }
      `;
      const claimRes = await twitchGql(m, { input: { channelID: String(comm.id), claimID: String(claimId) } }, true);
      if (!claimRes?.errors && !claimRes?.data?.claimCommunityPoints?.error) {
        runtimeStats.pointsClaimed += 50;
        return {
          ok: true,
          claimed: true,
          balance: claimRes?.data?.claimCommunityPoints?.currentPoints ?? (balance ? balance + 50 : 50),
          totalClaimed: runtimeStats.pointsClaimed
        };
      }
    }
    return { ok: true, claimed: false, balance, totalClaimed: runtimeStats.pointsClaimed };
  } catch (_e) {
    return { ok: false, claimed: false };
  }
}

async function searchTwitchChannels(queryStr) {
  if (!queryStr || !queryStr.trim()) return [];
  try {
    const q = `
      query($q: String!) {
        searchUsers(userQuery: $q, first: 10) {
          edges {
            node {
              id login displayName profileImageURL(width: 70)
              stream { title viewersCount createdAt previewImageURL(width: 640, height: 360) game { displayName } }
            }
          }
        }
      }
    `;
    const json = await twitchGql(q, { q: queryStr.trim() }, false);
    const edges = json?.data?.searchUsers?.edges || [];
    return edges.filter((e) => e?.node?.login).map((e) => {
      const n = e.node;
      const s = n.stream;
      return {
        id: n.login,
        platform: 'twitch',
        channel: n.login,
        displayName: n.displayName || n.login,
        avatar: n.profileImageURL || '',
        isLive: Boolean(s),
        title: s?.title || `${n.displayName || n.login} (Offline)`,
        category: s?.game?.displayName || (s ? 'Live' : 'Offline'),
        viewers: s ? formatViewers(s.viewersCount) : 'OFFLINE',
        createdAt: s?.createdAt || '',
        thumb: s?.previewImageURL || ''
      };
    });
  } catch (_err) { return []; }
}

async function executeTwitchModAction({ action, channelId, channelLogin, targetUserId, targetLogin, messageId, duration = 600, reason = '', enabled = true }) {
  const auth = await getAuthStatus();
  if (!auth.twitch.loggedIn || !auth.twitch.token) {
    return { ok: false, error: 'Sign in to Twitch first to use mod actions.' };
  }

  let roomId = channelId;
  if (!roomId && channelLogin) {
    const u = await twitchGql(`query($l:String!){user(login:$l){id}}`, { l: channelLogin.toLowerCase() }, false);
    roomId = u?.data?.user?.id || null;
  }
  if (!roomId) return { ok: false, error: 'Could not resolve channel room ID.' };

  try {
    let query = '';
    let variables = {};

    if (action === 'delete') {
      query = `mutation($input: DeleteChatMessageInput!) { deleteChatMessage(input: $input) { message { id } } }`;
      variables = { input: { channelID: String(roomId), messageID: String(messageId) } };
    } else if (action === 'timeout') {
      let uid = targetUserId;
      if (!uid && targetLogin) {
        const u = await twitchGql(`query($l:String!){user(login:$l){id}}`, { l: targetLogin.toLowerCase() }, false);
        uid = u?.data?.user?.id;
      }
      query = `mutation($input: BanUserFromChatRoomInput!) { banUserFromChatRoom(input: $input) { ban { id } error { code } } }`;
      variables = { input: { channelID: String(roomId), bannedUserID: String(uid), expiresInSeconds: Number(duration || 600), reason: reason || 'Timed out via StreamShelf' } };
    } else if (action === 'ban') {
      let uid = targetUserId;
      if (!uid && targetLogin) {
        const u = await twitchGql(`query($l:String!){user(login:$l){id}}`, { l: targetLogin.toLowerCase() }, false);
        uid = u?.data?.user?.id;
      }
      query = `mutation($input: BanUserFromChatRoomInput!) { banUserFromChatRoom(input: $input) { ban { id } error { code } } }`;
      variables = { input: { channelID: String(roomId), bannedUserID: String(uid), reason: reason || 'Banned via StreamShelf' } };
    } else if (action === 'unban') {
      let uid = targetUserId;
      if (!uid && targetLogin) {
        const u = await twitchGql(`query($l:String!){user(login:$l){id}}`, { l: targetLogin.toLowerCase() }, false);
        uid = u?.data?.user?.id;
      }
      query = `mutation($input: UnbanUserFromChatRoomInput!) { unbanUserFromChatRoom(input: $input) { error { code } } }`;
      variables = { input: { channelID: String(roomId), bannedUserID: String(uid) } };
    } else if (action === 'clear') {
      query = `mutation($input: ClearChatRoomInput!) { clearChatRoom(input: $input) { error { code } } }`;
      variables = { input: { channelID: String(roomId) } };
    } else if (['slow', 'subs', 'emoteonly', 'followers'].includes(action)) {
      const settingsInput = { channelID: String(roomId) };
      if (action === 'slow') settingsInput.slowModeDurationSeconds = enabled ? 10 : 0;
      if (action === 'subs') settingsInput.isSubsOnlyModeEnabled = Boolean(enabled);
      if (action === 'emoteonly') settingsInput.isEmoteOnlyModeEnabled = Boolean(enabled);
      if (action === 'followers') settingsInput.followersOnlyModeDurationMinutes = enabled ? 10 : null;
      query = `mutation($input: UpdateChatRoomSettingsInput!) { updateChatRoomSettings(input: $input) { error { code } } }`;
      variables = { input: settingsInput };
    } else {
      return { ok: false, error: `Unknown mod action: ${action}` };
    }

    const res = await twitchGql(query, variables, true);
    if (res?.errors?.length) {
      return { ok: false, error: res.errors[0].message || 'Mod permission required in this channel.' };
    }
    const payload = Object.values(res?.data || {})[0];
    if (payload?.error?.code) {
      return { ok: false, error: `Twitch rejected action: ${payload.error.code}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- IPC Handlers ----------
ipcMain.handle('window:minimize', () => mainWindow?.minimize());
ipcMain.handle('window:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.handle('window:close', () => mainWindow?.close());
ipcMain.handle('window:set-top', (_e, flag) => {
  if (!mainWindow) return false;
  mainWindow.setAlwaysOnTop(Boolean(flag));
  return mainWindow.isAlwaysOnTop();
});
ipcMain.handle('window:toggle-fullscreen', () => {
  if (!mainWindow) return false;
  mainWindow.setFullScreen(!mainWindow.isFullScreen());
  return mainWindow.isFullScreen();
});

ipcMain.handle('auth:status', () => getAuthStatus());
ipcMain.handle('auth:login', (_event, platform) => openLoginWindow(platform));
ipcMain.handle('auth:import-yt-cookies', (_event, raw) => importYouTubeCookies(raw));
ipcMain.handle('auth:logout', async (_event, platform) => {
  const domains = platform === 'twitch' ? ['twitch.tv'] : ['youtube.com', 'google.com'];
  for (const domain of domains) {
    const cookies = await session.defaultSession.cookies.get({ domain });
    for (const c of cookies) {
      const protocol = c.secure ? 'https://' : 'http://';
      const cookieUrl = `${protocol}${c.domain.replace(/^\./, '')}${c.path}`;
      await session.defaultSession.cookies.remove(cookieUrl, c.name).catch(() => {});
    }
  }
  const status = await getAuthStatus();
  mainWindow?.webContents.send('auth:updated', status);
  return status;
});

ipcMain.handle('net:set-config', (_event, cfg) => {
  if (typeof cfg?.adblockEnabled === 'boolean') netConfig.adblockEnabled = cfg.adblockEnabled;
  if (typeof cfg?.customHlsProxy === 'string') netConfig.customHlsProxy = cfg.customHlsProxy;
  if (cfg?.dohMode) applyDohConfig(cfg.dohMode);
  return { ok: true, netConfig, stats: runtimeStats };
});
ipcMain.handle('net:stats', () => ({ ...runtimeStats }));
ipcMain.handle('net:test-adblock', () => {
  const testUrls = [
    'https://pubads.g.doubleclick.net/gampad/ads',
    'https://edge.ads.twitch.tv/ad',
    'https://www.youtube.com/pagead/adview',
    'https://rr1---sn-example.googlevideo.com/videoplayback?expire=1&oad=1'
  ];
  const patternCheck = testUrls.every((u) => AD_BLOCK_PATTERNS.some((rx) => rx.test(u)));
  const sampleM3u8 = [
    '#EXTM3U',
    '#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-stitched-ad"',
    '#EXTINF:2.000,Amazon',
    'https://cdn.example.com/ad_seg.ts',
    '#EXTINF:2.000,live',
    'https://cdn.example.com/live_seg.ts'
  ].join('\n');
  const sampleUntaggedDateRange = [
    '#EXTM3U',
    '#EXT-X-DATERANGE:ID="ad-2",CLASS="twitch-stitched-ad"',
    '#EXTINF:2.000,',
    'https://cdn.example.com/seg_01.ts',
    '#EXTINF:2.000,live',
    'https://cdn.example.com/live_02.ts'
  ].join('\n');
  const stripped = analyzeAndStripTwitchAds(sampleM3u8);
  const strippedUntagged = analyzeAndStripTwitchAds(sampleUntaggedDateRange);
  const hlsStripCheck = Boolean(
    stripped.adDetected &&
    stripped.keptSegments === 1 &&
    !stripped.text.includes('ad_seg.ts') &&
    stripped.text.includes('live_seg.ts') &&
    strippedUntagged.adDetected &&
    strippedUntagged.keptSegments === 1 &&
    !strippedUntagged.text.includes('seg_01.ts') &&
    strippedUntagged.text.includes('live_02.ts')
  );
  return {
    ok: patternCheck && hlsStripCheck,
    adblockEnabled: netConfig.adblockEnabled,
    dohMode: netConfig.dohMode,
    adsBlocked: runtimeStats.adsBlocked,
    adSwaps: runtimeStats.adSwaps,
    patternCheck,
    hlsStripCheck
  };
});

ipcMain.handle('twitch:directory', (_event, opts) => fetchTwitchDirectory(opts || {}));
ipcMain.handle('twitch:search', (_event, queryStr) => searchTwitchChannels(queryStr));
ipcMain.handle('twitch:channel-extras', (_event, login) => fetchChannelExtras(login));
ipcMain.handle('twitch:check-favorites', (_event, logins) => checkFavoritesLive(logins));
ipcMain.handle('twitch:auto-claim', (_event, login) => tryAutoClaimChannelPoints(login));
ipcMain.handle('twitch:mod-action', (_event, payload) => executeTwitchModAction(payload || {}));

ipcMain.handle('notify:send', (_event, { title, body, channel, platform, silent = false }) => {
  if (Notification.isSupported()) {
    const n = new Notification({ title, body, silent: Boolean(silent) });
    n.on('click', () => {
      mainWindow?.show();
      if (channel) mainWindow?.webContents.send('notify:clicked', { channel, platform: platform || 'twitch' });
    });
    n.show();
    return true;
  }
  return false;
});

ipcMain.handle('external:open', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle('streamlink:launch', (_event, { url, quality = 'best' }) => {
  try {
    const child = spawn('streamlink', [url, quality, '--twitch-disable-ads'], {
      detached: true,
      stdio: 'ignore',
      shell: true
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- DeckVault-Style GitHub Releases Auto-Updater ----------
function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function checkForUpdates(repoSlug) {
  const currentVersion = app.getVersion();
  const cleanRepo = String(repoSlug || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');

  if (!cleanRepo || !/^[^/\s]+\/[^/\s]+$/.test(cleanRepo)) {
    return { ok: false, currentVersion, error: 'Set a GitHub repo (owner/repo) in Settings → Updates.' };
  }

  try {
    const res = await fetchWithTimeout(`https://api.github.com/repos/${cleanRepo}/releases/latest`, {
      headers: {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'StreamShelf-Updater'
      }
    }, 8000);
    if (!res.ok) {
      return { ok: false, currentVersion, error: `GitHub API returned ${res.status}` };
    }
    const data = await res.json();
    const latestVersion = String(data.tag_name || data.name || '').replace(/^v/i, '');
    const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
    const asset = (data.assets || []).find(a => /\.exe$/i.test(a.name || '')) || null;
    return {
      ok: true,
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseName: data.name || data.tag_name || '',
      releaseNotes: String(data.body || '').slice(0, 1200),
      releaseUrl: data.html_url || '',
      downloadUrl: asset?.browser_download_url || '',
      assetName: asset?.name || ''
    };
  } catch (err) {
    return { ok: false, currentVersion, error: err.message };
  }
}

async function downloadAndInstallUpdate({ downloadUrl, assetName, releaseUrl } = {}) {
  if (!downloadUrl) {
    if (releaseUrl && /^https:\/\//i.test(releaseUrl)) {
      await shell.openExternal(releaseUrl);
      return { ok: true, openedExternal: true };
    }
    return { ok: false, error: 'No installer download URL available.' };
  }

  try {
    const res = await fetchWithTimeout(downloadUrl, {
      headers: { 'User-Agent': 'StreamShelf-Updater' },
      redirect: 'follow'
    }, 120000);
    if (!res.ok || !res.body) {
      return { ok: false, error: `Download failed (${res.status})` };
    }

    const total = Number(res.headers.get('content-length') || 0);
    const safeName = String(assetName || 'StreamShelf-Setup.exe').replace(/[^a-zA-Z0-9._-]/g, '_');
    const destPath = path.join(app.getPath('temp'), safeName);
    const writer = fs.createWriteStream(destPath);
    const reader = res.body.getReader();
    let downloaded = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.length;
      writer.write(Buffer.from(value));
      const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
      mainWindow?.webContents.send('updater:progress', { percent, downloaded, total });
    }

    await new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
      writer.end();
    });

    const openErr = await shell.openPath(destPath);
    if (openErr) return { ok: false, error: openErr };
    return { ok: true, filePath: destPath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

ipcMain.handle('updater:get-version', () => app.getVersion());
ipcMain.handle('updater:check', (_e, repoSlug) => checkForUpdates(repoSlug));
ipcMain.handle('updater:download-install', (_e, payload) => downloadAndInstallUpdate(payload || {}));

// ---------- Live Chat Polls & Predictions ----------
async function fetchChannelPollsAndPredictions(login) {
  if (!login) return { ok: false, poll: null, prediction: null };
  const clean = String(login).toLowerCase().replace(/[^a-z0-9_]/g, '');
  try {
    const q = `
      query($login: String!) {
        user(login: $login) {
          id
          activePoll {
            id
            title
            status
            choices {
              id
              title
              votes { total }
            }
          }
          channel {
            activePredictionEvent {
              id
              title
              status
              outcomes {
                id
                title
                totalPoints
                totalUsers
              }
            }
          }
        }
      }
    `;
    const json = await twitchGql(q, { login: clean }, false);
    const u = json?.data?.user;
    return {
      ok: true,
      poll: u?.activePoll || null,
      prediction: u?.channel?.activePredictionEvent || null
    };
  } catch (err) {
    return { ok: false, error: err.message, poll: null, prediction: null };
  }
}

ipcMain.handle('twitch:polls-predictions', (_e, login) => fetchChannelPollsAndPredictions(login));

// ---------- Discord Rich Presence (Native Windows IPC) ----------
let discordRpcEnabled = false;
let discordSocket = null;
let discordReady = false;
const DISCORD_CLIENT_ID = '1315238451200000000'; // Fallback StreamShelf App ID

function encodeDiscordFrame(op, payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32LE(op, 0);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data]);
}

function ensureDiscordSocket() {
  if (!discordRpcEnabled) return Promise.resolve(null);
  if (discordSocket && !discordSocket.destroyed && discordReady) return Promise.resolve(discordSocket);
  return new Promise((resolve) => {
    try {
      const sock = net.createConnection('\\\\.\\pipe\\discord-ipc-0');
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
      sock.once('connect', () => {
        discordSocket = sock;
        sock.write(encodeDiscordFrame(0, { v: 1, client_id: DISCORD_CLIENT_ID }));
        discordReady = true;
        done(sock);
      });
      sock.once('error', () => {
        discordReady = false;
        discordSocket = null;
        done(null);
      });
      sock.once('close', () => {
        discordReady = false;
        discordSocket = null;
      });
      setTimeout(() => done(null), 1500);
    } catch (_e) {
      resolve(null);
    }
  });
}

async function setDiscordActivity({ details, state, startTimestamp } = {}) {
  if (!discordRpcEnabled) return { ok: false };
  const sock = await ensureDiscordSocket();
  if (!sock) return { ok: false };
  try {
    const activity = {
      details: details || 'Watching on StreamShelf',
      state: state || 'StreamShelf Desktop',
      timestamps: startTimestamp ? { start: Math.floor(startTimestamp / 1000) } : undefined,
      instance: false
    };
    sock.write(encodeDiscordFrame(1, {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity },
      nonce: String(Date.now())
    }));
    return { ok: true };
  } catch (_e) {
    return { ok: false };
  }
}

function clearDiscordActivity() {
  if (!discordSocket || discordSocket.destroyed) return;
  try {
    discordSocket.write(encodeDiscordFrame(1, {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity: null },
      nonce: String(Date.now())
    }));
  } catch (_e) {}
}

ipcMain.handle('discord:set-enabled', (_e, flag) => {
  discordRpcEnabled = Boolean(flag);
  if (!discordRpcEnabled) {
    clearDiscordActivity();
    if (discordSocket) { try { discordSocket.destroy(); } catch (_e) {} discordSocket = null; discordReady = false; }
  }
  return { ok: true, enabled: discordRpcEnabled };
});
ipcMain.handle('discord:set-activity', (_e, payload) => {
  if (!payload || !payload.details) { clearDiscordActivity(); return { ok: true }; }
  return setDiscordActivity(payload);
});

// ---------- Global Media Keys & Hotkey Macros ----------
function registerGlobalHotkeys(enabled) {
  try {
    globalShortcut.unregisterAll();
    if (!enabled) return { ok: true, enabled: false };
    const bindings = [
      ['MediaPlayPause', 'play-pause'],
      ['CommandOrControl+Shift+M', 'mute'],
      ['CommandOrControl+Shift+Right', 'next'],
      ['CommandOrControl+Shift+B', 'boost']
    ];
    for (const [accel, action] of bindings) {
      try {
        globalShortcut.register(accel, () => {
          mainWindow?.webContents.send('hotkey:action', action);
        });
      } catch (_e) {}
    }
    return { ok: true, enabled: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

ipcMain.handle('hotkeys:set-enabled', (_e, flag) => registerGlobalHotkeys(Boolean(flag)));

app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch (_e) {}
  if (discordSocket) { try { discordSocket.destroy(); } catch (_e) {} discordSocket = null; }
});

app.whenReady().then(() => {
  createWindow();
  createTray();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (localServer) { try { localServer.close(); } catch (_e) {} localServer = null; }
  if (tray) { try { tray.destroy(); } catch (_e) {} tray = null; }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

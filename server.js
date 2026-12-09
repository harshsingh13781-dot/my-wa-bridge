const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  initAuthCreds,
  BufferJSON
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json());

const API_KEY = process.env.API_KEY || 'my_secret_wa_key_123';
const PORT = process.env.PORT || 3000;
const SESSION_ID = process.env.WA_SESSION_ID || 'default';
const CPANEL_AUTH_URL = process.env.CPANEL_AUTH_URL || 'https://data.genwin2.info/wa_auth_bridge.php';

let latestQrDataUrl = null;
let connectionStatus = 'starting';
let lastError = null;
let sock = null;
let isStarting = false;
let reconnectTimer = null;

async function callBridge(payload) {
  const res = await fetch(CPANEL_AUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY
    },
    body: JSON.stringify({ ...payload, session_id: SESSION_ID })
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new Error(`Invalid bridge response (${res.status}): ${text.slice(0, 120)}`);
  }
  if (!res.ok || !json.ok) {
    throw new Error(json.error || `Bridge HTTP ${res.status}`);
  }
  return json;
}

async function readAuthRow(keyName) {
  const data = await callBridge({ action: 'get', key_name: keyName });
  if (!data.value) return null;
  return JSON.parse(data.value, BufferJSON.reviver);
}

async function readManyAuthRows(keyNames) {
  if (!keyNames.length) return {};
  const data = await callBridge({ action: 'get_many', key_names: keyNames });
  const items = data.items || {};
  const parsed = {};
  for (const k of Object.keys(items)) {
    if (items[k]) parsed[k] = JSON.parse(items[k], BufferJSON.reviver);
  }
  return parsed;
}

async function writeAuthRow(keyName, valueObj) {
  const serialized = JSON.stringify(valueObj, BufferJSON.replacer);
  await callBridge({ action: 'set', key_name: keyName, key_value: serialized });
}

async function deleteAuthRow(keyName) {
  await callBridge({ action: 'delete', key_name: keyName });
}

async function clearDbSession() {
  await callBridge({ action: 'clear_session' });
}

async function useCpanelDbAuthState() {
  const creds = (await readAuthRow('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const mapKeys = ids.map((id) => `${type}-${id}`);
          const rows = await readManyAuthRows(mapKeys);
          const result = {};
          for (const id of ids) {
            const val = rows[`${type}-${id}`];
            if (val) result[id] = val;
          }
          return result;
        },
        set: async (data) => {
          const batch = {};
          for (const category of Object.keys(data || {})) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const keyName = `${category}-${id}`;
              const value = entries[id];
              if (value) {
                batch[keyName] = JSON.stringify(value, BufferJSON.replacer);
              } else {
                await deleteAuthRow(keyName);
              }
            }
          }
          if (Object.keys(batch).length > 0) {
            await callBridge({ action: 'set_many', items: batch });
          }
        }
      }
    },
    saveCreds: async () => {
      await writeAuthRow('creds', sock?.authState?.creds || creds);
    }
  };
}

function formatJid(phone) {
  let clean = String(phone || '').replace(/[^0-9]/g, '');
  if (clean.length === 10) clean = '91' + clean;
  return clean + '@s.whatsapp.net';
}

function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delayMs);
}

function cleanupOldSocket() {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners('connection.update');
    sock.ev.removeAllListeners('creds.update');
    if (sock.ws && typeof sock.ws.close === 'function') {
      sock.ws.close();
    }
  } catch (_) {}
  sock = null;
}

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;

  try {
    cleanupOldSocket();
    connectionStatus = 'starting';

    const { state, saveCreds } = await useCpanelDbAuthState();

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (_) {
      version = undefined;
    }

    const newSock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      markOnlineOnConnect: false
    });

    sock = newSock;

    newSock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (e) {
        console.error('Save creds bridge error:', e.message);
      }
    });

    newSock.ev.on('connection.update', async (update) => {
      if (sock !== newSock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          latestQrDataUrl = await QRCode.toDataURL(qr);
          connectionStatus = 'qr_ready';
          console.log('QR ready');
        } catch (qErr) {
          lastError = 'QR render error: ' + qErr.message;
        }
      }

      if (connection === 'open') {
        latestQrDataUrl = null;
        connectionStatus = 'connected';
        lastError = null;
        try {
          await saveCreds();
        } catch (_) {}
        console.log('WhatsApp connected & saved in cPanel MySQL');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || 'Connection closed';
        lastError = `${statusCode || 'unknown'}: ${errMsg}`;
        console.log('WhatsApp closed:', lastError);

        if (statusCode === DisconnectReason.loggedOut) {
          connectionStatus = 'logged_out';
          latestQrDataUrl = null;
          await clearDbSession().catch(() => {});
          scheduleReconnect(5000);
          return;
        }

        connectionStatus = 'disconnected';
        scheduleReconnect(4000);
      }
    });
  } catch (err) {
    lastError = 'Bridge/Start error: ' + err.message;
    connectionStatus = 'disconnected';
    console.error(lastError);
    scheduleReconnect(6000);
  } finally {
    isStarting = false;
  }
}

setInterval(() => {
  if (!isStarting && connectionStatus !== 'connected' && connectionStatus !== 'qr_ready') {
    startWhatsApp();
  }
}, 45000);

function checkAuth(req, res, next) {
  if (req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  next();
}

app.get('/qr-page', (req, res) => {
  if (req.query.key !== API_KEY) return res.status(401).send('Invalid Key');
  if (connectionStatus === 'connected') {
    return res.send('<div style="font-family:sans-serif;text-align:center;padding:20px;color:#10b981;"><h3>✅ WhatsApp Connected!</h3><p>Session cPanel MySQL mein safe hai.</p></div>');
  }
  if (latestQrDataUrl) {
    return res.send(`<div style="font-family:sans-serif;text-align:center;padding:20px;"><h3>Scan WhatsApp QR</h3><img src="${latestQrDataUrl}" style="width:240px;height:240px;border-radius:12px;"/><p>WhatsApp > Linked Devices > Link a Device</p><button onclick="location.reload()" style="margin-top:8px;padding:6px 14px;border-radius:8px;border:1px solid #ccc;cursor:pointer;">Refresh</button></div>`);
  }
  return res.send(`<div style="font-family:sans-serif;text-align:center;padding:20px;">⏳ Status: <b>${connectionStatus}</b><br><small style="color:#b91c1c;">${lastError ? 'Error: ' + lastError : ''}</small><br><button onclick="location.reload()" style="margin-top:10px;padding:6px 14px;border-radius:8px;border:1px solid #ccc;cursor:pointer;">Refresh Now</button></div>`);
});

app.get('/status', checkAuth, async (req, res) => {
  let dbOk = false;
  try {
    const ping = await callBridge({ action: 'ping' });
    dbOk = Boolean(ping.ok);
  } catch (e) {
    lastError = 'Bridge ping failed: ' + e.message;
  }
  res.json({
    ok: connectionStatus === 'connected',
    status: connectionStatus,
    dbConnected: dbOk,
    sessionId: SESSION_ID,
    hasQr: Boolean(latestQrDataUrl),
    error: lastError
  });
});

app.post('/send-text', checkAuth, async (req, res) => {
  try {
    if (connectionStatus !== 'connected' || !sock) {
      return res.status(400).json({ ok: false, error: 'WhatsApp not connected (' + connectionStatus + ')' });
    }
    const { phone, message } = req.body;
    await sock.sendMessage(formatJid(phone), { text: message });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/send-image', checkAuth, async (req, res) => {
  try {
    if (connectionStatus !== 'connected' || !sock) {
      return res.status(400).json({ ok: false, error: 'WhatsApp not connected (' + connectionStatus + ')' });
    }
    const { phone, imageUrl, caption } = req.body;
    await sock.sendMessage(formatJid(phone), {
      image: { url: imageUrl },
      caption: caption || ''
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log('WA Bridge running on port', PORT);
  startWhatsApp();
});
async function callBridge(payload) {
  const res = await fetch(CPANEL_AUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY
    },
    body: JSON.stringify({ ...payload, session_id: SESSION_ID, api_key: API_KEY })
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new Error(`Invalid bridge response (${res.status}): ${text.slice(0, 120)}`);
  }
  if (!res.ok || !json.ok) {
    throw new Error(json.error || `Bridge HTTP ${res.status}`);
  }
  return json;
}

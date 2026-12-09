const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const mysql = require('mysql2/promise');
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

const DB_CONFIG = {
  host: process.env.DB_HOST || 'xo.india.ke',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'genwin22_data',
  password: process.env.DB_PASSWORD || 'genwin22_data',
  database: process.env.DB_NAME || 'genwin22_data',
  waitForConnections: true,
  connectionLimit: 6,
  queueLimit: 0,
  connectTimeout: 15000
};

const pool = mysql.createPool(DB_CONFIG);

let latestQrDataUrl = null;
let connectionStatus = 'starting';
let lastError = null;
let sock = null;
let isStarting = false;
let reconnectTimer = null;

async function ensureAuthTable() {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS \`wa_baileys_auth\` (
      \`session_id\` varchar(64) NOT NULL DEFAULT 'default',
      \`key_name\` varchar(191) NOT NULL,
      \`key_value\` longtext NOT NULL,
      \`updated_at\` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (\`session_id\`, \`key_name\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

async function readAuthRow(keyName) {
  const [rows] = await pool.execute(
    'SELECT `key_value` FROM `wa_baileys_auth` WHERE `session_id` = ? AND `key_name` = ? LIMIT 1',
    [SESSION_ID, keyName]
  );
  if (!rows.length || !rows[0].key_value) return null;
  return JSON.parse(rows[0].key_value, BufferJSON.reviver);
}

async function writeAuthRow(keyName, valueObj) {
  const serialized = JSON.stringify(valueObj, BufferJSON.replacer);
  await pool.execute(
    `INSERT INTO \`wa_baileys_auth\` (\`session_id\`, \`key_name\`, \`key_value\`)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE \`key_value\` = VALUES(\`key_value\`)`,
    [SESSION_ID, keyName, serialized]
  );
}

async function deleteAuthRow(keyName) {
  await pool.execute(
    'DELETE FROM `wa_baileys_auth` WHERE `session_id` = ? AND `key_name` = ?',
    [SESSION_ID, keyName]
  );
}

async function clearDbSession() {
  await pool.execute(
    'DELETE FROM `wa_baileys_auth` WHERE `session_id` = ?',
    [SESSION_ID]
  );
}

async function useMySqlAuthState() {
  await ensureAuthTable();
  const creds = (await readAuthRow('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            const val = await readAuthRow(`${type}-${id}`);
            if (val) {
              data[id] = val;
            }
          }
          return data;
        },
        set: async (data) => {
          for (const category of Object.keys(data || {})) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const keyName = `${category}-${id}`;
              const value = entries[id];
              if (value) {
                await writeAuthRow(keyName, value);
              } else {
                await deleteAuthRow(keyName);
              }
            }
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

    const { state, saveCreds } = await useMySqlAuthState();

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
        console.error('Save creds DB error:', e.message);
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
        console.log('WhatsApp connected & saved in MySQL');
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
    lastError = 'MySQL/Start error: ' + err.message;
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
    return res.send('<div style="font-family:sans-serif;text-align:center;padding:20px;color:#10b981;"><h3>✅ WhatsApp Connected!</h3><p>Session MySQL mein safe hai.</p></div>');
  }
  if (latestQrDataUrl) {
    return res.send(`<div style="font-family:sans-serif;text-align:center;padding:20px;"><h3>Scan WhatsApp QR</h3><img src="${latestQrDataUrl}" style="width:240px;height:240px;border-radius:12px;"/><p>WhatsApp > Linked Devices > Link a Device</p><button onclick="location.reload()" style="margin-top:8px;padding:6px 14px;border-radius:8px;border:1px solid #ccc;cursor:pointer;">Refresh</button></div>`);
  }
  return res.send(`<div style="font-family:sans-serif;text-align:center;padding:20px;">⏳ Status: <b>${connectionStatus}</b><br><small style="color:#b91c1c;">${lastError ? 'Error: ' + lastError : ''}</small><br><button onclick="location.reload()" style="margin-top:10px;padding:6px 14px;border-radius:8px;border:1px solid #ccc;cursor:pointer;">Refresh Now</button></div>`);
});

app.get('/status', checkAuth, async (req, res) => {
  let dbOk = false;
  try {
    await pool.query('SELECT 1');
    dbOk = true;
  } catch (e) {
    lastError = 'DB ping failed: ' + e.message;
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

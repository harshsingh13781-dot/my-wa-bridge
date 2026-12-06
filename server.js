const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json());

const API_KEY = process.env.API_KEY || 'my_secret_wa_key_123';
const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.join(__dirname, 'auth_session');

let latestQrDataUrl = null;
let connectionStatus = 'starting';
let lastError = null;
let sock = null;
let isStarting = false;

function formatJid(phone) {
  let clean = String(phone || '').replace(/[^0-9]/g, '');
  if (clean.length === 10) clean = '91' + clean;
  return clean + '@s.whatsapp.net';
}

function clearAuthSession() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (e) {
    console.error('Auth clear error:', e.message);
  }
}

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;

  try {
    connectionStatus = 'starting';
    lastError = null;

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (_) {
      version = undefined;
    }

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          latestQrDataUrl = await QRCode.toDataURL(qr);
          connectionStatus = 'qr_ready';
          lastError = null;
          console.log('QR ready');
        } catch (qErr) {
          lastError = 'QR render error: ' + qErr.message;
          console.error(lastError);
        }
      }

      if (connection === 'open') {
        latestQrDataUrl = null;
        connectionStatus = 'connected';
        lastError = null;
        console.log('WhatsApp connected');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || 'Connection closed';
        lastError = `${statusCode || 'unknown'}: ${errMsg}`;
        connectionStatus = 'disconnected';
        console.log('WhatsApp closed:', lastError);

        if (statusCode === DisconnectReason.connectionFailure || statusCode === 405) {
          clearAuthSession();
          latestQrDataUrl = null;
        }

        if (statusCode !== DisconnectReason.loggedOut) {
          setTimeout(() => {
            isStarting = false;
            startWhatsApp();
          }, 3000);
          return;
        } else {
          clearAuthSession();
          latestQrDataUrl = null;
          connectionStatus = 'logged_out';
        }
      }
    });
  } catch (err) {
    lastError = 'Start error: ' + err.message;
    connectionStatus = 'disconnected';
    console.error(lastError);
    setTimeout(() => {
      isStarting = false;
      startWhatsApp();
    }, 4000);
    return;
  }

  isStarting = false;
}

function checkAuth(req, res, next) {
  if (req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  next();
}

app.get('/qr-page', (req, res) => {
  if (req.query.key !== API_KEY) return res.status(401).send('Invalid Key');
  if (connectionStatus === 'connected') {
    return res.send('<div style="font-family:sans-serif;text-align:center;padding:20px;color:#10b981;"><h3>✅ WhatsApp Connected!</h3><p>Ab aapke CRM se direct messages jayenge.</p></div>');
  }
  if (latestQrDataUrl) {
    return res.send(`<div style="font-family:sans-serif;text-align:center;padding:20px;"><h3>Scan WhatsApp QR</h3><img src="${latestQrDataUrl}" style="width:240px;height:240px;border-radius:12px;"/><p>WhatsApp > Linked Devices > Link a Device</p><button onclick="location.reload()" style="margin-top:8px;padding:6px 14px;border-radius:8px;border:1px solid #ccc;cursor:pointer;">Refresh</button></div>`);
  }
  return res.send(`<div style="font-family:sans-serif;text-align:center;padding:20px;">⏳ Status: <b>${connectionStatus}</b> — QR generate ho raha hai...<br><small style="color:#b91c1c;">${lastError ? 'Error: ' + lastError : ''}</small><br><button onclick="location.reload()" style="margin-top:10px;padding:6px 14px;border-radius:8px;border:1px solid #ccc;cursor:pointer;">Refresh Now</button></div>`);
});

app.get('/status', checkAuth, (req, res) => {
  res.json({
    ok: connectionStatus === 'connected',
    status: connectionStatus,
    hasQr: Boolean(latestQrDataUrl),
    error: lastError
  });
});

app.post('/send-text', checkAuth, async (req, res) => {
  try {
    if (connectionStatus !== 'connected') {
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
    if (connectionStatus !== 'connected') {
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

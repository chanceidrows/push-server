const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const admin = require('firebase-admin');

const app = express();

// چالاککردنی CORS بە تەواوی بۆ هەموو داواکارییەکان (لەوانەش 127.0.0.1 و دۆمەینە جیاوازەکان)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-sms-secret'],
  optionsSuccessStatus: 200
}));
app.options('*', cors());

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

const DB_URL = process.env.FIREBASE_DB_URL || 'https://prsyar-w-xalat-default-rtdb.firebaseio.com';
const SMS_WEBHOOK_SECRET = process.env.SMS_WEBHOOK_SECRET || 'BZANA_SMS_SECRET_2026';

const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || '';
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'XALAT@app2027';

if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@xalat.app',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

let firebaseAdminReady = false;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: DB_URL
    });
    firebaseAdminReady = true;
  }
} catch (err) {
  console.error('Firebase Admin init warning:', err.message);
}

async function fbGet(path) {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const res = await fetch(`${DB_URL}/${clean}.json`);
  if (!res.ok) throw new Error(`Firebase GET failed: ${res.status}`);
  return await res.json();
}

async function fbPatch(path, data) {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const res = await fetch(`${DB_URL}/${clean}.json`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error(`Firebase PATCH failed: ${res.status}`);
  return await res.json();
}

async function fbSet(path, data) {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const res = await fetch(`${DB_URL}/${clean}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error(`Firebase PUT failed: ${res.status}`);
  return await res.json();
}

const MAX_HEARTS = 10;

function normalizeDigits(str = '') {
  const map = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
    '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
    '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
  };
  return String(str).replace(/[٠-٩۰-۹]/g, d => map[d] || d);
}

function normalizePhone(phone = '') {
  const digits = normalizeDigits(phone).replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function parseCarrierSms(rawText = '', sender = '') {
  const text = normalizeDigits(rawText);
  const lower = text.toLowerCase();
  const senderLower = String(sender).toLowerCase();

  let carrier = 'unknown';
  if (senderLower.includes('asia') || lower.includes('asiacell') || lower.includes('ئاسیا') || lower.includes('آسيا')) {
    carrier = 'asiacell';
  } else if (senderLower.includes('korek') || lower.includes('korek') || lower.includes('کۆڕەک') || lower.includes('كورك')) {
    carrier = 'korek';
  }

  let amount = 0;
  const amountPatterns = [
    /(?:amount|received|transferred|credit|بڕی|مبلغ|تم استلام|تم تحويل|وەرگرتنی|نێردراو)\s*[:\-]?\s*([\d,\.]+)/i,
    /([\d,]{4,7})\s*(?:iqd|dinar|دینار|دينار)/i,
    /\b(1000|1,000|2500|2,500|3000|3,000|4000|4,000|4500|4,500|7500|7,500|8000|8,000)\b/
  ];

  for (const pattern of amountPatterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const parsed = parseInt(match[1].replace(/[,\.]/g, ''), 10);
      if (parsed >= 500) {
        amount = parsed;
        break;
      }
    }
  }

  let senderPhone = '';
  const phoneMatch = text.match(/(?:\+?964|0)?(7[578]\d{8})/);
  if (phoneMatch && phoneMatch[1]) {
    senderPhone = phoneMatch[1];
  }

  let txId = '';
  const txMatch = text.match(/(?:id|ref|transaction|trans|کۆد|ژمارەی پرۆسە|رقم العملية)\s*[:\-#]?\s*([A-Za-z0-9\-]{5,30})/i);
  if (txMatch && txMatch[1]) {
    txId = txMatch[1];
  }

  return { carrier, amount, senderPhone, txId, normalizedText: text };
}

async function findUserKeyAndRecord(userIdOrPhone) {
  const usersObj = (await fbGet('users')) || {};
  if (!userIdOrPhone) return null;

  if (usersObj[userIdOrPhone]) {
    return { key: userIdOrPhone, user: usersObj[userIdOrPhone] };
  }

  const targetLower = String(userIdOrPhone).toLowerCase();
  for (const [k, u] of Object.entries(usersObj)) {
    if (u && u.id && String(u.id).toLowerCase() === targetLower) {
      return { key: k, user: u };
    }
  }
  return null;
}

app.get('/', (req, res) => {
  res.status(200).json({
    status: 'OK',
    service: 'Xalat SMS & Push Server',
    timestamp: new Date().toISOString()
  });
});

// WhatsApp Cloud API Webhook Verification (GET)
app.get('/whatsapp-webhooks', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === WHATSAPP_VERIFY_TOKEN) {
    console.log('WhatsApp webhook verified successfully');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// WhatsApp Cloud API Incoming Events (POST)
app.post('/whatsapp-webhooks', async (req, res) => {
  try {
    console.log('Incoming WhatsApp webhook event:', JSON.stringify(req.body));
    return res.status(200).send('EVENT_RECEIVED');
  } catch (err) {
    console.error('[WHATSAPP WEBHOOK ERROR]', err);
    return res.sendStatus(500);
  }
});

async function handleIncomingSms(req, res) {
  try {
    const providedSecret = req.headers['x-sms-secret'] || req.query.secret || req.body?.secret;
    if (process.env.ENFORCE_SMS_SECRET === 'true' && providedSecret !== SMS_WEBHOOK_SECRET) {
      return res.status(401).json({ ok: false, error: 'Unauthorized SMS webhook secret' });
    }

    const body = req.body || {};
    const msg = body.msg || body.message || body.text || body.key || '';
    const from = body.from || body.sender || body.address || '';
    const time = body.time || body.timestamp || new Date().toISOString();

    if (!msg || String(msg).trim().length < 4 || String(msg).includes('{msg}')) {
      return res.status(200).json({ ok: true, test: true, message: 'SMS Webhook connected successfully' });
    }

    const parsed = parseCarrierSms(msg, from);
    const smsLogId = `sms_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    await fbSet(`sms_logs/${smsLogId}`, {
      id: smsLogId,
      from,
      msg,
      time,
      parsed,
      matched: false,
      createdAt: Date.now()
    });

    const [snakeReqs, camelReqs] = await Promise.all([
      fbGet('heart_requests'),
      fbGet('heartRequests')
    ]);

    const combined = [];
    for (const [id, r] of Object.entries(snakeReqs || {})) {
      if (r) combined.push({ ...r, id: r.id || id, _collection: 'heart_requests' });
    }
    for (const [id, r] of Object.entries(camelReqs || {})) {
      if (r) combined.push({ ...r, id: r.id || id, _collection: 'heartRequests' });
    }

    const pendingList = combined.filter(r => {
      const isPending = r.status === 'pending' || r.status === 'چاوەڕوانە';
      const isMobile = !r.paymentCategory || r.paymentCategory === 'mobile_balance';
      return isPending && isMobile;
    });

    let matchedRequest = null;

    if (parsed.amount > 0) {
      if (parsed.senderPhone) {
        matchedRequest = pendingList.find(r => {
          const reqPhone = normalizePhone(r.senderPhone || r.senderUserPhone || r.phone || '');
          const reqAmount = Number(r.price || r.amount || 0);
          return reqAmount === parsed.amount && reqPhone && reqPhone === parsed.senderPhone;
        });
      }

      if (!matchedRequest) {
        const thirtyMinsAgo = Date.now() - 30 * 60 * 1000;
        const candidates = pendingList
          .filter(r => {
            const reqAmount = Number(r.price || r.amount || 0);
            const ts = Number(r.createdAt || r.timestamp || 0);
            const sameAmount = reqAmount === parsed.amount;
            const recent = ts >= thirtyMinsAgo;
            const sameCarrier =
              parsed.carrier === 'unknown' ||
              !r.carrier ||
              String(r.carrier).toLowerCase() === parsed.carrier;
            return sameAmount && recent && sameCarrier;
          })
          .sort((a, b) => (a.createdAt || a.timestamp || 0) - (b.createdAt || b.timestamp || 0));

        if (candidates.length === 1) {
          matchedRequest = candidates[0];
        }
      }
    }

    if (matchedRequest) {
      const lookupId = matchedRequest.targetUserPhone || matchedRequest.targetUserId || matchedRequest.userId;
      const found = await findUserKeyAndRecord(lookupId);
      if (found) {
        const currentHearts = Number(found.user.hearts || 0);
        const addHearts = Number(matchedRequest.hearts || 0);
        const newHearts = Math.min(MAX_HEARTS, currentHearts + addHearts);

        await fbPatch(`users/${found.key}`, {
          hearts: newHearts,
          updatedAt: Date.now()
        });

        const approvedStatus = matchedRequest._collection === 'heartRequests' ? 'پەسەندکرا' : 'approved';
        await fbPatch(`${matchedRequest._collection}/${matchedRequest.id}`, {
          status: approvedStatus,
          autoVerifiedBySms: true,
          smsLogId,
          approvedAt: Date.now(),
          adminNote: `پشتڕاستکرایەوە بە شێوەی خۆکار لە ڕێگەی SMS (${parsed.carrier.toUpperCase()})`
        });

        await fbPatch(`sms_logs/${smsLogId}`, {
          matched: true,
          matchedRequestId: matchedRequest.id,
          matchedUserId: found.user.id || found.key
        });

        const logId = `log_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        await fbSet(`logs/${logId}`, {
          id: logId,
          type: 'heart_approve',
          message: `${addHearts} دڵی سوور بە خۆکار لە ڕێگەی SMS زیادکرا بۆ ${found.user.name || found.key}`,
          userId: found.user.id || found.key,
          userName: found.user.name || '-',
          timestamp: Date.now()
        });

        return res.status(200).json({
          ok: true,
          matched: true,
          requestId: matchedRequest.id,
          userId: found.user.id || found.key,
          newHearts
        });
      }
    }

    return res.status(200).json({
      ok: true,
      matched: false,
      smsLogId,
      parsed
    });
  } catch (error) {
    console.error('[SMS WEBHOOK ERROR]', error);
    return res.status(500).json({ ok: false, error: error.message });
  }
}

app.post('/', handleIncomingSms);
app.post('/sms-webhook', handleIncomingSms);

app.post('/send-push', async (req, res) => {
  try {
    const { tokens, subscriptions, title, body, data } = req.body || {};

    if (Array.isArray(subscriptions) && subscriptions.length > 0) {
      const payload = JSON.stringify({ title: title || 'خەڵات', body: body || '', data: data || {} });
      const results = await Promise.allSettled(
        subscriptions.map(sub => webpush.sendNotification(sub, payload))
      );
      const sent = results.filter(r => r.status === 'fulfilled').length;
      return res.status(200).json({ ok: true, sent, total: subscriptions.length });
    }

    if (firebaseAdminReady && Array.isArray(tokens) && tokens.length > 0) {
      const response = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: { title: title || 'خەڵات', body: body || '' },
        data: data || {}
      });
      return res.status(200).json({ ok: true, successCount: response.successCount, failureCount: response.failureCount });
    }

    return res.status(200).json({ ok: true, message: 'No active push targets or service account configured' });
  } catch (err) {
    console.error('[SEND PUSH ERROR]', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// تێبینی زۆر گرنگ: لە کۆنسۆڵەکەتدا داواکارییەک بۆ /send-otp دەکرا بۆ گەڕاندنەوەی وشەی نهێنی
app.post('/api/send-otp', async (req, res) => {
  try {
    const { phone, email, target, code, type } = req.body || {};
    console.log('OTP Request received:', { phone, email, target, type });
    return res.status(200).json({
      ok: true,
      message: 'OTP endpoint reached successfully'
    });
  } catch (err) {
    console.error('[SEND OTP ERROR]', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
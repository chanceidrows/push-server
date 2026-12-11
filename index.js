const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const admin = require('firebase-admin');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

const DB_URL = process.env.FIREBASE_DB_URL || 'https://prsyar-w-xalat-default-rtdb.firebaseio.com';
const SMS_WEBHOOK_SECRET = process.env.SMS_WEBHOOK_SECRET || 'BZANA_SMS_SECRET_2026';

// Initialize Web Push VAPID if env vars are present
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@prsyar-w-xalat.app',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

// Initialize Firebase Admin safely (only when service account JSON is set)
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

// Helper functions for Firebase Realtime Database via REST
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

// گۆڕینی ژمارە کوردی و عەرەبییەکان بۆ ئینگلیزی
function normalizeDigits(str = '') {
  const map = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
    '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
    '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
  };
  return String(str).replace(/[٠-٩۰-۹]/g, d => map[d] || d);
}

// ڕێکخستنی ژمارەی مۆبایلی عێراقی بۆ ١٠ ژمارەی کۆتایی
function normalizePhone(phone = '') {
  const digits = normalizeDigits(phone).replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

// شیکردنەوەی نامەی SMSی ئاسیاسێڵ و کۆڕەک بۆ دۆزینەوەی بڕی باڵانس و ژمارەی نێرەر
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

  // دۆزینەوەی بڕی باڵانسی گواستراوە (1000, 2500, 4000, 7500 دینار)
  let amount = 0;
  const amountPatterns = [
    /(?:amount|received|transferred|credit|بڕی|مبلغ|تم استلام|تم تحويل|وەرگرتنی|نێردراو)\s*[:\-]?\s*([\d,\.]+)/i,
    /([\d,]{4,7})\s*(?:iqd|dinar|دینار|دينار)/i,
    /\b(1000|1,000|2500|2,500|4000|4,000|7500|7,500)\b/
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

  // دۆزینەوەی ژمارەی نێرەری باڵانس (077..., 075..., 96477..., 96475...)
  let senderPhone = '';
  const phoneMatch = text.match(/(?:\+?964|0)?(7[578]\d{8})/);
  if (phoneMatch && phoneMatch[1]) {
    senderPhone = phoneMatch[1];
  }

  // دۆزینەوەی ژمارەی پرۆسە / کۆد ئەگەر هەبوو
  let txId = '';
  const txMatch = text.match(/(?:id|ref|transaction|trans|کۆد|ژمارەی پرۆسە|رقم العملية)\s*[:\-#]?\s*([A-Za-z0-9\-]{5,30})/i);
  if (txMatch && txMatch[1]) {
    txId = txMatch[1];
  }

  return { carrier, amount, senderPhone, txId, normalizedText: text };
}

// پشکنینی کارکردنی سێرڤەر
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'OK',
    service: 'Bzana u Xalat SMS & Push Server',
    timestamp: new Date().toISOString()
  });
});

// وەرگرتن و خوێندنەوەی نامەکانی SMS Forwarder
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

    console.log('[SMS RECEIVED]', { from, time, msg });

    // ئەگەر نامەی تاقیکردنەوە (Test send) بوو، راستەوخۆ وەڵامی سەرکەوتوو بدەرەوە
    if (!msg || String(msg).trim().length < 4 || String(msg).includes('{msg}')) {
      return res.status(200).json({ ok: true, test: true, message: 'SMS Webhook connected successfully' });
    }

    const parsed = parseCarrierSms(msg, from);
    const smsLogId = `sms_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    // تۆمارکردنی هەموو نامەیەک لە Firebase بۆ چاودێری ئەدمین
    await fbSet(`sms_logs/${smsLogId}`, {
      id: smsLogId,
      from,
      msg,
      time,
      parsed,
      matched: false,
      createdAt: Date.now()
    });

    // گەڕان بەدوای داواکاری کڕینی دڵ کە چاوەڕێی باڵانسە
    const requests = (await fbGet('heart_requests')) || {};
    const pendingList = Object.values(requests).filter(
      r => r && r.status === 'pending' && r.paymentCategory === 'mobile_balance'
    );

    let matchedRequest = null;

    if (parsed.amount > 0) {
      // ١. پشکنین بە بڕی پارە + ژمارەی مۆبایلی نێرەر
      if (parsed.senderPhone) {
        matchedRequest = pendingList.find(r => {
          const reqPhone = normalizePhone(r.senderPhone || r.phone || '');
          return Number(r.price) === parsed.amount && reqPhone && reqPhone === parsed.senderPhone;
        });
      }

      // ٢. پشکنینی یەدەگ: ئەگەر ژمارە لە ناو SMS نەبوو، تەنیا یەک داواکاری لە ٣٠ خولەکی ڕابردوودا هەبێت بە هەمان بڕ
      if (!matchedRequest) {
        const thirtyMinsAgo = Date.now() - 30 * 60 * 1000;
        const candidates = pendingList
          .filter(r => {
            const sameAmount = Number(r.price) === parsed.amount;
            const recent = Number(r.createdAt || 0) >= thirtyMinsAgo;
            const sameCarrier =
              parsed.carrier === 'unknown' ||
              !r.carrier ||
              String(r.carrier).toLowerCase() === parsed.carrier;
            return sameAmount && recent && sameCarrier;
          })
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        if (candidates.length === 1) {
          matchedRequest = candidates[0];
        }
      }
    }

    if (matchedRequest) {
      const user = await fbGet(`users/${matchedRequest.userId}`);
      if (user) {
        const currentHearts = Number(user.hearts || 0);
        const addHearts = Number(matchedRequest.hearts || 0);
        const newHearts = Math.min(MAX_HEARTS, currentHearts + addHearts);

        await fbPatch(`users/${matchedRequest.userId}`, {
          hearts: newHearts,
          updatedAt: Date.now()
        });

        await fbPatch(`heart_requests/${matchedRequest.id}`, {
          status: 'approved',
          autoVerifiedBySms: true,
          smsLogId,
          approvedAt: Date.now(),
          adminNote: `پشتڕاستکرایەوە بە شێوەی خۆکار لە ڕێگەی SMS (${parsed.carrier.toUpperCase()})`
        });

        await fbPatch(`sms_logs/${smsLogId}`, {
          matched: true,
          matchedRequestId: matchedRequest.id,
          matchedUserId: matchedRequest.userId
        });

        console.log('[AUTO-APPROVED]', matchedRequest.id, 'User:', matchedRequest.userId);
        return res.status(200).json({
          ok: true,
          matched: true,
          requestId: matchedRequest.id,
          userId: matchedRequest.userId,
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

// هەردوو ڕێگەکە کراوەن بۆ ئەوەی هیچ هەڵەیەکی Cannot POST ڕوونەدات
app.post('/', handleIncomingSms);
app.post('/sms-webhook', handleIncomingSms);

// ناردنی نۆتیفیکەیشنی گشتی (FCM یان Web Push)
app.post('/send-push', async (req, res) => {
  try {
    const { tokens, subscriptions, title, body, data } = req.body || {};

    if (Array.isArray(subscriptions) && subscriptions.length > 0) {
      const payload = JSON.stringify({ title: title || 'بزانە و خەڵات وەربگرە', body: body || '', data: data || {} });
      const results = await Promise.allSettled(
        subscriptions.map(sub => webpush.sendNotification(sub, payload))
      );
      const sent = results.filter(r => r.status === 'fulfilled').length;
      return res.status(200).json({ ok: true, sent, total: subscriptions.length });
    }

    if (firebaseAdminReady && Array.isArray(tokens) && tokens.length > 0) {
      const response = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: { title: title || 'بزانە و خەڵات وەربگرە', body: body || '' },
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

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

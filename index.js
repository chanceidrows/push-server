const express = require('express');
const webpush = require('web-push');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// کلیلەکانی VAPID لێرە دابنێ
const vapidKeys = {
  publicKey: process.env.VAPID_PUBLIC_KEY || 'BEHUENMHfssQMmFLH2w7fr0CdV-VIkt0RLmp1xy-xgCUMl96CupiyQ3B41LJM1vx_ycqwYM14F8_q9EqUumufEk',
  privateKey: process.env.VAPID_PRIVATE_KEY || '3TL9stxavrUgVkQPcLhA84-e4M4gHb54g2QuvshSSbM'
};

webpush.setVapidDetails(
  'mailto:idrowscenter@gmail.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

app.get('/', (req, res) => {
  res.send('Push Server is running!');
});

app.post('/send-notification', (req, res) => {
  const { subscription, payload } = req.body;

  if (!subscription) {
    return res.status(400).json({ error: 'Subscription is required' });
  }

  const notificationPayload = typeof payload === 'string' ? payload : JSON.stringify(payload);

  webpush.sendNotification(subscription, notificationPayload)
    .then(() => res.status(200).json({ success: true, message: 'Notification sent' }))
    .catch(err => {
      console.error('Error sending notification:', err);
      res.status(500).json({ success: false, error: err.message });
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

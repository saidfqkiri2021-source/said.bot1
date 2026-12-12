const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const http = require('http');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let qrCodeData = '';
let connectionStatus = 'disconnected';
let clientPhoneNumber = '';
let sock = null;

const downloadsDir = path.join(__dirname, 'downloads');
if (!fs.existsSync(downloadsDir)) {
    fs.mkdirSync(downloadsDir, { recursive: true });
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth_info'));
    
    sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: true
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            qrCodeData = qr;
            connectionStatus = 'qr_ready';
        }
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            connectionStatus = 'disconnected';
            if (shouldReconnect) startBot();
        } else if (connection === 'open') {
            connectionStatus = 'connected';
            qrCodeData = '';
            if (sock.user && sock.user.id) {
                clientPhoneNumber = sock.user.id.split(':')[0];
            }
            console.log('✅ Bot connected successfully!');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const m = messages[0];
        if (!m.message || m.key.fromMe) return;

        const remoteJid = m.key.remoteJid;
        const msgText = m.message.conversation || m.message.extendedTextMessage?.text || '';

        // 1. أمر التطبيقات .apk أو /apk
        if (msgText.startsWith('.apk ') || msgText.startsWith('/apk ')) {
            const appName = msgText.slice(5).trim();
            if (!appName) {
                await sock.sendMessage(remoteJid, { text: '❌ اكتب اسم التطبيق. مثال: .apk whatsapp أو /apk facebook' });
                return;
            }

            await sock.sendMessage(remoteJid, { text: `⏳ جاري البحث عن تطبيق *${appName}* وجلب روابط التحميل المباشرة...` });

            await sock.sendMessage(remoteJid, { 
                text: `✅ التطبيق المطلوب: *${appName}*\n\n📥 روابط التحميل المباشر (تعمل مع *6):\n1️⃣ https://en.uptodown.com/android/search/${encodeURIComponent(appName)}\n2️⃣ https://apkpure.com/search?q=${encodeURIComponent(appName)}` 
            });
        }

        // 2. أمر يوتيوب .yt أو /yt
        else if (msgText.startsWith('.yt ') || msgText.startsWith('/yt ')) {
            const query = msgText.slice(4).trim();
            if (!query) {
                await sock.sendMessage(remoteJid, { text: '❌ اكتب عنوان الفيديو. مثال: .yt قرآن كريم' });
                return;
            }

            await sock.sendMessage(remoteJid, { text: `🎥 تم جلب رابط البحث لفيديو: *${query}*` });

            await sock.sendMessage(remoteJid, { 
                text: `🎬 رابط مشاهدة وتحميل يوتيوب المباشر:\nhttps://www.youtube.com/results?search_query=${encodeURIComponent(query)}` 
            });
        }

        // 3. مساعدة .help
        else if (msgText === '.help' || msgText === '/help') {
            await sock.sendMessage(remoteJid, { 
                text: "🤖 *أوامر بوت واتساب (*6):*\n\n1️⃣ لتحميل التطبيقات:\n.apk اسم_التطبيق  أو  /apk اسم_التطبيق\n\n2️⃣ للبحث في يوتيوب:\n.yt عنوان_الفيديو  أو  /yt عنوان_الفيديو" 
            });
        }
    });
}

app.get('/', (req, res) => {
    res.send(`<h1>WhatsApp *6 Bot is Running!</h1><p>Status: ${connectionStatus}</p><p>Phone: ${clientPhoneNumber}</p>`);
});

server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    startBot();
});
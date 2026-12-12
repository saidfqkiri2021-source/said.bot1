const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const http = require('http');
const path = require('path');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let connectionStatus = 'disconnected';
let clientPhoneNumber = '';
let pairingCodeText = '⏳ جاري الاتصال بسيرفرات واتساب (انتظر قليلاً لتوليد الكود)...';
let sock = null;
let hasRequestedCode = false;

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth_info'));
    
    sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS("Chrome")
    });

    sock.ev.on('creds.update', saveCreds);

    // طلب الكود بعد 12 ثانية لتستقر شبكة السيرفر في Render وتتفادى خطأ الاتصال
    if (!sock.authState.creds.registered && !hasRequestedCode) {
        hasRequestedCode = true;
        const phoneNumber = process.env.PHONE_NUMBER;
        
        if (phoneNumber) {
            setTimeout(async () => {
                try {
                    console.log(`\n⏳ جاري طلب كود الاقتران للرقم: ${phoneNumber} ...`);
                    let code = await sock.requestPairingCode(phoneNumber.trim());
                    code = code?.match(/.{1,4}/g)?.join("-") || code;
                    pairingCodeText = code;
                    console.log(`\n========================================`);
                    console.log(`🔑 كود الربط الثابت الخاص بك هو: ${code}`);
                    console.log(`========================================\n`);
                } catch (e) {
                    console.error('خطأ أثناء طلب كود الاقتران:', e.message);
                    pairingCodeText = '❌ حدث خطأ في الاتصال، قم بإعادة تشغيل السيرفر (Manual Deploy)';
                    hasRequestedCode = false; 
                }
            }, 12000); // 12 ثانية انتظار دقيقة
        } else {
            pairingCodeText = '⚠️ الرجاء إضافة رقم الهاتف في Environment Variables باسم PHONE_NUMBER';
        }
    }

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            connectionStatus = 'disconnected';
            if (shouldReconnect && !sock.authState.creds.registered) {
                // الحفاظ على حالة البوت دون تكرار عشوائي
            } else if (shouldReconnect) {
                startBot();
            }
        } else if (connection === 'open') {
            connectionStatus = 'connected';
            pairingCodeText = 'متصل بنجاح ✅';
            if (sock.user && sock.user.id) {
                clientPhoneNumber = sock.user.id.split(':')[0];
            }
            console.log('✅ Bot connected successfully to WhatsApp!');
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
    res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8"><title>Star6 Bot</title><script src="https://cdn.tailwindcss.com"></script></head>
<body class="bg-slate-900 text-white flex items-center justify-center h-screen p-4">
    <div class="bg-slate-800 p-8 rounded-2xl shadow-xl text-center max-w-md w-full border border-slate-700">
        <h1 class="text-xl font-bold mb-4 text-emerald-400">🤖 بوت واتساب *6</h1>
        <p class="text-sm text-slate-300 mb-2">حالة الاتصال: <span class="font-bold text-yellow-400">${connectionStatus}</span></p>
        <p class="text-sm text-slate-300 mb-4">رقم الهاتف: <span class="font-bold">${clientPhoneNumber || 'غير متصل بعد'}</span></p>
        <div class="bg-slate-900 p-4 rounded-xl border border-slate-700">
            <p class="text-xs text-slate-400 mb-1">🔑 كود الاقتران (Pairing Code):</p>
            <p class="text-xl font-mono font-bold tracking-wider text-emerald-300 break-all">${pairingCodeText}</p>
        </div>
        <p class="text-xs text-slate-500 mt-4">قم بإدخال هذا الكود في واتساب (ربط باستخدام رقم الهاتف)</p>
    </div>
</body>
</html>`);
});

server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    startBot();
});
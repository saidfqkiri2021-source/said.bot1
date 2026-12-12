const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let connectionStatus = 'disconnected';
let clientPhoneNumber = '';
let pairingCodeText = '';
let sock = null;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const question = (text) => new Promise((resolve) => rl.question(text, resolve));

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth_info'));
    
    sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS("Chrome") // محاكاة متصفح لتفادي الحظر
    });

    sock.ev.on('creds.update', saveCreds);

    // إذا لم يكن الهاتف مسجلاً من قبل، اطلب رقم الهاتف للحصول على كود الاقتران
    if (!sock.authState.creds.registered) {
        // يمكنك تعديل رقم هاتفك هنا مباشرة أو إدخاله عبر السجلات (Logs)
        // صيغة الرقم الدولي بدون علامة + مثال: 212600000000
        const phoneNumber = process.env.PHONE_NUMBER || await question('الرجاء إدخال رقم هاتفك مع رمز الدولة (مثال 2126XXXXXXXX): ');
        
        if (phoneNumber) {
            setTimeout(async () => {
                try {
                    let code = await sock.requestPairingCode(phoneNumber.trim());
                    code = code?.match(/.{1,4}/g)?.join("-") || code;
                    pairingCodeText = code;
                    console.log(`\n========================================`);
                    console.log(`🔑 كود الربط الخاص بك هو: ${code}`);
                    console.log(`========================================\n`);
                } catch (e) {
                    console.error('خطأ أثناء طلب كود الاقتران:', e);
                }
            }, 4000);
        }
    }

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            connectionStatus = 'disconnected';
            if (shouldReconnect) startBot();
        } else if (connection === 'open') {
            connectionStatus = 'connected';
            pairingCodeText = '';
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
    res.send(`<h1>WhatsApp *6 Bot - Pairing Mode</h1><p>Status: ${connectionStatus}</p><p>Phone: ${clientPhoneNumber}</p><p><b>Pairing Code:</b> ${pairingCodeText || 'Not generated yet (Check Render Logs)'}</p>`);
});

server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    startBot();
});
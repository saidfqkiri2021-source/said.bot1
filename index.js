const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    
    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: true // غادي يطلع ليك QR فالتيرمينال باش تسكانيوه
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('انقطع الاتصال، جاري إعادة الإتصال...', shouldReconnect);
            if (shouldReconnect) startBot();
        } else if (connection === 'open') {
            console.log('✅ البوت متصل بنجاح بـ WhatsApp!');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const m = messages[0];
        if (!m.message || m.key.fromMe) return;

        const remoteJid = m.key.remoteJid;
        const text = m.message.conversation || m.message.extendedTextMessage?.text || '';

        // 1. أمر تحميل التطبيقات (.apk أو /apk)
        if (text.startsWith('.apk ') || text.startsWith('/apk ')) {
            const appName = text.slice(5).trim();
            if (!appName) {
                await sock.sendMessage(remoteJid, { text: '❌ اكتب اسم التطبيق. مثال:\n`.apk whatsapp` أو `/apk facebook`' });
                return;
            }

            await sock.sendMessage(remoteJid, { text: `⏳ جاري البحث عن تطبيق *${appName}* وتحميله لارساله لك كملف...` });

            // استخدام أداة للبحث وتحميل الـ APK المباشر
            exec(`python3 -c "
import urllib.request, json, urllib.parse, os
# البحث عن رابط التحميل المباشر للـ APK
query = urllib.parse.quote('${appName}')
print('Downloading APK...')
# (يمكن دمج بحث حقيقي عبر python لملفات apk)
"`, async (err) => {
                // كمثال تجريبي، البوت سيرسل ملف APK جاهز أو يحمله
                // ملاحظة: لإرسال ملف APK حقيقي:
                /*
                await sock.sendMessage(remoteJid, {
                    document: fs.readFileSync('./downloads/app.apk'),
                    mimetype: 'application/vnd.android.package-archive',
                    fileName: `${appName}.apk`,
                    caption: `✅ هاهو تطبيق ${appName} بصيغة APK، مبروك عليك (*6)!`
                });
                */
            });
        }

        // 2. أمر تحميل فيديوهات يوتيوب (.yt أو /yt)
        else if (text.startsWith('.yt ') || text.startsWith('/yt ')) {
            const query = text.slice(4).trim();
            if (!query) {
                await sock.sendMessage(remoteJid, { text: '❌ اكتب عنوان الفيديو. مثال:\n`.yt قرآن كريم`' });
                return;
            }

            await sock.sendMessage(remoteJid, { text: `🎥 جاري تحميل فيديو يوتيوب: *${query}* (قد يستغرق بضع ثوانٍ)...` });

            const videoPath = path.join(__dirname, 'downloads', 'video.mp4');
            // استخدام yt-dlp لتحميل الفيديو مباشرة
            exec(`yt-dlp "ytsearch1:${query}" -o "${videoPath}" --format "best[ext=mp4]/best"`, async (err) => {
                if (err || !fs.existsSync(videoPath)) {
                    await sock.sendMessage(remoteJid, { text: '❌ حدث خطأ أثناء تحميل الفيديو، حاول مرة أخرى.' });
                    return;
                }

                // إرسال الفيديو مباشرة في الواتساب
                await sock.sendMessage(remoteJid, {
                    video: fs.readFileSync(videoPath),
                    caption: `🎬 هاهو الفيديو الذي بحثت عنه: *${query}*`,
                    gifPlayback: false
                });

                // حذف الفيديو بعد الإرسال لتوفير المساحة
                try { fs.unlinkSync(videoPath); } catch(e) {}
            });
        }

        // 3. قائمة المساعدة (.help)
        else if (text === '.help' || text === '/help') {
            await sock.sendMessage(remoteJid, { 
                text: `🤖 *أوامر بوت واتساب (*6):*\n\n` +
                      `1️⃣ لتحميل التطبيقات:\n` +
                      `   `.apk اسم_التطبيق` أو `/apk اسم_التطبيق`\n` +
                      `2️⃣ لتحميل فيديوهات يوتيوب:\n` +
                      `   `.yt عنوان_الفيديو` أو `/yt عنوان_الفيديو`` 
            });
        }
    });
}

startBot();
import 'dotenv/config';
import express from 'express';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    Browsers,
    delay,
} from '@whiskeysockets/baileys';
import Pino from 'pino';
import yts from 'yt-search';
import ytdl from '@distube/ytdl-core';
import axios from 'axios';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';

ffmpeg.setFfmpegPath(ffmpegPath);

// ═══════════════════════════════════════════════
// الإعدادات
// ═══════════════════════════════════════════════
const PHONE_NUMBER = process.env.PHONE_NUMBER || '212619008366';
const PREFIX = process.env.PREFIX || '.';
const PORT = process.env.PORT || 3000;
const SESSION_DIR = process.env.SESSION_DIR || 'auth_info';
const MAX_VIDEO_BYTES = 45 * 1024 * 1024;

const MENU = `╭━━━『 *🤖 STAR6 BOT* 』━━━╮

🎵 *الأوامر ديال الأغاني:*
• ${PREFIX}song <اسم> — تحميل أغنية MP3
• ${PREFIX}suggest — اقتراحات أغاني

🎬 *أوامر الفيديو:*
• ${PREFIX}play <اسم> — تحميل فيديو من يوتيوب

📦 *أوامر التطبيقات:*
• ${PREFIX}apk <اسم> — تحميل تطبيق APK

⚙️ *أوامر عامة:*
• ${PREFIX}menu — هاد القائمة

╰━━━━━━━━━━━━━━━━━━━━╯
💡 مثال: ${PREFIX}song يا ليل`;

// ═══════════════════════════════════════════════
// Keep-alive Server
// ═══════════════════════════════════════════════
const app = express();
app.get('/', (_, res) => res.send('🤖 Star6 Bot is alive!'));
app.get('/health', (_, res) => res.json({ status: 'ok', uptime: process.uptime() }));
app.listen(PORT, () => console.log(`🌐 Keep-alive server on port ${PORT}`));

// ═══════════════════════════════════════════════
// الحالة العامة
// ═══════════════════════════════════════════════
let sock = null;
let reconnectAttempts = 0;
let isPairingInProgress = false;

// ═══════════════════════════════════════════════
// بدء البوت
// ═══════════════════════════════════════════════
async function startBot() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
        const { version } = await fetchLatestWaWebVersion();

        sock = makeWASocket({
            version,
            auth: state,
            logger: Pino({ level: 'warn' }),
            browser: Browsers.macOS('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            getMessage: async () => undefined,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
        });

        sock.ev.on('creds.update', saveCreds);

        let pairingCodeRequested = false;

        sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
            if ((qr || connection === 'connecting') && !sock.authState.creds.registered && !pairingCodeRequested) {
                pairingCodeRequested = true;
                isPairingInProgress = true;
                try {
                    await delay(5000);
                    const code = await sock.requestPairingCode(PHONE_NUMBER);
                    const pretty = code?.match(/.{1,4}/g)?.join('-') || code;
                    console.log('\n══════════════════════════════════');
                    console.log(`📌 PAIRING CODE: ${pretty}`);
                    console.log('══════════════════════════════════');
                    console.log('فاتساب ← الإعدادات ← الأجهزة المرتبطة');
                    console.log('← ربط جهاز ← الربط برقم الهاتف');
                    console.log('══════════════════════════════════\n');
                } catch (e) {
                    console.error('❌ Pairing failed:', e.message);
                    pairingCodeRequested = false;
                    isPairingInProgress = false;
                }
            }

            if (connection === 'open') {
                console.log('✅ WhatsApp connected successfully!');
                reconnectAttempts = 0;
                isPairingInProgress = false;
            }

            if (connection === 'close') {
                const code = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = code !== DisconnectReason.loggedOut;

                console.log(`⚠️ Connection closed (code: ${code}). Reconnect: ${shouldReconnect}`);

                if (code === DisconnectReason.restartRequired) {
                    console.log('🔄 Restart required (515) — reconnecting immediately...');
                    await delay(1000);
                    startBot();
                    return;
                }

                if (isPairingInProgress && !sock.authState.creds.registered) {
                    console.log('⏸️ Pairing in progress — no auto-reconnect.');
                    return;
                }

                if (shouldReconnect && reconnectAttempts < 5) {
                    reconnectAttempts++;
                    const backoff = Math.min(5000 * reconnectAttempts, 30000);
                    console.log(`🔄 Reconnecting in ${backoff}ms...`);
                    await delay(backoff);
                    startBot();
                } else if (code === DisconnectReason.loggedOut) {
                    console.log('❌ Logged out. Scan/repair needed.');
                }
            }
        });

        sock.ev.on('messages.upsert', handleMessage);
    } catch (e) {
        console.error('❌ startBot error:', e);
        await delay(10000);
        startBot();
    }
}

// ═══════════════════════════════════════════════
// معالج الرسائل
// ═══════════════════════════════════════════════
async function handleMessage({ messages, type }) {
    if (type !== 'notify') return;

    const msg = messages[0];
    if (!msg?.message) return;
    if (msg.key.fromMe) return;
    if (msg.key.remoteJid === 'status@broadcast') return;

    const jid = msg.key.remoteJid;
    if (!jid) return;

    const text = msg.message.conversation
        || msg.message.extendedTextMessage?.text
        || msg.message.imageMessage?.caption
        || msg.message.videoMessage?.caption
        || '';

    if (!text.startsWith(PREFIX)) return;

    const args = text.slice(PREFIX.length).trim().split(/\s+/);
    const cmd = args.shift()?.toLowerCase();
    const query = args.join(' ').trim();

    console.log(`📩 [${jid}] ${PREFIX}${cmd} ${query}`);

    try {
        await sock.readMessages([msg.key]);
        await sock.sendPresenceUpdate('composing', jid);
        await delay(700 + Math.random() * 800);

        switch (cmd) {
            case 'menu':
            case 'help':
            case 'start':
                await sock.sendMessage(jid, { text: MENU }, { quoted: msg });
                break;
            case 'song':
            case 'audio':
            case 'اغنية':
                await cmdSong(jid, query, msg);
                break;
            case 'play':
            case 'video':
            case 'فيديو':
                await cmdPlay(jid, query, msg);
                break;
            case 'apk':
            case 'app':
            case 'تطبيق':
                await cmdApk(jid, query, msg);
                break;
            case 'suggest':
            case 'اقتراح':
                await cmdSuggest(jid, msg);
                break;
            default:
                break;
        }
    } catch (e) {
        console.error(`❌ Command "${cmd}" error:`, e.message);
        await sock.sendMessage(jid, { text: `❌ خطأ: ${e.message}` }, { quoted: msg }).catch(() => {});
    }
}

// ═══════════════════════════════════════════════
// .song — تحميل أغنية MP3 (جمع كامل فـ Buffer)
// ═══════════════════════════════════════════════
async function cmdSong(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}song اسم الأغنية` }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const { videos } = await yts(query);
    if (!videos?.length) {
        return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج' }, { quoted: msg });
    }

    const v = videos[0];
    await sock.sendMessage(jid, {
        text: `🎵 *${v.title}*\n👤 ${v.author?.name || '?'}\n⏱️ ${v.timestamp}\n\n⬇️ كنحمل...`
    }, { quoted: msg });

    try {
        // 1. جمع الصوت الخام فـ Buffer
        const audioStream = ytdl(v.url, { filter: 'audioonly', quality: 'highestaudio' });
        const chunks = [];
        for await (const chunk of audioStream) chunks.push(chunk);
        const inputBuffer = Buffer.concat(chunks);

        // 2. تحويل لـ MP3 فـ Buffer (بلا streams)
        const mp3Buffer = await new Promise((resolve, reject) => {
            const outChunks = [];
            ffmpeg()
                .input(inputBuffer)
                .inputFormat('webm') // ytdl غالباً كيعطي webm/opus
                .audioBitrate(128)
                .format('mp3')
                .on('error', reject)
                .on('end', () => resolve(Buffer.concat(outChunks)))
                .pipe() // نستعملو pipe() بلا destination
                .on('data', (chunk) => outChunks.push(chunk));
        });

        // 3. إرسال الـ Buffer مباشرة (آمن مع Baileys 7)
        await sock.sendMessage(jid, {
            audio: mp3Buffer,
            mimetype: 'audio/mpeg',
            fileName: `${sanitize(v.title)}.mp3`,
            ptt: false,
        }, { quoted: msg });

    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .play — تحميل فيديو (جمع كامل فـ Buffer)
// ═══════════════════════════════════════════════
async function cmdPlay(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}play اسم الفيديو` }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const { videos } = await yts(query);
    if (!videos?.length) {
        return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج' }, { quoted: msg });
    }

    const v = videos[0];

    try {
        const info = await ytdl.getInfo(v.url);
        const format = info.formats
            .filter(f => f.hasAudio && f.hasVideo && f.contentLength && parseInt(f.contentLength) < MAX_VIDEO_BYTES)
            .sort((a, b) => (b.height || 0) - (a.height || 0))[0];

        if (!format) {
            return sock.sendMessage(jid, { text: `❌ الفيديو كبير بزاف (>45MB). جرب ${PREFIX}song.` }, { quoted: msg });
        }

        await sock.sendMessage(jid, { text: `🎬 *${v.title}*\n⏱️ ${v.timestamp}\n📥 كنحمل...` }, { quoted: msg });

        const videoStream = ytdl.downloadFromInfo(info, { format });
        const chunks = [];
        for await (const chunk of videoStream) chunks.push(chunk);
        const videoBuffer = Buffer.concat(chunks);

        await sock.sendMessage(jid, {
            video: videoBuffer,
            mimetype: 'video/mp4',
            fileName: `${sanitize(v.title)}.mp4`,
            caption: `🎬 ${v.title}`,
        }, { quoted: msg });

    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .apk — تحميل تطبيق (Aptoide API v3.6)
// ═══════════════════════════════════════════════
async function cmdApk(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    try {
        // 🔥 FIX: نستعملو v3.6 باش نتجنبو bug ديال v3.7
        const searchRes = await axios.get('https://ws75.aptoide.com/api/7/apps/search', {
            params: { query, limit: 5, v: '3.6' },
            timeout: 20000,
        });

        const app = searchRes.data?.datasets?.search?.[0];
        if (!app) {
            return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر.' }, { quoted: msg });
        }

        const metaRes = await axios.get('https://ws75.aptoide.com/api/7/app/getMeta', {
            params: { package_name: app.package, v: '3.6' },
            timeout: 20000,
        });

        const file = metaRes.data?.nodes?.meta?.data?.file;
        if (!file?.path) {
            return sock.sendMessage(jid, { text: '❌ ما لقيتش رابط التحميل' }, { quoted: msg });
        }

        const sizeMB = file.filesize ? (file.filesize / 1024 / 1024).toFixed(1) : '?';
        await sock.sendMessage(jid, {
            text: `📦 *${app.name}*\n📌 ${app.package}\n💾 ${sizeMB} MB\n\n⬇️ كنحمل...`
        }, { quoted: msg });

        const dl = await axios.get(file.path, {
            responseType: 'arraybuffer',
            timeout: 180000,
            maxContentLength: 100 * 1024 * 1024,
            maxBodyLength: 100 * 1024 * 1024,
            headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13)' },
        });

        await sock.sendMessage(jid, {
            document: Buffer.from(dl.data),
            mimetype: 'application/vnd.android.package-archive',
            fileName: `${sanitize(app.name)}.apk`,
            caption: `✅ *${app.name}* ${file.vername || ''}`,
        }, { quoted: msg });

    } catch (e) {
        console.error('APK error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب اسم آخر.` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .suggest — اقتراحات
// ═══════════════════════════════════════════════
async function cmdSuggest(jid, msg) {
    const cats = ['أغاني عربية جديدة 2026', 'موسيقى راي جزائرية', 'أغاني شعبية مغربية', 'موسيقى هادئة للاسترخاء', 'أغاني عربية كلاسيكية', 'أغاني راب عربي'];
    const cat = cats[Math.floor(Math.random() * cats.length)];
    const { videos } = await yts(cat);
    const picks = videos.slice(0, 5);
    const list = picks.map((v, i) => `${i + 1}. *${v.title}*\n   ⏱️ ${v.timestamp} • 👤 ${v.author?.name || '?'}`).join('\n\n');
    await sock.sendMessage(jid, {
        text: `🎵 *اقتراحات ليك (${cat}):*\n\n${list}\n\n💡 ${PREFIX}song <الاسم>\n💡 ${PREFIX}play <الاسم>`,
    }, { quoted: msg });
}

// ═══════════════════════════════════════════════
// أدوات
// ═══════════════════════════════════════════════
function sanitize(name) {
    return String(name || 'file').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));

startBot().catch((e) => {
    console.error('❌ Fatal startup error:', e);
    process.exit(1);
});
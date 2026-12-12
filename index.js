import 'dotenv/config';
import express from 'express';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    Browsers,
    delay,
    downloadMediaMessage,
} from '@whiskeysockets/baileys';
import Pino from 'pino';
import yts from 'yt-search';
import ytdl from '@distube/ytdl-core';
import axios from 'axios';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { PassThrough } from 'stream';
import { wrapSocket, classifyDisconnect } from 'baileys-antiban';

ffmpeg.setFfmpegPath(ffmpegPath);

// ═══════════════════════════════════════════════
// الإعدادات
// ═══════════════════════════════════════════════
const PHONE_NUMBER = process.env.PHONE_NUMBER || '212619008366';
const PREFIX = process.env.PREFIX || '.';
const PORT = process.env.PORT || 3000;
const SESSION_DIR = process.env.SESSION_DIR || 'auth_info';
const MAX_VIDEO_BYTES = 45 * 1024 * 1024;

// 🛡️ إعدادات الحماية من الحظر
const MAX_PAIRING_ATTEMPTS = 3;
let pairingAttempts = 0;

const MENU = `╭━━━『 *🤖 STAR6 BOT ULTIMATE* 』━━━╮

🎵 *الأوامر ديال الأغاني:*
• ${PREFIX}song <اسم> — تحميل أغنية MP3
• ${PREFIX}suggest — اقتراحات أغاني

🎬 *أوامر الفيديو:*
• ${PREFIX}play <اسم> — تحميل فيديو من يوتيوب

📦 *أوامر التطبيقات:*
• ${PREFIX}apk <اسم> — تحميل تطبيق APK

🖼️ *أوامر الصور:*
• ${PREFIX}enhance — حسّن جودة صورة (رد على صورة)
• ${PREFIX}sticker — صاوب ملصق (رد على صورة/فيديو)
• ${PREFIX}toimg — حول ملصق لصورة (رد على ملصق)
• ${PREFIX}ocr — اقرا النص من صورة (رد على صورة)

🌤️ *أوامر أخرى:*
• ${PREFIX}weather <مدينة> — حالة الطقس
• ${PREFIX}menu — هاد القائمة

╰━━━━━━━━━━━━━━━━━━━━╯
💡 مثال: ${PREFIX}song يا ليل`;

// ═══════════════════════════════════════════════
// Keep-alive Server
// ═══════════════════════════════════════════════
const app = express();
app.get('/', (_, res) => res.send('🤖 Star6 Bot Ultimate is alive!'));
app.get('/health', (_, res) => res.json({ status: 'ok', uptime: process.uptime() }));
app.listen(PORT, () => console.log(`🌐 Keep-alive server on port ${PORT}`));

// ═══════════════════════════════════════════════
// الحالة العامة
// ═══════════════════════════════════════════════
let sock = null;
let reconnectAttempts = 0;
let isPairingInProgress = false;

// ═══════════════════════════════════════════════
// بدء البوت (مع الحماية من الحظر)
// ═══════════════════════════════════════════════
async function startBot() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
        const { version } = await fetchLatestWaWebVersion();

        // 🔥 إنشاء socket خام
        const rawSock = makeWASocket({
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

        // 🛡️ تغليف الـ socket بـ baileys-antiban للحماية من الحظر
        sock = wrapSocket(rawSock, {
            rateLimit: {
                maxPerMinute: 15,
                maxPerHour: 200,
                maxPerDay: 1000,
                minDelayMs: 800,
                maxDelayMs: 3000,
            },
            simulatePresence: true,
            warmup: {
                enabled: true,
                days: 3,
                initialMessagesPerDay: 20,
                growthFactor: 1.8,
            },
        });

        sock.ev.on('creds.update', saveCreds);

        let pairingCodeRequested = false;

        sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
            // 🛡️ التحقق من عدد المحاولات قبل طلب الكود
            if ((qr || connection === 'connecting') && !sock.authState.creds.registered && !pairingCodeRequested) {
                // تحقق من عدد المحاولات
                if (pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
                    console.log(`⛔ وصلتي للحد الأقصى ديال محاولات الاقتران (${MAX_PAIRING_ATTEMPTS}).`);
                    console.log('⏳ تسنى على الأقل 30 دقيقة قبل ما تحاول مرة أخرى.');
                    isPairingInProgress = false;
                    return;
                }

                pairingAttempts++;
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
                    // 🛡️ معالجة خطأ rate-overlimit
                    console.error('❌ Pairing failed:', e.message);

                    if (e.message?.includes('rate-overlimit') || e.message?.includes('429')) {
                        console.log('⏳ واتساب حظر طلبات الاقتران مؤقتاً (rate-overlimit).');
                        console.log('⏳ تسنى 30 دقيقة على الأقل قبل ما تحاول مرة أخرى.');
                        isPairingInProgress = false;
                        return;
                    }

                    pairingCodeRequested = false;
                    isPairingInProgress = false;
                }
            }

            if (connection === 'open') {
                console.log('✅ WhatsApp connected successfully!');
                reconnectAttempts = 0;
                pairingAttempts = 0; // 🛡️ تصفير العداد من بعد النجاح
                isPairingInProgress = false;
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;

                // 🛡️ تصنيف سبب قطع الاتصال باستعمال baileys-antiban
                let classification = null;
                try {
                    classification = classifyDisconnect(statusCode);
                    console.log(`🔍 Disconnect: ${classification.message} (${classification.category})`);
                } catch {
                    console.log(`⚠️ Connection closed (code: ${statusCode})`);
                }

                // 515 = Restart Required (بعد قبول الاقتران)
                if (statusCode === DisconnectReason.restartRequired) {
                    console.log('🔄 Restart required (515) — reconnecting immediately...');
                    await delay(1000);
                    startBot();
                    return;
                }

                // إذا كنا في مرحلة الاقتران ولم يدخل الكود، لا نعيد الاتصال
                if (isPairingInProgress && !sock.authState.creds.registered) {
                    console.log('⏸️ Pairing in progress — no auto-reconnect.');
                    return;
                }

                // إذا كان rate-limited، لا نحاول مجدداً
                if (classification?.category === 'rate-limited') {
                    console.log('⏳ Rate limited. Waiting before reconnecting...');
                    await delay(30000);
                    startBot();
                    return;
                }

                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                if (shouldReconnect && reconnectAttempts < 5) {
                    reconnectAttempts++;
                    const backoff = classification?.backoffMs || Math.min(5000 * reconnectAttempts, 30000);
                    console.log(`🔄 Reconnecting in ${backoff}ms...`);
                    await delay(backoff);
                    startBot();
                } else if (statusCode === DisconnectReason.loggedOut) {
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

    // 🔥 ردود ذكية بسيطة
    const lower = text.toLowerCase().trim();
    if (lower === 'سلام' || lower === 'salam' || lower.includes('صباح الخير')) {
        await sock.sendMessage(jid, { text: 'وعليكم السلام 🌹 واش نقدر نعاونك بشي حاجة؟ كتب .menu' });
        return;
    }
    if (lower.includes('شكرا') || lower.includes('merci') || lower.includes('thanks')) {
        await sock.sendMessage(jid, { text: 'بلا جميل خويا 🌹 دايماً فـ الخدمة!' });
        return;
    }

    if (!text.startsWith(PREFIX)) return;

    const args = text.slice(PREFIX.length).trim().split(/\s+/);
    const cmd = args.shift()?.toLowerCase();
    const query = args.join(' ').trim();

    console.log(`📩 [${jid}] ${PREFIX}${cmd} ${query}`);

    try {
        await sock.readMessages([msg.key]);
        await sock.sendPresenceUpdate('composing', jid);
        await delay(500 + Math.random() * 700);

        switch (cmd) {
            case 'menu': case 'help': case 'start':
                await sock.sendMessage(jid, { text: MENU }, { quoted: msg }); break;
            case 'song': case 'audio': case 'اغنية':
                await cmdSong(jid, query, msg); break;
            case 'play': case 'video': case 'فيديو':
                await cmdPlay(jid, query, msg); break;
            case 'apk': case 'app': case 'تطبيق':
                await cmdApk(jid, query, msg); break;
            case 'suggest': case 'اقتراح':
                await cmdSuggest(jid, msg); break;
            case 'enhance': case 'حسن':
                await cmdEnhance(jid, msg); break;
            case 'sticker': case 'ملصق':
                await cmdSticker(jid, msg); break;
            case 'toimg': case 'صورة':
                await cmdToImg(jid, msg); break;
            case 'ocr': case 'اقرا':
                await cmdOcr(jid, msg); break;
            case 'weather': case 'طقس':
                await cmdWeather(jid, query, msg); break;
            default:
                break;
        }
    } catch (e) {
        console.error(`❌ Command "${cmd}" error:`, e.message);
        await sock.sendMessage(jid, { text: `❌ خطأ: ${e.message}` }, { quoted: msg }).catch(() => {});
    }
}

// ═══════════════════════════════════════════════
// دالة مساعدة
// ═══════════════════════════════════════════════
async function streamToBuffer(stream) {
    if (Buffer.isBuffer(stream)) return stream;
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

// ═══════════════════════════════════════════════
// .song
// ═══════════════════════════════════════════════
async function cmdSong(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}song اسم الأغنية` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const { videos } = await yts(query);
    if (!videos?.length) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج' }, { quoted: msg });

    const v = videos[0];

    if (v.thumbnail) {
        try {
            await sock.sendMessage(jid, {
                image: { url: v.thumbnail },
                caption: `🎵 *${v.title}*\n👤 ${v.author?.name || '?'}\n⏱️ ${v.timestamp}\n\n⬇️ كنحمل الأغنية...`
            }, { quoted: msg });
        } catch {}
    }

    try {
        const audioStream = ytdl(v.url, { filter: 'audioonly', quality: 'highestaudio' });
        const inputBuffer = await streamToBuffer(audioStream);

        const mp3Buffer = await new Promise((resolve, reject) => {
            const outChunks = [];
            const outStream = new PassThrough();
            outStream.on('data', (chunk) => outChunks.push(chunk));
            outStream.on('end', () => resolve(Buffer.concat(outChunks)));
            outStream.on('error', reject);

            ffmpeg()
                .input(inputBuffer)
                .inputFormat('webm')
                .audioBitrate(128)
                .format('mp3')
                .on('error', reject)
                .pipe(outStream, { end: true });
        });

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
// .play
// ═══════════════════════════════════════════════
async function cmdPlay(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}play اسم الفيديو` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const { videos } = await yts(query);
    if (!videos?.length) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج' }, { quoted: msg });

    const v = videos[0];

    if (v.thumbnail) {
        try {
            await sock.sendMessage(jid, {
                image: { url: v.thumbnail },
                caption: `🎬 *${v.title}*\n⏱️ ${v.timestamp}\n\n⬇️ كنحمل الفيديو...`
            }, { quoted: msg });
        } catch {}
    }

    try {
        const info = await ytdl.getInfo(v.url);
        const format = info.formats
            .filter(f => f.hasAudio && f.hasVideo && f.contentLength && parseInt(f.contentLength) < MAX_VIDEO_BYTES)
            .sort((a, b) => (b.height || 0) - (a.height || 0))[0];

        if (!format) return sock.sendMessage(jid, { text: `❌ الفيديو كبير بزاف (>45MB). جرب ${PREFIX}song.` }, { quoted: msg });

        const videoStream = ytdl.downloadFromInfo(info, { format });
        const videoBuffer = await streamToBuffer(videoStream);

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
// .apk
// ═══════════════════════════════════════════════
async function cmdApk(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    try {
        const searchRes = await axios.get('https://ws75.aptoide.com/api/7/apps/search', {
            params: { query, limit: 5, v: '3.6' }, timeout: 20000,
        });

        const apps = searchRes.data?.datasets?.search;
        if (!apps?.length) return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر.' }, { quoted: msg });

        const app = apps[0];
        const metaRes = await axios.get('https://ws75.aptoide.com/api/7/app/getMeta', {
            params: { package_name: app.package, v: '3.6' }, timeout: 20000,
        });

        const file = metaRes.data?.nodes?.meta?.data?.file;
        if (!file?.path) return sock.sendMessage(jid, { text: '❌ ما لقيتش رابط التحميل.' }, { quoted: msg });

        if (app.icon) {
            try {
                await sock.sendMessage(jid, {
                    image: { url: app.icon },
                    caption: `📦 *${app.name}*\n📌 ${app.package}\n💾 ${(file.filesize / 1024 / 1024).toFixed(1)} MB\n\n⬇️ كنحمل...`
                }, { quoted: msg });
            } catch {}
        }

        const dl = await axios.get(file.path, {
            responseType: 'arraybuffer', timeout: 180000,
            maxContentLength: 100 * 1024 * 1024, maxBodyLength: 100 * 1024 * 1024,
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
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .suggest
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
// .enhance
// ═══════════════════════════════════════════════
async function cmdEnhance(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.imageMessage) return sock.sendMessage(jid, { text: `❌ خاصك ترد على صورة باش تحسنها.` }, { quoted: msg });

    await sock.sendMessage(jid, { text: '🖼️ كنحسن الجودة...' }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage(
            { key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted },
            'buffer', {}, { logger: Pino({ level: 'silent' }) }
        );
        const buffer = await streamToBuffer(stream);

        const enhanced = await sharp(buffer)
            .sharpen({ sigma: 1.2, m1: 0.5, m2: 1.5 })
            .modulate({ brightness: 1.08, saturation: 1.1 })
            .gamma(1.1)
            .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
            .toBuffer();

        await sock.sendMessage(jid, { image: enhanced, caption: '✅ تحسين الجودة بفضل *Star6 Bot Ultimate*' }, { quoted: msg });
    } catch (e) {
        console.error('Enhance error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل تحسين الصورة: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .sticker
// ═══════════════════════════════════════════════
async function cmdSticker(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted || (!quoted.imageMessage && !quoted.videoMessage)) {
        return sock.sendMessage(jid, { text: `❌ خاصك ترد على صورة أو فيديو باش تصاوب ملصق.` }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: '🎨 كنصاوب الملصق...' }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage(
            { key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted },
            'buffer', {}, { logger: Pino({ level: 'silent' }) }
        );
        const buffer = await streamToBuffer(stream);

        if (quoted.imageMessage) {
            const webp = await sharp(buffer).resize(512, 512, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 90 }).toBuffer();
            await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
        } else if (quoted.videoMessage) {
            const webpBuffer = await new Promise((resolve, reject) => {
                const outChunks = [];
                const outStream = new PassThrough();
                outStream.on('data', (c) => outChunks.push(c));
                outStream.on('end', () => resolve(Buffer.concat(outChunks)));
                outStream.on('error', reject);

                ffmpeg()
                    .input(buffer).inputFormat('mp4')
                    .outputOptions(['-vcodec', 'libwebp', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15', '-loop', '0', '-an', '-vsync', '0', '-t', '00:00:05'])
                    .format('webp').on('error', reject).pipe(outStream, { end: true });
            });
            await sock.sendMessage(jid, { sticker: webpBuffer }, { quoted: msg });
        }
    } catch (e) {
        console.error('Sticker error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل صنع الملصق: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .toimg
// ═══════════════════════════════════════════════
async function cmdToImg(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.stickerMessage) return sock.sendMessage(jid, { text: `❌ خاصك ترد على ملصق باش تحولو لصورة.` }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage(
            { key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted },
            'buffer', {}, { logger: Pino({ level: 'silent' }) }
        );
        const buffer = await streamToBuffer(stream);
        const png = await sharp(buffer).png().toBuffer();
        await sock.sendMessage(jid, { image: png, caption: '✅ ها هي الصورة' }, { quoted: msg });
    } catch (e) {
        console.error('ToImg error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحويل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .ocr
// ═══════════════════════════════════════════════
async function cmdOcr(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.imageMessage) return sock.sendMessage(jid, { text: `❌ خاصك ترد على صورة باش تقرا النص.` }, { quoted: msg });

    await sock.sendMessage(jid, { text: '🔍 كنقرا النص... (أول مرة كتاخد وقت)' }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage(
            { key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted },
            'buffer', {}, { logger: Pino({ level: 'silent' }) }
        );
        const buffer = await streamToBuffer(stream);
        const processed = await sharp(buffer).grayscale().normalize().toBuffer();
        const { data: { text } } = await Tesseract.recognize(processed, 'eng', { logger: () => {} });
        const cleanText = text.trim();
        await sock.sendMessage(jid, { text: `📄 *النص المستخرج:*\n\n${cleanText || '(ما لقيتش نص واضح)'}` }, { quoted: msg });
    } catch (e) {
        console.error('OCR error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل قراءة النص: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .weather
// ═══════════════════════════════════════════════
async function cmdWeather(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}weather Casablanca` }, { quoted: msg });

    try {
        const res = await axios.get(`https://wttr.in/${encodeURIComponent(query)}?format=j1`, {
            timeout: 15000, headers: { 'User-Agent': 'curl/7.68.0' }
        });

        const current = res.data?.current_condition?.[0];
        if (!current) return sock.sendMessage(jid, { text: '❌ ما لقيتش معلومات الطقس.' }, { quoted: msg });

        await sock.sendMessage(jid, {
            text: `🌤️ *الطقس فـ ${query}:*\n\n🌡️ الحرارة: ${current.temp_C}°C\n📝 الوصف: ${current.weatherDesc?.[0]?.value || ''}\n💧 الرطوبة: ${current.humidity}%\n💨 الرياح: ${current.windspeedKmph} km/h\n🌡️ الإحساس: ${current.FeelsLikeC}°C`,
        }, { quoted: msg });
    } catch (e) {
        console.error('Weather error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل جلب الطقس: ${e.message}` }, { quoted: msg });
    }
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
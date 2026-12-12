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
import youtubedl from 'youtube-dl-exec';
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
const MAX_PAIRING_ATTEMPTS = 3;
let pairingAttempts = 0;

const MENU = `╭━━━『 *🤖 STAR6 BOT ULTIMATE* 』━━━╮

🎵 *الأوامر ديال الأغاني:*
• ${PREFIX}song <اسم> — تحميل أغنية MP3
• ${PREFIX}suggest — اقتراحات أغاني

🎬 *أوامر الفيديو:*
• ${PREFIX}play <اسم> — تحميل فيديو من يوتيوب
• ${PREFIX}channel <اسم> — فيديوهات قناة يوتيوب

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
// دالة مساعدة: Promise مع timeout
// ═══════════════════════════════════════════════
function withTimeout(promise, ms, errorMsg = 'العملية خدات وقت طويل') {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(errorMsg)), ms)),
    ]);
}

// ═══════════════════════════════════════════════
// دالة مساعدة: البحث فـ يوتيوب (بدون yt-search)
// ═══════════════════════════════════════════════
async function searchYouTube(query, type = 'video') {
    try {
        // نستعملو yt-dlp للبحث (كيجيب النتائج بسرعة وبلا ما يعلق)
        const result = await withTimeout(
            youtubedl(`ytsearch1:${query}`, {
                dumpSingleJson: true,
                noWarnings: true,
                noCallHome: true,
                noCheckCertificates: true,
                preferFreeFormats: true,
                skipDownload: true,
                flatPlaylist: true,
            }),
            30000,
            'البحث فـ يوتيوب خدات وقت طويل'
        );

        if (!result) return null;

        // نتيجة yt-dlp كتكون فـ `entries` للـ search
        const video = result.entries?.[0] || result;
        if (!video?.webpage_url) return null;

        return {
            title: video.title || 'بدون عنوان',
            url: video.webpage_url,
            duration: video.duration || 0,
            thumbnail: video.thumbnail || null,
            author: video.uploader || video.channel || 'غير معروف',
            id: video.id,
        };
    } catch (e) {
        console.error('searchYouTube error:', e.message);
        return null;
    }
}

// ═══════════════════════════════════════════════
// دالة مساعدة: جلب فيديوهات قناة
// ═══════════════════════════════════════════════
async function getChannelVideos(channelName, limit = 10) {
    try {
        // 1. نبحثو على القناة باش نجيبو الـ URL ديالها
        const searchResult = await withTimeout(
            youtubedl(`ytsearch1:${channelName} channel`, {
                dumpSingleJson: true,
                noWarnings: true,
                noCallHome: true,
                skipDownload: true,
                flatPlaylist: true,
            }),
            30000,
            'البحث على القناة خد وقت طويل'
        );

        const channelUrl = searchResult?.entries?.[0]?.channel_url
            || searchResult?.channel_url;

        if (!channelUrl) return null;

        // 2. نجيبو فيديوهات القناة
        const videosResult = await withTimeout(
            youtubedl(`${channelUrl}/videos`, {
                dumpSingleJson: true,
                noWarnings: true,
                noCallHome: true,
                skipDownload: true,
                flatPlaylist: true,
                playlistEnd: limit,
            }),
            40000,
            'جلب فيديوهات القناة خد وقت طويل'
        );

        const entries = videosResult?.entries || [];
        return entries.filter(e => e.webpage_url).map(v => ({
            title: v.title,
            url: v.webpage_url,
            duration: v.duration || 0,
            thumbnail: v.thumbnail || null,
            id: v.id,
        }));
    } catch (e) {
        console.error('getChannelVideos error:', e.message);
        return null;
    }
}

// ═══════════════════════════════════════════════
// بدء البوت
// ═══════════════════════════════════════════════
async function startBot() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
        const { version } = await fetchLatestWaWebVersion();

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

        sock = wrapSocket(rawSock, {
            rateLimit: {
                maxPerMinute: 15,
                maxPerHour: 200,
                maxPerDay: 1000,
                minDelayMs: 800,
                maxDelayMs: 3000,
            },
            simulatePresence: true,
            warmup: { enabled: true, days: 3, initialMessagesPerDay: 20, growthFactor: 1.8 },
        });

        sock.ev.on('creds.update', saveCreds);

        let pairingCodeRequested = false;

        sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
            if ((qr || connection === 'connecting') && !sock.authState.creds.registered && !pairingCodeRequested) {
                if (pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
                    console.log(`⛔ وصلتي للحد الأقصى ديال محاولات الاقتران. تسنى 30 دقيقة.`);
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
                    console.error('❌ Pairing failed:', e.message);
                    if (e.message?.includes('rate-overlimit') || e.message?.includes('429')) {
                        console.log('⏳ واتساب حظر طلبات الاقتران مؤقتاً. تسنى 30 دقيقة.');
                    }
                    pairingCodeRequested = false;
                    isPairingInProgress = false;
                }
            }

            if (connection === 'open') {
                console.log('✅ WhatsApp connected successfully!');
                reconnectAttempts = 0;
                pairingAttempts = 0;
                isPairingInProgress = false;
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                let classification = null;
                try {
                    classification = classifyDisconnect(statusCode);
                    console.log(`🔍 Disconnect: ${classification.message} (${classification.category})`);
                } catch {
                    console.log(`⚠️ Connection closed (code: ${statusCode})`);
                }

                if (statusCode === DisconnectReason.restartRequired) {
                    console.log('🔄 Restart required (515) — reconnecting immediately...');
                    await delay(1000);
                    startBot();
                    return;
                }

                if (isPairingInProgress && !sock.authState.creds.registered) {
                    console.log('⏸️ Pairing in progress — no auto-reconnect.');
                    return;
                }

                if (classification?.category === 'rate-limited') {
                    console.log('⏳ Rate limited. Waiting 30s...');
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

    const lower = text.toLowerCase().trim();
    if (lower === 'سلام' || lower === 'salam' || lower.includes('صباح الخير')) {
        await sock.sendMessage(jid, { text: 'وعليكم السلام 🌹 واش نقدر نعاونك بشي حاجة؟ كتب .menu' });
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
            case 'channel': case 'قناة':
                await cmdChannel(jid, query, msg); break;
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
// .song — تحميل أغنية (بـ youtube-dl-exec)
// ═══════════════════════════════════════════════
async function cmdSong(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}song اسم الأغنية` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const video = await searchYouTube(query);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى.' }, { quoted: msg });

    // إرسال الصورة المصغرة
    if (video.thumbnail) {
        try {
            await sock.sendMessage(jid, {
                image: { url: video.thumbnail },
                caption: `🎵 *${video.title}*\n👤 ${video.author}\n⏱️ ${formatDuration(video.duration)}\n\n⬇️ كنحمل الأغنية...`
            }, { quoted: msg });
        } catch {}
    }

    try {
        // تحميل الصوت باستعمال yt-dlp (أكثر استقراراً من ytdl-core)
        const audioBuffer = await withTimeout(
            youtubedl(video.url, {
                extractAudio: true,
                audioFormat: 'mp3',
                audioQuality: 128,
                output: '-',
                noWarnings: true,
                noCallHome: true,
                noCheckCertificates: true,
            }).then(output => Buffer.from(output)),
            90000,
            'تحميل الأغنية خد وقت طويل'
        );

        await sock.sendMessage(jid, {
            audio: audioBuffer,
            mimetype: 'audio/mpeg',
            fileName: `${sanitize(video.title)}.mp3`,
            ptt: false,
        }, { quoted: msg, mediaUploadTimeoutMs: 120000 });

    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب أغنية أخرى.` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .play — تحميل فيديو
// ═══════════════════════════════════════════════
async function cmdPlay(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}play اسم الفيديو` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const video = await searchYouTube(query);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى.' }, { quoted: msg });

    if (video.thumbnail) {
        try {
            await sock.sendMessage(jid, {
                image: { url: video.thumbnail },
                caption: `🎬 *${video.title}*\n⏱️ ${formatDuration(video.duration)}\n\n⬇️ كنحمل الفيديو...`
            }, { quoted: msg });
        } catch {}
    }

    try {
        const videoBuffer = await withTimeout(
            youtubedl(video.url, {
                format: 'best[filesize<45M]/best',
                output: '-',
                noWarnings: true,
                noCallHome: true,
                noCheckCertificates: true,
            }).then(output => Buffer.from(output)),
            120000,
            'تحميل الفيديو خد وقت طويل'
        );

        await sock.sendMessage(jid, {
            video: videoBuffer,
            mimetype: 'video/mp4',
            fileName: `${sanitize(video.title)}.mp4`,
            caption: `🎬 ${video.title}`,
        }, { quoted: msg, mediaUploadTimeoutMs: 120000 });

    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب ${PREFIX}song للصوت فقط.` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .channel — فيديوهات قناة يوتيوب
// ═══════════════════════════════════════════════
async function cmdChannel(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}channel اسم القناة` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على قناة: *${query}*...` }, { quoted: msg });

    const videos = await getChannelVideos(query, 10);
    if (!videos || videos.length === 0) {
        return sock.sendMessage(jid, { text: '❌ ما لقيتش القناة أو ما فيهاش فيديوهات.' }, { quoted: msg });
    }

    // نعرضو الفيديوهات مع أزرار تفاعلية
    const list = videos.map((v, i) =>
        `${i + 1}. *${v.title}*\n   ⏱️ ${formatDuration(v.duration)}`
    ).join('\n\n');

    const buttons = videos.slice(0, 5).map((v, i) => ({
        buttonId: `ch_${i}`,
        buttonText: { displayText: `🎬 ${i + 1}. ${v.title.slice(0, 25)}...` },
        type: 1,
    }));

    await sock.sendMessage(jid, {
        text: `📺 *فيديوهات قناة ${query}:*\n\n${list}\n\n💡 رد برقم الفيديو باش نحمّلو ليك، ولا كتب ${PREFIX}play <اسم الفيديو>`,
        footer: 'Star6 Bot Ultimate',
        buttons: [
            ...buttons,
            { buttonId: 'ch_more', buttonText: { displayText: '🔄 المزيد' }, type: 1 },
        ],
        headerType: 1,
    }, { quoted: msg });

    // نخزنو الفيديوهات فـ الذاكرة مؤقتاً باش نقدرو نستعملوها من بعد
    if (!global.channelCache) global.channelCache = new Map();
    global.channelCache.set(jid, videos);
}

// ═══════════════════════════════════════════════
// .apk — تحميل تطبيق (APKPure + Aptoide fallback)
// ═══════════════════════════════════════════════
async function cmdApk(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg });

    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    try {
        // 1. نجربو APKPure API أولاً
        let app = null;
        let downloadUrl = null;

        try {
            const apkpureRes = await axios.get('https://api.pureapk.com/m/v3/cms/app_version', {
                params: { hl: 'en', package_name: query.toLowerCase().replace(/\s+/g, '') },
                timeout: 15000,
                headers: { 'User-Agent': 'APKPure/3.19.35 (Aegon)' },
            });
            if (apkpureRes.data?.data?.package_name) {
                app = apkpureRes.data.data;
                downloadUrl = app.download_url;
            }
        } catch {}

        // 2. إلا ما لقيناش، نجربو Aptoide
        if (!app || !downloadUrl) {
            const aptoideRes = await axios.get('https://ws75.aptoide.com/api/7/apps/search', {
                params: { query, limit: 5, trusted: true },
                timeout: 20000,
            });
            const aptoideApp = aptoideRes.data?.datasets?.search?.[0];
            if (aptoideApp) {
                const metaRes = await axios.get('https://ws75.aptoide.com/api/7/app/getMeta', {
                    params: { package_name: aptoideApp.package, trusted: true },
                    timeout: 20000,
                });
                const file = metaRes.data?.nodes?.meta?.data?.file;
                if (file?.path) {
                    app = { name: aptoideApp.name, package_name: aptoideApp.package, icon: aptoideApp.icon };
                    downloadUrl = file.path;
                }
            }
        }

        if (!app || !downloadUrl) {
            return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر بالإنجليزية (مثلاً: zarchiver).' }, { quoted: msg });
        }

        // إرسال معلومات التطبيق
        const caption = `📦 *${app.name || query}*\n📌 ${app.package_name || ''}\n\n⬇️ كنحمل...`;
        if (app.icon) {
            try {
                await sock.sendMessage(jid, { image: { url: app.icon }, caption }, { quoted: msg });
            } catch {
                await sock.sendMessage(jid, { text: caption }, { quoted: msg });
            }
        } else {
            await sock.sendMessage(jid, { text: caption }, { quoted: msg });
        }

        // تحميل APK
        const dl = await axios.get(downloadUrl, {
            responseType: 'arraybuffer',
            timeout: 180000,
            maxContentLength: 100 * 1024 * 1024,
            maxBodyLength: 100 * 1024 * 1024,
            headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13)' },
        });

        await sock.sendMessage(jid, {
            document: Buffer.from(dl.data),
            mimetype: 'application/vnd.android.package-archive',
            fileName: `${sanitize(app.name || query)}.apk`,
            caption: `✅ *${app.name || query}*`,
        }, { quoted: msg, mediaUploadTimeoutMs: 180000 });

    } catch (e) {
        console.error('APK error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب اسم آخر.` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .suggest
// ═══════════════════════════════════════════════
async function cmdSuggest(jid, msg) {
    const cats = ['أغاني عربية جديدة 2026', 'موسيقى راي جزائرية', 'أغاني شعبية مغربية', 'موسيقى هادئة للاسترخاء', 'أغاني عربية كلاسيكية', 'أغاني راب عربي'];
    const cat = cats[Math.floor(Math.random() * cats.length)];

    const video = await searchYouTube(cat);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش اقتراحات دابا. جرب من بعد.' }, { quoted: msg });

    await sock.sendMessage(jid, {
        text: `🎵 *اقتراح:* ${video.title}\n👤 ${video.author}\n\n💡 ${PREFIX}song ${video.title}`,
        image: video.thumbnail ? { url: video.thumbnail } : undefined,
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

function formatDuration(seconds) {
    if (!seconds) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}` : `${m}:${s.toString().padStart(2, '0')}`;
}

async function streamToBuffer(stream) {
    if (Buffer.isBuffer(stream)) return stream;
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));

startBot().catch((e) => {
    console.error('❌ Fatal startup error:', e);
    process.exit(1);
});
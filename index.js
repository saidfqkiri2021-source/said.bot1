import 'dotenv/config';
import express from 'express';
import makeWASocket, {
    DisconnectReason,
    fetchLatestWaWebVersion,
    Browsers,
    delay,
    downloadMediaMessage,
    initAuthCreds,
    BufferJSON,
    proto,
} from '@whiskeysockets/baileys';
import Pino from 'pino';
import axios from 'axios';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { PassThrough } from 'stream';
import Redis from 'ioredis';
import youtubedl from 'youtube-dl-exec';
import { wrapSocket, classifyDisconnect } from 'baileys-antiban';
import { search as aptoideSearch, download as aptoideDownload } from 'aptoide-scraper';
import CobaltAPI from 'cobalt-api';

ffmpeg.setFfmpegPath(ffmpegPath);

// ═══════════════════════════════════════════════
// الإعدادات
// ═══════════════════════════════════════════════
const PHONE_NUMBER = process.env.PHONE_NUMBER || '212619008366';
const PREFIX = process.env.PREFIX || '.';
const PORT = process.env.PORT || 3000;
const REDIS_URL = process.env.REDIS_URL;
const MAX_FILE_SIZE_MB = 500;
const MAX_PAIRING_ATTEMPTS = 3;
let pairingAttempts = 0;

if (!REDIS_URL) {
    console.error('❌ REDIS_URL غير موجود! خاصك تزيدو فـ Environment Variables.');
    process.exit(1);
}

// ═══════════════════════════════════════════════
// القائمة
// ═══════════════════════════════════════════════
const MENU = `╭━━━『 *🤖 STAR6 BOT ULTIMATE* 』━━━╮

🎵 *الأوامر ديال الأغاني:*
• ${PREFIX}song <اسم> — تحميل أغنية MP3
• ${PREFIX}suggest — اقتراحات أغاني

🎬 *أوامر الفيديو:*
• ${PREFIX}play <اسم> — تحميل فيديو من يوتيوب
• ${PREFIX}channel <اسم> — فيديوهات قناة يوتيوب

📦 *أوامر التطبيقات:*
• ${PREFIX}apk <اسم> — تحميل تطبيق APK (حتى ${MAX_FILE_SIZE_MB}MB)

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
// Redis Client
// ═══════════════════════════════════════════════
const redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 5,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 200, 5000),
});

redis.on('connect', () => console.log('✅ Redis connected'));
redis.on('error', (e) => console.error('❌ Redis error:', e.message));

// ═══════════════════════════════════════════════
// 🔑 useRedisAuthState
// ═══════════════════════════════════════════════
async function useRedisAuthState(redisClient, prefix = 'baileys-star6') {
    const writeData = async (data, key) => {
        await redisClient.set(`${prefix}:${key}`, JSON.stringify(data, BufferJSON.replacer));
    };
    const readData = async (key) => {
        const data = await redisClient.get(`${prefix}:${key}`);
        return data ? JSON.parse(data, BufferJSON.reviver) : null;
    };
    const removeData = async (key) => {
        await redisClient.del(`${prefix}:${key}`);
    };

    let creds = await readData('creds');
    if (!creds) {
        creds = initAuthCreds();
        await writeData(creds, 'creds');
        console.log('🆕 جلسة جديدة تصاوبت فـ Redis');
    } else {
        console.log('♻️ جلسة موجودة تحملات من Redis');
    }

    const state = {
        creds,
        keys: {
            get: async (type, ids) => {
                const data = {};
                await Promise.all(ids.map(async (id) => {
                    let value = await readData(`${type}-${id}`);
                    if (type === 'app-state-sync-key' && value) {
                        value = proto.Message.AppStateSyncKeyData.fromObject(value);
                    }
                    data[id] = value;
                }));
                return data;
            },
            set: async (data) => {
                const tasks = [];
                for (const category in data) {
                    for (const id in data[category]) {
                        const value = data[category][id];
                        const key = `${category}-${id}`;
                        tasks.push(value ? writeData(value, key) : removeData(key));
                    }
                }
                await Promise.all(tasks);
            },
        },
    };

    return {
        state,
        saveCreds: async () => {
            await writeData(state.creds, 'creds');
        },
    };
}

// ═══════════════════════════════════════════════
// الحالة العامة
// ═══════════════════════════════════════════════
let sock = null;
let reconnectAttempts = 0;
let isPairingInProgress = false;

// ═══════════════════════════════════════════════
// أدوات مساعدة
// ═══════════════════════════════════════════════
function withTimeout(promise, ms, errorMsg = 'العملية خدات وقت طويل') {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(errorMsg)), ms)),
    ]);
}

function sanitize(name) {
    return String(name || 'file')
        .replace(/[\\/:*?"<>|]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
}

function formatDuration(seconds) {
    if (!seconds) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return h > 0
        ? `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
        : `${m}:${s.toString().padStart(2, '0')}`;
}

async function streamToBuffer(stream) {
    if (Buffer.isBuffer(stream)) return stream;
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

// ═══════════════════════════════════════════════
// 🔍 البحث والتحميل متعدد المصادر (Cobalt + yt-dlp)
// ═══════════════════════════════════════════════
const COBALT_INSTANCES = [
    'https://cobalt-api.kwiatekmiki.com',
    // يمكنك إضافة المزيد من الحالات العامة هنا
];

async function searchAndDownloadYouTube(query, type = 'audio') {
    // المحاولة 1: Cobalt API
    for (const instance of COBALT_INSTANCES) {
        try {
            const cobalt = new CobaltAPI(instance);
            const searchResult = await withTimeout(
                cobalt.search(query, { type: 'video' }),
                10000,
                'Cobalt search timeout'
            );
            if (searchResult && searchResult.length > 0) {
                const video = searchResult[0];
                console.log(`✅ Cobalt (${instance}): ${video.title}`);
                const downloadResponse = await withTimeout(
                    cobalt.sendRequest(video.url, { quality: '720' }),
                    20000,
                    'Cobalt download timeout'
                );
                if (downloadResponse && downloadResponse.status) {
                    return {
                        title: video.title,
                        url: downloadResponse.data.url,
                        thumbnail: video.thumbnail,
                        author: video.author,
                        duration: video.duration,
                        source: 'cobalt',
                    };
                }
            }
        } catch (e) {
            console.log(`⚠️ Cobalt (${instance}) failed: ${e.message}`);
        }
    }

    // المحاولة 2: yt-dlp (كخيار احتياطي)
    console.log('🔄 Cobalt فشل، كنحاول بـ yt-dlp...');
    try {
        const searchResult = await withTimeout(
            youtubedl(`ytsearch1:${query}`, {
                dumpSingleJson: true,
                noWarnings: true,
                noCallHome: true,
                noCheckCertificates: true,
                skipDownload: true,
                flatPlaylist: true,
                extractorArgs: 'youtube:player_client=web_creator,web,tv',
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            }),
            30000,
            'yt-dlp search timeout'
        );
        const video = searchResult?.entries?.[0] || searchResult;
        if (video?.webpage_url) {
            console.log(`✅ yt-dlp: ${video.title}`);
            return {
                title: video.title,
                url: video.webpage_url,
                thumbnail: video.thumbnail,
                author: video.uploader,
                duration: video.duration,
                source: 'yt-dlp',
            };
        }
    } catch (e) {
        console.error('yt-dlp search error:', e.message);
    }

    return null;
}

// ═══════════════════════════════════════════════
// 📦 تحميل APK
// ═══════════════════════════════════════════════
async function getApkInfo(query) {
    try {
        const searchResults = await withTimeout(aptoideSearch(query), 15000, 'Aptoide search timeout');
        if (searchResults && searchResults.length > 0) {
            const app = searchResults[0];
            console.log(`✅ Aptoide: ${app.name}`);
            const downloadInfo = await withTimeout(aptoideDownload(app.id), 20000, 'Aptoide download timeout');
            if (downloadInfo && downloadInfo.url) {
                return { name: app.name, url: downloadInfo.url, source: 'aptoide' };
            }
        }
    } catch (e) {
        console.log(`⚠️ Aptoide failed: ${e.message}`);
    }

    try {
        const searchRes = await withTimeout(
            axios.get('https://api.pureapk.com/m/v3/cms/app_search', {
                params: { hl: 'en', q: query },
                timeout: 15000,
                headers: { 'User-Agent': 'APKPure/3.19.35 (Aegon)' },
            }),
            15000,
            'APKPure search timeout'
        );
        const firstApp = searchRes.data?.data?.[0];
        if (firstApp?.package_name) {
            const directUrl = `https://d.apkpure.com/b/APK/${firstApp.package_name}?version=latest`;
            console.log(`✅ APKPure: ${firstApp.title || firstApp.package_name}`);
            return { name: firstApp.title || firstApp.package_name, url: directUrl, source: 'apkpure' };
        }
    } catch (e) {
        console.log(`⚠️ APKPure failed: ${e.message}`);
    }

    return null;
}

// ═══════════════════════════════════════════════
// بدء البوت
// ═══════════════════════════════════════════════
async function startBot() {
    try {
        const { state, saveCreds } = await useRedisAuthState(redis);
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
            rateLimit: { maxPerMinute: 15, maxPerHour: 200, maxPerDay: 1000, minDelayMs: 800, maxDelayMs: 3000 },
            simulatePresence: true,
        });

        sock.ev.on('creds.update', saveCreds);

        let pairingCodeRequested = false;

        sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
            if ((qr || connection === 'connecting') && !sock.authState.creds.registered && !pairingCodeRequested) {
                if (pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
                    console.log(`⛔ وصلتي للحد الأقصى ديال محاولات الاقتران.`);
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
                    console.log(`📌 PAIRING CODE: ${pretty}`);
                } catch (e) {
                    console.error('❌ Pairing failed:', e.message);
                    pairingCodeRequested = false;
                    isPairingInProgress = false;
                }
            }

            if (connection === 'open') {
                console.log('✅ WhatsApp connected successfully!');
                console.log('💾 الجلسة محفوظة فـ Redis (ماغاديش تحتاج تعاود تربط)');
                reconnectAttempts = 0;
                pairingAttempts = 0;
                isPairingInProgress = false;
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                let classification = null;
                try { classification = classifyDisconnect(statusCode); } catch {}

                if (statusCode === DisconnectReason.restartRequired) {
                    await delay(1000);
                    startBot();
                    return;
                }
                if (isPairingInProgress && !sock.authState.creds.registered) return;

                if (classification?.category === 'rate-limited') {
                    await delay(30000);
                    startBot();
                    return;
                }

                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                if (shouldReconnect && reconnectAttempts < 5) {
                    reconnectAttempts++;
                    const backoff = classification?.backoffMs || Math.min(5000 * reconnectAttempts, 30000);
                    await delay(backoff);
                    startBot();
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
    if (!msg?.message || msg.key.fromMe || msg.key.remoteJid === 'status@broadcast') return;
    const jid = msg.key.remoteJid;
    if (!jid) return;

    const text = msg.message.conversation
        || msg.message.extendedTextMessage?.text
        || msg.message.imageMessage?.caption
        || msg.message.videoMessage?.caption
        || '';

    const lower = text.toLowerCase().trim();
    if (lower === 'سلام' || lower === 'salam') {
        await sock.sendMessage(jid, { text: 'وعليكم السلام 🌹 كتب .menu' }, { mediaUploadTimeoutMs: 60000 });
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
                await sock.sendMessage(jid, { text: MENU }, { quoted: msg, mediaUploadTimeoutMs: 60000 }); break;
            case 'song': case 'audio':
                await cmdSong(jid, query, msg); break;
            case 'play': case 'video':
                await cmdPlay(jid, query, msg); break;
            case 'channel':
                await cmdChannel(jid, query, msg); break;
            case 'apk': case 'app':
                await cmdApk(jid, query, msg); break;
            case 'suggest':
                await cmdSuggest(jid, msg); break;
            case 'enhance':
                await cmdEnhance(jid, msg); break;
            case 'sticker':
                await cmdSticker(jid, msg); break;
            case 'toimg':
                await cmdToImg(jid, msg); break;
            case 'ocr':
                await cmdOcr(jid, msg); break;
            case 'weather':
                await cmdWeather(jid, query, msg); break;
            default: break;
        }
    } catch (e) {
        console.error(`❌ Command "${cmd}" error:`, e.message);
        await sock.sendMessage(jid, { text: `❌ خطأ: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 }).catch(() => {});
    }
}

// ═══════════════════════════════════════════════
// .song
// ═══════════════════════════════════════════════
async function cmdSong(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}song اسم الأغنية` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    const media = await searchAndDownloadYouTube(query, 'audio');
    if (!media) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى أو بالإنجليزية.' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    if (media.thumbnail) {
        try {
            await sock.sendMessage(jid, { image: { url: media.thumbnail }, caption: `🎵 *${media.title}*\n👤 ${media.author}\n\n⬇️ كنحمل...` }, { quoted: msg, mediaUploadTimeoutMs: 120000 });
        } catch {}
    }

    try {
        // استخدام البث المباشر من رابط Cobalt (أو yt-dlp)
        await sock.sendMessage(jid, {
            audio: { url: media.url },
            mimetype: 'audio/mpeg',
            fileName: `${sanitize(media.title)}.mp3`,
            ptt: false,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .play
// ═══════════════════════════════════════════════
async function cmdPlay(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}play اسم الفيديو` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    const media = await searchAndDownloadYouTube(query, 'video');
    if (!media) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى.' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    if (media.thumbnail) {
        try {
            await sock.sendMessage(jid, { image: { url: media.thumbnail }, caption: `🎬 *${media.title}*\n\n⬇️ كنحمل...` }, { quoted: msg, mediaUploadTimeoutMs: 120000 });
        } catch {}
    }

    try {
        await sock.sendMessage(jid, {
            video: { url: media.url },
            mimetype: 'video/mp4',
            fileName: `${sanitize(media.title)}.mp4`,
            caption: `🎬 ${media.title}`,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب ${PREFIX}song.` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .channel
// ═══════════════════════════════════════════════
async function cmdChannel(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}channel اسم القناة` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على قناة: *${query}*...` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    try {
        const searchResult = await withTimeout(
            youtubedl(`ytsearch1:${query} channel`, { dumpSingleJson: true, skipDownload: true, flatPlaylist: true, noWarnings: true }),
            25000, 'البحث على القناة خد وقت طويل'
        );
        const channelUrl = searchResult?.entries?.[0]?.channel_url || searchResult?.channel_url;
        if (!channelUrl) return sock.sendMessage(jid, { text: '❌ ما لقيتش القناة.' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

        const videosResult = await withTimeout(
            youtubedl(`${channelUrl}/videos`, { dumpSingleJson: true, skipDownload: true, flatPlaylist: true, playlistEnd: 10, noWarnings: true }),
            40000, 'جلب فيديوهات القناة خد وقت طويل'
        );
        const videos = (videosResult?.entries || []).filter(v => v.webpage_url && v.title);
        if (videos.length === 0) return sock.sendMessage(jid, { text: '❌ القناة ما فيهاش فيديوهات.' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

        const list = videos.map((v, i) => `${i + 1}. *${v.title}*`).join('\n');
        await sock.sendMessage(jid, { text: `📺 *فيديوهات ${query}:*\n\n${list}\n\n💡 ${PREFIX}play <اسم الفيديو>` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    } catch (e) {
        console.error('Channel error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل جلب القناة: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .apk
// ═══════════════════════════════════════════════
async function cmdApk(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    const apkInfo = await getApkInfo(query);
    if (!apkInfo) return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر (مثلاً: zarchiver).' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    try {
        await sock.sendMessage(jid, { text: `📦 *${apkInfo.name}*\n⬇️ كنحمل...` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
        await sock.sendMessage(jid, {
            document: { url: apkInfo.url },
            mimetype: 'application/vnd.android.package-archive',
            fileName: `${sanitize(apkInfo.name)}.apk`,
            caption: `✅ *${apkInfo.name}*`,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('APK error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .suggest
// ═══════════════════════════════════════════════
async function cmdSuggest(jid, msg) {
    const cats = ['أغاني عربية جديدة', 'موسيقى راي', 'أغاني شعبية مغربية', 'موسيقى هادئة', 'أغاني راب عربي'];
    const cat = cats[Math.floor(Math.random() * cats.length)];
    const media = await searchAndDownloadYouTube(cat, 'audio');
    if (!media) return sock.sendMessage(jid, { text: '❌ ما لقيتش اقتراحات دابا.' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { image: media.thumbnail ? { url: media.thumbnail } : undefined, caption: `🎵 *اقتراح:* ${media.title}\n\n💡 ${PREFIX}song ${media.title}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
}

// ═══════════════════════════════════════════════
// .enhance
// ═══════════════════════════════════════════════
async function cmdEnhance(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.imageMessage) return sock.sendMessage(jid, { text: `❌ خاصك ترد على صورة باش تحسنها.` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: '🖼️ كنحسن الجودة...' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const buffer = await streamToBuffer(stream);
        const enhanced = await sharp(buffer).sharpen({ sigma: 1.2, m1: 0.5, m2: 1.5 }).modulate({ brightness: 1.08, saturation: 1.1 }).gamma(1.1).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
        await sock.sendMessage(jid, { image: enhanced, caption: '✅ تحسين الجودة بفضل *Star6 Bot*' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .sticker
// ═══════════════════════════════════════════════
async function cmdSticker(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted || (!quoted.imageMessage && !quoted.videoMessage)) return sock.sendMessage(jid, { text: `❌ رد على صورة أو فيديو.` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: '🎨 كنصاوب الملصق...' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const buffer = await streamToBuffer(stream);

        if (quoted.imageMessage) {
            const webp = await sharp(buffer).resize(512, 512, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 90 }).toBuffer();
            await sock.sendMessage(jid, { sticker: webp }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
        } else {
            const webpBuffer = await new Promise((resolve, reject) => {
                const outChunks = []; const outStream = new PassThrough();
                outStream.on('data', c => outChunks.push(c)); outStream.on('end', () => resolve(Buffer.concat(outChunks))); outStream.on('error', reject);
                ffmpeg().input(buffer).inputFormat('mp4').outputOptions(['-vcodec', 'libwebp', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15', '-loop', '0', '-an', '-vsync', '0', '-t', '00:00:05']).format('webp').on('error', reject).pipe(outStream, { end: true });
            });
            await sock.sendMessage(jid, { sticker: webpBuffer }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
        }
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .toimg
// ═══════════════════════════════════════════════
async function cmdToImg(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.stickerMessage) return sock.sendMessage(jid, { text: `❌ رد على ملصق.` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const png = await sharp(await streamToBuffer(stream)).png().toBuffer();
        await sock.sendMessage(jid, { image: png, caption: '✅' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .ocr
// ═══════════════════════════════════════════════
async function cmdOcr(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.imageMessage) return sock.sendMessage(jid, { text: `❌ رد على صورة.` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    await sock.sendMessage(jid, { text: '🔍 كنقرا...' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const processed = await sharp(await streamToBuffer(stream)).grayscale().normalize().toBuffer();
        const { data: { text } } = await Tesseract.recognize(processed, 'eng', { logger: () => {} });
        await sock.sendMessage(jid, { text: `📄 *النص:*\n\n${text.trim() || '(فارغ)'}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// .weather
// ═══════════════════════════════════════════════
async function cmdWeather(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}weather Casablanca` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    try {
        const res = await axios.get(`https://wttr.in/${encodeURIComponent(query)}?format=j1`, { timeout: 15000, headers: { 'User-Agent': 'curl/7.68.0' } });
        const c = res.data?.current_condition?.[0];
        if (!c) return sock.sendMessage(jid, { text: '❌ ما لقيتش.' }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
        await sock.sendMessage(jid, { text: `🌤️ *${query}:*\n🌡️ ${c.temp_C}°C\n📝 ${c.weatherDesc?.[0]?.value || ''}\n💧 ${c.humidity}%\n💨 ${c.windspeedKmph} km/h` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg, mediaUploadTimeoutMs: 60000 });
    }
}

// ═══════════════════════════════════════════════
// تشغيل البوت
// ═══════════════════════════════════════════════
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));

startBot().catch((e) => {
    console.error('❌ Fatal startup error:', e);
    process.exit(1);
});
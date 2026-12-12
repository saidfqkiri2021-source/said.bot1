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
import axios from 'axios';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { PassThrough } from 'stream';
import { wrapSocket, classifyDisconnect } from 'baileys-antiban';
import youtubedl from 'youtube-dl-exec';
import { ApkPure } from '@lurepos/apkpure';
import YTSearch from 'yt-search-lib';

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

// ═══════════════════════════════════════════════
// MENU (محدث)
// ═══════════════════════════════════════════════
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
// أدوات مساعدة
// ═══════════════════════════════════════════════
function withTimeout(promise, ms, errorMsg = 'العملية خدات وقت طويل') {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(errorMsg)), ms)),
    ]);
}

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

// ═══════════════════════════════════════════════
// 🔍 نظام البحث متعدد المصادر
// ═══════════════════════════════════════════════
const INVIDIOUS_INSTANCES = [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yewtu.be',
];

async function searchYouTube(query) {
    // المحاولة 1: yt-search-lib (InnerTube - سريع)
    try {
        const client = new YTSearch({ useCache: false });
        const results = await withTimeout(client.search(query, { limit: 1 }), 10000, 'yt-search-lib timeout');
        if (results && results.length > 0) {
            const v = results[0];
            console.log(`✅ yt-search-lib: ${v.title}`);
            return {
                title: v.title,
                url: v.link || `https://www.youtube.com/watch?v=${v.videoId}`,
                duration: v.duration,
                thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
                author: v.author?.name || 'غير معروف',
                id: v.videoId,
            };
        }
    } catch (e) {
        console.log(`⚠️ yt-search-lib failed: ${e.message}`);
    }

    // المحاولة 2: Invidious API
    for (const instance of INVIDIOUS_INSTANCES) {
        try {
            const res = await withTimeout(
                axios.get(`${instance}/api/v1/search`, {
                    params: { q: query, type: 'video' },
                    timeout: 6000,
                }),
                8000,
                'Invidious timeout'
            );
            if (res.data?.length > 0) {
                const v = res.data[0];
                console.log(`✅ Invidious (${instance}): ${v.title}`);
                return {
                    title: v.title,
                    url: `https://www.youtube.com/watch?v=${v.videoId}`,
                    duration: v.lengthSeconds,
                    thumbnail: v.videoThumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
                    author: v.author,
                    id: v.videoId,
                };
            }
        } catch (e) {
            console.log(`⚠️ Invidious (${instance}) failed: ${e.message}`);
        }
    }

    // المحاولة 3: yt-dlp (كخيار أخير)
    try {
        const result = await withTimeout(
            youtubedl(`ytsearch1:${query}`, {
                dumpSingleJson: true,
                noWarnings: true,
                noCallHome: true,
                noCheckCertificates: true,
                skipDownload: true,
                flatPlaylist: true,
                extractorArgs: 'youtube:player_client=web_creator,web',
            }),
            20000,
            'yt-dlp search timeout'
        );
        const video = result?.entries?.[0] || result;
        if (video?.webpage_url) {
            console.log(`✅ yt-dlp: ${video.title}`);
            return {
                title: video.title || 'بدون عنوان',
                url: video.webpage_url,
                duration: video.duration || 0,
                thumbnail: video.thumbnail || null,
                author: video.uploader || video.channel || 'غير معروف',
                id: video.id,
            };
        }
    } catch (e) {
        console.error('yt-dlp search error:', e.message);
    }

    return null;
}

// ═══════════════════════════════════════════════
// 📦 نظام تحميل APK متعدد المصادر
// ═══════════════════════════════════════════════
const apkpureClient = new ApkPure({ outputDir: './temp_apk' });

async function downloadApk(query) {
    // المحاولة 1: apkpure (مكتبة npm)
    try {
        const apps = await withTimeout(apkpureClient.searchPackages(query), 10000, 'apkpure search timeout');
        if (apps?.length > 0) {
            const app = apps[0];
            console.log(`✅ apkpure: ${app.name}`);
            const result = await withTimeout(
                apkpureClient.downloadPackage(app.packageName, { limit: 1 }),
                60000,
                'apkpure download timeout'
            );
            if (result?.filePath) {
                const fs = await import('fs');
                const buffer = fs.readFileSync(result.filePath);
                return { name: app.name, buffer, packageName: app.packageName };
            }
        }
    } catch (e) {
        console.log(`⚠️ apkpure failed: ${e.message}`);
    }

    // المحاولة 2: Aptoide API
    try {
        const searchRes = await axios.get('https://ws75.aptoide.com/api/7/apps/search', {
            params: { query, limit: 1, trusted: true },
            timeout: 10000,
        });
        const app = searchRes.data?.datasets?.search?.[0];
        if (app) {
            const metaRes = await axios.get('https://ws75.aptoide.com/api/7/app/getMeta', {
                params: { package_name: app.package, trusted: true },
                timeout: 10000,
            });
            const file = metaRes.data?.nodes?.meta?.data?.file;
            if (file?.path) {
                console.log(`✅ Aptoide: ${app.name}`);
                const dl = await withTimeout(
                    axios.get(file.path, { responseType: 'arraybuffer', timeout: 60000 }),
                    60000,
                    'Aptoide download timeout'
                );
                return { name: app.name, buffer: Buffer.from(dl.data), packageName: app.package };
            }
        }
    } catch (e) {
        console.log(`⚠️ Aptoide failed: ${e.message}`);
    }

    return null;
}

// ═══════════════════════════════════════════════
// بدء البوت (مع الحماية)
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
        await sock.sendMessage(jid, { text: 'وعليكم السلام 🌹 كتب .menu' });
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
        await sock.sendMessage(jid, { text: `❌ خطأ: ${e.message}` }, { quoted: msg }).catch(() => {});
    }
}

// ═══════════════════════════════════════════════
// الأوامر (مع تحسينات)
// ═══════════════════════════════════════════════
async function cmdSong(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}song اسم الأغنية` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const video = await searchYouTube(query);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى أو بالإنجليزية.' }, { quoted: msg });

    if (video.thumbnail) {
        try { await sock.sendMessage(jid, { image: { url: video.thumbnail }, caption: `🎵 *${video.title}*\n👤 ${video.author}\n\n⬇️ كنحمل...` }, { quoted: msg }); } catch {}
    }

    try {
        const audioBuffer = await withTimeout(
            youtubedl(video.url, {
                extractAudio: true, audioFormat: 'mp3', audioQuality: 128, output: '-',
                noWarnings: true, noCallHome: true, noCheckCertificates: true,
                extractorArgs: 'youtube:player_client=web_creator,web',
            }).then(o => Buffer.from(o)),
            90000, 'تحميل الأغنية خد وقت طويل'
        );
        await sock.sendMessage(jid, { audio: audioBuffer, mimetype: 'audio/mpeg', fileName: `${sanitize(video.title)}.mp3`, ptt: false }, { quoted: msg, mediaUploadTimeoutMs: 120000 });
    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

async function cmdPlay(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}play اسم الفيديو` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const video = await searchYouTube(query);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى.' }, { quoted: msg });

    if (video.thumbnail) {
        try { await sock.sendMessage(jid, { image: { url: video.thumbnail }, caption: `🎬 *${video.title}*\n\n⬇️ كنحمل...` }, { quoted: msg }); } catch {}
    }

    try {
        const videoBuffer = await withTimeout(
            youtubedl(video.url, {
                format: 'best[filesize<45M]/best', output: '-', noWarnings: true, noCallHome: true, noCheckCertificates: true,
                extractorArgs: 'youtube:player_client=web_creator,web',
            }).then(o => Buffer.from(o)),
            120000, 'تحميل الفيديو خد وقت طويل'
        );
        await sock.sendMessage(jid, { video: videoBuffer, mimetype: 'video/mp4', fileName: `${sanitize(video.title)}.mp4`, caption: `🎬 ${video.title}` }, { quoted: msg, mediaUploadTimeoutMs: 120000 });
    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب ${PREFIX}song.` }, { quoted: msg });
    }
}

async function cmdApk(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const apk = await downloadApk(query);
    if (!apk) return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر (مثلاً: zarchiver).' }, { quoted: msg });

    await sock.sendMessage(jid, {
        document: apk.buffer,
        mimetype: 'application/vnd.android.package-archive',
        fileName: `${sanitize(apk.name)}.apk`,
        caption: `✅ *${apk.name}*`,
    }, { quoted: msg, mediaUploadTimeoutMs: 180000 });
}

async function cmdSuggest(jid, msg) {
    const cats = ['أغاني عربية جديدة', 'موسيقى راي', 'أغاني شعبية مغربية', 'موسيقى هادئة', 'أغاني راب عربي'];
    const cat = cats[Math.floor(Math.random() * cats.length)];
    const video = await searchYouTube(cat);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش اقتراحات دابا.' }, { quoted: msg });
    await sock.sendMessage(jid, { image: video.thumbnail ? { url: video.thumbnail } : undefined, caption: `🎵 *اقتراح:* ${video.title}\n\n💡 ${PREFIX}song ${video.title}` }, { quoted: msg });
}

async function cmdChannel(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}channel اسم القناة` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على قناة: *${query}*...` }, { quoted: msg });

    try {
        const searchRes = await youtubedl(`ytsearch1:${query} channel`, { dumpSingleJson: true, skipDownload: true, flatPlaylist: true, noWarnings: true });
        const channelUrl = searchRes?.entries?.[0]?.channel_url || searchRes?.channel_url;
        if (!channelUrl) return sock.sendMessage(jid, { text: '❌ ما لقيتش القناة.' }, { quoted: msg });

        const videosRes = await youtubedl(`${channelUrl}/videos`, { dumpSingleJson: true, skipDownload: true, flatPlaylist: true, playlistEnd: 10, noWarnings: true });
        const videos = (videosRes?.entries || []).filter(v => v.webpage_url);

        if (videos.length === 0) return sock.sendMessage(jid, { text: '❌ القناة ما فيهاش فيديوهات.' }, { quoted: msg });

        const list = videos.map((v, i) => `${i + 1}. ${v.title}`).join('\n');
        await sock.sendMessage(jid, { text: `📺 *فيديوهات ${query}:*\n\n${list}\n\n💡 ${PREFIX}play <اسم الفيديو>` }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل جلب القناة: ${e.message}` }, { quoted: msg });
    }
}

// ... (باقي الأوامر: enhance, sticker, toimg, ocr, weather) كما هي ...
// يمكنك نسخها من الرد السابق، فهي لم تتغير.

async function cmdEnhance(jid, msg) { /* ... */ }
async function cmdSticker(jid, msg) { /* ... */ }
async function cmdToImg(jid, msg) { /* ... */ }
async function cmdOcr(jid, msg) { /* ... */ }
async function cmdWeather(jid, query, msg) { /* ... */ }

// ═══════════════════════════════════════════════
// تشغيل
// ═══════════════════════════════════════════════
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));

startBot().catch((e) => { console.error('❌ Fatal startup error:', e); process.exit(1); });
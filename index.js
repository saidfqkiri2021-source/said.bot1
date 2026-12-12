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
import fs from 'fs';
import youtubedl from 'youtube-dl-exec';
import { wrapSocket, classifyDisconnect } from 'baileys-antiban';
import { search as aptoideSearch, download as aptoideDownload } from 'aptoide-scraper';

ffmpeg.setFfmpegPath(ffmpegPath);

// ═══════════════════════════════════════════════
// الإعدادات
// ═══════════════════════════════════════════════
const PHONE_NUMBER = process.env.PHONE_NUMBER || '212619008366';
const PREFIX = process.env.PREFIX || '.';
const PORT = process.env.PORT || 3000;
const SESSION_DIR = process.env.SESSION_DIR || 'auth_info';
const MAX_FILE_SIZE_MB = 500;
const MAX_PAIRING_ATTEMPTS = 3;
let pairingAttempts = 0;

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
// 🔍 البحث متعدد المصادر (Invidious + yt-dlp)
// ═══════════════════════════════════════════════
const INVIDIOUS_INSTANCES = [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yewtu.be',
];

async function searchYouTube(query) {
    for (const instance of INVIDIOUS_INSTANCES) {
        try {
            const res = await withTimeout(
                axios.get(`${instance}/api/v1/search`, {
                    params: { q: query, type: 'video' },
                    timeout: 6000,
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                }),
                8000,
                'Invidious timeout'
            );
            if (res.data && res.data.length > 0) {
                const v = res.data[0];
                console.log(`✅ Invidious (${instance}): ${v.title}`);
                return {
                    title: v.title,
                    url: `https://www.youtube.com/watch?v=${v.videoId}`,
                    duration: v.lengthSeconds,
                    thumbnail: v.videoThumbnails?.[0]?.url
                        || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
                    author: v.author,
                    id: v.videoId,
                };
            }
        } catch (e) {
            console.log(`⚠️ Invidious (${instance}) failed: ${e.message}`);
        }
    }

    try {
        const result = await withTimeout(
            youtubedl(`ytsearch1:${query}`, {
                dumpSingleJson: true,
                noWarnings: true,
                noCallHome: true,
                noCheckCertificates: true,
                skipDownload: true,
                flatPlaylist: true,
                extractorArgs: 'youtube:player_client=web_creator,web,tv',
            }),
            30000,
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
// 📦 تحميل APK (Aptoide Scraper + APKPure API fallback)
// ═══════════════════════════════════════════════
async function getApkInfo(query) {
    // المحاولة 1: Aptoide (aptoide-scraper)
    try {
        const searchResults = await withTimeout(
            aptoideSearch(query),
            15000,
            'Aptoide search timeout'
        );
        if (searchResults && searchResults.length > 0) {
            const app = searchResults[0];
            console.log(`✅ Aptoide (scraper): ${app.name}`);
            const downloadInfo = await withTimeout(
                aptoideDownload(app.id),
                20000,
                'Aptoide download info timeout'
            );
            if (downloadInfo && downloadInfo.url) {
                return { name: app.name, url: downloadInfo.url, source: 'aptoide' };
            }
        }
    } catch (e) {
        console.log(`⚠️ Aptoide (scraper) failed: ${e.message}`);
    }

    // المحاولة 2: APKPure API المباشر
    try {
        // 2.1 البحث عن الحزمة (باستخدام package_name أو query)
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
            // 2.2 الحصول على رابط التحميل المباشر
            const directUrl = `https://d.apkpure.com/b/APK/${firstApp.package_name}?version=latest`;
            console.log(`✅ APKPure API: ${firstApp.title || firstApp.package_name}`);
            return {
                name: firstApp.title || firstApp.package_name,
                url: directUrl,
                source: 'apkpure'
            };
        }
    } catch (e) {
        console.log(`⚠️ APKPure API failed: ${e.message}`);
    }

    return null;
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
                    console.log(`📌 PAIRING CODE: ${pretty}`);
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
// .song — تحميل أغنية (Stream)
// ═══════════════════════════════════════════════
async function cmdSong(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}song اسم الأغنية` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const video = await searchYouTube(query);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى.' }, { quoted: msg });

    if (video.thumbnail) {
        try { await sock.sendMessage(jid, { image: { url: video.thumbnail }, caption: `🎵 *${video.title}*\n👤 ${video.author}\n\n⬇️ كنحمل...` }, { quoted: msg }); } catch {}
    }

    try {
        const audioProcess = youtubedl.exec(video.url, {
            extractAudio: true, audioFormat: 'mp3', audioQuality: 128, output: '-',
            noWarnings: true, noCallHome: true, noCheckCertificates: true,
            extractorArgs: 'youtube:player_client=web_creator,web,tv',
        });

        await sock.sendMessage(jid, {
            audio: { stream: audioProcess.stdout },
            mimetype: 'audio/mpeg',
            fileName: `${sanitize(video.title)}.mp3`,
            ptt: false,
        }, { quoted: msg, mediaUploadTimeoutMs: 180000 });
    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .play — تحميل فيديو (Stream)
// ═══════════════════════════════════════════════
async function cmdPlay(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}play اسم الفيديو` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const video = await searchYouTube(query);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش نتائج. جرب كلمة أخرى.' }, { quoted: msg });

    if (video.thumbnail) {
        try { await sock.sendMessage(jid, { image: { url: video.thumbnail }, caption: `🎬 *${video.title}*\n\n⬇️ كنحمل...` }, { quoted: msg }); } catch {}
    }

    try {
        const videoProcess = youtubedl.exec(video.url, {
            format: `best[filesize<${MAX_FILE_SIZE_MB}M]/best`,
            output: '-',
            noWarnings: true, noCallHome: true, noCheckCertificates: true,
            extractorArgs: 'youtube:player_client=web_creator,web,tv',
        });

        await sock.sendMessage(jid, {
            video: { stream: videoProcess.stdout },
            mimetype: 'video/mp4',
            fileName: `${sanitize(video.title)}.mp4`,
            caption: `🎬 ${video.title}`,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب ${PREFIX}song.` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .channel — فيديوهات قناة يوتيوب
// ═══════════════════════════════════════════════
async function cmdChannel(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}channel اسم القناة` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على قناة: *${query}*...` }, { quoted: msg });

    try {
        const searchResult = await withTimeout(
            youtubedl(`ytsearch1:${query} channel`, { dumpSingleJson: true, skipDownload: true, flatPlaylist: true, noWarnings: true }),
            25000, 'البحث على القناة خد وقت طويل'
        );
        const channelUrl = searchResult?.entries?.[0]?.channel_url || searchResult?.channel_url;
        if (!channelUrl) return sock.sendMessage(jid, { text: '❌ ما لقيتش القناة.' }, { quoted: msg });

        const videosResult = await withTimeout(
            youtubedl(`${channelUrl}/videos`, { dumpSingleJson: true, skipDownload: true, flatPlaylist: true, playlistEnd: 10, noWarnings: true }),
            40000, 'جلب فيديوهات القناة خد وقت طويل'
        );
        const videos = (videosResult?.entries || []).filter(v => v.webpage_url && v.title);
        if (videos.length === 0) return sock.sendMessage(jid, { text: '❌ القناة ما فيهاش فيديوهات.' }, { quoted: msg });

        const list = videos.map((v, i) => `${i + 1}. *${v.title}*`).join('\n');
        await sock.sendMessage(jid, { text: `📺 *فيديوهات ${query}:*\n\n${list}\n\n💡 ${PREFIX}play <اسم الفيديو>` }, { quoted: msg });
    } catch (e) {
        console.error('Channel error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل جلب القناة: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .apk — تحميل تطبيق (Stream)
// ═══════════════════════════════════════════════
async function cmdApk(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const apkInfo = await getApkInfo(query);
    if (!apkInfo) return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر (مثلاً: zarchiver).' }, { quoted: msg });

    try {
        await sock.sendMessage(jid, { text: `📦 *${apkInfo.name}*\n⬇️ كنحمل...` }, { quoted: msg });

        const mediaInput = { url: apkInfo.url };

        await sock.sendMessage(jid, {
            document: mediaInput,
            mimetype: 'application/vnd.android.package-archive',
            fileName: `${sanitize(apkInfo.name)}.apk`,
            caption: `✅ *${apkInfo.name}*`,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('APK error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .suggest — اقتراحات
// ═══════════════════════════════════════════════
async function cmdSuggest(jid, msg) {
    const cats = ['أغاني عربية جديدة', 'موسيقى راي', 'أغاني شعبية مغربية', 'موسيقى هادئة', 'أغاني راب عربي'];
    const cat = cats[Math.floor(Math.random() * cats.length)];
    const video = await searchYouTube(cat);
    if (!video) return sock.sendMessage(jid, { text: '❌ ما لقيتش اقتراحات دابا.' }, { quoted: msg });
    await sock.sendMessage(jid, { image: video.thumbnail ? { url: video.thumbnail } : undefined, caption: `🎵 *اقتراح:* ${video.title}\n\n💡 ${PREFIX}song ${video.title}` }, { quoted: msg });
}

// ═══════════════════════════════════════════════
// .enhance — تحسين جودة صورة
// ═══════════════════════════════════════════════
async function cmdEnhance(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.imageMessage) return sock.sendMessage(jid, { text: `❌ خاصك ترد على صورة باش تحسنها.` }, { quoted: msg });
    await sock.sendMessage(jid, { text: '🖼️ كنحسن الجودة...' }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const buffer = await streamToBuffer(stream);
        const enhanced = await sharp(buffer).sharpen({ sigma: 1.2, m1: 0.5, m2: 1.5 }).modulate({ brightness: 1.08, saturation: 1.1 }).gamma(1.1).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
        await sock.sendMessage(jid, { image: enhanced, caption: '✅ تحسين الجودة بفضل *Star6 Bot*' }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .sticker — صنع ملصق
// ═══════════════════════════════════════════════
async function cmdSticker(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted || (!quoted.imageMessage && !quoted.videoMessage)) return sock.sendMessage(jid, { text: `❌ رد على صورة أو فيديو.` }, { quoted: msg });
    await sock.sendMessage(jid, { text: '🎨 كنصاوب الملصق...' }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const buffer = await streamToBuffer(stream);

        if (quoted.imageMessage) {
            const webp = await sharp(buffer).resize(512, 512, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 90 }).toBuffer();
            await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
        } else {
            const webpBuffer = await new Promise((resolve, reject) => {
                const outChunks = []; const outStream = new PassThrough();
                outStream.on('data', c => outChunks.push(c)); outStream.on('end', () => resolve(Buffer.concat(outChunks))); outStream.on('error', reject);
                ffmpeg().input(buffer).inputFormat('mp4').outputOptions(['-vcodec', 'libwebp', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15', '-loop', '0', '-an', '-vsync', '0', '-t', '00:00:05']).format('webp').on('error', reject).pipe(outStream, { end: true });
            });
            await sock.sendMessage(jid, { sticker: webpBuffer }, { quoted: msg });
        }
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .toimg — تحويل ملصق لصورة
// ═══════════════════════════════════════════════
async function cmdToImg(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.stickerMessage) return sock.sendMessage(jid, { text: `❌ رد على ملصق.` }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const png = await sharp(await streamToBuffer(stream)).png().toBuffer();
        await sock.sendMessage(jid, { image: png, caption: '✅' }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .ocr — استخراج النص من صورة
// ═══════════════════════════════════════════════
async function cmdOcr(jid, msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (!quoted?.imageMessage) return sock.sendMessage(jid, { text: `❌ رد على صورة.` }, { quoted: msg });
    await sock.sendMessage(jid, { text: '🔍 كنقرا...' }, { quoted: msg });

    try {
        const ctxInfo = msg.message.extendedTextMessage.contextInfo;
        const stream = await downloadMediaMessage({ key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant }, message: quoted }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });
        const processed = await sharp(await streamToBuffer(stream)).grayscale().normalize().toBuffer();
        const { data: { text } } = await Tesseract.recognize(processed, 'eng', { logger: () => {} });
        await sock.sendMessage(jid, { text: `📄 *النص:*\n\n${text.trim() || '(فارغ)'}` }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .weather — حالة الطقس
// ═══════════════════════════════════════════════
async function cmdWeather(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}weather Casablanca` }, { quoted: msg });

    try {
        const res = await axios.get(`https://wttr.in/${encodeURIComponent(query)}?format=j1`, { timeout: 15000, headers: { 'User-Agent': 'curl/7.68.0' } });
        const c = res.data?.current_condition?.[0];
        if (!c) return sock.sendMessage(jid, { text: '❌ ما لقيتش.' }, { quoted: msg });
        await sock.sendMessage(jid, { text: `🌤️ *${query}:*\n🌡️ ${c.temp_C}°C\n📝 ${c.weatherDesc?.[0]?.value || ''}\n💧 ${c.humidity}%\n💨 ${c.windspeedKmph} km/h` }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: `❌ فشل: ${e.message}` }, { quoted: msg });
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
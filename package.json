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
    proto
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

ffmpeg.setFfmpegPath(ffmpegPath);

const PHONE_NUMBER = process.env.PHONE_NUMBER || '212619008366';
const PREFIX = process.env.PREFIX || '.';
const PORT = process.env.PORT || 3000;
const REDIS_URL = process.env.REDIS_URL;
const COOKIES_PATH = '/etc/secrets/cookies.txt';
const MAX_FILE_SIZE_MB = 500;
const MAX_PAIRING_ATTEMPTS = 3;
let pairingAttempts = 0;

if (!REDIS_URL) {
    console.error('REDIS_URL is missing');
    process.exit(1);
}

const MENU = 'Star6 Bot Commands:\n\n' +
    PREFIX + 'song <name> - Download MP3\n' +
    PREFIX + 'play <name> - Download Video\n' +
    PREFIX + 'channel <name> - YouTube Channel\n' +
    PREFIX + 'apk <name> - Download APK\n' +
    PREFIX + 'sticker - Make sticker (reply to media)\n' +
    PREFIX + 'toimg - Sticker to image (reply)\n' +
    PREFIX + 'enhance - Enhance image (reply)\n' +
    PREFIX + 'ocr - Extract text (reply)\n' +
    PREFIX + 'weather <city>\n' +
    PREFIX + 'suggest - Suggestions\n' +
    PREFIX + 'menu - Show menu';

const app = express();
app.get('/', function(req, res) { res.send('Star6 Bot is alive!'); });
app.get('/health', function(req, res) { res.json({ status: 'ok', uptime: process.uptime() }); });
app.listen(PORT, function() { console.log('Server on port ' + PORT); });

const redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 5,
    enableReadyCheck: true,
    retryStrategy: function(times) { return Math.min(times * 200, 5000); }
});
redis.on('connect', function() { console.log('Redis connected'); });
redis.on('error', function(e) { console.error('Redis error:', e.message); });

let sock = null;
let reconnectAttempts = 0;
let isPairingInProgress = false;

async function useRedisAuthState(redisClient, prefix) {
    if (!prefix) prefix = 'baileys-star6';

    async function writeData(data, key) {
        try {
            await redisClient.set(prefix + ':' + key, JSON.stringify(data, BufferJSON.replacer));
        } catch (e) {
            console.error('Redis write ' + key + ':', e.message);
        }
    }

    async function readData(key) {
        try {
            const d = await redisClient.get(prefix + ':' + key);
            return d ? JSON.parse(d, BufferJSON.reviver) : null;
        } catch (e) {
            console.error('Redis read ' + key + ':', e.message);
            return null;
        }
    }

    async function removeData(key) {
        try {
            await redisClient.del(prefix + ':' + key);
        } catch (e) {
            console.error('Redis del ' + key + ':', e.message);
        }
    }

    let creds = await readData('creds');
    if (!creds) {
        creds = initAuthCreds();
        await writeData(creds, 'creds');
        console.log('New session created in Redis');
    } else {
        console.log('Session loaded from Redis');
    }

    const state = {
        creds: creds,
        keys: {
            get: async function(type, ids) {
                const data = {};
                await Promise.all(ids.map(async function(id) {
                    let v = await readData(type + '-' + id);
                    if (type === 'app-state-sync-key' && v) {
                        v = proto.Message.AppStateSyncKeyData.fromObject(v);
                    }
                    data[id] = v;
                }));
                return data;
            },
            set: async function(data) {
                const tasks = [];
                for (const cat in data) {
                    for (const id in data[cat]) {
                        const v = data[cat][id];
                        const k = cat + '-' + id;
                        tasks.push(v ? writeData(v, k) : removeData(k));
                    }
                }
                await Promise.all(tasks);
            }
        }
    };

    return {
        state: state,
        saveCreds: async function() {
            await writeData(state.creds, 'creds');
        }
    };
}

function withTimeout(promise, ms, errMsg) {
    if (!errMsg) errMsg = 'timeout';
    return Promise.race([
        promise,
        new Promise(function(_, reject) {
            setTimeout(function() { reject(new Error(errMsg)); }, ms);
        })
    ]);
}

function sanitize(name) {
    return String(name || 'file')
        .replace(/[\\/:*?"<>|]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
}

function formatDuration(s) {
    if (!s) return '0:00';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    if (h > 0) {
        return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
    }
    return m + ':' + String(sec).padStart(2, '0');
}

async function streamToBuffer(stream) {
    if (Buffer.isBuffer(stream)) return stream;
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

async function searchYouTube(query) {
    const opts = {
        dumpSingleJson: true,
        noWarnings: true,
        noCallHome: true,
        noCheckCertificates: true,
        skipDownload: true,
        flatPlaylist: true,
        extractorArgs: 'youtube:player_skip=webpage,configs;player_client=tv,mweb,web_safari',
        cookiefile: COOKIES_PATH
    };

    try {
        console.log('[yt-dlp] Searching: ' + query);
        const r = await withTimeout(youtubedl('ytsearch1:' + query, opts), 30000, 'search timeout');
        const v = (r && r.entries && r.entries[0]) || r;
        if (v && v.webpage_url) {
            console.log('[yt-dlp] Found: ' + v.title);
            return {
                title: v.title || 'Untitled',
                url: v.webpage_url,
                duration: v.duration || 0,
                thumbnail: v.thumbnail || null,
                author: v.uploader || v.channel || 'Unknown'
            };
        }
    } catch (e) {
        console.error('[yt-dlp] Search failed:', e.message);
    }
    return null;
}

async function getApkInfo(query) {
    try {
        const r = await withTimeout(aptoideSearch(query), 15000, 'apt search');
        if (r && r.length > 0) {
            const app = r[0];
            const d = await withTimeout(aptoideDownload(app.id), 20000, 'apt dl');
            if (d && d.url) {
                console.log('Aptoide: ' + app.name);
                return { name: app.name, url: d.url };
            }
        }
    } catch (e) {
        console.log('Aptoide failed: ' + e.message);
    }

    try {
        const r = await withTimeout(axios.get('https://api.pureapk.com/m/v3/cms/app_search', {
            params: { hl: 'en', q: query },
            timeout: 15000,
            headers: { 'User-Agent': 'APKPure/3.19.35 (Aegon)' }
        }), 15000, 'apkpure');

        const app = r.data && r.data.data && r.data.data[0];
        if (app && app.package_name) {
            console.log('APKPure: ' + app.title);
            return {
                name: app.title || app.package_name,
                url: 'https://d.apkpure.com/b/APK/' + app.package_name + '?version=latest'
            };
        }
    } catch (e) {
        console.log('APKPure failed: ' + e.message);
    }
    return null;
}

async function startBot() {
    try {
        const authResult = await useRedisAuthState(redis);
        const state = authResult.state;
        const saveCreds = authResult.saveCreds;

        const verResult = await fetchLatestWaWebVersion();
        const version = verResult.version;

        const rawSock = makeWASocket({
            version: version,
            auth: state,
            logger: Pino({ level: 'warn' }),
            browser: Browsers.macOS('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            getMessage: async function() { return undefined; },
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000
        });

        sock = wrapSocket(rawSock, {
            rateLimit: {
                maxPerMinute: 15,
                maxPerHour: 200,
                maxPerDay: 1000,
                minDelayMs: 800,
                maxDelayMs: 3000
            },
            simulatePresence: true
        });

        sock.ev.on('creds.update', saveCreds);

        let pairingCodeRequested = false;

        sock.ev.on('connection.update', async function(update) {
            const connection = update.connection;
            const qr = update.qr;
            const lastDisconnect = update.lastDisconnect;

            if ((qr || connection === 'connecting') && !sock.authState.creds.registered && !pairingCodeRequested) {
                if (pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
                    console.log('Max pairing attempts reached. Wait 30 min.');
                    isPairingInProgress = false;
                    return;
                }

                pairingAttempts++;
                pairingCodeRequested = true;
                isPairingInProgress = true;

                try {
                    await delay(5000);
                    const code = await sock.requestPairingCode(PHONE_NUMBER);
                    const pretty = (code && code.match(/.{1,4}/g) && code.match(/.{1,4}/g).join('-')) || code;
                    console.log('PAIRING CODE: ' + pretty);
                } catch (e) {
                    console.error('Pairing failed:', e.message);
                    pairingCodeRequested = false;
                    isPairingInProgress = false;
                }
            }

            if (connection === 'open') {
                console.log('WhatsApp connected!');
                console.log('Session saved in Redis');
                reconnectAttempts = 0;
                pairingAttempts = 0;
                isPairingInProgress = false;
            }

            if (connection === 'close') {
                const sc = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
                let cls = null;
                try { cls = classifyDisconnect(sc); } catch (e) {}

                if (sc === DisconnectReason.restartRequired) {
                    await delay(1000);
                    startBot();
                    return;
                }

                if (isPairingInProgress && !sock.authState.creds.registered) {
                    return;
                }

                if (cls && cls.category === 'rate-limited') {
                    await delay(30000);
                    startBot();
                    return;
                }

                if (sc !== DisconnectReason.loggedOut && reconnectAttempts < 5) {
                    reconnectAttempts++;
                    const backoff = (cls && cls.backoffMs) || Math.min(5000 * reconnectAttempts, 30000);
                    await delay(backoff);
                    startBot();
                }
            }
        });

        sock.ev.on('messages.upsert', handleMessage);
    } catch (e) {
        console.error('startBot error:', e);
        await delay(10000);
        startBot();
    }
}

async function handleMessage(data) {
    if (data.type !== 'notify') return;
    const messages = data.messages;
    const msg = messages[0];
    if (!msg || !msg.message) return;
    if (msg.key.fromMe) return;
    if (msg.key.remoteJid === 'status@broadcast') return;

    const jid = msg.key.remoteJid;
    if (!jid) return;

    let text = '';
    if (msg.message.conversation) text = msg.message.conversation;
    else if (msg.message.extendedTextMessage) text = msg.message.extendedTextMessage.text || '';
    else if (msg.message.imageMessage) text = msg.message.imageMessage.caption || '';
    else if (msg.message.videoMessage) text = msg.message.videoMessage.caption || '';

    const lower = text.toLowerCase().trim();
    if (lower === 'salam' || lower.indexOf('salam') === 0) {
        await sock.sendMessage(jid, { text: 'Salam! Type .menu for commands' });
        return;
    }

    if (text.indexOf(PREFIX) !== 0) return;

    const args = text.slice(PREFIX.length).trim().split(/\s+/);
    const cmd = (args.shift() || '').toLowerCase();
    const query = args.join(' ').trim();

    console.log('CMD ' + PREFIX + cmd + ' ' + query);

    try {
        await sock.readMessages([msg.key]);
        await sock.sendPresenceUpdate('composing', jid);
        await delay(500 + Math.random() * 700);

        if (cmd === 'menu' || cmd === 'help' || cmd === 'start') {
            await sock.sendMessage(jid, { text: MENU }, { quoted: msg });
        } else if (cmd === 'song' || cmd === 'audio') {
            await cmdSong(jid, query, msg);
        } else if (cmd === 'play' || cmd === 'video') {
            await cmdPlay(jid, query, msg);
        } else if (cmd === 'channel') {
            await cmdChannel(jid, query, msg);
        } else if (cmd === 'apk' || cmd === 'app') {
            await cmdApk(jid, query, msg);
        } else if (cmd === 'suggest') {
            await cmdSuggest(jid, msg);
        } else if (cmd === 'enhance') {
            await cmdEnhance(jid, msg);
        } else if (cmd === 'sticker') {
            await cmdSticker(jid, msg);
        } else if (cmd === 'toimg') {
            await cmdToImg(jid, msg);
        } else if (cmd === 'ocr') {
            await cmdOcr(jid, msg);
        } else if (cmd === 'weather') {
            await cmdWeather(jid, query, msg);
        }
    } catch (e) {
        console.error('Command ' + cmd + ' error:', e.message);
        try {
            await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
        } catch (e2) {}
    }
}

async function cmdSong(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: 'Example: ' + PREFIX + 'song name' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Searching: ' + query }, { quoted: msg });

    const media = await searchYouTube(query);
    if (!media) {
        return sock.sendMessage(jid, { text: 'No results found' }, { quoted: msg });
    }

    if (media.thumbnail) {
        try {
            await sock.sendMessage(jid, {
                image: { url: media.thumbnail },
                caption: media.title + '\n' + media.author + '\nDownloading...'
            }, { quoted: msg });
        } catch (e) {}
    }

    try {
        const p = youtubedl.exec(media.url, {
            extractAudio: true,
            audioFormat: 'mp3',
            audioQuality: 128,
            output: '-',
            noWarnings: true,
            noCallHome: true,
            noCheckCertificates: true,
            extractorArgs: 'youtube:player_skip=webpage,configs;player_client=tv,mweb,web_safari',
            cookiefile: COOKIES_PATH
        });

        await sock.sendMessage(jid, {
            audio: { stream: p.stdout },
            mimetype: 'audio/mpeg',
            fileName: sanitize(media.title) + '.mp3',
            ptt: false
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: 'Download failed: ' + e.message }, { quoted: msg });
    }
}

async function cmdPlay(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: 'Example: ' + PREFIX + 'play name' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Searching: ' + query }, { quoted: msg });

    const media = await searchYouTube(query);
    if (!media) {
        return sock.sendMessage(jid, { text: 'No results found' }, { quoted: msg });
    }

    if (media.thumbnail) {
        try {
            await sock.sendMessage(jid, {
                image: { url: media.thumbnail },
                caption: media.title + '\nDownloading...'
            }, { quoted: msg });
        } catch (e) {}
    }

    try {
        const p = youtubedl.exec(media.url, {
            format: 'best[filesize<' + MAX_FILE_SIZE_MB + 'M]/best',
            output: '-',
            noWarnings: true,
            noCallHome: true,
            noCheckCertificates: true,
            extractorArgs: 'youtube:player_skip=webpage,configs;player_client=tv,mweb,web_safari',
            cookiefile: COOKIES_PATH
        });

        await sock.sendMessage(jid, {
            video: { stream: p.stdout },
            mimetype: 'video/mp4',
            fileName: sanitize(media.title) + '.mp4',
            caption: media.title
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: 'Download failed: ' + e.message }, { quoted: msg });
    }
}

async function cmdChannel(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: 'Example: ' + PREFIX + 'channel name' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Searching channel: ' + query }, { quoted: msg });

    try {
        const s = await withTimeout(youtubedl('ytsearch1:' + query + ' channel', {
            dumpSingleJson: true,
            skipDownload: true,
            flatPlaylist: true,
            noWarnings: true,
            extractorArgs: 'youtube:player_skip=webpage,configs;player_client=tv,mweb,web_safari',
            cookiefile: COOKIES_PATH
        }), 25000, 'channel search');

        const chUrl = (s && s.entries && s.entries[0] && s.entries[0].channel_url) || (s && s.channel_url);
        if (!chUrl) {
            return sock.sendMessage(jid, { text: 'Channel not found' }, { quoted: msg });
        }

        const v = await withTimeout(youtubedl(chUrl + '/videos', {
            dumpSingleJson: true,
            skipDownload: true,
            flatPlaylist: true,
            playlistEnd: 10,
            noWarnings: true,
            extractorArgs: 'youtube:player_skip=webpage,configs;player_client=tv,mweb,web_safari',
            cookiefile: COOKIES_PATH
        }), 40000, 'channel videos');

        const videos = (v && v.entries ? v.entries : []).filter(function(x) { return x.webpage_url && x.title; });
        if (!videos.length) {
            return sock.sendMessage(jid, { text: 'No videos in channel' }, { quoted: msg });
        }

        let list = '';
        for (let i = 0; i < videos.length; i++) {
            list += (i + 1) + '. ' + videos[i].title + '\n';
        }

        await sock.sendMessage(jid, {
            text: 'Channel ' + query + ':\n\n' + list + '\nUse ' + PREFIX + 'play <name>'
        }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

async function cmdApk(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: 'Example: ' + PREFIX + 'apk name' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Searching: ' + query }, { quoted: msg });

    const info = await getApkInfo(query);
    if (!info) {
        return sock.sendMessage(jid, { text: 'App not found. Try English name.' }, { quoted: msg });
    }

    try {
        await sock.sendMessage(jid, { text: info.name + '\nDownloading...' }, { quoted: msg });
        await sock.sendMessage(jid, {
            document: { url: info.url },
            mimetype: 'application/vnd.android.package-archive',
            fileName: sanitize(info.name) + '.apk',
            caption: info.name
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 });
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

async function cmdSuggest(jid, msg) {
    const cats = ['arabic music 2026', 'rai music', 'moroccan music', 'relaxing music', 'arabic rap'];
    const cat = cats[Math.floor(Math.random() * cats.length)];
    const m = await searchYouTube(cat);
    if (!m) {
        return sock.sendMessage(jid, { text: 'Try later' }, { quoted: msg });
    }
    const payload = { caption: m.title + '\n' + m.author + '\n\nUse ' + PREFIX + 'song ' + m.title };
    if (m.thumbnail) payload.image = { url: m.thumbnail };
    await sock.sendMessage(jid, payload, { quoted: msg });
}

async function cmdEnhance(jid, msg) {
    const q = msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo && msg.message.extendedTextMessage.contextInfo.quotedMessage;
    if (!q || !q.imageMessage) {
        return sock.sendMessage(jid, { text: 'Reply to an image' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Enhancing...' }, { quoted: msg });

    try {
        const ci = msg.message.extendedTextMessage.contextInfo;
        const st = await downloadMediaMessage({
            key: { remoteJid: jid, id: ci.stanzaId, participant: ci.participant },
            message: q
        }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });

        const buf = await streamToBuffer(st);
        const enh = await sharp(buf)
            .sharpen({ sigma: 1.2 })
            .modulate({ brightness: 1.08, saturation: 1.1 })
            .jpeg({ quality: 95 })
            .toBuffer();

        await sock.sendMessage(jid, { image: enh, caption: 'Enhanced' }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

async function cmdSticker(jid, msg) {
    const q = msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo && msg.message.extendedTextMessage.contextInfo.quotedMessage;
    if (!q || (!q.imageMessage && !q.videoMessage)) {
        return sock.sendMessage(jid, { text: 'Reply to image or video' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Creating sticker...' }, { quoted: msg });

    try {
        const ci = msg.message.extendedTextMessage.contextInfo;
        const st = await downloadMediaMessage({
            key: { remoteJid: jid, id: ci.stanzaId, participant: ci.participant },
            message: q
        }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });

        const buf = await streamToBuffer(st);

        if (q.imageMessage) {
            const w = await sharp(buf).resize(512, 512, { fit: 'inside' }).webp({ quality: 90 }).toBuffer();
            await sock.sendMessage(jid, { sticker: w }, { quoted: msg });
        } else {
            const w = await new Promise(function(res, rej) {
                const o = [];
                const s = new PassThrough();
                s.on('data', function(c) { o.push(c); });
                s.on('end', function() { res(Buffer.concat(o)); });
                s.on('error', rej);
                ffmpeg().input(buf).inputFormat('mp4').outputOptions([
                    '-vcodec', 'libwebp',
                    '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15',
                    '-loop', '0', '-an', '-vsync', '0', '-t', '00:00:05'
                ]).format('webp').on('error', rej).pipe(s, { end: true });
            });
            await sock.sendMessage(jid, { sticker: w }, { quoted: msg });
        }
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

async function cmdToImg(jid, msg) {
    const q = msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo && msg.message.extendedTextMessage.contextInfo.quotedMessage;
    if (!q || !q.stickerMessage) {
        return sock.sendMessage(jid, { text: 'Reply to a sticker' }, { quoted: msg });
    }

    try {
        const ci = msg.message.extendedTextMessage.contextInfo;
        const st = await downloadMediaMessage({
            key: { remoteJid: jid, id: ci.stanzaId, participant: ci.participant },
            message: q
        }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });

        const png = await sharp(await streamToBuffer(st)).png().toBuffer();
        await sock.sendMessage(jid, { image: png, caption: 'Done' }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

async function cmdOcr(jid, msg) {
    const q = msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo && msg.message.extendedTextMessage.contextInfo.quotedMessage;
    if (!q || !q.imageMessage) {
        return sock.sendMessage(jid, { text: 'Reply to an image' }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: 'Reading text...' }, { quoted: msg });

    try {
        const ci = msg.message.extendedTextMessage.contextInfo;
        const st = await downloadMediaMessage({
            key: { remoteJid: jid, id: ci.stanzaId, participant: ci.participant },
            message: q
        }, 'buffer', {}, { logger: Pino({ level: 'silent' }) });

        const pr = await sharp(await streamToBuffer(st)).grayscale().normalize().toBuffer();
        const result = await Tesseract.recognize(pr, 'eng', { logger: function() {} });
        const text = result.data.text.trim();

        await sock.sendMessage(jid, { text: 'Text:\n\n' + (text || '(empty)') }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

async function cmdWeather(jid, query, msg) {
    if (!query) {
        return sock.sendMessage(jid, { text: 'Example: ' + PREFIX + 'weather Casablanca' }, { quoted: msg });
    }

    try {
        const r = await axios.get('https://wttr.in/' + encodeURIComponent(query) + '?format=j1', {
            timeout: 15000,
            headers: { 'User-Agent': 'curl/7.68.0' }
        });

        const c = r.data && r.data.current_condition && r.data.current_condition[0];
        if (!c) {
            return sock.sendMessage(jid, { text: 'No data' }, { quoted: msg });
        }

        const txt = query + ':\n' +
            'Temp: ' + c.temp_C + 'C\n' +
            'Desc: ' + (c.weatherDesc && c.weatherDesc[0] ? c.weatherDesc[0].value : '') + '\n' +
            'Humidity: ' + c.humidity + '%\n' +
            'Wind: ' + c.windspeedKmph + ' km/h';

        await sock.sendMessage(jid, { text: txt }, { quoted: msg });
    } catch (e) {
        await sock.sendMessage(jid, { text: 'Error: ' + e.message }, { quoted: msg });
    }
}

process.on('unhandledRejection', function(e) { console.error('Unhandled:', e); });
process.on('uncaughtException', function(e) { console.error('Uncaught:', e); });

startBot().catch(function(e) {
    console.error('Fatal:', e);
    process.exit(1);
});
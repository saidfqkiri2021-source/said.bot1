import 'dotenv/config';
import express from 'express';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    Browsers,
    delay,
    downloadMediaMessage,
} from 'gimaa-baileys'; // 👈 المكتبة الجديدة
import Pino from 'pino';
import axios from 'axios';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { PassThrough, Readable } from 'stream';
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
const MAX_FILE_SIZE_MB = 500; // 👈 رفعنا الحد الأقصى النظري إلى 500 ميجابايت
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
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
• ${PREFIX}apk <اسم> — تحميل تطبيق APK (حتى 500MB)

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

// ... (Keep-alive Server, الحالة العامة، والأدوات المساعدة: withTimeout, sanitize, formatDuration, streamToBuffer) ...
// (هذه الأجزاء لم تتغير، يمكنك نسخها من الرد السابق)

// ═══════════════════════════════════════════════
// 🔍 نظام البحث متعدد المصادر (لم يتغير)
// ═══════════════════════════════════════════════
// ... (نفس دالة searchYouTube من الرد السابق) ...

// ═══════════════════════════════════════════════
// 📦 نظام تحميل APK متعدد المصادر (معدل للبث)
// ═══════════════════════════════════════════════
const apkpureClient = new ApkPure({ outputDir: './temp_apk' });

async function getApkStream(query) {
    // المحاولة 1: apkpure (مكتبة npm)
    try {
        const apps = await withTimeout(apkpureClient.searchPackages(query), 10000, 'apkpure search timeout');
        if (apps?.length > 0) {
            const app = apps[0];
            console.log(`✅ apkpure: ${app.name}`);
            const result = await withTimeout(
                apkpureClient.downloadPackage(app.packageName, { limit: 1 }),
                120000, // زدنا الوقت للتحميل
                'apkpure download timeout'
            );
            if (result?.filePath) {
                // 👈 نرجعو مسار الملف باش نستعملوه فـ البث
                return { name: app.name, filePath: result.filePath };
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
                return { name: app.name, url: file.path }; // 👈 نرجعو الرابط
            }
        }
    } catch (e) {
        console.log(`⚠️ Aptoide failed: ${e.message}`);
    }

    return null;
}

// ... (startBot و handleMessage: نفس الشيء، مع تحديث استدعاء الأوامر) ...

// ═══════════════════════════════════════════════
// .apk — تحميل تطبيق (باستخدام البث)
// ═══════════════════════════════════════════════
async function cmdApk(jid, query, msg) {
    if (!query) return sock.sendMessage(jid, { text: `❌ مثال: ${PREFIX}apk اسم التطبيق` }, { quoted: msg });
    await sock.sendMessage(jid, { text: `🔍 كنقلب على: *${query}*...` }, { quoted: msg });

    const apkInfo = await getApkStream(query);
    if (!apkInfo) return sock.sendMessage(jid, { text: '❌ ما لقيتش التطبيق. جرب اسم آخر (مثلاً: zarchiver).' }, { quoted: msg });

    try {
        let mediaInput;
        if (apkInfo.filePath) {
            const { createReadStream } = await import('fs');
            mediaInput = { stream: createReadStream(apkInfo.filePath) }; // 👈 بث من الملف
        } else if (apkInfo.url) {
            mediaInput = { url: apkInfo.url }; // 👈 بث من الرابط
        }

        await sock.sendMessage(jid, {
            document: mediaInput,
            mimetype: 'application/vnd.android.package-archive',
            fileName: `${sanitize(apkInfo.name)}.apk`,
            caption: `✅ *${apkInfo.name}*`,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 }); // 👈 5 دقائق مهلة

    } catch (e) {
        console.error('APK error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .song — تحميل أغنية (باستخدام البث)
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
        const audioStream = youtubedl.exec(video.url, {
            extractAudio: true,
            audioFormat: 'mp3',
            audioQuality: 128,
            output: '-',
            noWarnings: true,
            noCallHome: true,
            noCheckCertificates: true,
            extractorArgs: 'youtube:player_client=web_creator,web',
        }).stdout; // 👈 ناخذو الـ stdout (Stream)

        await sock.sendMessage(jid, {
            audio: { stream: audioStream }, // 👈 بث مباشر
            mimetype: 'audio/mpeg',
            fileName: `${sanitize(video.title)}.mp3`,
            ptt: false,
        }, { quoted: msg, mediaUploadTimeoutMs: 120000 });

    } catch (e) {
        console.error('Song error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}` }, { quoted: msg });
    }
}

// ═══════════════════════════════════════════════
// .play — تحميل فيديو (باستخدام البث)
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
        // 👈 نختارو أفضل جودة تحت 500 ميجا
        const format = `best[filesize<${MAX_FILE_SIZE_MB}M]/best`;
        const videoStream = youtubedl.exec(video.url, {
            format: format,
            output: '-',
            noWarnings: true,
            noCallHome: true,
            noCheckCertificates: true,
            extractorArgs: 'youtube:player_client=web_creator,web',
        }).stdout; // 👈 بث مباشر

        await sock.sendMessage(jid, {
            video: { stream: videoStream },
            mimetype: 'video/mp4',
            fileName: `${sanitize(video.title)}.mp4`,
            caption: `🎬 ${video.title}`,
        }, { quoted: msg, mediaUploadTimeoutMs: 300000 }); // 👈 مهلة أطول

    } catch (e) {
        console.error('Play error:', e.message);
        await sock.sendMessage(jid, { text: `❌ فشل التحميل: ${e.message}\n💡 جرب ${PREFIX}song.` }, { quoted: msg });
    }
}

// ... (باقي الأوامر: suggest, channel, enhance, sticker, toimg, ocr, weather) ...
// ... (لم تتغير، يمكنك نسخها من الرد السابق) ...

// ═══════════════════════════════════════════════
// تشغيل
// ═══════════════════════════════════════════════
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));

startBot().catch((e) => { console.error('❌ Fatal startup error:', e); process.exit(1); });
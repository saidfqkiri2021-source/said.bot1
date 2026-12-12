const makeWASocket = require('@whiskeysockets/baileys').default
const { useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys')

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info')

    const sock = makeWASocket({
        auth: state,
        // ماتديرش printQRInTerminal هنا، حيت كتستعمل pairing code
    })

    let pairingCodeRequested = false; // باش ماتطلبش الكود أكثر من مرة

    sock.ev.on('connection.update', async (update) => {
        const { connection, qr, lastDisconnect } = update;

        // 👇 هنا كتحط طلب الكود: إما ملي كيوقع qr أو connection === 'connecting'
        if ((qr || connection === 'connecting') && !sock.authState.creds.registered && !pairingCodeRequested) {
            pairingCodeRequested = true;
            try {
                // ⚠️ الرقم بلا + أو مسافات أو أقواس
                const phoneNumber = '212619008366';
                const code = await sock.requestPairingCode(phoneNumber);
                console.log(`📌 الكود ديالك هو: ${code}`);
                console.log('دخلو فواتساب: الإعدادات ← الأجهزة المرتبطة ← ربط جهاز ← الربط برقم الهاتف');
            } catch (error) {
                console.error('❌ فشل طلب كود الاقتران:', error);
                pairingCodeRequested = false; // باش تقدر تعاود المحاولة إلا فشل
            }
        }

        // 👇 إدارة الاتصال وإعادة المحاولة
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('⚠️ الاتصال تسد. واش نعاود نحاول؟', shouldReconnect);
            if (shouldReconnect) {
                connectToWhatsApp(); // إعادة الاتصال
            }
        }

        if (connection === 'open') {
            console.log('✅ البوت مرتبط بنجاح!');
        }
    });

    sock.ev.on('creds.update', saveCreds);
}

connectToWhatsApp()
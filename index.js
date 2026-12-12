const makeWASocket = require('@whiskeysockets/baileys').default
const { useMultiFileAuthState } = require('@whiskeysockets/baileys')

async function connectToWhatsApp() {
    // 1. تحميل الجلسة من الملفات (إلا كانت كاينة)
    const { state, saveCreds } = await useMultiFileAuthState('auth_info')

    // 2. إنشاء الـ socket **بلا** ما نعرضو QR
    const sock = makeWASocket({
        auth: state,
        // متديرش printQRInTerminal هنا حيت كتستعمل pairing code
    })

    // 3. نطلب الكود غير إلا كان الحساب مازال ما مسجلش
    if (!sock.authState.creds.registered) {
        // ⚠️ الرقم خاصو يكون بكود الدولة، بلا + أو أقواس أو شرطات
        const phoneNumber = '212619008366' // مثال للمغرب
        const code = await sock.requestPairingCode(phoneNumber)
        console.log(`📌 الكود ديالك هو: ${code}`)
        console.log('دخلو فواتساب فـ: الإعدادات ← الأجهزة المرتبطة ← ربط جهاز ← الربط برقم الهاتف')
    }

    // 4. نحفظو أي تغيير فالجلسة (مهم باش ما تحتاجش تعاود الكود فكل مرة)
    sock.ev.on('creds.update', saveCreds)

    // 5. نستقبلو الرسائل (هنا كتربط الـ handlers ديالك)
    sock.ev.on('messages.upsert', async ({ messages }) => {
        // كود معالجة الرسائل ديالك هنا
    })
}

connectToWhatsApp()
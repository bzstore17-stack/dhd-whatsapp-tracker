const http = require('http');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const qrcodeImage = require('qrcode');
const pino = require('pino');

// 🛡️ منع البوت من الطيحان بسبب أخطاء غير متوقعة
process.on('uncaughtException', (err) => {
    console.error('⚠️ خطأ غير متوقع:', err.message);
});
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Promise غير معالج:', reason);
});

// تحميل الإعدادات
const config = require('./config.json');

// متغيرات الحالة والربط
let sock = null;
let currentQrDataUrl = null;
let currentPairingCode = null;
let isConnected = false;
let intervalsStarted = false;
let lastCheckedMinute = "";
let cachedOrders = [];
let cachedFeesText = "";

// ملف لتخزين الطلبيات التي تم إرسال إشعارات لها منعاً للتكرار (مع حفظ في MongoDB)
const SENT_LOG_FILE = path.join(__dirname, 'sent_orders.json');
let sentOrdersSet = new Set();
let sentOrdersCollection = null;

if (fs.existsSync(SENT_LOG_FILE)) {
    try {
        const arr = JSON.parse(fs.readFileSync(SENT_LOG_FILE, 'utf8'));
        if (Array.isArray(arr)) arr.forEach(k => sentOrdersSet.add(k));
    } catch (e) {}
}

async function initSentOrdersMongo() {
    if (!process.env.MONGODB_URI) return;
    try {
        const { MongoClient } = require('mongodb');
        const client = new MongoClient(process.env.MONGODB_URI);
        await client.connect();
        sentOrdersCollection = client.db('dhd_whatsapp').collection('sent_orders');
        const docs = await sentOrdersCollection.find({}).toArray();
        docs.forEach(d => { if (d._id) sentOrdersSet.add(d._id); });
        console.log(`✅ تم تحميل ${sentOrdersSet.size} إشعار سابق من MongoDB (منع التكرار)`);
    } catch (e) {
        console.error('⚠️ تعذر تحميل sent_orders من MongoDB:', e.message);
    }
}

function saveSentOrder(trackingCode, messageType) {
    const key = `${trackingCode}_${messageType}`;
    if (!sentOrdersSet.has(key)) {
        sentOrdersSet.add(key);
        try {
            fs.writeFileSync(SENT_LOG_FILE, JSON.stringify([...sentOrdersSet], null, 2));
        } catch (e) {}
        if (sentOrdersCollection) {
            sentOrdersCollection.updateOne({ _id: key }, { $set: { createdAt: new Date() } }, { upsert: true }).catch(() => {});
        }
    }
}

function isOrderSent(trackingCode, messageType) {
    return sentOrdersSet.has(`${trackingCode}_${messageType}`);
}

function formatWhatsAppNumber(phone) {
    if (!phone) return null;
    let clean = String(phone).replace(/\D/g, '');
    if (clean.startsWith('0')) {
        clean = '213' + clean.substring(1);
    } else if (!clean.startsWith('213')) {
        clean = '213' + clean;
    }
    return `${clean}@s.whatsapp.net`;
}

async function sendWhatsAppMessage(jid, text) {
    if (!sock || !isConnected) {
        throw new Error('واتساب غير متصل حالياً');
    }
    await sock.sendMessage(jid, { text });
}

function getAdminPhones() {
    const list = Array.isArray(config.admin_phones) && config.admin_phones.length > 0
        ? config.admin_phones
        : [config.my_phone_number];
    return [...new Set(list.filter(Boolean))];
}

async function sendToAdmins(text) {
    for (const phone of getAdminPhones()) {
        const waId = formatWhatsAppNumber(phone);
        if (waId) {
            try {
                await sendWhatsAppMessage(waId, text);
            } catch (e) {
                console.error(`⚠️ تعذر الإرسال للأدمن ${phone}:`, e.message);
            }
        }
    }
}

async function sendCustomerSMS(phone, text) {
    const token = process.env.TRACCAR_SMS_TOKEN || config.traccar_sms_token;
    if (!token || !phone) return;
    let clean = String(phone).replace(/\D/g, '');
    if (clean.startsWith('0')) clean = '+213' + clean.substring(1);
    else if (!clean.startsWith('213')) clean = '+213' + clean;
    else clean = '+' + clean;
    try {
        await axios.post('https://www.traccar.org/sms/', { to: clean, message: text }, {
            headers: { 'Authorization': token, 'Content-Type': 'application/json' },
            timeout: 10000
        });
        console.log(`📩 ✅ تم إرسال SMS إلى ${clean}`);
    } catch (e) {
        console.error(`⚠️ تعذر إرسال SMS إلى ${clean}:`, e.message);
    }
}

// 🌐 سيرفر عرض الـ QR + كود الرقم 8 أرقام + نقطة إرسال التحديثات
const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
    // 🔗 Webhook لماسنجر وإنستغرام (Meta)
    if (req.url && req.url.startsWith('/webhook')) {
        const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        if (req.method === 'GET') {
            const mode = urlObj.searchParams.get('hub.mode');
            const token = urlObj.searchParams.get('hub.verify_token');
            const challenge = urlObj.searchParams.get('hub.challenge');
            const verifyToken = process.env.META_VERIFY_TOKEN || 'bz_store_verify_2026';
            if (mode === 'subscribe' && token === verifyToken) {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                return res.end(challenge);
            }
            res.writeHead(403);
            return res.end('Forbidden');
        }
        if (req.method === 'POST') {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', async () => {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('EVENT_RECEIVED');
                try {
                    const data = JSON.parse(body);
                    const pageToken = process.env.META_PAGE_TOKEN || config.meta_page_token;
                    const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
                    if (!pageToken || !geminiKey || !Array.isArray(data.entry)) return;
                    for (const entry of data.entry) {
                        for (const event of (entry.messaging || [])) {
                            if (event.message && event.message.text && !event.message.is_echo && event.sender?.id) {
                                const senderId = event.sender.id;
                                const userText = event.message.text;
                                const storeUrl = process.env.STORE_URL || config.store_url || '';
                                const feesContext = cachedFeesText ? `\nأسعار التوصيل DHD Express:\n${cachedFeesText}` : '';
                                const prompt = `أنت مساعد خدمة زبائن لمتجر إلكتروني جزائري (BZ Store) يتعامل مع DHD Express. رد بالدارجة الجزائرية باختصار ولطف. رابط المتجر: ${storeUrl}. ${feesContext}\n\nرسالة الزبون: ${userText}`;
                                const aiRes = await axios.post(
                                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
                                    { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
                                    { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 12000 }
                                );
                                const reply = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                                if (reply) {
                                    await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                        recipient: { id: senderId },
                                        message: { text: reply }
                                    });
                                    console.log(`💬 ✅ تم الرد على ماسنجر/إنستغرام (${senderId})`);
                                }
                            }
                        }
                    }
                } catch (e) {
                    console.error('⚠️ خطأ في Webhook Meta:', e.message);
                }
            });
            return;
        }
    }

    if (req.url === '/reply-old-messenger') {
        (async () => {
            const pageToken = process.env.META_PAGE_TOKEN || config.meta_page_token;
            const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
            if (!pageToken || !geminiKey) return res.end('❌ ناقص META_PAGE_TOKEN أو GEMINI_API_KEY');
            const convRes = await axios.get(`https://graph.facebook.com/v21.0/me/conversations?fields=participants,messages.limit(3){message,from}&access_token=${encodeURIComponent(pageToken)}`);
            const meRes = await axios.get(`https://graph.facebook.com/v21.0/me?fields=id&access_token=${encodeURIComponent(pageToken)}`);
            const pageId = meRes.data?.id;
            let replied = 0;
            for (const conv of (convRes.data?.data || [])) {
                const lastMsg = conv.messages?.data?.[0];
                if (!lastMsg || !lastMsg.message || lastMsg.from?.id === pageId) continue;
                const senderId = lastMsg.from?.id;
                const storeUrl = process.env.STORE_URL || config.store_url || '';
                const feesContext = cachedFeesText ? `\nأسعار التوصيل DHD Express:\n${cachedFeesText}` : '';
                const prompt = `أنت مساعد خدمة زبائن لمتجر إلكتروني جزائري (BZ Store) يتعامل مع DHD Express. رد بالدارجة الجزائرية باختصار ولطف. رابط المتجر: ${storeUrl}. ${feesContext}\n\nرسالة الزبون: ${lastMsg.message}`;
                const aiRes = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
                    { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
                    { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 12000 }
                );
                const reply = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                if (reply && senderId) {
                    await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                        recipient: { id: senderId },
                        message: { text: reply }
                    });
                    replied++;
                }
            }
            res.end(`✅ تم الرد على ${replied} محادثة قديمة في ماسنجر.`);
        })().catch(err => {
            console.error('❌ خطأ في الرد على الرسائل القديمة:', err.response?.data || err.message);
            res.end('❌ فشل: ' + (err.response?.data?.error?.message || err.message));
        });
        return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

    if (req.url === '/send-delivery-updates') {
        sendDeliveryUpdates()
            .then(() => { res.end('✅ تم إرسال الرسائل لجميع الزبائن.'); })
            .catch(err => { console.error(err); res.end('❌ فشل الإرسال: ' + err.message); });
        return;
    }

    if (req.url === '/orders') {
        const ordersList = cachedOrders || [];
        let deliveredCount = 0, deliveryCount = 0, retourCount = 0, totalRev = 0;
        const rowsHtml = ordersList.map(o => {
            const tr = o.tracking || o.reference || '-';
            const name = o.client || o.nom_client || '-';
            const phone = o.phone || o.phone_2 || o.telephone || '-';
            const city = o.adresse || o.wilaya || o.commune || '-';
            const price = parseFloat(o.montant || o.total_paid || 0) || 0;
            const st = String(o.status || '');
            const stLow = st.toLowerCase();
            if (o.livred_at || stLow.includes('livré') || stLow.includes('livre')) { deliveredCount++; totalRev += price; }
            else if (o.is_return === 1 || o.return_id || stLow.includes('retour') || stLow.includes('annul')) { retourCount++; }
            else { deliveryCount++; }
            return `<tr><td><b>${tr}</b></td><td>${name}</td><td>${phone}</td><td>${city}</td><td>${price.toLocaleString()} دج</td><td><span class="badge">${st}</span></td></tr>`;
        }).join('');

        res.end(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>لوحة تحكم طلبيات DHD</title>
                <style>
                    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 20px; }
                    h1 { color: #22c55e; text-align: center; }
                    .stats { display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; margin-bottom: 20px; }
                    .stat { background: #1e293b; padding: 15px 25px; border-radius: 12px; text-align: center; min-width: 140px; }
                    .stat b { font-size: 24px; display: block; color: #22c55e; }
                    input { width: 100%; max-width: 400px; padding: 10px 15px; border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #fff; margin: 0 auto 15px; display: block; }
                    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 12px; overflow: hidden; }
                    th, td { padding: 12px; text-align: right; border-bottom: 1px solid #334155; font-size: 14px; }
                    th { background: #334155; }
                    .badge { background: #0f172a; padding: 4px 10px; border-radius: 6px; font-size: 12px; }
                </style>
            </head>
            <body>
                <h1>📦 لوحة تحكم طلبيات DHD Express</h1>
                <div class="stats">
                    <div class="stat"><span>إجمالي الطلبيات</span><b>${ordersList.length}</b></div>
                    <div class="stat"><span>المسلمة (Livré)</span><b>${deliveredCount}</b></div>
                    <div class="stat"><span>الأرباح</span><b>${totalRev.toLocaleString()} دج</b></div>
                    <div class="stat"><span>قيد التوصيل</span><b>${deliveryCount}</b></div>
                    <div class="stat"><span>الروتور</span><b style="color:#ef4444">${retourCount}</b></div>
                </div>
                <input type="text" id="q" placeholder="🔍 ابحث برقم التتبع، الاسم، أو الهاتف..." onkeyup="filterTable()">
                <table id="tbl">
                    <thead><tr><th>التتبع</th><th>الزبون</th><th>الهاتف</th><th>الولاية/العنوان</th><th>السومة</th><th>الحالة</th></tr></thead>
                    <tbody>${rowsHtml || '<tr><td colspan="6" style="text-align:center">لا توجد طلبيات حالياً</td></tr>'}</tbody>
                </table>
                <script>
                    function filterTable() {
                        const q = document.getElementById('q').value.toLowerCase();
                        for (const r of document.querySelectorAll('#tbl tbody tr')) {
                            r.style.display = r.innerText.toLowerCase().includes(q) ? '' : 'none';
                        }
                    }
                </script>
            </body>
            </html>
        `);
        return;
    }

    if (req.url === '/stock') {
        const stock = getStockSummary(cachedOrders || []);
        const rows = Object.entries(stock).map(([name, s]) =>
            `<tr><td><b>${name}</b></td><td style="color:#22c55e">${s.sold}</td><td style="color:#38bdf8">${s.inDelivery}</td><td style="color:#ef4444">${s.returned}</td></tr>`
        ).join('');
        res.end(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>تتبع المخزون (Stock) - DHD</title>
                <style>
                    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 20px; }
                    h1 { color: #22c55e; text-align: center; }
                    table { width: 100%; max-width: 800px; margin: 20px auto; border-collapse: collapse; background: #1e293b; border-radius: 12px; overflow: hidden; }
                    th, td { padding: 14px; text-align: right; border-bottom: 1px solid #334155; font-size: 15px; }
                    th { background: #334155; }
                </style>
            </head>
            <body>
                <h1>📦 تتبع المخزون (Stock)</h1>
                <table>
                    <thead><tr><th>المنتج</th><th>تباعت (Livré)</th><th>قيد التوصيل</th><th>رجعت (Retour)</th></tr></thead>
                    <tbody>${rows || '<tr><td colspan="4" style="text-align:center">لا توجد بيانات حالياً</td></tr>'}</tbody>
                </table>
            </body>
            </html>
        `);
        return;
    }

    if (currentPairingCode || currentQrDataUrl) {
        res.end(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="refresh" content="20">
                <title>DHD Express WhatsApp Connection</title>
                <style>
                    body { font-family: system-ui, sans-serif; text-align: center; background: #0f172a; color: #fff; padding: 30px; }
                    .card { background: #1e293b; display: inline-block; padding: 30px; border-radius: 20px; box-shadow: 0 10px 30px rgba(0,0,0,0.6); max-width: 500px; }
                    .code-box { background: #0f172a; border: 2px solid #22c55e; color: #22c55e; font-size: 38px; font-weight: bold; letter-spacing: 8px; padding: 15px 25px; border-radius: 12px; margin: 20px 0; }
                    img { width: 260px; height: 260px; background: white; padding: 12px; border-radius: 12px; margin-top: 15px; }
                    h1 { color: #22c55e; margin-bottom: 5px; }
                    .step { background: #334155; padding: 10px 15px; margin: 10px 0; border-radius: 8px; text-align: right; font-size: 15px; }
                </style>
            </head>
            <body>
                <div class="card">
                    <h1>🔑 ربط الواتساب (${config.my_phone_number})</h1>
                    
                    ${currentPairingCode ? `
                        <p><b>الخيار الأسهل السريع:</b> ادخل هذا الكود المكون من 8 أرقام مباشرة في الواتساب:</p>
                        <div class="code-box">${currentPairingCode}</div>
                        <div class="step">1️⃣ من تطبيق الواتساب: <b>الأجهزة المرتبطة (Appareils connectés)</b></div>
                        <div class="step">2️⃣ اضغط <b>ربط جهاز</b> ثم <b>الربط برقم الهاتف</b> (بالأسفل)</div>
                        <div class="step">3️⃣ اكتب الكود المكون من 8 أرقام أعلاه!</div>
                    ` : ''}

                    ${currentQrDataUrl ? `
                        <hr style="border-color:#334155; margin:25px 0;">
                        <p>أو يمكنك مسح رمز الـ QR التالي عبر الكاميرا:</p>
                        <img src="${currentQrDataUrl}" alt="WhatsApp QR Code">
                    ` : ''}
                </div>
            </body>
            </html>
        `);
    } else if (isConnected) {
        res.end(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head>
                <meta charset="UTF-8">
                <title>DHD Express WhatsApp Status</title>
                <style>
                    body { font-family: system-ui, sans-serif; text-align: center; background: #0f172a; color: #fff; padding: 50px; }
                    .card { background: #1e293b; display: inline-block; padding: 40px; border-radius: 16px; }
                    h1 { color: #22c55e; }
                </style>
            </head>
            <body>
                <div class="card">
                    <h1>✅ النظام متصل ويعمل أونلاين 24/7</h1>
                    <p>تم ربط الواتساب بنجاح (${config.my_phone_number}) والنظام يتفقد طلبيات DHD Express بانتظام.</p>
                </div>
            </body>
            </html>
        `);
    } else {
        res.end(`
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="refresh" content="4">
                <title>DHD Express WhatsApp Starting</title>
                <style>
                    body { font-family: system-ui, sans-serif; text-align: center; background: #0f172a; color: #fff; padding: 50px; }
                    .card { background: #1e293b; display: inline-block; padding: 40px; border-radius: 16px; }
                    h1 { color: #f59e0b; }
                </style>
            </head>
            <body>
                <div class="card">
                    <h1>⏳ جاري تشغيل النظام وتوليد رمز QR...</h1>
                    <p>الصفحة تتحدث تلقائياً كل 4 ثواني، يرجى الانتظار قليلاً.</p>
                </div>
            </body>
            </html>
        `);
    }
});

server.listen(PORT, () => {
    console.log(`🌐 سيرفر العرض شغال على المنفذ: ${PORT}`);
});

// 🚀 تشغيل واتساب عبر Baileys (سريع وبدون كروم)
async function startWhatsApp() {
    const {
        default: makeWASocket,
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestBaileysVersion,
        downloadMediaMessage
    } = await import('@whiskeysockets/baileys');

    const authDir = path.join(__dirname, 'baileys_auth');
    let state, saveCreds, clearMongoAuth = null;
    if (process.env.MONGODB_URI) {
        console.log('🍃 جاري الاتصال بـ MongoDB لحفظ جلسة الواتساب...');
        const { useMongoDBAuthState } = require('./mongoAuth');
        const mongoAuth = await useMongoDBAuthState(process.env.MONGODB_URI);
        state = mongoAuth.state;
        saveCreds = mongoAuth.saveCreds;
        clearMongoAuth = mongoAuth.clearAll;
        console.log('✅ تم تفعيل حفظ الجلسة في MongoDB!');
    } else {
        const localAuth = await useMultiFileAuthState(authDir);
        state = localAuth.state;
        saveCreds = localAuth.saveCreds;
    }
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: ['DHD Tracker', 'Chrome', '120.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            isConnected = false;
            console.log('\n==================================================');
            console.log('📱 تم توليد الـ QR (Baileys)...');
            console.log('==================================================\n');
            qrcode.generate(qr, { small: true });

            try {
                currentQrDataUrl = await qrcodeImage.toDataURL(qr);
            } catch (err) {
                console.error("خطأ تحويل الـ QR:", err);
            }

            if (!pairingRequested && !sock.authState.creds.registered && config.my_phone_number) {
                pairingRequested = true;
                setTimeout(async () => {
                    try {
                        const code = await sock.requestPairingCode(config.my_phone_number);
                        currentPairingCode = code;
                        console.log(`🔑 كود الربط بالأرقام (${config.my_phone_number}): ${code}`);
                    } catch (err) {
                        console.log("⚠️ تعذر توليد كود الأرقام، اعتمد على الـ QR:", err.message);
                    }
                }, 1500);
            }
        }

        if (connection === 'open') {
            isConnected = true;
            currentQrDataUrl = null;
            currentPairingCode = null;
            pairingRequested = false;
            console.log(`\n✅ تم الاتصال بنجاح بـ واتساب الرقم (${config.my_phone_number})!`);
            console.log(`⏰ الأوقات المحددة للتقرير اليومي هي: ${config.scheduled_times.join(' - ')}`);

            console.log('\n🔄 جاري فحص طلبيات منصة DHD Express الحقيقية الآن...\n');
            await checkAndNotifyOrders();

            if (!intervalsStarted) {
                intervalsStarted = true;

                // ✅ فحص مستمر كل 5 دقائق للطلبيات الجديدة
                setInterval(async () => {
                    if (isConnected) {
                        console.log(`\n🔄 [فحص دوري] جاري البحث عن طلبيات جديدة...`);
                        await checkAndNotifyOrders();
                    }
                }, 5 * 60 * 1000);

                // ⏰ تقرير يومي في الأوقات المجدولة فقط
                setInterval(() => {
                    if (!isConnected) return;
                    const now = new Date();
                    const hours = String(now.getHours()).padStart(2, '0');
                    const minutes = String(now.getMinutes()).padStart(2, '0');
                    const currentTime = `${hours}:${minutes}`;

                    if (config.scheduled_times.includes(currentTime) && lastCheckedMinute !== currentTime) {
                        lastCheckedMinute = currentTime;
                        console.log(`\n⏰ حان الوقت المجدول (${currentTime})! جاري إرسال التقرير اليومي...`);
                        sendDailyReport();
                    }
                }, 30000);

                // ✅ Keep-Alive: بينج كل 4 دقائق باش Render ما يوقفش
                const SERVICE_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
                setInterval(async () => {
                    try {
                        await axios.get(SERVICE_URL);
                        console.log(`📡 [Keep-Alive] ping نجح ✅`);
                    } catch (e) {
                        console.log(`⚠️ [Keep-Alive] فشل البينج`);
                    }
                }, 4 * 60 * 1000);
            }
        }

        if (connection === 'close') {
            isConnected = false;
            currentQrDataUrl = null;
            currentPairingCode = null;
            pairingRequested = false;

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`\n🔴 واتساب انقطع! (كود: ${statusCode || 'غير معروف'})`);

            if (!shouldReconnect) {
                console.log('🗑️ تم تسجيل الخروج، جاري حذف الجلسة وإعادة التشغيل...');
                try {
                    if (clearMongoAuth) {
                        await clearMongoAuth();
                    } else if (fs.existsSync(authDir)) {
                        fs.rmSync(authDir, { recursive: true, force: true });
                    }
                } catch (e) {}
            }

            console.log('🔄 جاري إعادة الاتصال خلال 5 ثواني...');
            setTimeout(() => startWhatsApp(), 5000);
        }
    });

    // 💬 الرد التلقائي الآلي على أسئلة الزبائن
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            try {
                if (!msg.message) continue;
                const from = msg.key.remoteJid;
                if (!from || from.endsWith('@g.us')) continue;

                const rawText =
                    msg.message.conversation ||
                    msg.message.extendedTextMessage?.text ||
                    '';
                const text = rawText.toLowerCase().trim();
                const senderPhone = from.split('@')[0];
                const adminNumbers = getAdminPhones().map(p => formatWhatsAppNumber(p)?.split('@')[0]).filter(Boolean);
                const isAdmin = msg.key.fromMe || adminNumbers.includes(senderPhone);

                if ((text === 'تقرير' || text === 'حالة') && isAdmin) {
                    console.log('📊 تم طلب التقرير الفوري عبر الواتساب...');
                    await sendDailyReport();
                    continue;
                }

                if ((text === 'ستوك' || text === 'stock' || text === 'المخزون') && isAdmin) {
                    const stock = getStockSummary(cachedOrders || []);
                    const entries = Object.entries(stock);
                    if (entries.length === 0) {
                        await sendWhatsAppMessage(from, '📦 لا توجد بيانات منتجات متوفرة حالياً.');
                    } else {
                        let stockMsg = '📦 *تقرير المخزون (Stock):*\n\n';
                        for (const [name, s] of entries) {
                            stockMsg += `🔹 *${name}*\n   ✔️ تباعت: *${s.sold}* | 🚗 في الطريق: *${s.inDelivery}* | 🚨 رجعت: *${s.returned}*\n\n`;
                        }
                        await sendWhatsAppMessage(from, stockMsg.trim());
                    }
                    continue;
                }

                // 🔍 بحث سريع عن طلبية برقم التتبع أو الهاتف (لصاحب المتجر والأدمن)
                if (isAdmin && cachedOrders.length > 0) {
                    const cleanQuery = text.replace(/\s+/g, '');
                    if (cleanQuery.length >= 6) {
                        const found = cachedOrders.find(o => {
                            const tr = String(o.tracking || o.reference || '').toLowerCase();
                            const ph = String(o.phone || o.phone_2 || o.telephone || o.telephone_2 || '').replace(/\D/g, '');
                            return (tr && tr.includes(cleanQuery)) || (ph && ph.includes(cleanQuery.replace(/\D/g, '')) && cleanQuery.replace(/\D/g, '').length >= 6);
                        });
                        if (found) {
                            const tr = found.tracking || found.reference || '-';
                            const name = found.client || found.nom_client || '-';
                            const ph = found.phone || found.phone_2 || found.telephone || '-';
                            const city = found.adresse || found.wilaya || found.commune || '-';
                            const price = parseFloat(found.montant || found.total_paid || 0) || 0;
                            const st = found.status || 'غير محدد';
                            const reason = found.status_reason || found.cancel_reason || '';
                            const searchReply =
`🔍 *نتيجة البحث عن الطلبية:*

📦 التتبع: *${tr}*
📌 الحالة: *${st}*${reason ? `\n📝 السبب: ${reason}` : ''}
👤 الزبون: *${name}*
📞 الهاتف: *${ph}*
📍 العنوان: ${city}
💰 السومة: *${price.toLocaleString()} دج*`;
                            await sendWhatsAppMessage(from, searchReply);
                            continue;
                        }
                    }
                }

                if (msg.key.fromMe) continue;

                const isTrackingQuery =
                    text.includes('تتبع') ||
                    text.includes('فين') ||
                    text.includes('وين') ||
                    text.includes('طلبيتي') ||
                    text.includes('شحال') ||
                    text.includes('وصلت');

                if (isTrackingQuery && cachedOrders.length > 0) {
                    const senderPhone = from.split('@')[0];
                    const userOrder = cachedOrders.find(o => {
                        const p = String(o.telephone || o.telephone_2 || '');
                        const formatted = formatWhatsAppNumber(p);
                        return formatted && formatted.split('@')[0] === senderPhone;
                    });

                    if (userOrder) {
                        const trackingCode = userOrder.tracking || userOrder.reference;
                        const subState = userOrder.current_sub_state;
                        const isPostponed = !!userOrder.postponed_to;

                        let statusText = 'على قيد التوصيل';
                        if (subState === 5) statusText = 'تم التسليم بنجاح (Livré)';
                        else if (isPostponed) statusText = `مؤجلة ليوم ${userOrder.postponed_to}`;
                        else if (userOrder.stop_desk === 1) statusText = 'متوفرة في المكتب';

                        const city = userOrder.wilaya || userOrder.commune || '';
                        const price = userOrder.total_paid || userOrder.price || 0;

                        const replyMsg =
`أهلاً بك! 👋

📋 حالة طلبك الحالية هي: *${statusText}*
📦 رقم التتبع: *${trackingCode}*
📍 المدينة: ${city}
💰 المبلغ: ${price} دج

يسعدنا دائماً خدمتك! 💚`;

                        await sock.sendMessage(from, { text: replyMsg }, { quoted: msg });
                        console.log(`🤖 💬 تم الرد الآلي التلقائي على الزبون: ${from}`);
                        continue;
                    }
                }

                // 🌐 الرد التلقائي برابط الموقع إذا سأل الزبون عن السيت ويب
                const storeUrl = process.env.STORE_URL || config.store_url;
                const isSiteQuery =
                    text.includes('سيت') ||
                    text.includes('موقع') ||
                    text.includes('رابط') ||
                    text.includes('site') ||
                    text.includes('lien') ||
                    text.includes('link');
                if (isSiteQuery && storeUrl) {
                    const siteReply =
`أهلاً بك! 👋

🛍️ تفضل رابط متجرنا الإلكتروني للطلب مباشرة:
${storeUrl}

اختر المنتج اللي يعجبك واملأ معلوماتك، والتوصيل متوفر لجميع الولايات عبر DHD Express! 💚`;
                    await sock.sendMessage(from, { text: siteReply }, { quoted: msg });
                    console.log(`🌐 ✅ تم إرسال رابط المتجر للزبون: ${from}`);
                    continue;
                }

                // 🤖 بوت الذكاء الاصطناعي للرد على الزبائن بالدارجة الجزائرية (نص + فوكال مع ذاكرة المحادثة)
                const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
                const isAudio = !!msg.message.audioMessage;
                if (geminiKey && (isAudio || rawText.trim().length > 1)) {
                    if (!global.chatHistory) global.chatHistory = new Map();
                    const history = global.chatHistory.get(from) || [];

                    const userOrder = cachedOrders.find(o => {
                        const p = String(o.phone || o.phone_2 || o.telephone || o.telephone_2 || '');
                        const formatted = formatWhatsAppNumber(p);
                        return formatted && formatted.split('@')[0] === senderPhone;
                    });
                    const orderContext = userOrder
                        ? `معلومات طلبية الزبون: رقم التتبع=${userOrder.tracking || userOrder.reference}, الحالة=${userOrder.status}, السومة=${userOrder.montant || userOrder.total_paid} دج, العنوان=${userOrder.adresse || userOrder.wilaya}.`
                        : 'لا توجد طلبية مسجلة حالياً بهذا الرقم.';
                    const storeContext = storeUrl ? `رابط المتجر الإلكتروني للطلب: ${storeUrl}.` : '';
                    const feesContext = cachedFeesText ? `\nجدول أسعار التوصيل الحقيقية من DHD Express (الولاية: سعر المنزل | سعر المكتب Stop Desk):\n${cachedFeesText}` : '';
                    const systemPrompt = `أنت مساعد خدمة زبائن لمتجر إلكتروني جزائري (BZ Store) يتعامل مع شركة التوصيل DHD Express. رد على الزبون بدقة حسب سؤاله (سواء كان نص أو رسالة صوتية) وبأسلوب طبيعي مختصر بالدارجة الجزائرية، وتفكر سياق المحادثة السابقة. إذا سأل الزبون عن سعر التوصيل ولم يذكر ولايته وبلديته، اطلب منه يذكرلك الولاية والبلدية باش تعطيه السعر بدقة. وإذا ذكر الولاية، أعطيه سعر التوصيل للمنزل وسعر التوصيل للمكتب (Stop Desk) من الجدول التالي بدقة. ${storeContext} ${orderContext} ${feesContext}`;

                    let userParts = [{ text: rawText }];
                    if (isAudio) {
                        try {
                            const audioBuffer = await downloadMediaMessage(msg, 'buffer', {});
                            const mime = msg.message.audioMessage.mimetype || 'audio/ogg; codecs=opus';
                            userParts = [
                                { inlineData: { mimeType: mime.split(';')[0], data: audioBuffer.toString('base64') } },
                                { text: 'اسمع هاذ الرسالة الصوتية تاع الزبون وجاوبو على حساب واش قال فيها بالدارجة الجزائرية.' }
                            ];
                        } catch (dlErr) {
                            console.error('⚠️ تعذر تحميل الفوكال:', dlErr.message);
                        }
                    }

                    const contents = [
                        { role: 'user', parts: [{ text: systemPrompt }] },
                        { role: 'model', parts: [{ text: 'فهمت، راني واجد نعاون الزبون بدقة.' }] },
                        ...history,
                        { role: 'user', parts: userParts }
                    ];

                    try {
                        const aiRes = await axios.post(
                            `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
                            { contents },
                            {
                                headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' },
                                timeout: 12000
                            }
                        );
                        const aiText = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                        if (aiText) {
                            history.push({ role: 'user', parts: [{ text: rawText }] });
                            history.push({ role: 'model', parts: [{ text: aiText }] });
                            if (history.length > 8) history.splice(0, history.length - 8);
                            global.chatHistory.set(from, history);

                            const elevenKey = process.env.ELEVENLABS_API_KEY || config.elevenlabs_api_key;
                            const elevenVoiceId = process.env.ELEVENLABS_VOICE_ID || config.elevenlabs_voice_id;
                            let sentAsVoice = false;
                            if (isAudio && elevenKey && elevenVoiceId) {
                                try {
                                    const ttsRes = await axios.post(
                                        `https://api.elevenlabs.io/v1/text-to-speech/${elevenVoiceId}`,
                                        { text: aiText, model_id: 'eleven_multilingual_v2' },
                                        {
                                            headers: { 'xi-api-key': elevenKey, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
                                            responseType: 'arraybuffer',
                                            timeout: 15000
                                        }
                                    );
                                    await sock.sendMessage(from, { audio: Buffer.from(ttsRes.data), mimetype: 'audio/mpeg', ptt: true }, { quoted: msg });
                                    sentAsVoice = true;
                                    console.log(`🎙️ ✅ تم الرد بفوكال (ElevenLabs) على الزبون: ${from}`);
                                } catch (ttsErr) {
                                    console.error('⚠️ تعذر توليد الفوكال:', ttsErr.message);
                                }
                            }
                            if (!sentAsVoice) {
                                await sock.sendMessage(from, { text: aiText }, { quoted: msg });
                                console.log(`🤖 ✨ تم الرد بالذكاء الاصطناعي على الزبون: ${from}`);
                            }
                        }
                    } catch (aiErr) {
                        console.error('⚠️ خطأ في رد الذكاء الاصطناعي:', aiErr.response?.status, JSON.stringify(aiErr.response?.data || aiErr.message));
                        const fallbackMsg = userOrder
                            ? `أهلاً بك! 👋 طلبيتك رقم *${userOrder.tracking || userOrder.reference}* راهي في حالة: *${userOrder.status}* (${userOrder.montant || userOrder.total_paid} دج). يسعدنا خدمتك! 💚`
                            : `أهلاً بك! 👋 شكراً لتواصلك مع متجرنا. إذا عندك استفسار على طلبيتك ابعثلنا كلمة *تتبع* أو رقم الهاتف اللي طلبت بيه وراح نجاوبوك فوراً! 💚`;
                        await sock.sendMessage(from, { text: fallbackMsg }, { quoted: msg });
                    }
                }
            } catch (e) {
                console.error("خطأ في الرد الآلي:", e.message);
            }
        }
    });
}

// 📦 حساب ملخص المخزون (الكميات المباعة والمرتجعة وقيد التوصيل لكل منتج)
function getStockSummary(orders) {
    const summary = {};
    for (const order of orders) {
        const stLow = String(order.status || '').toLowerCase();
        const isDelivered = order.current_sub_state === 5 || !!order.livred_at || stLow.includes('livré') || stLow.includes('livre');
        const isReturn = order.is_return === 1 || !!order.return_id || stLow.includes('retour') || stLow.includes('annul');

        let items = [];
        if (Array.isArray(order.order_products) && order.order_products.length > 0) {
            items = order.order_products.map(p => ({
                name: p.product_name || p.name || p.reference || 'منتج',
                qty: parseInt(p.quantity || p.qte || 1, 10) || 1
            }));
        } else if (typeof order.products === 'string' && order.products.trim()) {
            items = [{ name: order.products.trim(), qty: 1 }];
        } else {
            items = [{ name: 'منتج غير محدد', qty: 1 }];
        }

        for (const item of items) {
            if (!summary[item.name]) summary[item.name] = { sold: 0, inDelivery: 0, returned: 0 };
            if (isDelivered) summary[item.name].sold += item.qty;
            else if (isReturn) summary[item.name].returned += item.qty;
            else summary[item.name].inDelivery += item.qty;
        }
    }
    return summary;
}

// ✅ دالة جلب الطلبيات من DHD API
async function fetchDhdOrders() {
    if (!config.dhd_api_token) {
        console.log("⚠️ يرجى إضافة مفتاح DHD API Token في ملف config.json أولاً.");
        return null;
    }
    try {
        const response = await axios.get(config.dhd_api_url, {
            headers: {
                'Authorization': `Bearer ${config.dhd_api_token}`,
                'Accept': 'application/json'
            }
        });
        const orders = response.data.data || response.data || [];
        return Array.isArray(orders) ? orders : [];
    } catch (error) {
        console.error("❌ خطأ أثناء الاتصال بـ DHD API:", error.message);
        return null;
    }
}

// ✅ فحص الطلبيات وإرسال إشعارات للطلبيات الجديدة فقط (كل 5 دقائق)
async function checkAndNotifyOrders() {
    console.log(`[${new Date().toLocaleTimeString()}] 🔍 جاري فحص الطلبيات الجديدة من DHD Express...`);

    const orders = await fetchDhdOrders();
    if (!orders) return;

    cachedOrders = orders;
    console.log(`📦 إجمالي الطلبيات: ${cachedOrders.length}`);

    let countSent = 0;

    for (const order of cachedOrders) {
        const trackingCode = String(order.tracking || order.reference || '');
        const customerName = String(order.client || order.nom_client || 'الزبون المحترم').trim();
        const customerPhone = order.phone || order.phone_2 || order.telephone || order.telephone_2;
        const city = order.adresse || order.wilaya || order.commune || 'مدينتك';
        const price = parseFloat(order.montant || order.total_paid || 0) || 0;

        const isStopDesk = order.stop_desk === 1;
        const subState = order.current_sub_state;
        const statusStr = String(order.status || '').toLowerCase();
        const isPostponed = !!order.postponed_to || statusStr.includes('report');
        const isReturn = order.is_return === 1 || !!order.return_id || statusStr.includes('retour');

        const driverName = order.driver_name;
        const driverPhone = order.driver_phone;
        const driverPhoneLine = driverPhone ? `👤 الموزع: *${driverName || 'المندوب'}*\n📞 هاتف الموزع: *${driverPhone}*\n` : '';

        const deskInfo = order.desk_details || {};
        const officeAddress = deskInfo.hub_location_adresse || `مكتب DHD Express بـ ${city}`;
        const officePhone = deskInfo.hub_location_phone || driverPhone;
        const officeMapsLink = deskInfo.hub_location_map || `https://www.google.com/maps/search/DHD+Express+${encodeURIComponent(city)}`;
        const officePhoneLine = officePhone ? `📞 هاتف المكتب للتواصل: *${officePhone}*\n` : '';

        const isStrictlyDelivered = (subState === 5 || !!order.livred_at || statusStr.includes('livré') || statusStr.includes('livre')) && !isPostponed && !isReturn;

        console.log(`🔎 [${trackingCode}] status="${order.status}" | stopDesk=${isStopDesk} | return=${isReturn} | postponed=${isPostponed} | phone=${customerPhone} | delivered=${isStrictlyDelivered}`);

        // ✅ رسالة التسليم + طلب التقييم + رابط المتجر
        if (isStrictlyDelivered && !isOrderSent(trackingCode, 'REVIEW')) {
            const storeLinkLine = config.store_url ? `\n🛍️ تصفح جديدنا دائماً عبر متجرنا:\n${config.store_url}\n` : '';
            const reviewMsg =
`مرحباً ${customerName} 👋

🎉 تم تسليم طلبيتك رقم *${trackingCode}* بنجاح!

نتمنى أن تكون الطلبية والخدمة قد نالت إعجابك 💚
كيف كانت تجربتك معنا؟ ⭐⭐⭐⭐⭐
${storeLinkLine}
إذا كان لديك أي استفسار أو ملحوظة، يسعدنا تواصلك معنا دائماً!
شكراً لاختياركم متجرنا 🛍️`;
            if (customerPhone) {
                const waId = formatWhatsAppNumber(customerPhone);
                if (waId) { await sendWhatsAppMessage(waId, reviewMsg); countSent++; }
                console.log(`🌟 ✅ تم إرسال [التقييم]: ${customerName} (${customerPhone}) - ${trackingCode}`);
            }
            saveSentOrder(trackingCode, 'REVIEW');
        }

        // 💰 إشعار لصاحب المتجر عند تسليم الطلبية (السومة + الاسم + الولاية)
        if (isStrictlyDelivered && !isOrderSent(trackingCode, 'DELIVERED_ADMIN')) {
            const myWaId = formatWhatsAppNumber(config.my_phone_number);
            const adminMsg =
`💰 *مبروك! تم تسليم طلبية (Livré)*

📦 رقم التتبع: *${trackingCode}*
👤 الزبون: *${customerName}*
📍 الولاية/العنوان: *${city}*
💵 السومة اللي لحقتك: *${price.toLocaleString()} دج*`;
            if (myWaId) {
                await sendWhatsAppMessage(myWaId, adminMsg);
                countSent++;
                console.log(`💰 ✅ تم إرسال [إشعار التسليم لصاحب المتجر]: ${customerName} - ${price} دج`);
            }
            saveSentOrder(trackingCode, 'DELIVERED_ADMIN');
        }

        // 📵 تنبيه محاولة توصيل فاشلة / الزبون لم يرد على الموزع (Tentative / Pas de réponse)
        const reasonStr = String(order.status_reason || order.cancel_reason || '').toLowerCase();
        const isNoAnswerOrTentative =
            statusStr.includes('tentative') ||
            statusStr.includes('pas_de_reponse') ||
            statusStr.includes('ne_repond') ||
            statusStr.includes('injoignable') ||
            statusStr.includes('echec') ||
            statusStr.includes('report') ||
            reasonStr.includes('répond') ||
            reasonStr.includes('repond') ||
            reasonStr.includes('injoignable') ||
            reasonStr.includes('tentative') ||
            reasonStr.includes('لا يرد') ||
            reasonStr.includes('مغلق');

        if (isNoAnswerOrTentative && !isStrictlyDelivered && !isReturn && !isOrderSent(trackingCode, `TENTATIVE_${statusStr}`)) {
            const tentativeMsg =
`مرحباً ${customerName} 👋

📵 موزع شركة التوصيل *DHD Express* حاول يتصل بيك بخصوص طلبيتك رقم *${trackingCode}* وما قدرش يلحقك!

📍 الولاية/العنوان: ${city}
💰 المبلغ: ${price} دج

يرجى إبقاء هاتفك قريباً منك والرد على المكالمة (أو إعادة الاتصال بالموزع) باش توصلك طلبيتك في أقرب وقت وما ترجعش للمصدر.
شكراً لتفهمك 💚`;
            if (customerPhone) {
                const waId = formatWhatsAppNumber(customerPhone);
                if (waId) {
                    await sendWhatsAppMessage(waId, tentativeMsg);
                    countSent++;
                    console.log(`📵 ✅ تم إرسال [تنبيه عدم الرد للزبون]: ${customerName} (${customerPhone}) - ${trackingCode}`);
                }
            }
            saveSentOrder(trackingCode, `TENTATIVE_${statusStr}`);
        }

        // 🚨 تنبيه إنقاذ الروتور (طلب الزبون الإرجاع / الرفض / الإلغاء)
        const isRetourOrRefused = isReturn || statusStr.includes('annul') || statusStr.includes('refus') || reasonStr.includes('refus') || reasonStr.includes('retour') || reasonStr.includes('annul') || !!order.cancel_reason;
        if (isRetourOrRefused && !isOrderSent(trackingCode, 'RETOUR_RESCUE')) {
            const myWaId = formatWhatsAppNumber(config.my_phone_number);
            const rescueMsg =
`🚨 *تنبيه عاجل لإنقاذ طلبية (Retour / رفض)*

الطلبية رقم *${trackingCode}* دخلت حالة إلغاء/مرتجعة!
📌 الحالة: *${order.status || 'retour'}*
👤 الزبون: *${customerName}*
📞 هاتف الزبون: *${customerPhone || 'غير متوفر'}*
📍 المدينة: ${city}
💰 المبلغ: ${price} دج
⚠️ السبب: ${order.status_reason || order.cancel_reason || 'طلب الزبون الإرجاع / رفض الاستلام'}

يرجى الاتصال بالزبون فوراً لمعرفة السبب وإنقاذ الطلبية قبل إعادتها للمصدر!`;
            await sendWhatsAppMessage(myWaId, rescueMsg);
            console.log(`🚨 ✅ تم إرسال [إنقاذ الروتور]: ${trackingCode}`);
            saveSentOrder(trackingCode, 'RETOUR_RESCUE');
            countSent++;
        }

        // 🏢 رسالة الاستلام من المكتب
        if (isStopDesk && !isStrictlyDelivered && !isReturn && !isOrderSent(trackingCode, 'DESK')) {
            const customerMsg =
`مرحباً ${customerName} 👋

🏢 طلبيتك رقم *${trackingCode}* وصلت وهي الآن متوفرة في *مكتب DHD Express*!

📍 عنوان المكتب: *${officeAddress}*
🗺️ موقع المكتب على الخريطة (Google Maps):
${officeMapsLink}

${officePhoneLine}💰 المبلغ المستحق: ${price} دج

يرجى التوجه إلى عنوان المكتب الموضح أعلاه لاستلام طلبيتك.
شكراً لثقتكم بنا 💚`;
            if (customerPhone) {
                const waId = formatWhatsAppNumber(customerPhone);
                if (waId) { await sendWhatsAppMessage(waId, customerMsg); countSent++; }
                console.log(`🏢 ✅ تم إرسال [رسالة المكتب]: ${customerName} (${customerPhone})`);
            }
            saveSentOrder(trackingCode, 'DESK');
        }

        // 📍 إشعار وصول الطلبية لمركز الطرود بالولاية (قبل خروج الموزع)
        const isAtWilayaHub = statusStr.includes('bureau') || statusStr.includes('centre') || statusStr.includes('hub');
        if (!isStopDesk && isAtWilayaHub && !isStrictlyDelivered && !isReturn && !isOrderSent(trackingCode, 'ARRIVED_WILAYA')) {
            const hubMsg =
`مرحباً ${customerName} 👋

📍 طلبيتك رقم *${trackingCode}* وصلت الآن إلى مركز التوزيع بولايتك (*${city}*)!

قريباً جداً راح يتصل بيك الموزع لتسليم الطلبية.
💰 المبلغ المستحق: ${price} دج

يرجى إبقاء هاتفك قريباً منك، شكراً لثقتكم بنا 💚`;
            if (customerPhone) {
                const waId = formatWhatsAppNumber(customerPhone);
                if (waId) { await sendWhatsAppMessage(waId, hubMsg); countSent++; }
                console.log(`📍 ✅ تم إرسال [وصول لمركز الولاية]: ${customerName} (${customerPhone})`);
            }
            saveSentOrder(trackingCode, 'ARRIVED_WILAYA');
        }

        // ⏳ تنبيه الطلبيات المعلّقة أكثر من 48 ساعة
        const updatedAtStr = order.last_updated_at || order.created_at;
        if (updatedAtStr && !isStrictlyDelivered && !isReturn && !isOrderSent(trackingCode, 'STUCK_48H')) {
            const updatedTime = new Date(updatedAtStr).getTime();
            const hoursDiff = (Date.now() - updatedTime) / (1000 * 60 * 60);
            if (!isNaN(hoursDiff) && hoursDiff >= 48) {
                const myWaId = formatWhatsAppNumber(config.my_phone_number);
                const stuckMsg =
`⏳ *تنبيه طلبية معلّقة (+48 ساعة)*

الطلبية رقم *${trackingCode}* راهي في نفس الحالة (*${order.status || 'غير محدد'}*) منذ أكثر من *${Math.floor(hoursDiff)} ساعة*!
👤 الزبون: *${customerName}* (${customerPhone || 'بدون هاتف'})
📍 الولاية/العنوان: ${city}
💰 المبلغ: ${price} دج

ينصح بالتواصل مع شركة التوصيل لمتابعتها قبل ما ترجع روتور.`;
                if (myWaId) {
                    await sendWhatsAppMessage(myWaId, stuckMsg);
                    countSent++;
                    console.log(`⏳ ✅ تم إرسال [تنبيه طلبية معلقة 48h]: ${trackingCode}`);
                }
                saveSentOrder(trackingCode, 'STUCK_48H');
            }
        }

        // 🚗 رسالة التوصيل المنزلي
        const isInDelivery = subState === 2 || subState === 4 || subState === 1 || statusStr.includes('livraison') || statusStr.includes('wilaya');
        if (!isStopDesk && isInDelivery && !isStrictlyDelivered && !isReturn && !isOrderSent(trackingCode, 'HOME')) {
            const customerMsg =
`مرحباً ${customerName} 👋

🚗 طلبيتك رقم *${trackingCode}* هي الآن *على قيد التوصيل إلى منزلك* مع موزع شركة DHD Express!

${driverPhoneLine}📍 الولاية/المدينة: ${city}
💰 المبلغ المستحق: ${price} دج

يرجى التواصل مع الموزع وإبقاء الهاتف قريباً منكم لاستلام الطلبية.
شكراً لثقتكم بنا 💚`;
            if (customerPhone) {
                const waId = formatWhatsAppNumber(customerPhone);
                if (waId) { await sendWhatsAppMessage(waId, customerMsg); countSent++; }
                await sendCustomerSMS(customerPhone, `DHD Express: طلبيتك رقم ${trackingCode} على قيد التوصيل (${price} دج). يرجى إبقاء هاتفك قريباً للرد على الموزع.`);
                console.log(`🚗 ✅ تم إرسال [توصيل منزلي]: ${customerName} (${customerPhone}) - موزع: ${driverPhone || 'بدون'}`);
            }
            saveSentOrder(trackingCode, 'HOME');
        }
    }

    console.log(`✅ [فحص منتهي] تم إرسال ${countSent} رسالة جديدة.\n`);
}

// 📦 إرسال تحديثات القيد التوصيل لجميع العملاء
async function sendDeliveryUpdates() {
    if (!cachedOrders || cachedOrders.length === 0) {
        console.log('⚠️ لا توجد طلبات مخزنة لإرسال تحديثات القيد التوصيل');
        return;
    }
    let sent = 0;
    for (const order of cachedOrders) {
        const subState = order.current_sub_state;
        const statusStr = String(order.status || '').toLowerCase();
        const isPostponed = !!order.postponed_to || statusStr.includes('report');
        const isReturn = order.is_return === 1 || !!order.return_id || statusStr.includes('retour');
        const isStopDesk = order.stop_desk === 1;
        const isDelivered = subState === 5 || !!order.livred_at || statusStr.includes('livré') || statusStr.includes('livre');
        if (!isDelivered && !isPostponed && !isReturn && !isStopDesk) {
            const phone = formatWhatsAppNumber(order.phone || order.phone_2 || order.telephone || order.telephone_2);
            const tracking = order.tracking || order.reference;
            const city = order.adresse || order.wilaya || order.commune || '';
            const price = parseFloat(order.montant || order.total_paid || 0) || 0;
            const msg = `🟢 طلبك الآن *قيد التوصيل*\n📦 رقم التتبع: ${tracking}\n📍 المدينة: ${city}\n💰 المبلغ: ${price} دج`;
            if (phone) {
                await sendWhatsAppMessage(phone, msg);
                sent++;
                console.log(`✅ أرسلنا رسالة “قيد التوصيل” للزبون ${phone}`);
            }
        }
    }
    console.log(`✅ تم إرسال رسائل القيد التوصيل إلى ${sent} زبائن.`);
}

// ⏰ التقرير اليومي في الأوقات المجدولة فقط
async function sendDailyReport() {
    const orders = await fetchDhdOrders();
    if (!orders) return;

    cachedOrders = orders;

    let countHomeDelivery = 0, countDeskDelivery = 0, countDelivered = 0;
    let countPostponed = 0, totalRevenue = 0, countRetourRescued = 0;

    for (const order of cachedOrders) {
        const subState = order.current_sub_state;
        const isPostponed = !!order.postponed_to;
        const isReturn = order.is_return === 1 || String(order.status || '').includes('retour');
        const isStopDesk = order.stop_desk === 1;
        const price = parseFloat(order.total_paid || 0) || 0;
        const isStrictlyDelivered = (subState === 5 || String(order.status || '').includes('livré')) && !isPostponed && !isReturn;

        if (isStrictlyDelivered) { countDelivered++; totalRevenue += price; }
        else if (isReturn || order.cancel_reason) { countRetourRescued++; }
        else if (isPostponed) { countPostponed++; }
        else if (isStopDesk) { countDeskDelivery++; }
        else if (subState === 2 || subState === 4 || subState === 1) { countHomeDelivery++; }
    }

    console.log('\n==================================================');
    console.log(`📊 [تقرير DHD Express - ${new Date().toLocaleTimeString()}]`);
    console.log(`📦 إجمالي الطلبيات: ${cachedOrders.length}`);
    console.log(`✔️ المسلمة (Livré): ${countDelivered} | الأرباح: ${totalRevenue.toLocaleString()} DA`);
    console.log(`🚗 توصيل منزلي: ${countHomeDelivery} | 🏢 بالمكتب: ${countDeskDelivery}`);
    console.log(`⏳ المؤجلة: ${countPostponed} | 🚨 الروتور: ${countRetourRescued}`);
    console.log('==================================================\n');

    const myWaId = formatWhatsAppNumber(config.my_phone_number);
    const reportMsg =
`📊 *التقرير اليومي المالي لطلبيات DHD Express*

✔️ إجمالي الطلبيات المسلمة (Livré): *${countDelivered}*
💰 المبالغ المالية المحصلة: *${totalRevenue.toLocaleString()} دج*

📦 إجمالي الطلبيات بالحساب: *${cachedOrders.length}*
🚗 على قيد التوصيل للمنزل: *${countHomeDelivery}*
🏢 متوفرة في المكتب للاستلام: *${countDeskDelivery}*
⏳ المؤجلة ليوم آخر: *${countPostponed}*
🚨 تنبيهات إنقاذ الروتور: *${countRetourRescued}*

⏰ الوقت: ${new Date().toLocaleTimeString()} - ${new Date().toLocaleDateString()}`;

    await sendWhatsAppMessage(myWaId, reportMsg);
}

// 🚚 جلب جدول أسعار التوصيل لكل الولايات من DHD Express
async function loadDeliveryFees() {
    if (!config.dhd_api_token) return;
    try {
        const headers = { 'Authorization': `Bearer ${config.dhd_api_token}`, 'Accept': 'application/json' };
        const [feesRes, wilayasRes] = await Promise.all([
            axios.get('https://platform.dhd-dz.com/api/v1/get/fees', { headers, timeout: 10000 }),
            axios.get('https://platform.dhd-dz.com/api/v1/get/wilayas', { headers, timeout: 10000 })
        ]);
        const feesList = feesRes.data?.livraison || [];
        const wilayasList = Array.isArray(wilayasRes.data) ? wilayasRes.data : [];
        const wilayaMap = {};
        for (const w of wilayasList) wilayaMap[w.wilaya_id] = w.wilaya_name;

        cachedFeesText = feesList
            .map(f => `${f.wilaya_id}-${wilayaMap[f.wilaya_id] || ''}: منزل ${f.tarif} دج | مكتب ${f.tarif_stopdesk} دج`)
            .join('\n');
        console.log(`🚚 ✅ تم تحميل أسعار التوصيل لـ ${feesList.length} ولاية من DHD Express`);
    } catch (e) {
        console.error('⚠️ تعذر تحميل أسعار التوصيل:', e.message);
    }
}

// بدء التشغيل
Promise.all([initSentOrdersMongo(), loadDeliveryFees()]).then(() => startWhatsApp());

const axios = require('axios');
const db = require('./db');
const { GEMINI_MODEL } = require('./agents');

function getTelegramToken(appSettings = {}, config = {}) {
    return String(process.env.TELEGRAM_BOT_TOKEN || appSettings.telegramBotToken || config.telegram_bot_token || '').trim();
}

async function tgCall(token, method, data = {}) {
    const res = await axios.post(`https://api.telegram.org/bot${token}/${method}`, data, { timeout: 15000 });
    return res.data;
}

async function initTelegramWebhook(token, publicBaseUrl) {
    if (!token || !publicBaseUrl || publicBaseUrl.includes('localhost')) return;
    try {
        const webhookUrl = `${publicBaseUrl.replace(/\/+$/, '')}/webhooks/telegram`;
        const res = await tgCall(token, 'setWebhook', {
            url: webhookUrl,
            allowed_updates: ['message', 'callback_query']
        });
        if (res.ok) {
            console.log(`🤖✅ تم ربط بوت تيليجرام (شراكة عمل) بالويب هوك: ${webhookUrl}`);
        }
    } catch (e) {
        console.error('⚠️ تعذر ربط Telegram Webhook:', e.message);
    }
}

async function downloadTelegramFile(token, fileId) {
    const info = await tgCall(token, 'getFile', { file_id: fileId });
    const filePath = info?.result?.file_path;
    if (!filePath) throw new Error('لم يتم العثور على ملف تيليجرام');
    const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
    return { buffer: Buffer.from(res.data), filePath, contentType: res.headers['content-type'] || 'application/octet-stream' };
}

function resolveSenderPartner(fromUser, appSettings = {}) {
    const uid = String(fromUser?.id || '');
    const p1Name = appSettings.partner1Name || 'زينو بوزكري';
    const p2Name = appSettings.partner2Name || 'مصطفى إبراهيمي';
    if (uid && String(appSettings.telegramPartner1UserId || '') === uid) {
        return { key: 'partner1', name: p1Name, otherKey: 'partner2', otherName: p2Name };
    }
    if (uid && String(appSettings.telegramPartner2UserId || '') === uid) {
        return { key: 'partner2', name: p2Name, otherKey: 'partner1', otherName: p1Name };
    }
    const full = `${fromUser?.first_name || ''} ${fromUser?.last_name || ''} ${fromUser?.username || ''}`.toLowerCase();
    if (/mustafa|mostafa|مصطف|ibrahim/i.test(full)) {
        return { key: 'partner2', name: p2Name, otherKey: 'partner1', otherName: p1Name };
    }
    if (/zino|زينو|bouzekri|بوزكري/i.test(full)) {
        return { key: 'partner1', name: p1Name, otherKey: 'partner2', otherName: p2Name };
    }
    return {
        key: 'unknown',
        name: `${fromUser?.first_name || ''} ${fromUser?.last_name || ''}`.trim() || fromUser?.username || 'شريك',
        otherKey: 'partner2',
        otherName: p2Name
    };
}

function computePartnerLedgerSummary(entries = [], appSettings = {}) {
    const p1Name = appSettings.partner1Name || 'زينو بوزكري';
    const p2Name = appSettings.partner2Name || 'مصطفى إبراهيمي';

    const stats = {
        partner1: { name: p1Name, capitalIn: 0, expensesPaid: 0, usdBought: 0, usdSpent: 0, withdrawn: 0, sentToOther: 0, receivedFromOther: 0, workerWagesPaid: 0 },
        partner2: { name: p2Name, capitalIn: 0, expensesPaid: 0, usdBought: 0, usdSpent: 0, withdrawn: 0, sentToOther: 0, receivedFromOther: 0, workerWagesPaid: 0 },
        totalDzdVolume: 0,
        totalUsdVolume: 0,
        totalUsdBought: 0,
        totalUsdSpent: 0,
        usdRemaining: 0,
        totalExpensesDzd: 0,
        totalWorkerWagesDzd: 0,
        confirmedCount: 0,
        pendingCount: 0
    };

    for (const e of entries) {
        if (e.status === 'confirmed') stats.confirmedCount++;
        else stats.pendingCount++;
        if (e.status !== 'confirmed') continue;

        const dzd = Number(e.amountDzd) || 0;
        const usd = Number(e.amountUsd) || 0;
        const who = e.partnerKey === 'partner2' ? stats.partner2 : stats.partner1;
        const other = e.partnerKey === 'partner2' ? stats.partner1 : stats.partner2;

        stats.totalDzdVolume += dzd;
        stats.totalUsdVolume += usd;

        if (e.type === 'capital_in') {
            who.capitalIn += dzd;
        } else if (e.type === 'expense') {
            who.expensesPaid += dzd;
            stats.totalExpensesDzd += dzd;
        } else if (e.type === 'worker_wage') {
            who.expensesPaid += dzd;
            who.workerWagesPaid += dzd;
            stats.totalExpensesDzd += dzd;
            stats.totalWorkerWagesDzd += dzd;
        } else if (e.type === 'usd_purchase') {
            who.expensesPaid += dzd;
            who.usdBought += usd;
            stats.totalUsdBought += usd;
            stats.totalExpensesDzd += dzd;
        } else if (e.type === 'usd_spend') {
            who.usdSpent += usd;
            stats.totalUsdSpent += usd;
            if (dzd > 0) {
                who.expensesPaid += dzd;
                stats.totalExpensesDzd += dzd;
            }
        } else if (e.type === 'withdrawal') {
            who.withdrawn += dzd;
        } else if (e.type === 'transfer') {
            who.sentToOther += dzd;
            other.receivedFromOther += dzd;
        }
    }

    stats.usdRemaining = Math.round((stats.totalUsdBought - stats.totalUsdSpent) * 100) / 100;
    // صافي مساهمة كل شريك = (ما وضعه كرأس مال + ما دفعه كمصاريف/شراء دولار + ما سلّمه للشريك) - (ما سحبه + ما استلمه من الشريك)
    const p1Net = (stats.partner1.capitalIn + stats.partner1.expensesPaid + stats.partner1.sentToOther) - (stats.partner1.withdrawn + stats.partner1.receivedFromOther);
    const p2Net = (stats.partner2.capitalIn + stats.partner2.expensesPaid + stats.partner2.sentToOther) - (stats.partner2.withdrawn + stats.partner2.receivedFromOther);
    const diffHalf = Math.round((p1Net - p2Net) / 2);

    let balanceSummary = 'الحساب متوازن بين الشريكين (0 دج)';
    if (diffHalf > 0) {
        balanceSummary = `${p1Name} يسال لـ ${p2Name} مبلغ ${diffHalf.toLocaleString('en-US')} دج`;
    } else if (diffHalf < 0) {
        balanceSummary = `${p2Name} يسال لـ ${p1Name} مبلغ ${Math.abs(diffHalf).toLocaleString('en-US')} دج`;
    }

    return { ...stats, p1Net, p2Net, diffHalf, balanceSummary };
}

async function parsePartnerMessageWithAI({ text = '', voiceBuffer = null, voiceMime = 'audio/ogg', photoBuffer = null, photoMime = 'image/jpeg', senderName = '', p1Name = 'زينو بوزكري', p2Name = 'مصطفى إبراهيمي', geminiKey = '' }) {
    if (!geminiKey) return null;

    const prompt = `أنت محاسب ذكي لمتجر جزائري (BZ STORE) في قروب تيليجرام "شراكة عمل" بين الشريكين:
1. "${p1Name}"
2. "${p2Name}"

المرسل الحالي للرسالة هو: "${senderName}".
مهمتك: حلل الرسالة (نص أو فوكال أو صورة فاتورة/كابتور تحويل) وحدد هل هي عملية مالية يجب تسجيلها أم مجرد كلام ونقاش عادي.

قواعد العملة الجزائرية (مهم جداً):
- كلمة "مليون" أو "ملايين" تعني 10,000 دج للواحد:
  * "مليون" = 10000 دج
  * "5 ملايين" = 50000 دج
  * "10 ملايين" = 100000 دج
  * "7 ملايين" = 70000 دج
  * "مليونين و450 ألف" = 24500 دج
- كلمة "ألف" في الدارجة مثل "500 ألف" = 5000 دج، "450 ألف" = 4500 دج.
- إذا ذُكر "دج" أو "دينار" صراحةً (مثلاً 4500 دج) فالمبلغ كما هو 4500.
- إذا ذُكر "دولار" أو "$" أو "USD" أو "أورو" (مثلاً "شريت 100 دولار بـ 2 ملايين و450 ألف" أو "بعثتلك 50 دولار"): سجل amountUsd = 100، وإذا ذُكر المقابل بالدينار سجله في amountDzd (وإلا اضرب في 245 كقيمة تقديرية واذكر ذلك في description).

أنواع العمليات (type):
- "transfer": تسليم أو تحويل أموال بين الشريكين ("عطيتك 10 ملايين"، "بعثتلك 50 دولار")
- "usd_purchase": شراء دولار أو يورو للإعلانات/الشغل ("شريت 10 دولار"، "شريت 100 دولار")
- "usd_spend": صرف أو إنفاق دولار في الإعلانات أو الشغل ("صرفت 20 دولار"، "دفعت 50 دولار سبونسور")
- "expense": مصاريف شغل، شراء سلعة، كرتون، تغليف، إعلانات ("شريت كرتون"، "دفعت للسبونسور")
- "worker_wage": خلاص أو أجرة عامل أو العمال ("خلصت العمال 400 ألف"، "خلصت أمين 200 ألف"، "مديت لعلي حق اليوم")
- "capital_in": إيداع رأس مال في الصندوق ("حطيت 7 ملايين في الصندوق")
- "withdrawal": سحب أموال أو أرباح ("ديت 5 ملايين"، "سحبت 3 ملايين")
- "settlement": دخول أموال مبيعات أو قبض من DHD ("دخلت 15 مليون من DHD")

أجب بـ JSON فقط بدون أي نص إضافي:
{
  "isFinancial": true/false,
  "type": "transfer|usd_purchase|usd_spend|expense|worker_wage|capital_in|withdrawal|settlement|chat",
  "amountDzd": 0,
  "amountUsd": 0,
  "workerName": "اسم العامل أو 'العمال' إذا ذُكر في worker_wage",
  "duration": "المدة أو اليوم مثل 'يوم كامل' إن ذُكر",
  "description": "وصف مختصر واضح للعملية",
  "transcript": "ملخص ما قيل في الفوكال أو ما ظهر في الفاتورة"
}`;

    const parts = [{ text: prompt }];
    if (text) parts.push({ text: `النص المرفق: "${text}"` });
    if (voiceBuffer) {
        parts.push({ inlineData: { mimeType: voiceMime.split(';')[0], data: voiceBuffer.toString('base64') } });
    }
    if (photoBuffer) {
        parts.push({ inlineData: { mimeType: photoMime.split(';')[0], data: photoBuffer.toString('base64') } });
    }

    const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
            contents: [{ role: 'user', parts }],
            generationConfig: { responseMimeType: 'application/json' }
        },
        { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 20000 }
    );
    const raw = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const match = raw.match(/\{[\s\S]*\}/);
    return match ? JSON.parse(match[0]) : null;
}

const TYPE_LABELS = {
    transfer: '🤝 تسليم/إرسال مال بين الشركاء',
    usd_purchase: '💵 شراء دولار',
    usd_spend: '💸 صرف دولار (إعلانات/شغل)',
    expense: '💸 مصاريف ومشتريات شغل',
    worker_wage: '👷 خلاص / أجرة العمال',
    capital_in: '🏦 إيداع رأس مال',
    withdrawal: '📤 سحب شريك',
    settlement: '📥 دخول أموال / مبيعات'
};

async function syncWorkerWageFromTelegram(entry, parsed = {}) {
    if (!entry || entry.type !== 'worker_wage') return null;
    const existingLogs = await db.list('worker_logs');
    if (existingLogs.some((l) => l.sourceLedgerId === entry._id)) return null;

    const workersList = await db.list('workers');
    const rawWorkerName = String(parsed.workerName || entry.workerName || '').trim() || 'العمال';
    const matched = workersList.find((w) =>
        w.name && rawWorkerName && (w.name.toLowerCase().includes(rawWorkerName.toLowerCase()) || rawWorkerName.toLowerCase().includes(w.name.toLowerCase()))
    );

    const logItem = {
        _id: db.genId('wlg'),
        sourceLedgerId: entry._id,
        workerId: matched ? matched._id : 'tg_worker',
        workerName: matched ? matched.name : rawWorkerName,
        workerPhone: matched ? matched.phone : '-',
        date: new Date().toISOString().slice(0, 10),
        duration: String(parsed.duration || entry.duration || 'يوم عمل / دفعة').trim(),
        amount: Math.max(0, Number(entry.amountDzd) || 0),
        paid: true,
        paidBy: entry.partnerName,
        paidByKey: entry.partnerKey,
        note: `من تيليجرام: ${entry.description || entry.rawText || ''}`.trim(),
        createdAt: new Date().toISOString()
    };
    await db.upsert('worker_logs', logItem);
    return logItem;
}

async function handleTelegramUpdate(update, { appSettings, config, saveSettingsFn, geminiKey }) {
    const token = getTelegramToken(appSettings, config);
    if (!token) return;

    // 1) معالجة ضغطات الأزرار (Inline Keyboard)
    if (update.callback_query) {
        const cq = update.callback_query;
        const data = String(cq.data || '');
        const chatId = cq.message?.chat?.id;
        const msgId = cq.message?.message_id;
        const fromUser = cq.from;
        const sender = resolveSenderPartner(fromUser, appSettings);

        if (data.startsWith('iam:')) {
            const roleKey = data.split(':')[1];
            const patch = {};
            if (roleKey === 'partner1') patch.telegramPartner1UserId = String(fromUser.id);
            else if (roleKey === 'partner2') patch.telegramPartner2UserId = String(fromUser.id);
            if (chatId) patch.telegramGroupId = String(chatId);
            await saveSettingsFn(patch);
            const chosenName = roleKey === 'partner1' ? (appSettings.partner1Name || 'زينو بوزكري') : (appSettings.partner2Name || 'مصطفى إبراهيمي');
            await tgCall(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: `✅ تم ربط حسابك باسم: ${chosenName}` }).catch(() => {});
            await tgCall(token, 'sendMessage', { chat_id: chatId, text: `✅ تم ربط حساب تيليجرام لـ *${chosenName}* بنجاح!`, parse_mode: 'Markdown' }).catch(() => {});
            return;
        }

        if (data.startsWith('confirm:')) {
            const id = data.slice('confirm:'.length);
            const entry = await db.get('partner_ledger', id);
            if (!entry) {
                await tgCall(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'العملية غير موجودة' }).catch(() => {});
                return;
            }
            if (entry.telegramUserId && String(entry.telegramUserId) === String(fromUser.id)) {
                await tgCall(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⚠️ الأفضل أن يضغط الشريك الآخر للتأكيد كدليل!', show_alert: true }).catch(() => {});
                return;
            }
            entry.status = 'confirmed';
            entry.confirmedBy = sender.name;
            entry.confirmedAt = new Date().toISOString();
            await db.upsert('partner_ledger', entry);
            await tgCall(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ تم تأكيد العملية وحفظها في الرصيد!' }).catch(() => {});
            if (chatId && msgId) {
                const updatedText = `${cq.message.text || ''}\n\n🔒 *تمت الموافقة والتوثيق بواسطة:* ${sender.name} ✅`;
                await tgCall(token, 'editMessageText', {
                    chat_id: chatId,
                    message_id: msgId,
                    text: updatedText,
                    parse_mode: 'Markdown'
                }).catch(() => {});
            }
            return;
        }

        if (data.startsWith('delete:')) {
            const id = data.slice('delete:'.length);
            await db.remove('partner_ledger', id);
            const wLogs = await db.list('worker_logs');
            for (const wl of wLogs) {
                if (wl.sourceLedgerId === id) await db.remove('worker_logs', wl._id);
            }
            await tgCall(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🗑️ تم حذف العملية' }).catch(() => {});
            if (chatId && msgId) {
                await tgCall(token, 'editMessageText', {
                    chat_id: chatId,
                    message_id: msgId,
                    text: `🗑️ *تم إلغاء وحذف هذه العملية بواسطة ${sender.name}.*`,
                    parse_mode: 'Markdown'
                }).catch(() => {});
            }
            return;
        }
        return;
    }

    // 2) معالجة الرسائل الواردة (نص / فوكال / صورة فاتورة)
    const msg = update.message;
    if (!msg || !msg.chat) return;
    const chatId = msg.chat.id;
    const fromUser = msg.from;
    if (fromUser?.is_bot) return;

    if (!appSettings.telegramGroupId && (msg.chat.type === 'group' || msg.chat.type === 'supergroup')) {
        await saveSettingsFn({ telegramGroupId: String(chatId) }).catch(() => {});
    }

    const text = String(msg.text || msg.caption || '').trim();
    const sender = resolveSenderPartner(fromUser, appSettings);
    const p1Name = appSettings.partner1Name || 'زينو بوزكري';
    const p2Name = appSettings.partner2Name || 'مصطفى إبراهيمي';

    // أوامر البداية والتعريف
    if (/^\/start|^مساعدة$|^ربط$/i.test(text)) {
        await tgCall(token, 'sendMessage', {
            chat_id: chatId,
            text:
`🤝 *مرحباً بكم في بوت "شراكة عمل" — BZ STORE*

هذا البوت يسجّل تلقائياً كل المعاملات المالية بين *${p1Name}* و *${p2Name}* (نص، فوكال، أو صور فواتير وكابتور) ويحفظها كدليل رسمي في موقع BZ STORE.

👇 *اضغط على اسمك مرة واحدة لربط حسابك:*`,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [[
                    { text: `👤 أنا ${p1Name}`, callback_data: 'iam:partner1' },
                    { text: `👤 أنا ${p2Name}`, callback_data: 'iam:partner2' }
                ]]
            }
        }).catch(() => {});
        return;
    }

    // أمر كشف الحساب
    if (/^(\/balance|الحساب|الجرد|شحال بيناتنا|الملخص|حساب)$/i.test(text)) {
        const entries = await db.list('partner_ledger');
        const s = computePartnerLedgerSummary(entries, appSettings);
        const reply =
`📊 *كشف حساب الشراكة — "شراكة عمل"*

👤 *${s.partner1.name}:*
   • إيداع/رأس مال: ${s.partner1.capitalIn.toLocaleString()} دج
   • مصاريف/شراء دولار: ${s.partner1.expensesPaid.toLocaleString()} دج (${s.partner1.usdBought} $)
   • سلّم للشريك: ${s.partner1.sentToOther.toLocaleString()} دج
   • سحب/استلم: ${(s.partner1.withdrawn + s.partner1.receivedFromOther).toLocaleString()} دج

👤 *${s.partner2.name}:*
   • إيداع/رأس مال: ${s.partner2.capitalIn.toLocaleString()} دج
   • مصاريف/شراء دولار: ${s.partner2.expensesPaid.toLocaleString()} دج (${s.partner2.usdBought} $)
   • سلّم للشريك: ${s.partner2.sentToOther.toLocaleString()} دج
   • سحب/استلم: ${(s.partner2.withdrawn + s.partner2.receivedFromOther).toLocaleString()} دج

⚖️ *الخلاصة:* *${s.balanceSummary}*
💵 الدولار: مشترى *${s.totalUsdBought} $* | مصروف *${s.totalUsdSpent} $* | المتبقي *${s.usdRemaining} $*
✅ عمليات مؤكدة: *${s.confirmedCount}* | ⏳ بانتظار الموافقة: *${s.pendingCount}*`;
        await tgCall(token, 'sendMessage', { chat_id: chatId, text: reply, parse_mode: 'Markdown' }).catch(() => {});
        return;
    }

    // فحص إذا كان فيه فوكال أو صورة أو نص
    let voiceBuffer = null;
    let voiceMime = 'audio/ogg';
    let photoBuffer = null;
    let photoMime = 'image/jpeg';
    let photoFileId = '';

    if (msg.voice?.file_id) {
        try {
            const f = await downloadTelegramFile(token, msg.voice.file_id);
            voiceBuffer = f.buffer;
            voiceMime = msg.voice.mime_type || 'audio/ogg';
        } catch (e) {}
    }
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const best = msg.photo[msg.photo.length - 1];
        photoFileId = best.file_id;
        try {
            const f = await downloadTelegramFile(token, photoFileId);
            photoBuffer = f.buffer;
            photoMime = 'image/jpeg';
        } catch (e) {}
    }

    if (!text && !voiceBuffer && !photoBuffer) return;

    try {
        const parsed = await parsePartnerMessageWithAI({
            text,
            voiceBuffer,
            voiceMime,
            photoBuffer,
            photoMime,
            senderName: sender.name,
            p1Name,
            p2Name,
            geminiKey
        });
        if (!parsed || !parsed.isFinancial) return;

        const entry = {
            _id: db.genId('led'),
            partnerKey: sender.key === 'unknown' ? 'partner1' : sender.key,
            partnerName: sender.name,
            telegramUserId: String(fromUser.id),
            telegramChatId: String(chatId),
            telegramMessageId: msg.message_id,
            type: TYPE_LABELS[parsed.type] ? parsed.type : 'expense',
            amountDzd: Math.max(0, Math.round(Number(parsed.amountDzd) || 0)),
            amountUsd: Math.max(0, Number(parsed.amountUsd) || 0),
            workerName: String(parsed.workerName || '').trim(),
            duration: String(parsed.duration || '').trim(),
            description: String(parsed.description || text || parsed.transcript || 'عملية مالية').trim(),
            rawText: text || parsed.transcript || '',
            photoFileId,
            status: 'pending',
            confirmedBy: '',
            createdAt: new Date().toISOString()
        };
        await db.upsert('partner_ledger', entry);
        if (entry.type === 'worker_wage') {
            await syncWorkerWageFromTelegram(entry, parsed);
        }

        const usdLine = entry.amountUsd > 0 ? `\n💵 *بالعملة الصعبة:* ${entry.amountUsd} $` : '';
        const proofLine = photoFileId ? '\n🖼️ *الدليل:* صورة الفاتورة/الكابتور محفوظة في الموقع ✅' : '';
        const workerSyncLine = entry.type === 'worker_wage' ? `\n👷 *تم التسجيل تلقائياً في قسم العمال والأجور* (${entry.workerName || 'العمال'}) ✅` : '';
        const card =
`📝 *تسجيل عملية مالية جديدة (${entry._id.slice(-5)})*

👤 *المرسل:* ${entry.partnerName}
🏷️ *النوع:* ${TYPE_LABELS[entry.type]}
💰 *المبلغ:* *${entry.amountDzd.toLocaleString('en-US')} دج*${usdLine}
📌 *البيان:* ${entry.description}${proofLine}${workerSyncLine}

⏳ *بانتظار موافقة الشريك الآخر (${sender.otherName}) لحسابها في الرصيد:*`;

        await tgCall(token, 'sendMessage', {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: card,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [[
                    { text: '✅ موافق / استلمت', callback_data: `confirm:${entry._id}` },
                    { text: '🗑️ حذف', callback_data: `delete:${entry._id}` }
                ]]
            }
        }).catch(() => {});
    } catch (e) {
        console.error('⚠️ خطأ تحليل رسالة تيليجرام:', e.message);
    }
}

module.exports = {
    getTelegramToken,
    initTelegramWebhook,
    downloadTelegramFile,
    computePartnerLedgerSummary,
    handleTelegramUpdate
};

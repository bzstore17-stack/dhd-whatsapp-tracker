const axios = require('axios');
const { normalizeDhdStatus } = require('./dhd');

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

async function callGemini(geminiKey, prompt, history = []) {
    if (!geminiKey) return null;
    const contents = [
        ...history,
        { role: 'user', parts: [{ text: prompt }] }
    ];
    const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`,
        { contents },
        {
            headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' },
            timeout: 18000
        }
    );
    return res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
}

function buildAccountingFallback(summary, question = '') {
    const { revenue, costs, profit, cashbox, inventory, orders } = summary;
    const lowStockNames = inventory.lowStockItems.map((i) => `${i.name} (${i.quantity})`).join('، ');
    const catLines = Object.entries(costs.expensesByCategory || {})
        .map(([k, v]) => `• ${k}: ${Math.round(v).toLocaleString()} دج`)
        .join('\n');

    return (
`📊 *تقرير موظف المحاسبة (مباشر من البيانات)*

💰 *المبيعات المسلمة:* ${Math.round(revenue.delivered).toLocaleString()} دج (${orders.delivered} طلبية)
   ├ محصّلة: ${Math.round(revenue.collected).toLocaleString()} دج
   └ عند DHD غير محصلة: ${Math.round(revenue.pendingDhdCash).toLocaleString()} دج
🚗 *مبيعات قيد التوصيل:* ${Math.round(revenue.inTransit).toLocaleString()} دج

💸 *التكاليف والمصاريف:*
   ├ مصاريف التوصيل (DHD): ${Math.round(costs.deliveryFees).toLocaleString()} دج
   ├ خسائر الروتور: ${Math.round(costs.returnFees).toLocaleString()} دج
   ├ تكلفة السلعة المباعة (COGS): ${Math.round(costs.cogs).toLocaleString()} دج${costs.unmatchedCostOrders > 0 ? ` (⚠️ ${costs.unmatchedCostOrders} طلبية بلا تكلفة مسجلة)` : ''}
   ├ مصاريف تشغيلية: ${Math.round(costs.operatingExpenses).toLocaleString()} دج
   └ شراء سلعة: ${Math.round(costs.supplierPurchases).toLocaleString()} دج
${catLines ? `\n📂 *تفصيل المصاريف:*\n${catLines}\n` : ''}
✅ *الربح الإجمالي:* ${Math.round(profit.gross).toLocaleString()} دج
🏆 *صافي الربح الحقيقي:* ${Math.round(profit.net).toLocaleString()} دج
🏦 *رصيد الصندوق المقدر:* ${Math.round(cashbox.balance).toLocaleString()} دج

📦 *المخزون في المحل:* ${inventory.totalUnits} قطعة (قيمة الشراء: ${Math.round(inventory.costValue).toLocaleString()} دج | قيمة البيع: ${Math.round(inventory.saleValue).toLocaleString()} دج)${lowStockNames ? `\n⚠️ *منتجات قريبة تنفد:* ${lowStockNames}` : ''}

📈 نسبة التسليم: *${orders.deliveryRate}%* | نسبة الروتور: *${orders.returnRate}%*`
    );
}

async function askAccountingAgent({ question, summary, recentExpenses = [], geminiKey, history = [] }) {
    const contextJson = JSON.stringify({
        revenue: summary.revenue,
        costs: summary.costs,
        profit: summary.profit,
        cashbox: summary.cashbox,
        dhdSettlement: summary.dhdSettlement,
        ads: summary.ads,
        inventory: summary.inventory,
        orders: summary.orders,
        topProducts: summary.productStats.slice(0, 8),
        recentExpenses: recentExpenses.slice(0, 10).map((e) => ({
            title: e.title,
            category: e.category,
            amount: e.amount,
            date: e.date
        }))
    });

    const systemInstruction =
`أنت "موظف المحاسبة" (محاسب مالي محترف لمتجر BZ STORE للتجارة الإلكترونية في الجزائر).
مهمتك: تحليل الحساب التجاري والمالي والمخزون بدقة تامة اعتماداً فقط على البيانات الحقيقية التالية (ممنوع اختراع أي رقم!).
أجب باللغة العربية الواضحة الممزوجة بلطف بالدارجة الجزائرية، مختصر ومرتب بنقاط واضحة، مع نصيحة مالية عملية إذا لزم الأمر.
العملة: الدينار الجزائري (دج).

بيانات المتجر المالية الحقيقية الآن:
${contextJson}

سؤال صاحب المتجر: ${question || 'اعطيني ملخص مالي شامل للحالة التجارية والمخزون.'}`;

    if (geminiKey) {
        try {
            const reply = await callGemini(geminiKey, systemInstruction, history);
            if (reply) return { reply, source: 'gemini' };
        } catch (e) {
            console.error('⚠️ خطأ موظف المحاسبة (Gemini):', e.response?.status || e.message);
        }
    }
    return { reply: buildAccountingFallback(summary, question), source: 'fallback' };
}

function buildTrackingFallback({ summary, dhdOrders = [], shopifyOrders = [], blacklist = [] }) {
    const pendingShopify = shopifyOrders.filter((o) => o.confirmationStatus === 'pending_confirmation');
    const dhdErrors = shopifyOrders.filter((o) => o.confirmationStatus === 'dhd_error');
    const tentative = [];
    const stuck = [];
    const returned = [];
    const nowMs = Date.now();

    for (const o of dhdOrders) {
        const ns = normalizeDhdStatus(o);
        if (ns.isTentative) tentative.push(ns);
        if (ns.isReturn || ns.isCancelled) returned.push(ns);
        if (ns.updatedAt && !ns.isDelivered && !ns.isReturn && !ns.isCancelled) {
            const h = (nowMs - new Date(ns.updatedAt).getTime()) / (1000 * 60 * 60);
            if (!isNaN(h) && h >= 48) stuck.push({ ...ns, hours: Math.floor(h) });
        }
    }

    const lines = [
`📦 *تقرير موظف تتبع الطلبيات (مباشر)*`,
``,
`🛒 *شوبيفاي بانتظار تأكيد واتساب:* ${pendingShopify.length}`,
`❌ *طلبيات تعذر إرسالها لـ DHD:* ${dhdErrors.length}`,
`🚚 *في DHD:* ${summary.orders.totalDhd} (إلى الولاية: ${summary.orders.toWilaya} | في المركز: ${summary.orders.atHub} | قيد التوصيل: ${summary.orders.inDelivery})`,
`📵 *محاولات / لم يرد:* ${tentative.length}`,
`⏳ *معلّقة أكثر من 48 ساعة:* ${stuck.length}`,
`✔️ *مسلّمة:* ${summary.orders.delivered} | 🚨 *روتور/ملغاة:* ${returned.length}`,
`🚫 *قائمة الروتور المتكرر (Blacklist):* ${blacklist.length} رقم`
    ];

    if (tentative.length > 0) {
        lines.push('', '📞 *أولوية الاتصال الآن (لم يرد على الموزع):*');
        tentative.slice(0, 5).forEach((t) => lines.push(`• ${t.name} (${t.phone}) - ${t.tracking} - ${t.wilayaName}`));
    }
    if (stuck.length > 0) {
        lines.push('', '⏳ *طلبيات معلّقة تحتاج متابعة مع DHD:*');
        stuck.slice(0, 5).forEach((s) => lines.push(`• ${s.tracking} - ${s.name} (${s.hours} ساعة) - ${s.labelAr}`));
    }
    if (dhdErrors.length > 0) {
        lines.push('', '⚠️ *طلبيات فشل إرسالها لـ DHD:*');
        dhdErrors.slice(0, 5).forEach((e) => lines.push(`• ${e.shopifyOrderName} - ${e.customerName}: ${e.dhdError || 'خطأ'}`));
    }
    return lines.join('\n');
}

async function askTrackingAgent({ question, summary, dhdOrders = [], shopifyOrders = [], blacklist = [], geminiKey, history = [] }) {
    const nowMs = Date.now();
    const mappedDhd = dhdOrders.slice(0, 40).map((o) => {
        const ns = normalizeDhdStatus(o);
        const hours = ns.updatedAt ? Math.floor((nowMs - new Date(ns.updatedAt).getTime()) / 3600000) : 0;
        return {
            tracking: ns.tracking,
            name: ns.name,
            phone: ns.phone,
            wilaya: ns.wilayaName,
            status: ns.labelAr,
            rawStatus: ns.rawStatus,
            amount: ns.amount,
            stopDesk: ns.isStopDesk,
            reason: ns.reason,
            hoursSinceUpdate: isNaN(hours) ? 0 : hours
        };
    });

    const mappedShopify = shopifyOrders.slice(0, 30).map((o) => ({
        order: o.shopifyOrderName || o.reference,
        name: o.customerName,
        phone: o.phone,
        wilaya: o.wilaya,
        status: o.confirmationStatus,
        dhdTracking: o.dhdTracking,
        dhdError: o.dhdError,
        total: o.totalAmount
    }));

    const contextJson = JSON.stringify({
        counts: summary.orders,
        shopifyCounts: summary.shopify,
        wilayaStats: summary.wilayaStats.slice(0, 10),
        pendingAndRecentShopify: mappedShopify,
        activeDhdOrders: mappedDhd,
        blacklistCount: blacklist.length
    });

    const systemInstruction =
`أنت "موظف تتبع الطلبيات" (مسؤول اللوجستيك وتقليل الروتور لمتجر BZ STORE مع شركة DHD Express).
مهمتك: مراقبة كل الطلبيات (شوبيفاي ← تأكيد واتساب ← DHD ← توصيل)، تحديد الأولويات العاجلة، واقتراح خطوات عملية لتقليل الروتور وإنقاذ الطلبيات.
اعتمد فقط على البيانات الحقيقية التالية (لا تخترع أي طلبية أو رقم!). أجب بالدارجة الجزائرية/العربية المختصرة والمنظمة بنقاط.

البيانات الحقيقية للطلبيات الآن:
${contextJson}

سؤال صاحب المتجر: ${question || 'اعطيني تقرير تتبع شامل وقولي شكون لازمني نعيطلو ضرك.'}`;

    if (geminiKey) {
        try {
            const reply = await callGemini(geminiKey, systemInstruction, history);
            if (reply) return { reply, source: 'gemini' };
        } catch (e) {
            console.error('⚠️ خطأ موظف التتبع (Gemini):', e.response?.status || e.message);
        }
    }
    return { reply: buildTrackingFallback({ summary, dhdOrders, shopifyOrders, blacklist }), source: 'fallback' };
}

// ✅ اكتشاف نية الزبون (تأكيد / إلغاء / غير ذلك) لطلبيات Shopify المنتظرة
async function detectOrderConfirmationIntent(rawText, order, geminiKey) {
    const clean = String(rawText || '').trim().toLowerCase()
        .replace(/[إأآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/[.،,!؟?]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!clean) return { intent: 'other', note: '' };

    // رد مباشر سريع بالرقم أو الكلمات الصريحة
    if (
        clean === '1' ||
        clean === 'واحد' ||
        /^(نعم|ايه|اي|ايوا|أوكي|اوكي|اوك|ok|okay|oui|yes|confirme|confirm|تأكيد|تاكيد|مأكد|ماكد|أكد|اكد|تمام|صح|ابعتها|ابعثها|ارسلها|ديرها|نبغيها|راني موافق|موافق)$/.test(clean)
    ) {
        return { intent: 'confirm', note: '' };
    }
    if (
        clean === '2' ||
        clean === 'زوج' ||
        /^(لا|لالا|الغاء|الغي|إلغاء|ألغي|annule|annuler|non|no|cancel|بطلت|ما نديهاش|مانديهاش|ما نبغيهاش|مانبغيهاش|لا شكرا|ماتبعثوش|ما تبعثوهاش)$/.test(clean)
    ) {
        return { intent: 'cancel', note: '' };
    }

    // حالات مركبة بالدارجة ("ايه خويا ابعثها بعد الخمسة" أو "بطلت ما تبعثليش")
    if (/(ما نديهاش|مانديهاش|ما نبغيهاش|بطلت|نحب نلغي|الغي الطلب|الغيها|الغوها|annuler)/.test(clean)) {
        return { intent: 'cancel', note: rawText.trim() };
    }
    if (/(ابعثها|ابعتها|مأكد|ماكد|ناكد|نأكد|اوكي ابعث|نعم ارسل|oui envoye|confirmer)/.test(clean)) {
        return { intent: 'confirm', note: rawText.trim() };
    }

    // استخدام Gemini للردود الطبيعية بالدارجة
    if (geminiKey) {
        try {
            const prompt = `الزبون عندو طلبية قيد التأكيد رقم ${order.shopifyOrderName || order.reference} (${order.totalAmount} دج - ${order.wilaya}).
بعثلنا هاذ الرسالة: "${rawText}"
صنف نية الزبون بدقة وأعد JSON فقط بهذا الشكل بدون أي نص آخر:
{"intent":"confirm","note":"ملاحظة قصيرة إن وجدت"}
حيث intent يكون:
- "confirm" إذا أكد الزبون الطلبية بوضوح (مثل: ايه ابعثها، مرحبا راني نستناها، صحا بعد العشية...).
- "cancel" إذا ألغى أو رفض الطلبية بوضوح.
- "other" إذا كان يسأل سؤال فقط أو كلامه غير واضح بعد.`;
            const out = await callGemini(geminiKey, prompt);
            if (out) {
                const match = out.match(/\{[\s\S]*?\}/);
                if (match) {
                    const parsed = JSON.parse(match[0]);
                    if (['confirm', 'cancel', 'other'].includes(parsed.intent)) {
                        return { intent: parsed.intent, note: String(parsed.note || '').trim() };
                    }
                }
            }
        } catch (e) {}
    }

    return { intent: 'other', note: '' };
}

module.exports = {
    GEMINI_MODEL,
    callGemini,
    askAccountingAgent,
    askTrackingAgent,
    detectOrderConfirmationIntent
};

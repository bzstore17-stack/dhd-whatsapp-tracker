const axios = require('axios');

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

async function detectMetaPagesAndInstagram(pageToken) {
    if (!pageToken) throw new Error('أدخل Meta Page Access Token أولاً');
    const meRes = await axios.get(`${GRAPH_BASE}/me`, {
        params: { fields: 'id,name,instagram_business_account{id,username}', access_token: pageToken },
        timeout: 12000
    });
    const d = meRes.data || {};
    return {
        facebookPageId: String(d.id || ''),
        facebookPageName: String(d.name || ''),
        instagramBusinessId: String(d.instagram_business_account?.id || ''),
        instagramUsername: String(d.instagram_business_account?.username || '')
    };
}

async function generateProductPostCaption({ productName, priceDzd, storeName = 'BZ STORE', storeUrl = '', wilayaInfo = '' }, geminiKey = '') {
    const cleanName = String(productName || 'منتج مميز').trim();
    const priceText = Number(priceDzd) > 0 ? `${Math.round(Number(priceDzd)).toLocaleString()} دج` : 'بسعر ممتاز';

    if (geminiKey) {
        try {
            const prompt = `اكتب منشور تسويقي جذاب وقصير بالدارجة الجزائرية لمتجر "${storeName}" على فيسبوك وإنستغرام حول المنتج التالي:
- المنتج: ${cleanName}
- السعر: ${priceText}
${wilayaInfo ? `- التوصيل: ${wilayaInfo}` : '- التوصيل متوفر لجميع الولايات عبر DHD Express والدفع عند الاستلام'}
${storeUrl ? `- رابط الطلب: ${storeUrl}` : ''}

أضف إيموجيات مناسبة ودعوة واضحة للطلب في الخاص أو التعليق بكلمة "أريد الطلب" و3 هاشتاغات جزائرية مناسبة. بدون مقدمات.`;
            const aiRes = await axios.post(
                `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`,
                { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
                { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 15000 }
            );
            const txt = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
            if (txt) return txt;
        } catch (e) {
            console.error('⚠️ تعذر توليد وصف المنشور عبر Gemini:', e.message);
        }
    }

    return `✨ *${cleanName}* متوفر الآن عند *${storeName}*! 🛍️\n\n💰 السعر: *${priceText}*\n🚚 التوصيل متوفر لـ 58 ولاية عبر *DHD Express* والدفع عند الاستلام ✅\n\n📩 للطلب أرسل لنا في الخاص (الاسم + رقم الهاتف + الولاية والبلدية) أو علق بـ "كيف نقوم بطلبية"!${storeUrl ? `\n🔗 ${storeUrl}` : ''}\n\n#الجزائر #تسوق_اونلاين #BZ_STORE`;
}

async function publishToFacebookPage({ pageId, pageToken, caption, imageUrl = '' }) {
    if (!pageId || !pageToken) return { ok: false, error: 'ناقص معرف صفحة فيسبوك أو التوكن' };
    try {
        if (imageUrl) {
            const res = await axios.post(`${GRAPH_BASE}/${encodeURIComponent(pageId)}/photos`, {
                url: imageUrl,
                caption,
                published: true,
                access_token: pageToken
            }, { timeout: 20000 });
            return { ok: true, id: String(res.data?.post_id || res.data?.id || '') };
        }
        const res = await axios.post(`${GRAPH_BASE}/${encodeURIComponent(pageId)}/feed`, {
            message: caption,
            access_token: pageToken
        }, { timeout: 20000 });
        return { ok: true, id: String(res.data?.id || '') };
    } catch (e) {
        const msg = e.response?.data?.error?.message || e.message;
        return { ok: false, error: msg };
    }
}

async function publishToInstagram({ igUserId, pageToken, caption, imageUrl = '' }) {
    if (!igUserId || !pageToken) return { ok: false, error: 'ناقص معرف حساب إنستغرام (IG Business ID)' };
    if (!imageUrl) return { ok: false, error: 'إنستغرام يتطلب رابط صورة للمنتج' };
    try {
        const createRes = await axios.post(`${GRAPH_BASE}/${encodeURIComponent(igUserId)}/media`, {
            image_url: imageUrl,
            caption,
            access_token: pageToken
        }, { timeout: 20000 });
        const creationId = createRes.data?.id;
        if (!creationId) return { ok: false, error: 'لم يُنشأ container في إنستغرام' };

        const pubRes = await axios.post(`${GRAPH_BASE}/${encodeURIComponent(igUserId)}/media_publish`, {
            creation_id: creationId,
            access_token: pageToken
        }, { timeout: 20000 });
        return { ok: true, id: String(pubRes.data?.id || creationId) };
    } catch (e) {
        const msg = e.response?.data?.error?.message || e.message;
        return { ok: false, error: msg };
    }
}

module.exports = {
    detectMetaPagesAndInstagram,
    generateProductPostCaption,
    publishToFacebookPage,
    publishToInstagram
};

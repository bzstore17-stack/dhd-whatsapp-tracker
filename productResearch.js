const axios = require('axios');
const { GEMINI_MODEL } = require('./agents');

async function analyzeProductForResearch({ query = '', imageBase64 = '', imageMime = 'image/jpeg', geminiKey = '' }) {
    const cleanQuery = String(query || '').trim();
    if (!geminiKey) {
        const kw = cleanQuery || 'منتج';
        return {
            productNameAr: kw,
            productNameFr: kw,
            category: 'عام',
            keywords: [kw, `${kw} الجزائر`, `${kw} توصيل 58 ولاية`],
            adAngles: ['ركز على حل المشكلة اليومية في البيت', 'أضف عرض التوصيل السريع لـ 58 ولاية والدفع عند الاستلام'],
            recommendedPriceDzd: 3500,
            estimatedCostDzd: 1600,
            saturationNote: 'أضف GEMINI_API_KEY للحصول على تحليل كامل بالذكاء الاصطناعي.'
        };
    }

    const prompt = `أنت خبير Product Research وتجارة إلكترونية في السوق الجزائري (COD + Facebook/Instagram Ads).
المطلوب: تحليل هذا المنتج (من الصورة و/أو الاسم المرفق: "${cleanQuery || 'من الصورة'}") وإخراج خطة بحث دقيقة لإعلاناته في الجزائر.

أجب بـ JSON فقط بهذا الشكل:
{
  "productNameAr": "اسم المنتج بالعربية الواضحة",
  "productNameFr": "Nom du produit en français (كما يُكتب في إعلانات الجزائر)",
  "category": "الفئة (مثال: تنظيم المنزل، مطبخ، إلكترونيات...)",
  "keywords": [
    "كلمة بحث عربية 1",
    "كلمة بحث فرنسية 1",
    "كلمة بحث دارجة أو مركبة 2",
    "كلمة بحث فرنسية 2",
    "كلمة بحث إضافية"
  ],
  "adAngles": [
    "زاوية إعلانية / Hook 1 بالدارجة الجزائرية",
    "زاوية إعلانية / Hook 2 بالدارجة الجزائرية",
    "زاوية إعلانية / Hook 3 بالدارجة الجزائرية"
  ],
  "recommendedPriceDzd": 0,
  "estimatedCostDzd": 0,
  "saturationNote": "تقييم المنافسة والطلب في السوق الجزائري ونصيحة سريعة"
}`;

    const parts = [{ text: prompt }];
    if (imageBase64) {
        const rawB64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
        parts.push({
            inlineData: {
                mimeType: (imageMime || 'image/jpeg').split(';')[0],
                data: rawB64
            }
        });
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
    const parsed = match ? JSON.parse(match[0]) : {};
    if (!Array.isArray(parsed.keywords) || parsed.keywords.length === 0) {
        parsed.keywords = [cleanQuery || parsed.productNameAr || parsed.productNameFr || 'produit'].filter(Boolean);
    }
    return parsed;
}

function buildSearchLinks(keywords = [], platform = 'all') {
    const unique = [...new Set((keywords || []).map((k) => String(k).trim()).filter(Boolean))].slice(0, 6);
    return unique.map((kw) => {
        const q = encodeURIComponent(kw);
        const platParams = platform === 'facebook'
            ? '&publisher_platforms[0]=facebook'
            : (platform === 'instagram' ? '&publisher_platforms[0]=instagram' : '');
        const tag = encodeURIComponent(kw.replace(/\s+/g, '').replace(/[^\p{L}\p{N}_]/gu, ''));
        return {
            keyword: kw,
            adLibraryAll: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${q}&search_type=keyword_unordered&media_type=all${platParams}`,
            adLibraryFb: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${q}&publisher_platforms[0]=facebook`,
            adLibraryIg: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${q}&publisher_platforms[0]=instagram`,
            facebookSearch: `https://www.facebook.com/search/posts/?q=${q}%20الجزائر`,
            instagramTag: `https://www.instagram.com/explore/tags/${tag || q}/`,
            tiktokSearch: `https://www.tiktok.com/search?q=${q}%20algerie`
        };
    });
}

async function queryMetaAdLibrary({ keywords = [], token = '', platform = 'all', limit = 15 }) {
    if (!token) {
        return { available: false, reason: 'لا يوجد Meta Access Token مضبوط للبحث المباشر عبر API — استخدم روابط البحث المباشر بالأسفل.', ads: [] };
    }
    const term = keywords[0] || '';
    if (!term) return { available: false, reason: 'كلمة البحث فارغة', ads: [] };

    const params = {
        access_token: token,
        search_terms: term,
        ad_reached_countries: JSON.stringify(['DZ']),
        ad_active_status: 'ACTIVE',
        ad_type: 'ALL',
        fields: 'id,page_name,ad_creation_time,ad_delivery_start_time,ad_creative_bodies,ad_creative_link_titles,ad_snapshot_url,publisher_platforms',
        limit
    };
    if (platform === 'facebook') params.publisher_platforms = JSON.stringify(['FACEBOOK']);
    if (platform === 'instagram') params.publisher_platforms = JSON.stringify(['INSTAGRAM']);

    try {
        const res = await axios.get('https://graph.facebook.com/v21.0/ads_archive', { params, timeout: 15000 });
        const rows = Array.isArray(res.data?.data) ? res.data.data : [];
        return {
            available: true,
            ads: rows.map((a) => ({
                id: a.id,
                pageName: a.page_name || 'صفحة غير معروفة',
                startedAt: a.ad_delivery_start_time || a.ad_creation_time || '',
                body: Array.isArray(a.ad_creative_bodies) ? a.ad_creative_bodies[0] || '' : '',
                title: Array.isArray(a.ad_creative_link_titles) ? a.ad_creative_link_titles[0] || '' : '',
                platforms: Array.isArray(a.publisher_platforms) ? a.publisher_platforms : [],
                snapshotUrl: a.ad_snapshot_url || ''
            }))
        };
    } catch (e) {
        const errMsg = e.response?.data?.error?.message || e.message;
        return {
            available: false,
            reason: `تعذر السحب التلقائي من Meta Ad Library API (${errMsg}) — يمكنك فتح الروابط المباشرة بالأسفل بضغطة زر.`,
            ads: []
        };
    }
}

module.exports = {
    analyzeProductForResearch,
    buildSearchLinks,
    queryMetaAdLibrary
};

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
            winScore: 70,
            demandLevel: 'متوسط إلى مرتفع',
            competitionLevel: 'متوسطة',
            recommendedPriceDzd: 3500,
            estimatedCostDzd: 1500,
            estimatedWeightKg: 1,
            keywords: [kw, `${kw} الجزائر`, `${kw} توصيل 58 ولاية`],
            adAngles: ['حل مشكلة يومية في البيت بأقل سعر', 'توصيل سريع لـ 58 ولاية والدفع عند الاستلام'],
            adCopies: [
                { title: 'عرض المشكلة والحل', text: `تعبت من الفوضى؟ جبنالك ${kw} الأصلي! توصيل سريع لـ 58 ولاية والدفع عند الاستلام 📦✅` }
            ],
            targeting: { age: '22 - 50', gender: 'الكل', interests: ['التسوق عبر الإنترنت', 'تنظيم المنزل'] },
            shopifyDescriptionAr: `${kw} عالي الجودة — التوصيل متوفر لجميع الولايات مع الدفع عند الاستلام.`,
            saturationNote: 'أضف GEMINI_API_KEY للحصول على تحليل كامل بالذكاء الاصطناعي.'
        };
    }

    const prompt = `أنت خبير Product Research وتجارة إلكترونية في السوق الجزائري (COD + Facebook/Instagram Ads + DHD Express).
المطلوب: تحليل احترافي عميق لهذا المنتج (من الصورة و/أو الاسم المرفق: "${cleanQuery || 'من الصورة'}") للسوق الجزائري.

أجب بـ JSON فقط بهذا الشكل الدقيق:
{
  "productNameAr": "اسم المنتج بالعربية الواضحة",
  "productNameFr": "Nom commercial en français (كما يُكتب في إعلانات الجزائر)",
  "category": "الفئة (مثال: تنظيم المنزل، مطبخ، إلكترونيات، سيارات...)",
  "winScore": 85,
  "demandLevel": "مرتفع جداً | مرتفع | متوسط | ضعيف",
  "competitionLevel": "منخفضة (فرصة ذهبية) | متوسطة | عالية",
  "recommendedPriceDzd": 3900,
  "estimatedCostDzd": 1600,
  "estimatedWeightKg": 1.5,
  "keywords": [
    "كلمة بحث عربية 1 (الأكثر استخداماً)",
    "كلمة بحث فرنسية 1",
    "كلمة بحث دارجة جزائرية",
    "كلمة بحث فرنسية 2",
    "كلمة بحث عربية 2"
  ],
  "adAngles": [
    "زاوية إعلانية / Hook 1 بالدارجة الجزائرية",
    "زاوية إعلانية / Hook 2 بالدارجة الجزائرية",
    "زاوية إعلانية / Hook 3 بالدارجة الجزائرية"
  ],
  "adCopies": [
    { "title": "نسخة 1: سريعة ومباشرة (Hook قوي)", "text": "نص إعلاني جاهز للنشر في فيسبوك وإنستغرام بالدارجة الجزائرية مع إيموجي وعبارة توصيل 58 ولاية والدفع عند الاستلام" },
    { "title": "نسخة 2: عرض المشكلة والحل", "text": "نص إعلاني ثاني يركز على المشكلة وكيف يحلها المنتج" },
    { "title": "نسخة 3: عرض محدود (Urgency)", "text": "نص إعلاني ثالث يركز على الكمية المحدودة والتوصيل السريع" }
  ],
  "targeting": {
    "age": "24 - 52",
    "gender": "الكل / نساء / رجال",
    "interests": ["اهتمام 1", "اهتمام 2", "اهتمام 3", "اهتمام 4"]
  },
  "shopifyDescriptionAr": "وصف قصير مقنع وجاهز للوضع في صفحة المنتج على شوبيفاي (3-4 أسطر)",
  "saturationNote": "تحليل الطلب والمنافسة ونسبة الروتور المتوقعة في الجزائر ونصيحة عملية"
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
        { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 25000 }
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
            adLibraryVideo: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${q}&media_type=video${platParams}`,
            adLibraryFb: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${q}&publisher_platforms[0]=facebook`,
            adLibraryIg: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${q}&publisher_platforms[0]=instagram`,
            facebookSearch: `https://www.facebook.com/search/posts/?q=${q}%20الجزائر`,
            instagramTag: `https://www.instagram.com/explore/tags/${tag || q}/`,
            tiktokSearch: `https://www.tiktok.com/search?q=${q}%20algerie`,
            ouedknissSearch: `https://www.ouedkniss.com/s/1?keywords=${q}`,
            aliexpressSearch: `https://www.aliexpress.com/wholesale?SearchText=${q}`,
            alibabaSearch: `https://www.alibaba.com/trade/search?SearchText=${q}`
        };
    });
}

async function queryMetaAdLibrary({ keywords = [], token = '', platform = 'all', limit = 12 }) {
    if (!token) {
        return { available: false, reason: 'لا يوجد Meta Access Token مضبوط للبحث المباشر عبر API — استخدم روابط البحث المباشر بالأسفل.', ads: [] };
    }
    const terms = [...new Set((keywords || []).map((k) => String(k).trim()).filter(Boolean))].slice(0, 3);
    if (terms.length === 0) return { available: false, reason: 'كلمة البحث فارغة', ads: [] };

    const seenIds = new Set();
    const collected = [];
    let lastError = '';

    for (const term of terms) {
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
            const res = await axios.get('https://graph.facebook.com/v21.0/ads_archive', { params, timeout: 12000 });
            const rows = Array.isArray(res.data?.data) ? res.data.data : [];
            for (const a of rows) {
                if (seenIds.has(a.id)) continue;
                seenIds.add(a.id);
                const startIso = a.ad_delivery_start_time || a.ad_creation_time || '';
                const runningDays = startIso ? Math.max(1, Math.round((Date.now() - new Date(startIso).getTime()) / 86400000)) : 0;
                collected.push({
                    id: a.id,
                    matchedKeyword: term,
                    pageName: a.page_name || 'صفحة غير معروفة',
                    startedAt: startIso,
                    runningDays,
                    isWinnerSignal: runningDays >= 14,
                    body: Array.isArray(a.ad_creative_bodies) ? a.ad_creative_bodies[0] || '' : '',
                    title: Array.isArray(a.ad_creative_link_titles) ? a.ad_creative_link_titles[0] || '' : '',
                    platforms: Array.isArray(a.publisher_platforms) ? a.publisher_platforms : [],
                    snapshotUrl: a.ad_snapshot_url || ''
                });
            }
        } catch (e) {
            lastError = e.response?.data?.error?.message || e.message;
        }
    }

    if (collected.length === 0 && lastError) {
        return {
            available: false,
            reason: `تعذر السحب التلقائي من Meta Ad Library API (${lastError}) — استخدم روابط البحث المباشر بالأعلى لفتح الإعلانات النشطة في الجزائر.`,
            ads: []
        };
    }

    collected.sort((a, b) => b.runningDays - a.runningDays);
    return { available: true, ads: collected };
}

module.exports = {
    analyzeProductForResearch,
    buildSearchLinks,
    queryMetaAdLibrary
};

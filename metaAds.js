const axios = require('axios');

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';

function getMetaAdsToken(settings = {}, config = {}) {
    return String(
        process.env.META_ADS_TOKEN ||
        settings.metaAdsToken ||
        config.meta_ads_token ||
        ''
    ).trim();
}

function normalizeActId(id) {
    const raw = String(id || '').trim();
    if (!raw) return '';
    return raw.startsWith('act_') ? raw : `act_${raw}`;
}

async function listAdAccounts(token) {
    if (!token) throw new Error('يرجى إدخال Meta Ads Access Token أولاً');
    const res = await axios.get(`${GRAPH_BASE}/me/adaccounts`, {
        params: {
            fields: 'id,account_id,name,currency,account_status',
            limit: 50,
            access_token: token
        },
        timeout: 15000
    });
    return Array.isArray(res.data?.data) ? res.data.data : [];
}

function matchProductByName(campaignName, inventory = []) {
    const low = String(campaignName || '').toLowerCase().trim();
    if (!low || !Array.isArray(inventory)) return 'كل المتجر';
    for (const p of inventory) {
        const pName = String(p.name || '').toLowerCase().trim();
        if (pName.length >= 3 && low.includes(pName)) return p.name;
        const kws = String(p.shopifyMatch || '').split(',').map((s) => s.toLowerCase().trim()).filter((k) => k.length >= 3);
        if (kws.some((k) => low.includes(k))) return p.name;
    }
    return 'كل المتجر';
}

async function fetchMetaCampaignInsights({ token, adAccountId, datePreset = 'last_30d', currencyRate = 245, existingCampaigns = [], inventory = [] }) {
    if (!token) throw new Error('Meta Ads Token غير مضبوط');
    const actId = normalizeActId(adAccountId);
    if (!actId) throw new Error('يرجى اختيار حساب الإعلانات (Ad Account)');

    let accountCurrency = 'USD';
    try {
        const accRes = await axios.get(`${GRAPH_BASE}/${actId}`, {
            params: { fields: 'currency,name', access_token: token },
            timeout: 10000
        });
        if (accRes.data?.currency) accountCurrency = accRes.data.currency;
    } catch (e) {}

    const allowedPresets = ['today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'maximum'];
    const preset = allowedPresets.includes(datePreset) ? datePreset : 'last_30d';

    const res = await axios.get(`${GRAPH_BASE}/${actId}/campaigns`, {
        params: {
            fields: `id,name,status,effective_status,objective,created_time,insights.date_preset(${preset}){spend,impressions,clicks,cpc,ctr}`,
            limit: 100,
            access_token: token
        },
        timeout: 20000
    });

    const rawCampaigns = Array.isArray(res.data?.data) ? res.data.data : [];
    const rate = accountCurrency === 'DZD' ? 1 : (Number(currencyRate) > 0 ? Number(currencyRate) : 245);

    const synced = rawCampaigns.map((c) => {
        const ins = c.insights?.data?.[0] || {};
        const rawSpend = parseFloat(ins.spend || 0) || 0;
        const spendDzd = Math.round(rawSpend * rate);
        const docId = `meta_${c.id}`;
        const prev = existingCampaigns.find((x) => x._id === docId || x.metaCampaignId === c.id);

        return {
            _id: docId,
            source: 'meta_ads',
            metaCampaignId: c.id,
            adAccountId: actId,
            name: c.name || 'حملة Meta',
            platform: 'Meta Ads',
            status: c.effective_status || c.status || '',
            productName: prev?.productName || matchProductByName(c.name, inventory),
            rawSpend,
            currency: accountCurrency,
            currencyRate: rate,
            spend: spendDzd,
            impressions: parseInt(ins.impressions || 0, 10) || 0,
            clicks: parseInt(ins.clicks || 0, 10) || 0,
            datePreset: preset,
            date: String(c.created_time || new Date().toISOString()).slice(0, 10),
            syncedAt: new Date().toISOString()
        };
    });

    return { accountCurrency, rate, campaigns: synced };
}

module.exports = {
    getMetaAdsToken,
    normalizeActId,
    listAdAccounts,
    fetchMetaCampaignInsights
};

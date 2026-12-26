const axios = require('axios');

// خريطة الولايات الجزائرية (عربي / فرنسي / رقم) لربط طلبيات Shopify مع DHD/Ecotrack بدقة
const WILAYA_ALIASES = {
    1: ['adrar', 'أدرار', 'ادرار'],
    2: ['chlef', 'الشلف', 'شلف'],
    3: ['laghouat', 'الأغواط', 'الاغواط', 'أغواط', 'اغواط'],
    4: ['oum el bouaghi', 'oum el-bouaghi', 'أم البواقي', 'ام البواقي'],
    5: ['batna', 'باتنة', 'باتنه'],
    6: ['bejaia', 'béjaïa', 'بجاية', 'بجايه'],
    7: ['biskra', 'بسكرة', 'بسكره'],
    8: ['bechar', 'béchar', 'بشار'],
    9: ['blida', 'البليدة', 'بليدة', 'بليده'],
    10: ['bouira', 'البويرة', 'بويرة', 'بويره'],
    11: ['tamanrasset', 'تمنراست', 'تامنراست'],
    12: ['tebessa', 'tébessa', 'تبسة', 'تبسه'],
    13: ['tlemcen', 'تلمسان'],
    14: ['tiaret', 'تيارت'],
    15: ['tizi ouzou', 'tizi-ouzou', 'تيزي وزو'],
    16: ['alger', 'algiers', 'الجزائر', 'الجزائر العاصمة', 'دزاير', 'العاصمة', 'جزائر'],
    17: ['djelfa', 'الجلفة', 'جلفة', 'جلفه'],
    18: ['jijel', 'جيجل'],
    19: ['setif', 'sétif', 'سطيف'],
    20: ['saida', 'saïda', 'سعيدة', 'سعيده'],
    21: ['skikda', 'سكيكدة', 'سكيكده'],
    22: ['sidi bel abbes', 'sidi bel-abbès', 'sidi bel abbès', 'سيدي بلعباس', 'بلعباس'],
    23: ['annaba', 'عنابة', 'عنابه'],
    24: ['guelma', 'قالمة', 'قالمه'],
    25: ['constantine', 'قسنطينة', 'قسنطينه'],
    26: ['medea', 'médéa', 'المدية', 'مدية', 'مديه'],
    27: ['mostaganem', 'مستغانم'],
    28: ['msila', "m'sila", 'm sila', 'المسيلة', 'مسيلة', 'مسيله'],
    29: ['mascara', 'معسكر'],
    30: ['ouargla', 'ورقلة', 'ورقله'],
    31: ['oran', 'وهران'],
    32: ['el bayadh', 'el-bayadh', 'البيض'],
    33: ['illizi', 'إليزي', 'اليزي'],
    34: ['bordj bou arreridj', 'bordj bou arréridj', 'bba', 'برج بوعريريج', 'بوعريريج'],
    35: ['boumerdes', 'boumerdès', 'بومرداس'],
    36: ['el tarf', 'el-tarf', 'الطارف', 'طارف'],
    37: ['tindouf', 'تندوف'],
    38: ['tissemsilt', 'تيسمسيلت'],
    39: ['el oued', 'el-oued', 'الوادي', 'وادي سوف'],
    40: ['khenchela', 'خنشلة', 'خنشله'],
    41: ['souk ahras', 'souk-ahras', 'سوق أهراس', 'سوق اهراس'],
    42: ['tipaza', 'تيبازة', 'تيبازه'],
    43: ['mila', 'ميلة', 'ميله'],
    44: ['ain defla', 'aïn defla', 'عين الدفلى', 'عين الدفلي'],
    45: ['naama', 'naâma', 'النعامة', 'نعامة', 'نعامه'],
    46: ['ain temouchent', 'aïn témouchent', 'عين تموشنت'],
    47: ['ghardaia', 'ghardaïa', 'غرداية', 'غردايه'],
    48: ['relizane', 'غليزان'],
    49: ['timimoun', 'تيميمون'],
    50: ['bordj badji mokhtar', 'برج باجي مختار'],
    51: ['ouled djellal', 'أولاد جلال', 'اولاد جلال'],
    52: ['beni abbes', 'béni abbès', 'بني عباس'],
    53: ['in salah', 'عين صالح', 'إن صالح'],
    54: ['in guezzam', 'عين قزام', 'إن قزام'],
    55: ['touggourt', 'تقرت'],
    56: ['djanet', 'جانت'],
    57: ['el meghaier', "el m'ghair", 'المغير'],
    58: ['el meniaa', 'el menia', 'المنيعة', 'منيعة']
};

let cachedWilayas = [];
let cachedCommunesByWilaya = new Map();
let cachedFeesByWilaya = new Map();
let cachedDesksList = [];
let cachedTrackingInfo = new Map();
let cachedFeesText = '';
let lastMetaLoadAt = 0;

function stripText(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u064B-\u0652]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/[-_]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function getBaseUrl(ordersUrl) {
    const raw = process.env.DHD_API_BASE || ordersUrl || 'https://platform.dhd-dz.com/api/v1/get/orders';
    const match = raw.match(/^(https?:\/\/[^/]+\/api\/v1)/i);
    return match ? match[1] : 'https://platform.dhd-dz.com/api/v1';
}

function getApiToken(config) {
    return process.env.DHD_API_TOKEN || config?.dhd_api_token || '';
}

async function loadDhdMetadata(config) {
    const token = getApiToken(config);
    if (!token) return { feesText: cachedFeesText, wilayasCount: 0, communesCount: 0 };
    const base = getBaseUrl(config?.dhd_api_url);
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    try {
        const [feesRes, wilayasRes, communesRes, desksRes] = await Promise.all([
            axios.get(`${base}/get/fees`, { headers, timeout: 12000 }),
            axios.get(`${base}/get/wilayas`, { headers, timeout: 12000 }),
            axios.get(`${base}/get/communes`, { headers, timeout: 15000 }).catch(() => ({ data: [] })),
            axios.get(`${base}/get/desks`, { headers, timeout: 12000 }).catch(() => ({ data: {} }))
        ]);

        const rawDesks = desksRes.data || {};
        const parsedDesks = [];
        if (rawDesks.my_desk && rawDesks.my_desk.location) {
            parsedDesks.push({
                name: rawDesks.my_desk.hub_name || '',
                phone: rawDesks.my_desk.location.phone || '',
                phone2: rawDesks.my_desk.location.phone2 || '',
                wilaya: rawDesks.my_desk.location.wilaya || '',
                commune: rawDesks.my_desk.location.commune || '',
                adresse: rawDesks.my_desk.location.adresse || '',
                map: rawDesks.my_desk.location.map || ''
            });
        }
        if (Array.isArray(rawDesks.other_desks)) {
            for (const d of rawDesks.other_desks) {
                parsedDesks.push({
                    name: d.name || '',
                    phone: d.phone || '',
                    phone2: d.phone2 || '',
                    wilaya: d.wilaya || '',
                    commune: d.commune || '',
                    adresse: d.adresse || '',
                    map: d.map || ''
                });
            }
        }
        if (parsedDesks.length > 0) cachedDesksList = parsedDesks;

        const feesList = feesRes.data?.livraison || [];
        const wilayasList = Array.isArray(wilayasRes.data) ? wilayasRes.data : [];
        const communesList = Array.isArray(communesRes.data) ? communesRes.data : [];

        cachedWilayas = wilayasList;
        const wilayaMap = {};
        for (const w of wilayasList) wilayaMap[w.wilaya_id] = w.wilaya_name;

        cachedFeesByWilaya = new Map();
        for (const f of feesList) {
            cachedFeesByWilaya.set(Number(f.wilaya_id), {
                wilayaId: Number(f.wilaya_id),
                wilayaName: wilayaMap[f.wilaya_id] || String(f.wilaya_id),
                home: Number(f.tarif) || 0,
                stopDesk: Number(f.tarif_stopdesk) || 0
            });
        }

        cachedCommunesByWilaya = new Map();
        for (const c of communesList) {
            const wid = Number(c.wilaya_id);
            if (!cachedCommunesByWilaya.has(wid)) cachedCommunesByWilaya.set(wid, []);
            cachedCommunesByWilaya.get(wid).push({
                nom: c.nom,
                hasStopDesk: Number(c.has_stop_desk) === 1,
                codePostal: c.code_postal || '',
                stopDesks: c.stop_desks || []
            });
        }

        cachedFeesText = feesList
            .map((f) => `${f.wilaya_id}-${wilayaMap[f.wilaya_id] || ''}: منزل ${f.tarif} دج | مكتب ${f.tarif_stopdesk} دج`)
            .join('\n');

        lastMetaLoadAt = Date.now();
        console.log(`🚚 ✅ تم تحميل بيانات DHD: ${wilayasList.length} ولاية | ${feesList.length} تعرفة | ${communesList.length} بلدية`);
        return { feesText: cachedFeesText, wilayasCount: wilayasList.length, communesCount: communesList.length };
    } catch (e) {
        console.error('⚠️ تعذر تحميل بيانات DHD:', e.message);
        return { feesText: cachedFeesText, wilayasCount: cachedWilayas.length, communesCount: 0, error: e.message };
    }
}

function getFeesText() {
    return cachedFeesText;
}

function getWilayas() {
    return cachedWilayas;
}

function getFeesList() {
    return [...cachedFeesByWilaya.values()];
}

function getWilayaName(wilayaId) {
    const id = Number(wilayaId);
    const w = cachedWilayas.find((x) => Number(x.wilaya_id) === id);
    if (w) return w.wilaya_name;
    const aliases = WILAYA_ALIASES[id];
    return aliases ? aliases[0].replace(/\b\w/g, (m) => m.toUpperCase()) : `Wilaya ${id}`;
}

function getDeliveryFee(wilayaId, stopDesk = false, fallback = 600) {
    const info = cachedFeesByWilaya.get(Number(wilayaId));
    if (!info) return Number(fallback) || 600;
    return stopDesk ? (info.stopDesk || info.home || fallback) : (info.home || fallback);
}

function getCommunesForWilaya(wilayaId) {
    return cachedCommunesByWilaya.get(Number(wilayaId)) || [];
}

function resolveWilayaId(...candidates) {
    for (const raw of candidates) {
        if (raw === undefined || raw === null || raw === '') continue;
        const str = String(raw).trim();
        // إذا كان رقم مباشر أو يبدأ بـ "16 - ..."
        const numMatch = str.match(/^(\d{1,2})(?:\s*[-–:/]|$)/);
        if (numMatch) {
            const n = Number(numMatch[1]);
            if (n >= 1 && n <= 58) return n;
        }
        const cleaned = stripText(str);
        if (!cleaned) continue;
        for (const w of cachedWilayas) {
            if (stripText(w.wilaya_name) === cleaned) return Number(w.wilaya_id);
        }
        for (const [idStr, aliases] of Object.entries(WILAYA_ALIASES)) {
            if (aliases.some((a) => stripText(a) === cleaned)) return Number(idStr);
        }
        for (const [idStr, aliases] of Object.entries(WILAYA_ALIASES)) {
            if (aliases.some((a) => {
                const ca = stripText(a);
                return ca.length >= 3 && (cleaned.includes(ca) || ca.includes(cleaned));
            })) return Number(idStr);
        }
    }
    return null;
}

function resolveWilayaAndCommune(wilayaInput, communeInput, addressInput) {
    const wilayaId = resolveWilayaId(wilayaInput, communeInput, addressInput) || 16;
    const wilayaName = getWilayaName(wilayaId);
    const communes = getCommunesForWilaya(wilayaId);
    let commune = String(communeInput || '').trim();
    let communeFallback = false;

    if (communes.length > 0) {
        const cleanedInput = stripText(commune);
        const exact = communes.find((c) => stripText(c.nom) === cleanedInput);
        if (exact) {
            commune = exact.nom;
        } else if (cleanedInput) {
            const partial = communes.find((c) => {
                const cn = stripText(c.nom);
                return cn.includes(cleanedInput) || cleanedInput.includes(cn);
            });
            if (partial) {
                commune = partial.nom;
            } else {
                const addrClean = stripText(addressInput);
                const fromAddr = addrClean ? communes.find((c) => addrClean.includes(stripText(c.nom))) : null;
                if (fromAddr) {
                    commune = fromAddr.nom;
                } else {
                    const mainMatch = communes.find((c) => stripText(c.nom) === stripText(wilayaName));
                    commune = mainMatch ? mainMatch.nom : communes[0].nom;
                    communeFallback = true;
                }
            }
        } else {
            const mainMatch = communes.find((c) => stripText(c.nom) === stripText(wilayaName));
            commune = mainMatch ? mainMatch.nom : communes[0].nom;
            communeFallback = true;
        }
    } else if (!commune) {
        commune = wilayaName;
        communeFallback = true;
    }

    return { wilayaId, wilayaName, commune, communeFallback };
}

function cleanLocalPhone(phone) {
    let clean = String(phone || '').replace(/\D/g, '');
    if (clean.startsWith('00213')) clean = '0' + clean.substring(5);
    else if (clean.startsWith('213') && clean.length >= 11) clean = '0' + clean.substring(3);
    else if (clean.length === 9 && /^[567]/.test(clean)) clean = '0' + clean;
    return clean;
}

// ✅ جلب كل صفحات الطلبيات من DHD Express (إصلاح مشكلة Pagination)
async function fetchAllDhdOrders(config, maxPages = 50) {
    const token = getApiToken(config);
    if (!token) {
        console.log('⚠️ يرجى إضافة مفتاح DHD API Token في الإعدادات.');
        return null;
    }
    const baseUrl = config?.dhd_api_url || `${getBaseUrl()}/get/orders`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    try {
        const all = [];
        let page = 1;
        let lastPage = 1;
        do {
            const sep = baseUrl.includes('?') ? '&' : '?';
            const res = await axios.get(`${baseUrl}${sep}page=${page}`, { headers, timeout: 15000 });
            const payload = res.data || {};
            const pageOrders = Array.isArray(payload.data) ? payload.data : (Array.isArray(payload) ? payload : []);
            all.push(...pageOrders);
            lastPage = Number(payload.last_page) || 1;
            page++;
        } while (page <= lastPage && page <= maxPages);
        return all;
    } catch (error) {
        console.error('❌ خطأ أثناء الاتصال بـ DHD API:', error.message);
        return null;
    }
}

function calculateOrderWeight(order) {
    if (Number(order?.weight) > 0) return Math.round(Number(order.weight));
    const items = Array.isArray(order?.items) && order.items.length > 0
        ? order.items
        : [{ name: order?.productSummary || '', variant: '', qty: 1 }];

    let totalKg = 0;
    for (const it of items) {
        const qty = Math.max(1, Number(it.qty) || 1);
        const label = `${it.name || ''} ${it.variant || ''} ${it.sku || ''}`.toLowerCase();
        const isPorteChaussures = /porte[\s-]?chaussure|بورتوشيار|حامل[ةه]?\s*الأحذي[ةه]|خزان[ةه]?\s*أحذي[ةه]|احذي[ةه]/i.test(label);
        const isRacks = /رفوف|رف\s*عمودي|الرف\s*العمودي|تنظيم|etagere|étagère/i.test(label);

        let unitKg = 0;
        if (isPorteChaussures) {
            if (/5|خمس|cinq/.test(label)) unitKg = 40;
            else if (/3|ثلاث|trois/.test(label)) unitKg = 20;
            else unitKg = 20;
        } else if (isRacks) {
            if (/7|سبع|sept/.test(label)) unitKg = 7;
            else if (/5|خمس|cinq/.test(label)) unitKg = 5;
            else unitKg = 5;
        }
        totalKg += unitKg * qty;
    }
    return totalKg > 0 ? Math.round(totalKg) : null;
}

// 🚀 إنشاء طلبية جديدة في DHD Express (Ecotrack API)
async function createDhdOrder(order, config, settings = {}) {
    const token = getApiToken(config);
    if (!token) return { ok: false, error: 'مفتاح DHD API غير مضبوط' };

    const base = getBaseUrl(config?.dhd_api_url);
    const { wilayaId, wilayaName, commune, communeFallback } = resolveWilayaAndCommune(
        order.wilayaId || order.wilaya,
        order.commune,
        order.adresse
    );

    const phone = cleanLocalPhone(order.phone);
    if (!/^0[567]\d{8}$/.test(phone) && !/^0\d{8,9}$/.test(phone)) {
        return { ok: false, error: `رقم الهاتف غير صالح لـ DHD: "${order.phone}"` };
    }

    const phone2 = order.phone2 ? cleanLocalPhone(order.phone2) : '';
    const productSummary = Array.isArray(order.items) && order.items.length > 0
        ? order.items.map((i) => `${i.name}${i.qty > 1 ? ` x${i.qty}` : ''}`).join(' + ')
        : (order.productSummary || 'طلبية BZ STORE');

    const remarks = [order.note || ''];
    if (communeFallback && order.commune) remarks.push(`البلدية المطلوبة: ${order.commune}`);

    const poids = calculateOrderWeight(order);
    const payload = {
        reference: String(order.reference || order.shopifyOrderName || order._id || '').slice(0, 50),
        nom_client: String(order.customerName || 'زبون').trim().slice(0, 250),
        telephone: phone,
        adresse: String(order.adresse || `${commune} - ${wilayaName}`).trim().slice(0, 250),
        commune,
        code_wilaya: wilayaId,
        montant: Math.round(Number(order.totalAmount) || 0),
        produit: productSummary.slice(0, 250),
        type: 1,
        stop_desk: order.stopDesk ? 1 : 0,
        boutique: String(settings.boutiqueName || 'BZ STORE').slice(0, 80)
    };
    if (poids) payload.poids = poids;
    if (phone2) payload.telephone_2 = phone2;
    const remStr = remarks.filter(Boolean).join(' | ').trim();
    if (remStr) payload.remarque = remStr.slice(0, 250);

    try {
        const res = await axios.post(`${base}/create/order`, payload, {
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
                'Content-Type': 'application/json'
            },
            timeout: 15000
        });
        const data = res.data || {};
        const tracking =
            data.tracking ||
            data.data?.tracking ||
            data.order?.tracking ||
            data.tracking_code ||
            null;
        if (data.success === false || data.error || (!tracking && data.errors)) {
            const errDetail =
                data.message ||
                data.error ||
                (data.errors ? JSON.stringify(data.errors) : 'رفض DHD إنشاء الطلبية');
            return { ok: false, error: errDetail, raw: data, payload };
        }
        if (!tracking) {
            return { ok: false, error: `رد DHD غير متوقع: ${JSON.stringify(data).slice(0, 200)}`, raw: data, payload };
        }
        console.log(`🚚 ✅ تم تسجيل الطلبية في DHD Express بنجاح: ${tracking}`);
        return { ok: true, tracking: String(tracking), raw: data, payload, resolved: { wilayaId, wilayaName, commune } };
    } catch (err) {
        const resp = err.response?.data;
        const msg = resp?.message || (resp?.errors ? JSON.stringify(resp.errors) : null) || err.message;
        console.error('❌ فشل إنشاء الطلبية في DHD:', msg);
        return { ok: false, error: String(msg), raw: resp || null, payload };
    }
}

// 🧠 تصنيف موحّد ودقيق لحالات Ecotrack / DHD
function normalizeDhdStatus(order) {
    const rawStatus = String(order?.status || order?.global_status || '').trim();
    const st = stripText(rawStatus);
    const reason = String(order?.status_reason || order?.cancel_reason || '').trim();
    const reasonLow = stripText(reason);
    const isStopDesk = Number(order?.stop_desk) === 1;
    const isPaid = Boolean(
        (order?.payment_id && Number(order.payment_id) > 0) ||
        st.includes('encaisse') && !st.includes('non encaisse') && !st.includes('non_encaisse') ||
        st.includes('paye') && !st.includes('non paye')
    );
    const hasNonEncaisse = st.includes('non encaisse') || st.includes('non_encaisse');
    const isReturn = Number(order?.is_return) === 1 || Boolean(order?.return_id) || Boolean(order?.return_asked_at) || st.includes('retour');
    const isCancelled = st.includes('annul') || st.includes('refus') || reasonLow.includes('refus') || reasonLow.includes('annul') || Boolean(order?.cancel_reason);
    const isPostponed = Boolean(order?.postponed_to) || st.includes('report');
    const isDelivered = !isReturn && !isCancelled && !isPostponed && (
        order?.current_sub_state === 5 ||
        Boolean(order?.livred_at) ||
        st.includes('livre') ||
        st.includes('encaisse')
    );
    const isTentative = !isDelivered && !isReturn && !isCancelled && (
        st.includes('tentative') ||
        st.includes('pas de reponse') ||
        st.includes('ne repond') ||
        st.includes('injoignable') ||
        st.includes('echec') ||
        st.includes('alert') ||
        reasonLow.includes('repond') ||
        reasonLow.includes('injoignable') ||
        reasonLow.includes('tentative') ||
        reasonLow.includes('لا يرد') ||
        reasonLow.includes('مغلق')
    );
    const isAtHub = !isDelivered && !isReturn && !isCancelled && (
        st.includes('bureau') || st.includes('centre') || st.includes('hub') || st.includes('station') || st.includes('stop')
    );
    const isToWilaya = !isDelivered && !isReturn && !isCancelled && st.includes('wilaya');
    const isInDelivery = !isDelivered && !isReturn && !isCancelled && !isTentative && (
        st.includes('livraison') || st.includes('en cours') || order?.current_sub_state === 2 || order?.current_sub_state === 4
    );
    const isPreparing = !isDelivered && !isReturn && !isCancelled && !isInDelivery && !isToWilaya && !isAtHub && !isTentative && !isPostponed;

    let key = 'preparing';
    let labelAr = rawStatus || 'قيد التحضير';
    let color = 'slate';

    if (isDelivered) {
        key = isPaid && !hasNonEncaisse ? 'delivered_paid' : 'delivered_unpaid';
        labelAr = isPaid && !hasNonEncaisse ? 'تم التسليم ومحصّلة' : 'تم التسليم (عند DHD)';
        color = 'green';
    } else if (isReturn) {
        key = 'returned';
        labelAr = 'روتور / مرتجعة';
        color = 'red';
    } else if (isCancelled) {
        key = 'cancelled';
        labelAr = 'ملغاة / مرفوضة';
        color = 'red';
    } else if (isTentative) {
        key = 'tentative';
        labelAr = 'محاولة / لم يرد';
        color = 'amber';
    } else if (isPostponed) {
        key = 'postponed';
        labelAr = 'مؤجلة';
        color = 'amber';
    } else if (isInDelivery) {
        key = 'in_delivery';
        labelAr = isStopDesk ? 'في المكتب للاستلام' : 'قيد التوصيل مع الموزع';
        color = 'blue';
    } else if (isAtHub) {
        key = 'at_hub';
        labelAr = isStopDesk ? 'متوفرة في المكتب' : 'في مركز الولاية';
        color = 'cyan';
    } else if (isToWilaya) {
        key = 'to_wilaya';
        labelAr = 'إلى الولاية';
        color = 'sky';
    }

    const wilayaId = Number(order?.wilaya_id) || resolveWilayaId(order?.wilaya, order?.adresse);
    const wilayaName = order?.wilaya || (wilayaId ? getWilayaName(wilayaId) : 'غير محددة');
    const feeInfo = wilayaId ? cachedFeesByWilaya.get(wilayaId) : null;
    const deliveryFee = parseFloat(order?.tarif_prestation) || (feeInfo ? (isStopDesk ? feeInfo.stopDesk : feeInfo.home) : 0);
    const returnFee = parseFloat(order?.tarif_retour) || 0;

    return {
        key,
        rawStatus,
        labelAr,
        color,
        reason,
        isDelivered,
        isDeliveredPaid: isDelivered && isPaid && !hasNonEncaisse,
        isDeliveredUnpaid: isDelivered && (!isPaid || hasNonEncaisse),
        isReturn,
        isCancelled,
        isTentative,
        isPostponed,
        isAtHub,
        isToWilaya,
        isInDelivery,
        isPreparing,
        isStopDesk,
        amount: parseFloat(order?.montant || order?.total_paid || order?.price || 0) || 0,
        deliveryFee,
        returnFee,
        wilayaId: wilayaId || null,
        wilayaName,
        phone: String(order?.phone || order?.phone_2 || order?.telephone || order?.telephone_2 || ''),
        name: String(order?.client || order?.nom_client || 'الزبون المحترم').trim(),
        address: String(order?.adresse || order?.wilaya || order?.commune || '').trim(),
        tracking: String(order?.tracking || order?.reference || ''),
        updatedAt: order?.last_updated_at || order?.livred_at || order?.created_at || ''
    };
}

// 🏷️ جلب ملف البوردورو الرسمي (PDF) مباشرة من DHD Express (Ecotrack)
async function fetchDhdLabelPdf(tracking, config) {
    const token = getApiToken(config);
    if (!token) return { ok: false, error: 'مفتاح DHD API غير مضبوط' };
    const tr = String(tracking || '').trim();
    if (!tr) return { ok: false, error: 'رقم التتبع مطلوب' };
    const base = getBaseUrl(config?.dhd_api_url);
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/pdf, */*' };
    const urls = [
        `${base}/get/order/label?tracking=${encodeURIComponent(tr)}`,
        `${base}/get/orders/label?tracking=${encodeURIComponent(tr)}`
    ];
    for (const url of urls) {
        try {
            const res = await axios.get(url, { headers, responseType: 'arraybuffer', timeout: 20000 });
            const buf = Buffer.from(res.data || []);
            const isPdf = buf.slice(0, 4).toString('ascii') === '%PDF';
            if (isPdf) {
                return { ok: true, buffer: buf, contentType: 'application/pdf' };
            }
        } catch (e) {
            // نجرب الرابط البديل
        }
    }
    return { ok: false, error: 'لم يتوفر PDF مباشر من DHD — سيتم استخدام البوردورو المطابق في السيستيم' };
}

function getDeskInfoForOrder(wilayaId, wilayaName = '', stationName = '', commune = '') {
    if (!cachedDesksList.length) return null;
    const stNorm = stripText(stationName);
    const wNorm = stripText(wilayaName);
    const cNorm = stripText(commune);
    const widNum = Number(wilayaId) || 0;

    let match = null;
    if (stNorm) {
        match = cachedDesksList.find((d) => stripText(d.name) === stNorm || stripText(d.name).includes(stNorm) || stNorm.includes(stripText(d.name)));
    }
    if (!match && cNorm) {
        match = cachedDesksList.find((d) => stripText(d.commune) === cNorm && (!widNum || new RegExp(`^0?${widNum}\\b`).test(String(d.name || ''))));
    }
    if (!match && widNum) {
        match = cachedDesksList.find((d) => new RegExp(`^0?${widNum}\\s*-`).test(String(d.name || '').trim()));
    }
    if (!match && wNorm) {
        match = cachedDesksList.find((d) => stripText(d.wilaya) === wNorm || stripText(d.name).includes(wNorm));
    }
    if (!match) return null;
    return {
        officeName: match.name || `مكتب DHD - ${match.wilaya || wilayaName}`,
        officePhone: [match.phone, match.phone2].filter(Boolean).join(' / '),
        officeAddress: match.adresse || '',
        officeMap: match.map || ''
    };
}

function getCachedTrackingInfo(tracking) {
    return cachedTrackingInfo.get(String(tracking || '').trim()) || null;
}

async function fetchTrackingInfo(tracking, config, force = false) {
    const tr = String(tracking || '').trim();
    const token = getApiToken(config);
    if (!tr || !token) return null;
    const prev = cachedTrackingInfo.get(tr);
    if (!force && prev && (Date.now() - prev.fetchedAt) < 120000) {
        return prev;
    }
    const base = getBaseUrl(config?.dhd_api_url);
    try {
        const res = await axios.get(`${base}/get/tracking/info?tracking=${encodeURIComponent(tr)}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            timeout: 8000
        });
        const d = res.data || {};
        const acts = Array.isArray(d.activity) ? d.activity : [];
        let driverName = String(d.driver_name || d.livreur || d.driver || '').trim();
        let driverPhone = cleanLocalPhone(d.driver_phone || d.livreur_phone || d.phone_driver || '');
        let lastStation = String(d.currentStation || '').trim();
        let lastReason = '';
        for (let i = acts.length - 1; i >= 0; i--) {
            const a = acts[i] || {};
            if (!driverName && (a.driver || a.livreur)) driverName = String(a.driver || a.livreur).trim();
            if (!lastStation && a.station) lastStation = String(a.station).trim();
            if (!lastReason && a.reason) lastReason = String(a.reason).trim();
            if (!driverPhone) {
                const joined = `${a.driver_phone || ''} ${a.phone || ''} ${a.mobile || ''} ${a.driver || ''} ${a.livreur || ''} ${a.details || ''} ${a.content || ''} ${a.reason || ''}`;
                const pm = joined.match(/(?:\+?213|0)[\s.-]*[567](?:[\s.-]*\d){8}/);
                if (pm) driverPhone = cleanLocalPhone(pm[0]);
            }
        }
        const info = {
            tracking: tr,
            currentStation: lastStation,
            driverName,
            driverPhone,
            lastReason,
            activityCount: acts.length,
            fetchedAt: Date.now()
        };
        cachedTrackingInfo.set(tr, info);
        return info;
    } catch (e) {
        return prev || null;
    }
}

module.exports = {
    WILAYA_ALIASES,
    stripText,
    getBaseUrl,
    loadDhdMetadata,
    getFeesText,
    getWilayas,
    getFeesList,
    getWilayaName,
    getDeliveryFee,
    getCommunesForWilaya,
    resolveWilayaId,
    resolveWilayaAndCommune,
    cleanLocalPhone,
    fetchAllDhdOrders,
    fetchTrackingInfo,
    getCachedTrackingInfo,
    getDeskInfoForOrder,
    fetchDhdLabelPdf,
    createDhdOrder,
    calculateOrderWeight,
    normalizeDhdStatus,
    getLastMetaLoadAt: () => lastMetaLoadAt
};

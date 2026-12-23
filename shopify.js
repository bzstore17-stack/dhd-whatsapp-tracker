const crypto = require('crypto');
const axios = require('axios');
const { resolveWilayaAndCommune, getDeliveryFee } = require('./dhd');

function verifyShopifyHmac(rawBodyBuffer, hmacHeader, secret) {
    if (!secret) return { ok: true, skipped: true };
    if (!rawBodyBuffer || !hmacHeader) return { ok: false, skipped: false };
    try {
        const digest = crypto
            .createHmac('sha256', secret)
            .update(rawBodyBuffer)
            .digest('base64');
        const a = Buffer.from(digest, 'utf8');
        const b = Buffer.from(String(hmacHeader), 'utf8');
        if (a.length !== b.length) return { ok: false, skipped: false };
        return { ok: crypto.timingSafeEqual(a, b), skipped: false };
    } catch (e) {
        return { ok: false, skipped: false };
    }
}

function getNoteAttr(payload, keys) {
    const attrs = Array.isArray(payload?.note_attributes) ? payload.note_attributes : [];
    for (const k of keys) {
        const found = attrs.find((a) => String(a?.name || '').toLowerCase().includes(k));
        if (found && found.value !== undefined && found.value !== null && String(found.value).trim() !== '') {
            return String(found.value).trim();
        }
    }
    return '';
}

function parseShopifyOrder(payload, settings = {}) {
    const shipping = payload?.shipping_address || {};
    const billing = payload?.billing_address || {};
    const customer = payload?.customer || {};

    const firstName = shipping.first_name || billing.first_name || customer.first_name || '';
    const lastName = shipping.last_name || billing.last_name || customer.last_name || '';
    const fullNameFromAttr = getNoteAttr(payload, ['full name', 'nom', 'الاسم', 'name']);
    const customerName = String(
        shipping.name || `${firstName} ${lastName}`.trim() || fullNameFromAttr || 'زبون شوبيفاي'
    ).trim();

    const phone = String(
        shipping.phone ||
        payload?.phone ||
        customer.phone ||
        customer.default_address?.phone ||
        billing.phone ||
        getNoteAttr(payload, ['phone', 'tel', 'هاتف', 'رقم']) ||
        ''
    ).trim();

    const rawWilaya =
        getNoteAttr(payload, ['wilaya', 'ولاية', 'province', 'state']) ||
        shipping.province ||
        customer.default_address?.province ||
        billing.province ||
        '';
    const rawCommune =
        getNoteAttr(payload, ['commune', 'بلدية', 'city', 'مدينة']) ||
        shipping.city ||
        customer.default_address?.city ||
        billing.city ||
        '';
    const rawAddress =
        shipping.address1 ||
        getNoteAttr(payload, ['address', 'adresse', 'عنوان']) ||
        billing.address1 ||
        [rawCommune, rawWilaya].filter(Boolean).join(' - ');

    const stopDeskAttr = getNoteAttr(payload, ['stop_desk', 'stopdesk', 'delivery', 'shipping', 'توصيل', 'مكتب']).toLowerCase();
    const shipTitle = (payload?.shipping_lines || []).map((s) => String(s?.title || '')).join(' ').toLowerCase();
    const stopDesk =
        stopDeskAttr.includes('desk') ||
        stopDeskAttr.includes('bureau') ||
        stopDeskAttr.includes('مكتب') ||
        stopDeskAttr.includes('1') ||
        shipTitle.includes('desk') ||
        shipTitle.includes('bureau') ||
        shipTitle.includes('مكتب') ||
        Boolean(settings.defaultStopDesk);

    const { wilayaId, wilayaName, commune, communeFallback } = resolveWilayaAndCommune(rawWilaya, rawCommune, rawAddress);

    const items = (Array.isArray(payload?.line_items) ? payload.line_items : []).map((li) => ({
        name: String(li.title || li.name || 'منتج').trim(),
        variant: String(li.variant_title || '').trim(),
        sku: String(li.sku || '').trim(),
        qty: Math.max(1, parseInt(li.quantity || 1, 10) || 1),
        price: parseFloat(li.price || 0) || 0
    }));

    const subtotal = parseFloat(payload?.subtotal_price || 0) || items.reduce((sum, i) => sum + i.price * i.qty, 0);
    const shopifyShipping = parseFloat(
        payload?.total_shipping_price_set?.shop_money?.amount ||
        payload?.shipping_lines?.[0]?.price ||
        0
    ) || 0;

    // تسعيرة المنتجات الحقيقية وقواعد التوصيل
    const combinedNames = items.map((i) => `${i.name} ${i.variant} ${i.sku}`).join(' ').toLowerCase();
    const isPorteChaussures = /porte[\s-]?chaussure|حامل[ةه]?\s*الأحذي[ةه]|خزان[ةه]?\s*أحذي[ةه]|احذي[ةه]/i.test(combinedNames);
    const isRacks = /رفوف\s*تنظيم|الرف\s*العمودي|رف\s*تنظيم/i.test(combinedNames);

    let realSubtotal = subtotal;
    let freeDelivery = false;
    let deliveryByWilaya = isRacks;

    if (isPorteChaussures) {
        freeDelivery = true;
        let computed = 0;
        let overridden = false;
        for (const it of items) {
            const label = `${it.name} ${it.variant} ${it.sku}`.toLowerCase();
            if (/5|خمس|cinq/.test(label)) {
                it.price = 25000;
                computed += 25000 * it.qty;
                overridden = true;
            } else if (/3|ثلاث|trois/.test(label)) {
                it.price = 19500;
                computed += 19500 * it.qty;
                overridden = true;
            } else {
                computed += (it.price || 19500) * it.qty;
            }
        }
        if (overridden || computed > 0) realSubtotal = computed;
    }

    const deliveryFee = freeDelivery
        ? 0
        : (shopifyShipping > 0
            ? shopifyShipping
            : getDeliveryFee(wilayaId, stopDesk, settings.defaultWilayaFee || 600));
    const totalPrice = freeDelivery
        ? realSubtotal
        : (parseFloat(payload?.total_price || 0) || (realSubtotal + deliveryFee));

    const orderName = String(payload?.name || `#${payload?.order_number || payload?.id || Date.now()}`);
    const shopifyId = String(payload?.id || `local_${Date.now()}`);

    let utmCampaign = getNoteAttr(payload, ['utm_campaign', 'campaign']);
    if (!utmCampaign && payload?.landing_site) {
        try {
            const u = new URL(payload.landing_site, 'https://example.com');
            utmCampaign = u.searchParams.get('utm_campaign') || '';
        } catch (e) {}
    }

    return {
        _id: `sh_${shopifyId}`,
        source: 'shopify',
        shopifyOrderId: shopifyId,
        shopifyOrderName: orderName,
        reference: orderName.replace('#', 'SH-'),
        utmCampaign: String(utmCampaign || '').trim(),
        customerName,
        phone,
        phone2: '',
        wilayaId,
        wilaya: wilayaName,
        commune,
        communeFallback,
        adresse: String(rawAddress || `${commune} - ${wilayaName}`).trim(),
        stopDesk,
        items,
        subtotal: realSubtotal,
        deliveryFee,
        freeDelivery,
        deliveryByWilaya,
        totalAmount: totalPrice,
        confirmToken: crypto.randomBytes(8).toString('hex'),
        note: String(payload?.note || '').trim(),
        confirmationStatus: 'pending_confirmation',
        confirmAttempts: 0,
        dhdTracking: null,
        dhdError: null,
        stockDeducted: false,
        stockRestored: false,
        isTest: Boolean(payload?._isTest),
        createdAt: payload?.created_at || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        history: [
            { at: new Date().toISOString(), event: 'استلام الطلبية من شوبيفاي' }
        ]
    };
}

const MALE_EXCEPTIONS = new Set([
    'حمزة', 'حمزه', 'أسامة', 'اسامة', 'اسامه', 'عبيدة', 'معاوية', 'طلحة', 'قتيبة', 'عكرمة', 'حذيفة',
    'عيسى', 'موسى', 'يحيى', 'يحي', 'مصطفى', 'مرتضى', 'مجتبى', 'رضا', 'زكرياء', 'زكريا', 'علاء', 'بهاء', 'ضياء', 'ولاء'
]);

const FEMALE_NAMES = new Set([
    'ليلى', 'ليلا', 'خيرة', 'منال', 'مريم', 'فاطمة', 'فتيحة', 'زهرة', 'الزهرة', 'أمينة', 'امينة',
    'سارة', 'ساره', 'سعاد', 'سميرة', 'نادية', 'نبيلة', 'كريمة', 'كوثر', 'إيمان', 'ايمان', 'إيناس', 'ايناس',
    'أسماء', 'اسماء', 'شيماء', 'أحلام', 'احلام', 'إكرام', 'اكرام', 'وئام', 'ياسمين', 'يسمينة', 'رانيا',
    'ريم', 'هبة', 'هدى', 'نور', 'نوال', 'حنان', 'حياة', 'حورية', 'خديجة', 'عائشة', 'عيشة', 'جميلة',
    'زينب', 'صبرينة', 'صافية', 'نسيمة', 'فضيلة', 'فوزية', 'نصيرة', 'ليليا', 'مليكة', 'رشيدة', 'سعيدة',
    'عزيزة', 'لبنى', 'بسمة', 'رحمة', 'آية', 'اية', 'ملاك', 'لينا', 'سلمى', 'سليمة', 'حسناء', 'حسينة',
    'لطيفة', 'وفاء', 'صفاء', 'رجاء', 'دعاء', 'نجاة', 'نجلاء', 'سمية', 'رقية', 'أسيا', 'آسيا', 'اسيا',
    'دنيا', 'بشرى', 'يسرى', 'ذكرى', 'ضحى', 'غزلان', 'إلهام', 'الهام', 'سهام', 'سيرين', 'شيرين',
    'نرمين', 'نسرين', 'صابرين', 'كنزة', 'نزهة', 'بثينة', 'أمل', 'امل', 'امال', 'آمال', 'وداد', 'سماح',
    'عبير', 'غادة', 'هديل', 'تسنيم', 'سلسبيل', 'أريج', 'رحاب', 'منى', 'نهى', 'ندى', 'هاجر', 'ماريا',
    'أميرة', 'اميرة', 'شهيناز', 'رميساء', 'ميساء', 'فرح', 'حفصة', 'سكينة', 'كلثوم', 'زوليخة', 'زهيرة',
    'leila', 'laila', 'kheira', 'khira', 'manel', 'meriem', 'mariem', 'fatima', 'fatiha', 'zohra',
    'amina', 'sara', 'sarah', 'souad', 'samira', 'nadia', 'nabila', 'karima', 'kaouther', 'kawther',
    'imen', 'imane', 'ines', 'asma', 'chaima', 'ahlem', 'ikram', 'yasmine', 'rania', 'rym', 'hiba',
    'houda', 'nour', 'nawel', 'hanane', 'hayat', 'houria', 'khadidja', 'aicha', 'djamila', 'zineb',
    'sabrina', 'safia', 'nesrine', 'nissrine', 'fadhila', 'faouzia', 'nacera', 'lylia', 'malika',
    'rachida', 'saida', 'aziza', 'loubna', 'basma', 'rahma', 'aya', 'malak', 'lina', 'salma',
    'salima', 'hasna', 'latifa', 'wafa', 'safa', 'radia', 'nadjet', 'soumia', 'assia', 'dounia',
    'bouchra', 'yousra', 'ilhem', 'sihem', 'sirine', 'chirine', 'kenza', 'amel', 'wided', 'abir',
    'hadjer', 'maria', 'amira', 'chahinez', 'roumaissa', 'farah', 'soukaina', 'zoulikha', 'zahira'
]);

function detectCustomerGender(fullName = '') {
    const raw = String(fullName || '').trim();
    if (!raw) return 'male';
    const cleaned = raw.replace(/^(الأخ|الاخ|الأخت|الاخت|السيد|السيدة|مدام|mme|madame|mr|m\.?)\s+/i, '').trim();
    const tokens = cleaned.split(/[\s\-_]+/).filter(Boolean);
    const first = (tokens[0] || '').toLowerCase();
    if (!first) return 'male';

    if (MALE_EXCEPTIONS.has(first)) return 'male';
    if (FEMALE_NAMES.has(first)) return 'female';
    if (tokens[1] && FEMALE_NAMES.has(tokens[1].toLowerCase()) && !MALE_EXCEPTIONS.has(tokens[1].toLowerCase())) {
        return 'female';
    }
    // أسماء عربية تنتهي بتاء مربوطة وليست من استثناءات الذكور
    if (/^[\u0600-\u06FF]{3,}ة$/.test(first)) return 'female';
    // ألقاب صريحة في الاسم
    if (/^(السيدة|مدام|الأخت|mme|madame)\b/i.test(raw)) return 'female';
    return 'male';
}

function getHonorific(fullName = '') {
    return detectCustomerGender(fullName) === 'female' ? 'أختي' : 'أخي';
}

function buildConfirmationMessage(order, storeName = 'BZ STORE') {
    const honor = getHonorific(order.customerName);
    const itemsLines = (order.items || [])
        .map((i) => `• ${i.name}${i.variant ? ` (${i.variant})` : ''} × ${i.qty}`)
        .join('\n');
    const modeLabel = order.stopDesk ? 'استلام من مكتب DHD (Stop Desk)' : 'توصيل إلى المنزل';
    const combinedNames = (order.items || []).map((i) => `${i.name} ${i.variant || ''}`).join(' ').toLowerCase();
    const isPorteChaussures = order.freeDelivery || /porte[\s-]?chaussure|حامل[ةه]?\s*الأحذي[ةه]|خزان[ةه]?\s*أحذي[ةه]|احذي[ةه]/i.test(combinedNames);
    const isRacks = order.deliveryByWilaya || /رفوف\s*تنظيم|الرف\s*العمودي|رف\s*تنظيم/i.test(combinedNames);

    let deliveryLine = `🚚 التوصيل: *${modeLabel}*`;
    if (isPorteChaussures) {
        deliveryLine = `🚚 التوصيل: *مجاني لجميع الولايات 🎁* (${modeLabel})`;
    } else if (isRacks) {
        const feeTxt = Number(order.deliveryFee) > 0 ? ` — ${Math.round(Number(order.deliveryFee)).toLocaleString()} دج` : '';
        deliveryLine = `🚚 التوصيل: *حسب الولاية (${order.wilaya}${feeTxt})* • أرسل ولايتك لتأكيد السعر`;
    }

    return (
`مرحباً ${honor} *${order.customerName}* 👋

لقد قمت بالتقدم بطلب من متجر *${storeName}* (رقم *${order.shopifyOrderName || order.reference}*):

${itemsLines || '• طلبية جديدة'}

📍 الولاية: *${order.wilaya}*
🏘️ البلدية: *${order.commune}*
${deliveryLine}
💰 السعر الحقيقي الإجمالي: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*

شكراً لك ${honor} 💚`
    );
}

function buildSecondConfirmButtonMessage(order, confirmUrl) {
    return (
`✅ *اضغط على الزر الأخضر لتأكيد الطلبية ورفعها مباشرة للتوصيل:*
🟢 *قم بتأكيد الطلبية مرة أخرى:*
👉 ${confirmUrl}

_(أو أرسل رقم *1* أو كلمة *نعم* هنا في الواتساب لتأكيد الطلبية فوراً 💚)_`
    );
}

function buildSmsConfirmationMessage(order, storeName = 'BZ STORE', confirmUrl = '') {
    const honor = getHonorific(order.customerName);
    const itemsTxt = (order.items || [])
        .map((i) => `${i.name}${i.variant ? ` (${i.variant})` : ''} x${i.qty}`)
        .join('، ') || 'طلبية جديدة';
    const combinedNames = (order.items || []).map((i) => `${i.name} ${i.variant || ''}`).join(' ').toLowerCase();
    const isPorteChaussures = order.freeDelivery || /porte[\s-]?chaussure|port[\s-]?chauss|حامل[ةه]?\s*الأحذي[ةه]|خزان[ةه]?\s*أحذي[ةه]|احذي[ةه]/i.test(combinedNames);
    const modeLabel = order.stopDesk ? 'للمكتب' : 'للمنزل';
    const deliveryTxt = isPorteChaussures
        ? 'التوصيل مجاني لجميع الولايات'
        : (Number(order.deliveryFee) > 0
            ? `التوصيل ${modeLabel}: ${Math.round(Number(order.deliveryFee)).toLocaleString('en-US')} دج (غير مجاني - حسب الولاية)`
            : `التوصيل ${modeLabel} حسب الولاية (غير مجاني)`);
    const totalTxt = Math.round(Number(order.totalAmount) || 0).toLocaleString('en-US');
    const locTxt = [order.wilaya, order.commune].filter(Boolean).join(' - ');
    const urlPart = confirmUrl ? ` لتأكيد الطلبية اضغط هنا: ${confirmUrl}` : '';
    return `${storeName}: مرحباً ${honor} ${order.customerName}، طلبيتك ${order.shopifyOrderName || order.reference}: ${itemsTxt} | ${deliveryTxt} | ${locTxt} | المجموع: ${totalTxt} دج. شكراً لك ${honor}.${urlPart}`;
}

function parseShopifyDraftOrder(payload, settings = {}) {
    const order = parseShopifyOrder(payload, settings);
    const isCheckout = Boolean(payload?.cart_token || payload?.abandoned_checkout_url || payload?.token);
    const draftId = String(payload?.id || payload?.token || Date.now());
    const draftName = String(payload?.name || `#${isCheckout ? 'CHK' : 'D'}-${draftId.slice(-4)}`);
    return {
        ...order,
        _id: `sh_draft_${draftId}`,
        source: isCheckout ? 'shopify_checkout' : 'shopify_draft',
        isDraft: true,
        draftOrderId: draftId,
        draftStatus: String(payload?.status || (payload?.completed_at ? 'completed' : 'open')),
        shopifyOrderName: draftName,
        reference: draftName.replace('#', 'DRF-'),
        confirmationStatus: 'draft_pending',
        history: [
            { at: new Date().toISOString(), event: isCheckout ? 'استلام سلة متروكة / Checkout من شوبيفاي' : 'استلام طلبية مسودة (Draft Order) من شوبيفاي' }
        ]
    };
}

function buildDraftRecoveryMessage(order, storeName = 'BZ STORE') {
    const honor = getHonorific(order.customerName);
    const productLabel = (order.items || [])
        .map((i) => String(i.name || '').trim())
        .filter(Boolean)
        .join(' و ') || 'المنتج';
    const itemsLines = (order.items || [])
        .map((i) => `• ${i.name}${i.variant ? ` (${i.variant})` : ''} × ${i.qty}`)
        .join('\n');
    return (
`📝 *Draft*

مرحباً ${honor} *${order.customerName}* 👋

راك درت معانا طلبية من متجر *${storeName}*، وحبينا نأكدو الطلبية نتاعك تاع *${productLabel}*:

${itemsLines || '• طلبية جديدة'}
📍 الولاية: *${order.wilaya}* — ${order.commune}
💰 السعر: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*

✅ إذا راك حاب نأكدوها وتصلك مع *DHD Express*، أرسل رقم *1* أو كلمة *نعم* الآن، شكراً لك ${honor}! 💚`
    );
}

async function fetchShopifyDraftOrders(settings = {}) {
    const rawDomain = String(settings.shopifyStoreDomain || process.env.SHOPIFY_STORE_DOMAIN || '').trim();
    const token = String(settings.shopifyAdminToken || process.env.SHOPIFY_ADMIN_TOKEN || '').trim();
    if (!rawDomain || !token) {
        throw new Error('يرجى إدخال رابط متجر Shopify و Admin API Token في الإعدادات أولاً');
    }
    const domain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const res = await axios.get(`https://${domain}/admin/api/2024-10/draft_orders.json?status=open&limit=50`, {
        headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
        timeout: 15000
    });
    return Array.isArray(res.data?.draft_orders) ? res.data.draft_orders : [];
}

async function fetchRecentShopifyOrders(settings = {}, limit = 50) {
    const rawDomain = String(settings.shopifyStoreDomain || process.env.SHOPIFY_STORE_DOMAIN || '').trim();
    const token = String(settings.shopifyAdminToken || process.env.SHOPIFY_ADMIN_TOKEN || '').trim();
    if (!rawDomain || !token) {
        throw new Error('يرجى إدخال رابط متجر Shopify و Admin API Token (shpat_...) في الإعدادات أولاً');
    }
    const domain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const res = await axios.get(`https://${domain}/admin/api/2024-10/orders.json?status=any&limit=${limit}`, {
        headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
        timeout: 15000
    });
    return Array.isArray(res.data?.orders) ? res.data.orders : [];
}

async function fulfillShopifyOrder(order, trackingNumber, settings = {}) {
    const rawDomain = String(settings.shopifyStoreDomain || process.env.SHOPIFY_STORE_DOMAIN || '').trim();
    const token = String(settings.shopifyAdminToken || process.env.SHOPIFY_ADMIN_TOKEN || '').trim();
    if (!rawDomain || !token || !order?.shopifyOrderId || String(order.shopifyOrderId).startsWith('manual_')) {
        return { skipped: true };
    }
    const domain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    try {
        const foRes = await axios.get(`https://${domain}/admin/api/2024-10/orders/${order.shopifyOrderId}/fulfillment_orders.json`, { headers, timeout: 10000 });
        const fos = Array.isArray(foRes.data?.fulfillment_orders) ? foRes.data.fulfillment_orders : [];
        const openFo = fos.find((f) => f.status === 'open' || f.status === 'in_progress');
        if (!openFo) return { skipped: true, reason: 'already_fulfilled' };

        await axios.post(`https://${domain}/admin/api/2024-10/fulfillments.json`, {
            fulfillment: {
                line_items_by_fulfillment_order: [{ fulfillment_order_id: openFo.id }],
                tracking_info: {
                    number: String(trackingNumber || order.dhdTracking || ''),
                    company: 'DHD Express'
                },
                notify_customer: false
            }
        }, { headers, timeout: 12000 });
        return { ok: true };
    } catch (e) {
        console.warn('⚠️ تعذر تحديث Fulfillment في Shopify:', e.response?.data?.errors || e.message);
        return { ok: false, error: e.message };
    }
}

async function cancelShopifyOrder(order, settings = {}) {
    const rawDomain = String(settings.shopifyStoreDomain || process.env.SHOPIFY_STORE_DOMAIN || '').trim();
    const token = String(settings.shopifyAdminToken || process.env.SHOPIFY_ADMIN_TOKEN || '').trim();
    if (!rawDomain || !token || !order?.shopifyOrderId || String(order.shopifyOrderId).startsWith('manual_')) {
        return { skipped: true };
    }
    const domain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    try {
        await axios.post(`https://${domain}/admin/api/2024-10/orders/${order.shopifyOrderId}/cancel.json`, { reason: 'customer' }, { headers, timeout: 10000 });
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

module.exports = {
    verifyShopifyHmac,
    parseShopifyOrder,
    parseShopifyDraftOrder,
    detectCustomerGender,
    getHonorific,
    buildConfirmationMessage,
    buildSecondConfirmButtonMessage,
    buildSmsConfirmationMessage,
    buildDraftRecoveryMessage,
    fetchShopifyDraftOrders,
    fetchRecentShopifyOrders,
    fulfillShopifyOrder,
    cancelShopifyOrder
};

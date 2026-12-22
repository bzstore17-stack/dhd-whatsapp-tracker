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

function buildConfirmationMessage(order, storeName = 'BZ STORE') {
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
`عزيزنا الزبون *${order.customerName}* 👋

لقد قمت بالتقدم بطلب من متجر *${storeName}* (رقم *${order.shopifyOrderName || order.reference}*):

${itemsLines || '• طلبية جديدة'}

📍 الولاية: *${order.wilaya}*
🏘️ البلدية: *${order.commune}*
${deliveryLine}
💰 السعر الحقيقي الإجمالي: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*`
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
    return `${storeName}: مرحباً ${order.customerName}، طلبيتك ${order.shopifyOrderName || order.reference}: ${itemsTxt} | ${deliveryTxt} | ${locTxt} | المجموع: ${totalTxt} دج.${urlPart}`;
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
    const itemsLines = (order.items || [])
        .map((i) => `• ${i.name}${i.variant ? ` (${i.variant})` : ''} × ${i.qty}`)
        .join('\n');
    return (
`مرحباً *${order.customerName}* 👋

لاحظنا أنك بدأت طلبية من متجر *${storeName}* (رقم *${order.shopifyOrderName || order.reference}*) ومازال ما تأكدتش:

${itemsLines || '• طلبية جديدة'}
📍 الولاية: *${order.wilaya}* — ${order.commune}
💰 السعر: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*

إذا مازلت حاب تكمل الطلبية وتصلك مع *DHD Express*:
✅ أرسل رقم *1* أو كلمة *نعم* لتأكيدها الآن وإرسالها لك! 💚`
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

module.exports = {
    verifyShopifyHmac,
    parseShopifyOrder,
    parseShopifyDraftOrder,
    buildConfirmationMessage,
    buildSecondConfirmButtonMessage,
    buildSmsConfirmationMessage,
    buildDraftRecoveryMessage,
    fetchShopifyDraftOrders
};

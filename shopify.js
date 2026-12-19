const crypto = require('crypto');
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
        billing.phone ||
        getNoteAttr(payload, ['phone', 'tel', 'هاتف', 'رقم']) ||
        ''
    ).trim();

    const rawWilaya =
        getNoteAttr(payload, ['wilaya', 'ولاية', 'province', 'state']) ||
        shipping.province ||
        billing.province ||
        '';
    const rawCommune =
        getNoteAttr(payload, ['commune', 'بلدية', 'city', 'مدينة']) ||
        shipping.city ||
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
    const deliveryFee = shopifyShipping > 0
        ? shopifyShipping
        : getDeliveryFee(wilayaId, stopDesk, settings.defaultWilayaFee || 600);
    const totalPrice = parseFloat(payload?.total_price || 0) || (subtotal + deliveryFee);

    const orderName = String(payload?.name || `#${payload?.order_number || payload?.id || Date.now()}`);
    const shopifyId = String(payload?.id || `local_${Date.now()}`);

    return {
        _id: `sh_${shopifyId}`,
        source: 'shopify',
        shopifyOrderId: shopifyId,
        shopifyOrderName: orderName,
        reference: orderName.replace('#', 'SH-'),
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
        subtotal,
        deliveryFee,
        totalAmount: totalPrice,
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
    return (
`مرحباً *${order.customerName}* 👋

شكراً لطلبك من متجر *${storeName}*! 🛍️
استلمنا طلبيتك رقم *${order.shopifyOrderName || order.reference}*:

${itemsLines || '• طلبية جديدة'}

📍 الولاية: *${order.wilaya}*
🏘️ البلدية: *${order.commune}*
🚚 التوصيل: *${modeLabel}*
💰 المبلغ الإجمالي: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*

باش نبعثولك الطلبية مع *DHD Express*:
✅ أرسل رقم *1* أو كلمة *نعم* لتأكيد الطلبية
❌ أرسل رقم *2* أو كلمة *إلغاء* إذا حبيت تلغيها

*(وإذا عندك أي تعديل في العنوان أو وقت الاتصال اكتبهولنا هنا)* 💚`
    );
}

module.exports = {
    verifyShopifyHmac,
    parseShopifyOrder,
    buildConfirmationMessage
};

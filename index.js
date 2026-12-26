const http = require('http');
const crypto = require('crypto');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const qrcodeImage = require('qrcode');
const pino = require('pino');

const db = require('./db');
const dhd = require('./dhd');
const metaAds = require('./metaAds');
const googleSheets = require('./googleSheets');
const telegramBot = require('./telegramBot');
const productResearch = require('./productResearch');
const socialPublisher = require('./socialPublisher');
const emailService = require('./emailService');
const { computeFinancialSummary, computeReturnResellMatches, computeDateStats, getAlgiersDateStr, matchInventoryProduct, parseOrderItems } = require('./finance');
const { verifyShopifyHmac, parseShopifyOrder, parseShopifyDraftOrder, getHonorific, buildConfirmationMessage, buildSecondConfirmButtonMessage, buildSmsConfirmationMessage, buildDraftRecoveryMessage, fetchShopifyDraftOrders, fetchRecentShopifyOrders, fulfillShopifyOrder, cancelShopifyOrder } = require('./shopify');
const { askAccountingAgent, askTrackingAgent, detectOrderConfirmationIntent, GEMINI_MODEL } = require('./agents');

// 🛡️ منع البوت من الطيحان بسبب أخطاء غير متوقعة
process.on('uncaughtException', (err) => {
    console.error('⚠️ خطأ غير متوقع:', err.message);
});
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Promise غير معالج:', reason);
});

// تحميل الإعدادات الأساسية مع إعطاء الأولوية لمتغيرات البيئة (Environment Variables)
const fileConfig = fs.existsSync(path.join(__dirname, 'config.json')) ? require('./config.json') : {};
const config = {
    ...fileConfig,
    dhd_api_token: process.env.DHD_API_TOKEN || fileConfig.dhd_api_token || '',
    dhd_api_url: process.env.DHD_API_URL || fileConfig.dhd_api_url || 'https://platform.dhd-dz.com/api/v1/get/orders',
    my_phone_number: process.env.MY_PHONE_NUMBER || fileConfig.my_phone_number || '',
    traccar_sms_token: process.env.TRACCAR_SMS_TOKEN || fileConfig.traccar_sms_token || '',
    meta_page_token: process.env.META_PAGE_TOKEN || fileConfig.meta_page_token || '',
    gemini_api_key: process.env.GEMINI_API_KEY || fileConfig.gemini_api_key || '',
    store_url: process.env.STORE_URL || fileConfig.store_url || ''
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const serverStartedAt = Date.now();
const sessionSecretFromEnv = Boolean(process.env.SESSION_SECRET);
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update(String(config.dhd_api_token || 'bz-store-default-secret')).digest('hex');

// متغيرات الحالة والربط
let sock = null;
let currentQrDataUrl = null;
let currentPairingCode = null;
let isConnected = false;
let intervalsStarted = false;
let lastCheckedMinute = '';
let cachedOrders = [];
let appSettings = {};
let waDisconnectAlertTimer = null;
let waDisconnectedAlertSent = false;
let waLastDisconnectReason = '';
let waReconnectInProgress = false;

function getStoreUrl() {
    return process.env.STORE_URL || appSettings.storeUrl || config.store_url || '';
}

function getStoreName() {
    return appSettings.storeName || 'BZ STORE';
}

function getAdminPhones() {
    const fromEnv = process.env.ADMIN_PHONES ? process.env.ADMIN_PHONES.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const fromSettings = Array.isArray(appSettings.adminPhones) ? appSettings.adminPhones : [];
    const fromConfig = Array.isArray(config.admin_phones) ? config.admin_phones : [];
    const list = fromEnv.length > 0 ? fromEnv : (fromSettings.length > 0 ? fromSettings : (fromConfig.length > 0 ? fromConfig : [config.my_phone_number]));
    return [...new Set(list.filter(Boolean))];
}

function getDashboardPassword() {
    return String(process.env.DASHBOARD_PASSWORD || appSettings.dashboardPin || '').trim();
}

function formatWhatsAppNumber(phone) {
    const clean = db.normalizePhoneDigits(phone);
    return clean ? `${clean}@s.whatsapp.net` : null;
}

async function extractSenderPhone(msg) {
    const candidates = [msg.key?.remoteJidAlt, msg.key?.participant, msg.key?.remoteJid];
    for (const c of candidates) {
        if (!c || c.endsWith('@g.us') || c.endsWith('@lid')) continue;
        const digits = String(c).split('@')[0].split(':')[0];
        if (/^\d{8,15}$/.test(digits)) return digits;
    }
    const rj = String(msg.key?.remoteJid || '');
    if (rj.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) {
        try {
            const pn = await sock.signalRepository.lidMapping.getPNForLID(rj);
            if (pn) {
                const digits = String(pn).split('@')[0].split(':')[0].replace(/\D/g, '');
                if (digits.length >= 8) return digits;
            }
        } catch (e) {}
    }
    return rj.split('@')[0].split(':')[0];
}

async function sendWhatsAppMessage(jid, text) {
    if (!sock || !isConnected) {
        throw new Error('واتساب غير متصل حالياً');
    }
    await sock.sendMessage(jid, { text });
}

async function sendToAdmins(text) {
    const admins = getAdminPhones();
    for (const phone of admins) {
        const waId = formatWhatsAppNumber(phone);
        if (!waId) continue;
        try {
            await sendWhatsAppMessage(waId, text);
        } catch (e) {
            console.error(`⚠️ تعذر الإرسال للأدمن ${phone}:`, e.message);
        }
    }
}

async function sendCustomerSMS(phone, text) {
    const token = process.env.TRACCAR_SMS_TOKEN || config.traccar_sms_token;
    if (!token || !phone) return { ok: false, error: 'SMS غير مضبوط' };
    const norm = db.normalizePhoneDigits(phone);
    if (!norm) return { ok: false, error: 'رقم الهاتف غير صالح' };
    const clean = `+${norm}`;
    try {
        await axios.post('https://www.traccar.org/sms/', { to: clean, message: text }, {
            headers: { Authorization: token, 'Content-Type': 'application/json' },
            timeout: 10000
        });
        console.log(`📩 ✅ تم إرسال SMS إلى ${clean}`);
        return { ok: true, to: clean };
    } catch (e) {
        console.error(`⚠️ تعذر إرسال SMS إلى ${clean}:`, e.message);
        return { ok: false, error: e.message };
    }
}

// ===== إدارة المخزون التلقائية (خصم عند التأكيد والشحن / إرجاع عند الروتور) =====
async function deductStockForOrder(order) {
    if (order.stockDeducted) return;
    const inventory = await db.list('inventory');
    if (inventory.length === 0) return;

    let changed = false;
    for (const item of (order.items || [])) {
        const matched = matchInventoryProduct(inventory, item);
        if (!matched) continue;
        const qty = Math.max(1, Number(item.qty) || 1);
        const newQty = Math.max(0, (Number(matched.quantity) || 0) - qty);
        matched.quantity = newQty;
        matched.updatedAt = new Date().toISOString();
        await db.upsert('inventory', matched);
        await db.upsert('stock_movements', {
            _id: db.genId('mov'),
            productId: matched._id,
            productName: matched.name,
            type: 'out',
            qty,
            orderRef: order.dhdTracking || order.shopifyOrderName || order.reference || order._id,
            note: `خصم تلقائي عند إرسال الطلبية لـ DHD (${order.customerName})`,
            date: new Date().toISOString()
        });
        changed = true;
    }
    if (changed) {
        order.stockDeducted = true;
        await db.upsert('shopify_orders', order);
    }
}

async function restoreStockForOrder(trackingCode) {
    if (!trackingCode) return;
    const shOrders = await db.list('shopify_orders');
    const order = shOrders.find((o) => o.dhdTracking === trackingCode);
    if (!order || !order.stockDeducted || order.stockRestored) return;

    const inventory = await db.list('inventory');
    for (const item of (order.items || [])) {
        const matched = matchInventoryProduct(inventory, item);
        if (!matched) continue;
        const qty = Math.max(1, Number(item.qty) || 1);
        matched.quantity = (Number(matched.quantity) || 0) + qty;
        matched.updatedAt = new Date().toISOString();
        await db.upsert('inventory', matched);
        await db.upsert('stock_movements', {
            _id: db.genId('mov'),
            productId: matched._id,
            productName: matched.name,
            type: 'return',
            qty,
            orderRef: trackingCode,
            note: `إرجاع تلقائي للمخزون بسبب روتور (${order.customerName})`,
            date: new Date().toISOString()
        });
    }
    order.stockRestored = true;
    order.history = [...(order.history || []), { at: new Date().toISOString(), event: 'إرجاع الكمية للمخزون بعد الروتور' }];
    await db.upsert('shopify_orders', order);
}

function getPublicBaseUrl() {
    return String(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://dhd-whatsapp-tracker.onrender.com').replace(/\/+$/, '');
}

// ===== معالجة طلبيات شوبيفاي (تأكيد واتساب -> SMS إذا ما عندوش واتساب -> إرسال DHD) =====
async function sendOrderConfirmationWhatsApp(order) {
    const waId = formatWhatsAppNumber(order.phone);
    if (!waId) return { ok: false, error: 'رقم الهاتف غير صالح' };
    if (!isConnected) return { ok: false, error: 'واتساب غير متصل حالياً' };

    if (!order.confirmToken) {
        order.confirmToken = crypto.randomBytes(8).toString('hex');
    }
    const confirmUrl = `${getPublicBaseUrl()}/confirm/${order.confirmToken}`;

    // فحص هل الزبون يملك حساب واتساب فعلاً
    let hasWhatsApp = true;
    try {
        if (typeof sock.onWhatsApp === 'function') {
            const check = await sock.onWhatsApp(waId);
            if (Array.isArray(check) && check.length > 0 && check[0]?.exists === false) {
                hasWhatsApp = false;
            } else if (Array.isArray(check) && check.length === 0) {
                hasWhatsApp = false;
            }
        }
    } catch (e) {
        console.warn('⚠️ تعذر فحص واتساب الزبون:', e.message);
    }

    if (!hasWhatsApp) {
        const smsText = buildSmsConfirmationMessage(order, getStoreName(), confirmUrl);
        const smsRes = await sendCustomerSMS(order.phone, smsText);

        order.noWhatsApp = true;
        order.smsSent = Boolean(smsRes.ok);
        order.confirmAttempts = (Number(order.confirmAttempts) || 0) + 1;
        order.lastConfirmSentAt = new Date().toISOString();
        order.updatedAt = order.lastConfirmSentAt;
        order.history = [
            ...(order.history || []),
            {
                at: order.lastConfirmSentAt,
                event: smsRes.ok
                    ? 'الزبون لا يملك واتساب — تم إرسال رسالة تأكيد عبر SMS'
                    : `الزبون لا يملك واتساب (تعذر SMS: ${smsRes.error || 'خطأ'})`
            }
        ];
        await db.upsert('shopify_orders', order);

        await sendToAdmins(
            `📵 *تنبيه: هذا الزبون ما عندوش واتساب!*\n\n👤 الزبون: *${order.customerName}* (${order.phone})\n📦 الطلب: *${order.shopifyOrderName || order.reference}*\n📍 ${order.wilaya} - ${order.commune}\n💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*\n\n${smsRes.ok ? '📩 *تم إرسال له رسالة تأكيد في الـ SMS بنجاح.*' : `⚠️ *تعذر إرسال الـ SMS:* ${smsRes.error || 'تحقق من خدمة SMS'}`}`
        ).catch(() => {});

        return { ok: false, noWhatsApp: true, smsSent: Boolean(smsRes.ok), error: 'الزبون لا يملك واتساب — تم الإرسال عبر SMS' };
    }

    const msgText = buildConfirmationMessage(order, getStoreName());
    await sendWhatsAppMessage(waId, msgText);
    const secondMsg = buildSecondConfirmButtonMessage(order, confirmUrl);
    await sendWhatsAppMessage(waId, secondMsg);

    order.noWhatsApp = false;
    order.confirmAttempts = (Number(order.confirmAttempts) || 0) + 1;
    order.lastConfirmSentAt = new Date().toISOString();
    order.updatedAt = new Date().toISOString();
    order.history = [...(order.history || []), { at: new Date().toISOString(), event: 'تم إرسال رسالة تأكيد واتساب + زر التأكيد للزبون' }];
    await db.upsert('shopify_orders', order);
    console.log(`📨 ✅ تم إرسال تأكيد واتساب (رسالتين) لطلبية ${order.shopifyOrderName} -> ${order.phone}`);
    return { ok: true };
}

async function dispatchOrderToDhd(order) {
    const result = await dhd.createDhdOrder(order, config, appSettings);
    if (result.ok) {
        order.confirmationStatus = 'sent_to_dhd';
        order.dhdTracking = result.tracking;
        order.dhdError = null;
        order.dhdSentAt = new Date().toISOString();
        order.updatedAt = new Date().toISOString();
        order.history = [...(order.history || []), { at: new Date().toISOString(), event: `تم تسجيلها في DHD Express (${result.tracking})` }];
        await db.upsert('shopify_orders', order);
        await deductStockForOrder(order);
        googleSheets.pushOrderToGoogleSheet(order, appSettings).catch(() => {});
        fulfillShopifyOrder(order, result.tracking, appSettings).catch(() => {});

        // إشعار الزبون برقم التتبع
        const waId = formatWhatsAppNumber(order.phone);
        const honor = getHonorific(order.customerName);
        if (waId && isConnected) {
            await sendWhatsAppMessage(
                waId,
                `✅ شكراً لتأكيدك ${honor} *${order.customerName}*!\n\nتم تسجيل طلبيتك رقم *${order.shopifyOrderName || order.reference}* لدى شركة *DHD Express*.\n📦 رقم التتبع: *${result.tracking}*\n💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*\n\nراح نبعثولك إشعار فور وصولها لولايتك وخروج الموزع، شكراً لك ${honor}! 💚`
            ).catch(() => {});
        }

        // تنبيه الأدمن
        await sendToAdmins(
            `✅ *طلبية مؤكدة ومسجلة في DHD!*\n\n🛒 الطلب: *${order.shopifyOrderName || order.reference}*\n📦 تتبع DHD: *${result.tracking}*\n👤 الزبون: *${order.customerName}* (${order.phone})\n📍 ${order.wilaya} - ${order.commune}\n💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*${order.confirmedBy ? `\n✍️ *أكّدها:* ${order.confirmedBy}` : ''}`
        ).catch(() => {});

        return { ok: true, tracking: result.tracking };
    }

    order.confirmationStatus = 'dhd_error';
    order.dhdError = result.error;
    order.updatedAt = new Date().toISOString();
    order.history = [...(order.history || []), { at: new Date().toISOString(), event: `فشل الإرسال لـ DHD: ${result.error}` }];
    await db.upsert('shopify_orders', order);

    await sendToAdmins(
        `❌ *فشل تسجيل طلبية مؤكدة في DHD*\n\n🛒 الطلب: *${order.shopifyOrderName || order.reference}*\n👤 الزبون: *${order.customerName}* (${order.phone})\n⚠️ السبب: ${result.error}\n\nتقدر تعاود إرسالها بضغطة واحدة من لوحة التحكم.`
    ).catch(() => {});

    return { ok: false, error: result.error };
}

const recentDuplicateAlerts = new Map();

function normalizeItemKeys(items) {
    return new Set((items || []).map((i) => String(i.productId || i.name || '').trim().toLowerCase()).filter(Boolean));
}

async function handleIncomingShopifyOrder(order, sendWaOverride = null) {
    const existing = await db.get('shopify_orders', order._id);
    if (existing) {
        existing.duplicateWarning = true;
        existing.duplicateOf = existing.shopifyOrderName || existing.reference;
        existing.duplicateHits = (existing.duplicateHits || 1) + 1;
        existing.updatedAt = new Date().toISOString();
        await db.upsert('shopify_orders', existing);

        const lastAlertAt = recentDuplicateAlerts.get(order._id) || 0;
        if (Date.now() - lastAlertAt > 15000) {
            recentDuplicateAlerts.set(order._id, Date.now());
            await sendToAdmins(
                `🚨 *تنبيه طلبية مكررة (نفس الآيدي والنيميرو)!*\n\n👤 الزبون: *${existing.customerName}* (${existing.phone})\n📦 الطلب: *${existing.shopifyOrderName || existing.reference}*\n💰 المبلغ: *${Math.round(Number(existing.totalAmount) || 0).toLocaleString()} دج*\n\n⚠️ هذا الزبون عاود نفس الطلبية بنفس الرقم والآيدي!`
            ).catch(() => {});
        }
        return { duplicate: true, order: existing };
    }

    const phoneNorm = db.normalizePhoneDigits(order.phone);
    const itemKeys = normalizeItemKeys(order.items);
    let dupMatch = null;
    let dupCount = 0;
    if (phoneNorm) {
        const allOrders = await db.list('shopify_orders');
        const matches = allOrders.filter((o) => {
            if (o.confirmationStatus === 'cancelled') return false;
            if (db.normalizePhoneDigits(o.phone) !== phoneNorm) return false;
            if (order.shopifyOrderId && o.shopifyOrderId && String(order.shopifyOrderId) === String(o.shopifyOrderId)) return true;
            const oKeys = normalizeItemKeys(o.items);
            for (const k of itemKeys) {
                if (oKeys.has(k)) return true;
            }
            return false;
        });
        if (matches.length > 0) {
            matches.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            dupMatch = matches[0];
            dupCount = matches.length;
            order.duplicateWarning = true;
            order.duplicateOf = dupMatch.shopifyOrderName || dupMatch.reference;
            order.duplicateCount = dupCount;
        }
    }

    const bl = await db.isBlacklisted(order.phone);
    if (bl) {
        order.blacklistWarning = true;
        order.blacklistCount = bl.returnCount;
    }

    await db.upsert('shopify_orders', order);
    googleSheets.pushOrderToGoogleSheet(order, appSettings).catch(() => {});

    const shouldSendWa = sendWaOverride !== null ? sendWaOverride : Boolean(appSettings.autoConfirmMessage);
    let waSent = false;
    let smsFallbackSent = false;
    if (shouldSendWa) {
        try {
            const res = await sendOrderConfirmationWhatsApp(order);
            waSent = Boolean(res.ok);
            smsFallbackSent = Boolean(res.noWhatsApp && res.smsSent);
        } catch (e) {
            console.error('⚠️ تعذر إرسال رسالة تأكيد شوبيفاي:', e.message);
        }
    }

    if (dupMatch) {
        const itemsText = (order.items || []).map((i) => `${i.name} ×${i.qty}`).join('، ');
        await sendToAdmins(
            `🚨 *تنبيه طلبية مكررة (نفس الرقم ونفس الطلبية)!*\n\n👤 الزبون: *${order.customerName}* (${order.phone})\n🆕 الطلب الجديد: *${order.shopifyOrderName || order.reference}*\n🔁 مطابق للطلب السابق: *${order.duplicateOf}*\n🛍️ المنتج: *${itemsText || '-'}*\n💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*\n\n⚠️ تحقق قبل الإرسال لـ DHD لتفادي إرسال طلبيتين لنفس الشخص!`
        ).catch(() => {});
    }

    const deliveryStatusLine = waSent
        ? '📨 تم إرسال رسالة التأكيد للزبون في الواتساب.'
        : (smsFallbackSent
            ? '📩 الزبون بدون واتساب — تم إرسال رسالة التأكيد عبر SMS.'
            : '⏳ بانتظار إرسال رسالة التأكيد.');

    await sendToAdmins(
        `🛒 *طلبية جديدة من شوبيفاي!*\n\n📦 الرقم: *${order.shopifyOrderName || order.reference}*\n👤 الزبون: *${order.customerName}* (${order.phone})\n📍 ${order.wilaya} - ${order.commune} (${order.stopDesk ? 'مكتب' : 'منزل'})\n💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*${bl ? `\n🚨 *انتبه! الزبون عندو ${bl.returnCount} روتور سابق!*` : ''}${dupMatch ? `\n🔁 *تنبيه: طلبية مكررة مطابقة لـ ${order.duplicateOf}*` : ''}\n${deliveryStatusLine}`
    ).catch(() => {});

    return { duplicate: false, duplicateWarning: Boolean(dupMatch), order, waSent, smsFallbackSent };
}

function scheduleDraftFollowUpChecks(draftId) {
    if (!draftId) return;
    setTimeout(() => { processDueDraftOrders().catch(() => {}); }, 10 * 60 * 1000 + 2000);
}

async function processDueDraftOrders() {
    try {
        const allOrders = await db.list('shopify_orders');
        const now = Date.now();
        const dueDrafts = allOrders.filter((ord) =>
            ord &&
            ord.confirmationStatus === 'draft_pending' &&
            !ord.lastConfirmSentAt &&
            !ord.draftFollowUpSentAt &&
            ord.phone &&
            (now - new Date(ord.createdAt || ord.updatedAt || now).getTime()) >= 10 * 60 * 1000
        );
        for (const ord of dueDrafts) {
            const phoneNorm = db.normalizePhoneDigits(ord.phone);
            const draftTs = new Date(ord.createdAt || 0).getTime();
            const completedReal = phoneNorm && allOrders.find((o) =>
                !o.isDraft &&
                db.normalizePhoneDigits(o.phone) === phoneNorm &&
                new Date(o.createdAt || 0).getTime() >= draftTs - 5 * 60 * 1000
            );
            if (completedReal) {
                ord.confirmationStatus = 'cancelled';
                ord.note = [ord.note, 'أكمل الزبون الطلبية الحقيقية خلال 10 دقائق'].filter(Boolean).join(' | ');
                ord.updatedAt = new Date().toISOString();
                await db.upsert('shopify_orders', ord);
                continue;
            }
            let followSent = false;
            if (appSettings.autoRecoverDrafts !== false && isConnected) {
                const waId = formatWhatsAppNumber(ord.phone);
                if (waId) {
                    try {
                        await sendWhatsAppMessage(waId, buildDraftRecoveryMessage(ord, getStoreName()));
                        followSent = true;
                        ord.lastConfirmSentAt = new Date().toISOString();
                        ord.draftFollowUpSentAt = ord.lastConfirmSentAt;
                        ord.history = [...(ord.history || []), { at: ord.lastConfirmSentAt, event: 'تم إرسال رسالة تأكيد Draft للزبون بعد مرور 10 دقائق بدون تأكيد' }];
                        await db.upsert('shopify_orders', ord);
                    } catch (e) {}
                }
            }
            if (!ord.draftAdminAlertedAt) {
                ord.draftAdminAlertedAt = new Date().toISOString();
                await db.upsert('shopify_orders', ord);
                await sendToAdmins(
                    `📝 *Draft — مرّت 10 دقائق والزبون لم يكمل الطلبية*\n\n📦 الرقم: *${ord.shopifyOrderName || ord.reference}*\n👤 الزبون: *${ord.customerName}* (${ord.phone || 'بدون رقم'})\n📍 ${ord.wilaya} - ${ord.commune}\n💰 المبلغ: *${Math.round(Number(ord.totalAmount) || 0).toLocaleString()} دج*\n${followSent ? '📨 تم إرسال رسالة تأكيد الطلبية للزبون الآن (بعد 10 دقائق).' : '⏳ بانتظار المراجعة أو الاتصال بالزبون.'}`
                ).catch(() => {});
            }
        }
    } catch (e) {
        console.error('⚠️ خطأ في فحص Draft المجدولة:', e.message);
    }
}

async function handleIncomingDraftOrder(draftPayload) {
    if (!draftPayload || draftPayload.status === 'completed' || draftPayload.completed_at) {
        return { skipped: true };
    }
    const draftOrder = parseShopifyDraftOrder(draftPayload, appSettings);
    const existing = await db.get('shopify_orders', draftOrder._id);
    if (existing) {
        // إذا وصل تحديث (draft_orders/update أو checkouts/update) فيه رقم الهاتف أو العنوان بعد ما كان فارغاً
        const gotNewPhone = !existing.phone && draftOrder.phone;
        if (!gotNewPhone) return { duplicate: true, order: existing };
        existing.customerName = draftOrder.customerName || existing.customerName;
        existing.phone = draftOrder.phone;
        existing.wilayaId = draftOrder.wilayaId;
        existing.wilaya = draftOrder.wilaya;
        existing.commune = draftOrder.commune;
        existing.adresse = draftOrder.adresse;
        existing.items = draftOrder.items?.length ? draftOrder.items : existing.items;
        existing.totalAmount = draftOrder.totalAmount || existing.totalAmount;
        existing.updatedAt = new Date().toISOString();
        await db.upsert('shopify_orders', existing);
        if (existing.phone && !existing.lastConfirmSentAt) {
            scheduleDraftFollowUpChecks(existing._id);
        }
        return { ok: true, updated: true, order: existing };
    }

    const phoneNorm = db.normalizePhoneDigits(draftOrder.phone);
    if (phoneNorm) {
        const all = await db.list('shopify_orders');
        const alreadyReal = all.find((o) => !o.isDraft && db.normalizePhoneDigits(o.phone) === phoneNorm && Math.abs(Date.now() - new Date(o.createdAt || 0).getTime()) < 30 * 60 * 1000);
        if (alreadyReal) return { skipped: true, reason: 'already_ordered' };
    }

    await db.upsert('shopify_orders', draftOrder);
    googleSheets.pushOrderToGoogleSheet(draftOrder, appSettings).catch(() => {});

    // لا نرسل أي رسالة فوراً — ننتظر 10 دقائق كاملة ثم نتحقق إذا لم يؤكد الزبون
    if (draftOrder.phone) {
        scheduleDraftFollowUpChecks(draftOrder._id);
    }

    return { ok: true, order: draftOrder, waSent: false, delayedMinutes: 10 };
}

// ===== مصادقة لوحة التحكم وصلاحيات الفريق =====
function hashStaffPassword(pw) {
    return crypto.createHmac('sha256', SESSION_SECRET).update(`staff_pw:${String(pw || '')}`).digest('hex');
}

function makeSessionToken(password, role = 'admin', userId = 'admin') {
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(`bz_auth:${password}:${role}:${userId}`).digest('hex');
    return `${role}|${userId}|${sig}`;
}

function parseCookies(req) {
    const raw = req.headers.cookie || '';
    const out = {};
    raw.split(';').forEach((part) => {
        const idx = part.indexOf('=');
        if (idx > 0) {
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            out[k] = decodeURIComponent(v);
        }
    });
    return out;
}

function getAdminNameByPhone(phoneNorm) {
    const admins = getAdminPhones().map((p) => db.normalizePhoneDigits(p)).filter(Boolean);
    const p1 = appSettings.partner1Name || 'زينو بوزكري';
    const p2 = appSettings.partner2Name || 'مصطفى إبراهيمي';
    if (admins[0] && phoneNorm === admins[0]) return p1;
    if (admins[1] && phoneNorm === admins[1]) return p2;
    if (phoneNorm === '213772744137') return p1;
    if (phoneNorm === '213666473014') return p2;
    return p1;
}

function getActorName(req, sessionUser) {
    const rawHeader = req?.headers?.['x-actor-name'];
    if (rawHeader) {
        try {
            const decoded = decodeURIComponent(String(rawHeader)).trim();
            if (decoded) return decoded;
        } catch (e) {}
    }
    return sessionUser?.name || appSettings.partner1Name || 'زينو بوزكري';
}

function getSessionUser(req) {
    const pw = getDashboardPassword();
    if (!pw) return { role: 'admin', name: appSettings.partner1Name || 'زينو بوزكري' };
    const cookies = parseCookies(req);
    const token = cookies.bz_session || '';
    if (!token) return null;

    const parts = token.split('|');
    if (parts.length === 3) {
        const [role, userId] = parts;
        if (role === 'admin') {
            const expected = makeSessionToken(pw, 'admin', 'admin');
            try {
                const a = Buffer.from(token, 'utf8');
                const b = Buffer.from(expected, 'utf8');
                if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { role: 'admin', name: appSettings.partner1Name || 'زينو بوزكري' };
            } catch (e) {}
        } else if (role === 'confirm_only' || role === 'staff') {
            const staff = (appSettings.staffUsers || []).find((u) => u._id === userId);
            if (staff) {
                const expected = makeSessionToken(staff.passwordHash, staff.role || 'confirm_only', staff._id);
                try {
                    const a = Buffer.from(token, 'utf8');
                    const b = Buffer.from(expected, 'utf8');
                    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
                        return { role: staff.role || 'confirm_only', name: staff.username || 'موظف' };
                    }
                } catch (e) {}
            }
        }
    }
    const legacy = crypto.createHmac('sha256', SESSION_SECRET).update(`bz_auth:${pw}`).digest('hex');
    try {
        const a = Buffer.from(token, 'utf8');
        const b = Buffer.from(legacy, 'utf8');
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { role: 'admin', name: appSettings.partner1Name || 'زينو بوزكري' };
    } catch (e) {}
    return null;
}

function isAuthenticated(req) {
    return Boolean(getSessionUser(req));
}

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('Payload too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function sendJson(res, status, data, extraHeaders = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
    res.end(JSON.stringify(data));
}

function serveStatic(res, fileName, contentType) {
    const filePath = path.join(PUBLIC_DIR, fileName);
    if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(fs.readFileSync(filePath));
}

function renderQrPage() {
    if (currentPairingCode || currentQrDataUrl) {
        return `
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="refresh" content="20">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>BZ STORE — ربط الواتساب</title>
                <style>
                    body { font-family: system-ui, sans-serif; text-align: center; background: #080f1c; color: #fff; padding: 30px; }
                    .card { background: #132038; border: 1px solid rgba(148,163,184,.2); display: inline-block; padding: 30px; border-radius: 20px; max-width: 480px; width: 100%; }
                    .code-box { background: #080f1c; border: 2px solid #22c55e; color: #22c55e; font-size: 36px; font-weight: bold; letter-spacing: 8px; padding: 14px 20px; border-radius: 12px; margin: 18px 0; }
                    img { width: 260px; height: 260px; background: white; padding: 12px; border-radius: 12px; margin-top: 12px; }
                    h1 { color: #22c55e; margin: 0 0 8px; }
                    .step { background: #192a47; padding: 10px 14px; margin: 8px 0; border-radius: 8px; text-align: right; font-size: 14px; }
                    a.btn { display: inline-block; margin-top: 18px; background: #22c55e; color: #052e16; padding: 10px 20px; border-radius: 10px; font-weight: 700; text-decoration: none; }
                </style>
            </head>
            <body>
                <div class="card">
                    <h1>🔑 ربط الواتساب (${config.my_phone_number})</h1>
                    ${currentPairingCode ? `
                        <p><b>كود الربط بالأرقام:</b></p>
                        <div class="code-box">${currentPairingCode}</div>
                        <div class="step">1️⃣ من تطبيق الواتساب: <b>الأجهزة المرتبطة</b></div>
                        <div class="step">2️⃣ اضغط <b>ربط جهاز</b> ثم <b>الربط برقم الهاتف</b></div>
                        <div class="step">3️⃣ اكتب الكود أعلاه</div>
                    ` : ''}
                    ${currentQrDataUrl ? `
                        <hr style="border-color:#334155; margin:20px 0;">
                        <p>أو امسح رمز الـ QR بالكاميرا:</p>
                        <img src="${currentQrDataUrl}" alt="WhatsApp QR Code">
                    ` : ''}
                    <div><a class="btn" href="/">← العودة إلى لوحة التحكم</a></div>
                </div>
            </body>
            </html>
        `;
    }
    if (isConnected) {
        return `
            <!DOCTYPE html>
            <html lang="ar" dir="rtl">
            <head><meta charset="UTF-8"><title>واتساب متصل</title>
            <style>body{font-family:system-ui,sans-serif;text-align:center;background:#080f1c;color:#fff;padding:50px}.card{background:#132038;display:inline-block;padding:36px;border-radius:16px}h1{color:#22c55e}a{display:inline-block;margin-top:16px;background:#22c55e;color:#052e16;padding:10px 22px;border-radius:10px;font-weight:700;text-decoration:none}</style></head>
            <body><div class="card"><h1>✅ الواتساب متصل بنجاح (${config.my_phone_number})</h1><p>النظام يعمل أونلاين 24/7.</p><a href="/">دخول إلى لوحة التحكم</a></div></body></html>
        `;
    }
    return `
        <!DOCTYPE html>
        <html lang="ar" dir="rtl">
        <head><meta charset="UTF-8"><meta http-equiv="refresh" content="4"><title>جاري التشغيل...</title>
        <style>body{font-family:system-ui,sans-serif;text-align:center;background:#080f1c;color:#fff;padding:50px}.card{background:#132038;display:inline-block;padding:36px;border-radius:16px}h1{color:#f59e0b}</style></head>
        <body><div class="card"><h1>⏳ جاري تشغيل الواتساب وتوليد QR...</h1><p>الصفحة تتحدث تلقائياً كل 4 ثواني.</p></div></body></html>
    `;
}

async function logActivity(actor, action, details = '') {
    try {
        await db.upsert('activity_logs', {
            _id: db.genId('act'),
            actor: String(actor || 'الإدارة'),
            action: String(action || ''),
            details: String(details || ''),
            at: new Date().toISOString()
        });
    } catch (e) {}
}

async function runAutoFollowUpCycle() {
    if (!appSettings.autoFollowUp || !isConnected) return 0;
    const delayMs = Math.max(15, Number(appSettings.followUpDelayMinutes) || 120) * 60 * 1000;
    const now = Date.now();
    const shOrders = await db.list('shopify_orders');
    let sent = 0;
    for (const o of shOrders) {
        if (o.confirmationStatus !== 'pending_confirmation' || o.followUpSentAt) continue;
        const baseTs = new Date(o.lastConfirmSentAt || o.createdAt || 0).getTime();
        if (!baseTs || (now - baseTs) < delayMs) continue;
        const waId = formatWhatsAppNumber(o.phone);
        if (!waId) continue;
        if (!o.confirmToken) {
            o.confirmToken = crypto.randomBytes(8).toString('hex');
        }
        const confirmUrl = `${getPublicBaseUrl()}/confirm/${o.confirmToken}`;
        const honor = getHonorific(o.customerName);
        const reminderMsg =
`مرحباً ${honor} *${o.customerName}* 👋

تذكير لطيف بخصوص طلبيتك رقم *${o.shopifyOrderName || o.reference}* من متجر *${getStoreName()}* (${(o.items || []).map((i) => i.name).join('، ')} — *${Math.round(Number(o.totalAmount) || 0).toLocaleString()} دج*).

مازال ما وصلناش تأكيدك، اضغط لتأكيد الطلبية وإرسالها مباشرة:
👉 ${confirmUrl}
أو أرسل رقم *1* أو كلمة *نعم* هنا في الواتساب، شكراً لك ${honor}! 💚`;
        try {
            if (!o.noWhatsApp) {
                await sendWhatsAppMessage(waId, reminderMsg).catch(() => {});
            }
            const smsMsg = buildSmsConfirmationMessage(o, getStoreName(), confirmUrl);
            const smsRes = await sendCustomerSMS(o.phone, smsMsg);

            o.followUpSentAt = new Date().toISOString();
            if (smsRes.ok) o.smsSent = true;
            o.confirmAttempts = (Number(o.confirmAttempts) || 0) + 1;
            o.updatedAt = o.followUpSentAt;
            o.history = [
                ...(o.history || []),
                { at: o.followUpSentAt, event: smsRes.ok ? 'تذكير تلقائي بالواتساب + SMS لعدم الرد' : 'تم إرسال تذكير تلقائي بالواتساب' }
            ];
            await db.upsert('shopify_orders', o);
            sent++;
        } catch (e) {}
    }
    if (sent > 0) console.log(`⏰ ✅ تم إرسال ${sent} تذكير تلقائي (واتساب + SMS) لطلبيات معلّقة`);
    return sent;
}

async function buildDashboardPayload(sessionUser = { role: 'admin', name: 'الأدمن' }) {
    const isStaffOnly = sessionUser && (sessionUser.role === 'confirm_only' || sessionUser.role === 'tracking_only');
    const [shopifyOrders, inventory, stockMovements, expenses, capitalLogs, dhdSettlements, adCampaigns, blacklist, activityLogs, partnerLedger, productResearchList, suppliers, workers, workerLogs, socialPosts, customerReviews, monthlyClosings] = await Promise.all([
        db.list('shopify_orders'),
        db.list('inventory'),
        db.list('stock_movements'),
        db.list('expenses'),
        db.list('capital_logs'),
        db.list('dhd_settlements'),
        db.list('ad_campaigns'),
        db.list('blacklist'),
        db.list('activity_logs'),
        db.list('partner_ledger'),
        db.list('product_research'),
        db.list('suppliers'),
        db.list('workers'),
        db.list('worker_logs'),
        db.list('social_posts'),
        db.list('customer_reviews'),
        db.list('monthly_closings')
    ]);

    const summary = computeFinancialSummary({
        dhdOrders: cachedOrders,
        shopifyOrders,
        inventory,
        expenses,
        capitalLogs,
        dhdSettlements,
        adCampaigns,
        partnerLedger,
        suppliers,
        settings: appSettings,
        lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
    });

    const dhdOrders = cachedOrders.map((o) => {
        const norm = dhd.normalizeDhdStatus(o);
        const desk = o.desk_details || {};
        const trInfo = dhd.getCachedTrackingInfo(norm.tracking) || {};
        const deskLookup = dhd.getDeskInfoForOrder(norm.wilayaId, norm.wilayaName, trInfo.currentStation || desk.hub_name || '', o.commune || norm.address);
        const officeName = desk.hub_name || desk.name || trInfo.currentStation || deskLookup?.officeName || (norm.wilayaName ? `مكتب DHD - ${norm.wilayaName}` : '');
        const officePhone = desk.hub_location_phone || deskLookup?.officePhone || '';
        return {
            ...o,
            norm,
            driverName: o.driver_name || o.livreur || o.livreur_name || trInfo.driverName || '',
            driverPhone: o.driver_phone || o.livreur_phone || o.phone_livreur || trInfo.driverPhone || '',
            officeName,
            officePhone,
            officeAddress: desk.hub_location_adresse || deskLookup?.officeAddress || '',
            officeMap: desk.hub_location_map || deskLookup?.officeMap || ''
        };
    });

    const dhdByTrack = new Map();
    for (const d of dhdOrders) {
        if (d.norm?.tracking) dhdByTrack.set(String(d.norm.tracking).trim(), d);
        if (d.reference) dhdByTrack.set(String(d.reference).trim(), d);
    }
    const enrichedShopifyOrders = shopifyOrders.map((so) => {
        const tr = String(so.dhdTracking || '').trim();
        const ref = String(so.reference || so.shopifyOrderName || '').trim();
        const dMatch = (tr && dhdByTrack.get(tr)) || (ref && dhdByTrack.get(ref)) || null;
        if (!dMatch) return so;
        return {
            ...so,
            dhdLive: {
                key: dMatch.norm.key,
                labelAr: dMatch.norm.labelAr,
                rawStatus: dMatch.norm.rawStatus,
                color: dMatch.norm.color,
                isInDelivery: dMatch.norm.isInDelivery,
                isTentative: dMatch.norm.isTentative,
                isDelivered: dMatch.norm.isDelivered,
                isReturn: dMatch.norm.isReturn,
                driverName: dMatch.driverName || '',
                driverPhone: dMatch.driverPhone || '',
                officeName: dMatch.officeName || '',
                officePhone: dMatch.officePhone || '',
                updatedAt: dMatch.norm.updatedAt || ''
            }
        };
    });

    const dbSt = db.getStatus();
    const safeSettings = {
        storeName: appSettings.storeName || 'BZ STORE',
        storeUrl: getStoreUrl(),
        adminPhones: getAdminPhones(),
        lowStockThreshold: appSettings.lowStockThreshold ?? 5,
        defaultWilayaFee: appSettings.defaultWilayaFee ?? 600,
        autoConfirmMessage: Boolean(appSettings.autoConfirmMessage),
        autoSendToDhdOnConfirm: Boolean(appSettings.autoSendToDhdOnConfirm),
        autoFollowUp: appSettings.autoFollowUp !== false,
        followUpDelayMinutes: appSettings.followUpDelayMinutes ?? 120,
        partner1Name: appSettings.partner1Name || 'زينو بوزكري',
        partner1Share: appSettings.partner1Share ?? 50,
        partner2Name: appSettings.partner2Name || 'مصطفى إبراهيمي',
        partner2Share: appSettings.partner2Share ?? 50,
        metaAdAccountId: appSettings.metaAdAccountId || '',
        metaCurrencyRate: appSettings.metaCurrencyRate ?? 245,
        metaAutoReply: appSettings.metaAutoReply !== false,
        metaAutoCommentReply: appSettings.metaAutoCommentReply !== false,
        facebookPageId: appSettings.facebookPageId || '',
        instagramBusinessId: appSettings.instagramBusinessId || '',
        autoSocialPublish: Boolean(appSettings.autoSocialPublish),
        socialPublishTime: appSettings.socialPublishTime || '18:00',
        workAlarmEnabled: appSettings.workAlarmEnabled !== false,
        adminWorkAlarmTime: appSettings.adminWorkAlarmTime || '09:00',
        staffWorkAlarmTime: appSettings.staffWorkAlarmTime || '10:00',
        smtpHost: isStaffOnly ? '' : (appSettings.smtpHost || ''),
        smtpPort: appSettings.smtpPort || 465,
        smtpUser: isStaffOnly ? '' : (appSettings.smtpUser || ''),
        smtpConfigured: Boolean((process.env.SMTP_USER && process.env.SMTP_PASS) || (appSettings.smtpUser && appSettings.smtpPass) || process.env.RESEND_API_KEY || appSettings.resendApiKey),
        commissionPerDelivered: appSettings.commissionPerDelivered ?? 100,
        vapiConfigured: Boolean(process.env.VAPI_API_KEY || appSettings.vapiApiKey),
        twilioConfigured: Boolean(process.env.TWILIO_ACCOUNT_SID || appSettings.twilioAccountSid),
        metaAdsConfigured: Boolean(metaAds.getMetaAdsToken(appSettings, config)),
        googleSheetWebhookUrl: isStaffOnly ? '' : (appSettings.googleSheetWebhookUrl || ''),
        googleSheetAutoSync: Boolean(appSettings.googleSheetAutoSync),
        googleSheetConfigured: Boolean(appSettings.googleSheetWebhookUrl),
        googleAppsScriptTemplate: isStaffOnly ? '' : googleSheets.getAppsScriptTemplate(),
        shopifyStoreDomain: isStaffOnly ? '' : (appSettings.shopifyStoreDomain || 'bz-store-8167.myshopify.com'),
        shopifyAdminConfigured: Boolean(appSettings.shopifyAdminToken || process.env.SHOPIFY_ADMIN_TOKEN),
        autoRecoverDrafts: appSettings.autoRecoverDrafts !== false,
        telegramBotConfigured: Boolean(telegramBot.getTelegramToken(appSettings, config)),
        elevenlabsVoiceId: appSettings.elevenlabsVoiceId || 'pNInz6obpgDQGcFmaJgB',
        autoVoiceTracking: appSettings.autoVoiceTracking !== false,
        elevenlabsConfigured: Boolean(process.env.ELEVENLABS_API_KEY || appSettings.elevenlabsApiKey || config.elevenlabs_api_key),
        telegramNightlyHour: appSettings.telegramNightlyHour || '23:00',
        monthlyProfitGoal: appSettings.monthlyProfitGoal ?? 100000,
        maxCampaignCpaAlert: appSettings.maxCampaignCpaAlert ?? 1200,
        maxReturnRateAlert: appSettings.maxReturnRateAlert ?? 30,
        syncTelegramToFinance: appSettings.syncTelegramToFinance !== false,
        staffUsers: isStaffOnly ? [] : (appSettings.staffUsers || []).map((u) => ({ _id: u._id, username: u.username, email: u.email || '', role: u.role || 'confirm_only', emailVerified: Boolean(u.emailVerified), createdAt: u.createdAt }))
    };

    const sortedActivity = activityLogs
        .slice()
        .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0))
        .slice(0, 50);

    const sortedPartnerLedger = partnerLedger
        .slice()
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const partnerLedgerSummary = telegramBot.computePartnerLedgerSummary(sortedPartnerLedger, appSettings);

    const returnResellMatches = computeReturnResellMatches({ dhdOrders: cachedOrders, shopifyOrders });

    return {
        userRole: sessionUser?.role || 'admin',
        userName: sessionUser?.name || 'الأدمن',
        status: {
            whatsappConnected: isConnected,
            phone: config.my_phone_number,
            dbMode: dbSt.mode,
            dbConnected: dbSt.connected,
            dhdConfigured: Boolean(process.env.DHD_API_TOKEN || config.dhd_api_token),
            wilayasLoaded: dhd.getWilayas().length,
            geminiConfigured: Boolean(process.env.GEMINI_API_KEY || config.gemini_api_key),
            smsConfigured: Boolean(process.env.TRACCAR_SMS_TOKEN || config.traccar_sms_token),
            metaConfigured: Boolean(process.env.META_PAGE_TOKEN || appSettings.metaPageToken || config.meta_page_token),
            shopifySecretConfigured: Boolean(process.env.SHOPIFY_WEBHOOK_SECRET),
            authEnabled: Boolean(getDashboardPassword()),
            sessionSecretFromEnv,
            uptimeSeconds: Math.floor((Date.now() - serverStartedAt) / 1000)
        },
        settings: safeSettings,
        summary: isStaffOnly ? {
            revenue: { delivered: 0, collected: 0, pendingDhdCash: 0, inTransit: 0 },
            costs: { deliveryFees: 0, returnFees: 0, cogs: 0, operatingExpenses: 0, supplierPurchases: 0, expensesByCategory: {}, unmatchedCostOrders: 0 },
            profit: { gross: 0, net: 0 },
            cashbox: { balance: 0, capitalIn: 0, manualCashIn: 0, withdrawals: 0 },
            inventory: summary.inventory,
            orders: summary.orders,
            shopify: summary.shopify
        } : summary,
        shopifyOrders: enrichedShopifyOrders,
        dhdOrders,
        returnResellMatches,
        inventory: isStaffOnly ? [] : inventory,
        stockMovements: isStaffOnly ? [] : stockMovements,
        expenses: isStaffOnly ? [] : expenses,
        capitalLogs: isStaffOnly ? [] : capitalLogs,
        dhdSettlements: isStaffOnly ? [] : dhdSettlements,
        adCampaigns: isStaffOnly ? [] : adCampaigns,
        blacklist,
        activityLogs: isStaffOnly ? [] : sortedActivity,
        partnerLedger: isStaffOnly ? [] : sortedPartnerLedger,
        partnerLedgerSummary: isStaffOnly ? null : partnerLedgerSummary,
        productResearch: isStaffOnly ? [] : productResearchList.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
        suppliers: isStaffOnly ? [] : suppliers.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
        workers: isStaffOnly ? [] : workers.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
        workerLogs: isStaffOnly ? [] : workerLogs.slice().sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0)),
        socialPosts: isStaffOnly ? [] : socialPosts.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
        customerReviews: isStaffOnly ? [] : customerReviews.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
        monthlyClosings: isStaffOnly ? [] : monthlyClosings.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    };
}

function csvCell(v) {
    const s = String(v ?? '').replace(/"/g, '""');
    return `"${s}"`;
}

// ===== سيرفر الويب والـ APIs والـ Webhooks =====
const PORT = process.env.PORT || 3000;
const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    try {
        // 🩺 فحص صحة السيرفر (لـ Render Keep-Alive)
        if (pathname === '/health') {
            return sendJson(res, 200, { ok: true, whatsapp: isConnected, db: db.getStatus().mode });
        }

        // 🔗 Shopify Webhook (orders/create) — يتطلب raw Buffer للتحقق من HMAC
        if (pathname === '/webhooks/shopify/orders-create' && req.method === 'POST') {
            const rawBody = await readRawBody(req);
            const secret = process.env.SHOPIFY_WEBHOOK_SECRET || '';
            const hmacHeader = req.headers['x-shopify-hmac-sha256'];
            const check = verifyShopifyHmac(rawBody, hmacHeader, secret);
            if (!check.ok) {
                console.warn('⚠️ رفض Webhook Shopify بسبب فشل توقيع HMAC');
                res.writeHead(401);
                return res.end('Invalid HMAC');
            }
            // نرد على Shopify بسرعة (< 5 ثواني)
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('OK');

            try {
                const payload = JSON.parse(rawBody.toString('utf8'));
                const parsedOrder = parseShopifyOrder(payload, appSettings);
                await handleIncomingShopifyOrder(parsedOrder);
            } catch (e) {
                console.error('❌ خطأ معالجة طلبية Shopify:', e.message);
            }
            return;
        }

        // 📝 Shopify Webhook (draft_orders/create, draft_orders/update, checkouts/create, checkouts/update)
        if ((pathname === '/webhooks/shopify/draft-orders' || pathname === '/webhooks/shopify/checkouts') && req.method === 'POST') {
            const rawBody = await readRawBody(req);
            const secret = process.env.SHOPIFY_WEBHOOK_SECRET || '';
            const hmacHeader = req.headers['x-shopify-hmac-sha256'];
            const check = verifyShopifyHmac(rawBody, hmacHeader, secret);
            if (!check.ok) {
                res.writeHead(401);
                return res.end('Invalid HMAC');
            }
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('OK');
            try {
                const payload = JSON.parse(rawBody.toString('utf8'));
                await handleIncomingDraftOrder(payload);
            } catch (e) {
                console.error('❌ خطأ معالجة Draft Order:', e.message);
            }
            return;
        }

        // 🤖 Telegram Webhook لبوت "شراكة عمل"
        if (pathname === '/webhooks/telegram' && req.method === 'POST') {
            const rawBody = await readRawBody(req);
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('OK');
            try {
                const update = JSON.parse(rawBody.toString('utf8'));
                const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
                await telegramBot.handleTelegramUpdate(update, {
                    appSettings,
                    config,
                    geminiKey,
                    saveSettingsFn: async (patch) => {
                        appSettings = await db.saveSettings(patch);
                        return appSettings;
                    }
                });
            } catch (e) {
                console.error('⚠️ خطأ Telegram Webhook:', e.message);
            }
            return;
        }

// 🛍️ #16 تحويل رسائل وتعليقات فيسبوك/إنستغرام إلى طلبيات أوتوماتيكياً
async function tryCreateOrderFromMetaText(text, source = 'messenger_dm', senderId = '') {
    const clean = String(text || '').trim();
    const phoneMatch = clean.match(/(?:\+?213|0)[\s.-]*([567](?:[\s.-]*\d){8})/);
    if (!phoneMatch) return null;
    const phone = dhd.cleanLocalPhone(phoneMatch[0]);
    if (!/^0[567]\d{8}$/.test(phone)) return null;

    // تجنب التكرار إذا أرسل نفس الرقم خلال 15 دقيقة
    const all = await db.list('shopify_orders');
    const norm = db.normalizePhoneDigits(phone);
    const dup = all.find((o) => db.normalizePhoneDigits(o.phone) === norm && (Date.now() - new Date(o.createdAt || 0).getTime()) < 15 * 60 * 1000);
    if (dup) return dup;

    let parsed = null;
    const geminiKey = process.env.GEMINI_API_KEY || appSettings.geminiApiKey || config.gemini_api_key;
    if (geminiKey) {
        try {
            const prompt = `استخرج بيانات الطلبية من رسالة الزبون الجزائرية التالية بصيغة JSON فقط:
{"customerName":"","wilaya":"","commune":"","productName":"","qty":1,"note":""}
الرسالة: "${clean}"`;
            const aiRes = await axios.post(
                `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`,
                { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } },
                { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 10000 }
            );
            const raw = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
            const m = raw.match(/\{[\s\S]*\}/);
            if (m) parsed = JSON.parse(m[0]);
        } catch (e) {}
    }

    const inv = await db.list('inventory');
    const prodSearch = String(parsed?.productName || clean).toLowerCase();
    const matchedProd = inv.find((p) => p.name && prodSearch.includes(p.name.toLowerCase())) || inv[0] || null;
    const qty = Math.max(1, Number(parsed?.qty) || 1);
    const { wilayaId, wilayaName, commune } = dhd.resolveWilayaAndCommune(parsed?.wilaya || clean, parsed?.commune || '', clean);
    const totalAmount = matchedProd ? Math.round((Number(matchedProd.sellPrice) || 0) * qty) : 0;

    const order = {
        _id: db.genId('sh'),
        shopifyOrderId: `meta_${Date.now()}`,
        shopifyOrderName: `#META-${String(Date.now()).slice(-4)}`,
        reference: `META-${String(Date.now()).slice(-5)}`,
        customerName: String(parsed?.customerName || 'زبون فيسبوك/إنستغرام').trim(),
        phone,
        wilayaId,
        wilaya: wilayaName,
        commune: commune || wilayaName,
        adresse: clean.slice(0, 120),
        stopDesk: Boolean(appSettings.defaultStopDesk),
        items: [{ name: matchedProd ? matchedProd.name : (parsed?.productName || 'طلبية من الصفحة'), qty, price: totalAmount }],
        totalAmount,
        confirmationStatus: 'confirmed',
        confirmedBy: source === 'instagram_dm' ? 'إنستغرام (تلقائي)' : 'ماسنجر (تلقائي)',
        confirmToken: crypto.randomBytes(10).toString('hex'),
        source,
        metaSenderId: String(senderId || ''),
        note: String(parsed?.note || `طلبية واردة من ${source === 'instagram_dm' ? 'إنستغرام' : 'فيسبوك'}`).trim(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        history: [{ at: new Date().toISOString(), event: `إنشاء طلبية تلقائياً من ${source}: "${clean.slice(0, 60)}"` }]
    };
    await db.upsert('shopify_orders', order);
    await logActivity('Meta Auto-Order', `طلبية تلقائية من ${source}`, `${order.customerName} (${order.phone})`);
    await sendAdminAlert(
        `🛍️ *طلبية جديدة تلقائية من ${source === 'instagram_dm' ? 'إنستغرام' : 'فيسبوك'}!*\n\n📦 الرقم: *${order.shopifyOrderName}*\n👤 الزبون: *${order.customerName}* (${order.phone})\n📍 ${order.wilaya} - ${order.commune}\n🛍️ المنتج: *${order.items[0].name}*\n💰 المبلغ: *${totalAmount.toLocaleString()} دج*\n\n✅ دخلت مباشرة لقسم *الطلبيات المؤكدة* وجاهزة للإرسال لـ DHD.`
    ).catch(() => {});
    return order;
}

async function generateMetaCustomerReply(userText, isComment = false) {
    const cleanText = String(userText || '').trim();
    const lower = cleanText.toLowerCase();
    const storeName = getStoreName();
    const storeUrl = getStoreUrl();
    const orderIntentRe = /كيف\s*(نقوم|ندير|نطلب|نكوموندي|نبعث)|كيفاش\s*(نطلب|نكوموندي|ندير|نشري)|حاب\s*(نطلب|نشري|نكوموندي)|نحب\s*(نطلب|نشري)|أريد\s*(الطلب|الشراء)|بغيت\s*(نطلب|نشري)|comment\s*commander|je\s*veux\s*commander/i;
    const isOrderIntent = orderIntentRe.test(cleanText);

    const privateOrderGuide =
`مرحباً بك في متجر *${storeName}*! 💚

للقيام بطلبية بسهولة، أرسل لنا هنا في الخاص المعلومات التالية:
1️⃣ *الاسم الكامل*
2️⃣ *رقم الهاتف*
3️⃣ *الولاية والبلدية*
4️⃣ *اسم المنتج والكمية*

${storeUrl ? `أو اطلب مباشرة من متجرنا:\n${storeUrl}\n` : ''}🚚 التوصيل متوفر لجميع الولايات عبر *DHD Express* والدفع عند الاستلام!`;

    if (isOrderIntent) {
        return {
            isOrderIntent: true,
            reply: isComment
                ? `مرحباً بك في ${storeName}! 💚 بعثنالك طريقة الطلب في الخاص (الرسائل)، تقدر تبعثلنا معلوماتك تماك ونأكدولك طلبيتك فوراً! 📩`
                : privateOrderGuide,
            privateReply: privateOrderGuide
        };
    }

    const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
    if (geminiKey) {
        try {
            const inv = await db.list('inventory').catch(() => []);
            const prodSummary = inv.slice(0, 15).map((p) => `${p.name}: ${p.sellPrice || 0} دج`).join(' | ');
            const feesContext = dhd.getFeesText() ? `\nأسعار التوصيل DHD Express:\n${dhd.getFeesText()}` : '';
            const prompt = `أنت مساعد خدمة زبائن لمتجر إلكتروني جزائري (${storeName}) يتعامل مع DHD Express.\nالمنتجات المتوفرة: ${prodSummary || 'رفوف التنظيم وحاملة الأحذية'}.\n${storeUrl ? `رابط المتجر: ${storeUrl}.` : ''}${feesContext}\nأجب على ${isComment ? 'تعليق' : 'رسالة'} الزبون بالدارجة الجزائرية باختصار ولطف، وإذا سأل عن الطلب اطلب منه إرسال الاسم، الهاتف، الولاية والبلدية في الخاص.\n\nكلام الزبون: ${cleanText}`;
            const aiRes = await axios.post(
                `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`,
                { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
                { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 12000 }
            );
            const aiText = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
            if (aiText) {
                return { isOrderIntent: false, reply: aiText, privateReply: '' };
            }
        } catch (aiErr) {
            console.error('⚠️ تعذر رد Gemini على Meta (استخدام الرد الاحتياطي):', aiErr.message);
        }
    }

    // Fallback ذكي بالدارجة إذا تعذر Gemini
    let fallback = `مرحباً بك في متجر *${storeName}*! 💚 تفضل ابعثلنا واش تحتاج ولا أرسل (الاسم، الهاتف، الولاية والبلدية) في الخاص باش نأكدولك الطلبية فوراً.${storeUrl ? `\n🛍️ ${storeUrl}` : ''}`;
    if (/توصيل|livraison|wilaya|ولاي|شحال.*توصيل/i.test(lower)) {
        fallback = `مرحباً بك! 💚 التوصيل متوفر لجميع ولايات الجزائر مع DHD Express والدفع عند الاستلام. أرسلنا ولايتك واسم المنتج في الخاص نعطوك السعر المضبوط! 🚚`;
    } else if (/سعر|شحال|بكم|prix|combien/i.test(lower)) {
        fallback = `مرحباً بك في ${storeName}! 💚 ابعثلنا في الخاص ولا اذكر اسم المنتج اللي عجبك وراح نبعثولك السعر وكل التفاصيل فوراً! 📩`;
    }
    return { isOrderIntent: false, reply: fallback, privateReply: '' };
}

        // 🔗 Webhook لماسنجر وإنستغرام والتعليقات (Meta)
        if (pathname === '/webhook') {
            if (req.method === 'GET') {
                const mode = urlObj.searchParams.get('hub.mode');
                const token = urlObj.searchParams.get('hub.verify_token');
                const challenge = urlObj.searchParams.get('hub.challenge');
                const verifyToken = process.env.META_VERIFY_TOKEN || 'bz_store_verify_2026';
                if (mode === 'subscribe' && token === verifyToken) {
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    return res.end(challenge);
                }
                res.writeHead(403);
                return res.end('Forbidden');
            }
            if (req.method === 'POST') {
                const rawBody = await readRawBody(req);
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('EVENT_RECEIVED');
                try {
                    const data = JSON.parse(rawBody.toString('utf8'));
                    const pageToken = process.env.META_PAGE_TOKEN || appSettings.metaPageToken || config.meta_page_token;
                    if (!pageToken || !Array.isArray(data.entry)) return;
                    const isIg = data.object === 'instagram';

                    for (const entry of data.entry) {
                        const pageId = String(entry.id || '');

                        // 1) رسائل الماسنجر والإنستغرام DM (entry.messaging)
                        if (appSettings.metaAutoReply !== false) {
                            for (const event of (entry.messaging || [])) {
                                if (event.message && event.message.text && !event.message.is_echo && event.sender?.id && String(event.sender.id) !== pageId) {
                                    const senderId = event.sender.id;
                                    const metaOrder = await tryCreateOrderFromMetaText(event.message.text, isIg ? 'instagram_dm' : 'messenger_dm', senderId);
                                    if (metaOrder) {
                                        const okTxt = `✅ تم تسجيل طلبيتك بنجاح في *${getStoreName()}* رقم *${metaOrder.shopifyOrderName}*!\n📍 الولاية: *${metaOrder.wilaya}*\n📞 الهاتف: *${metaOrder.phone}*\n\nراح نبعثوها للتوصيل عبر DHD Express قريباً، شكراً لثقتك بنا! 💚`;
                                        await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                            recipient: { id: senderId },
                                            message: { text: okTxt }
                                        }, { timeout: 12000 }).catch(() => {});
                                        continue;
                                    }
                                    const ans = await generateMetaCustomerReply(event.message.text, false);
                                    if (ans.reply) {
                                        await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                            recipient: { id: senderId },
                                            message: { text: ans.reply }
                                        }, { timeout: 12000 });
                                        console.log(`💬 ✅ تم الرد التلقائي على ${isIg ? 'إنستغرام' : 'ماسنجر'} (${senderId})`);
                                    }
                                }
                            }
                        }

                        // 2) التعليقات ورسائل changes (فيسبوك feed + إنستغرام comments/messages)
                        for (const ch of (entry.changes || [])) {
                            const val = ch.value || {};
                            if (ch.field === 'messages' && appSettings.metaAutoReply !== false) {
                                const msgTxt = val.message?.text || val.text || '';
                                const senderId = val.sender?.id || val.from?.id;
                                if (msgTxt && senderId && String(senderId) !== pageId && !val.message?.is_echo) {
                                    const metaOrder = await tryCreateOrderFromMetaText(msgTxt, 'instagram_dm', senderId);
                                    if (metaOrder) {
                                        const okTxt = `✅ تم تسجيل طلبيتك بنجاح في *${getStoreName()}* رقم *${metaOrder.shopifyOrderName}*! شكراً لثقتك بنا 💚`;
                                        await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                            recipient: { id: senderId },
                                            message: { text: okTxt }
                                        }, { timeout: 12000 }).catch(() => {});
                                        continue;
                                    }
                                    const ans = await generateMetaCustomerReply(msgTxt, false);
                                    if (ans.reply) {
                                        await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                            recipient: { id: senderId },
                                            message: { text: ans.reply }
                                        }, { timeout: 12000 });
                                        console.log(`💬 ✅ تم الرد على رسالة إنستغرام (${senderId})`);
                                    }
                                }
                            }

                            // تعليقات فيسبوك (field === 'feed')
                            if (ch.field === 'feed' && val.item === 'comment' && val.verb === 'add' && appSettings.metaAutoCommentReply !== false) {
                                const commentId = val.comment_id;
                                const commentText = String(val.message || '').trim();
                                const fromId = String(val.from?.id || '');
                                if (!commentId || !commentText || (pageId && fromId === pageId)) continue;
                                const ans = await generateMetaCustomerReply(commentText, true);
                                if (ans.reply) {
                                    await axios.post(`https://graph.facebook.com/v21.0/${encodeURIComponent(commentId)}/comments?access_token=${encodeURIComponent(pageToken)}`, {
                                        message: ans.reply
                                    }, { timeout: 12000 }).catch((e) => console.error('⚠️ فشل الرد على تعليق FB:', e.response?.data || e.message));
                                }
                                if (ans.isOrderIntent && ans.privateReply) {
                                    await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                        recipient: { comment_id: commentId },
                                        message: { text: ans.privateReply }
                                    }, { timeout: 12000 }).catch((e) => console.error('⚠️ فشل إرسال الخاص لتعليق FB:', e.response?.data || e.message));
                                }
                                console.log(`💬 ✅ تم الرد على تعليق فيسبوك (${commentId})`);
                            }

                            // تعليقات إنستغرام (field === 'comments')
                            if (ch.field === 'comments' && appSettings.metaAutoCommentReply !== false) {
                                const commentId = val.id;
                                const commentText = String(val.text || '').trim();
                                const fromId = String(val.from?.id || '');
                                if (!commentId || !commentText || (pageId && fromId === pageId)) continue;
                                const ans = await generateMetaCustomerReply(commentText, true);
                                if (ans.reply) {
                                    await axios.post(`https://graph.facebook.com/v21.0/${encodeURIComponent(commentId)}/replies?access_token=${encodeURIComponent(pageToken)}`, {
                                        message: ans.reply
                                    }, { timeout: 12000 }).catch((e) => console.error('⚠️ فشل الرد على تعليق IG:', e.response?.data || e.message));
                                }
                                if (ans.isOrderIntent && ans.privateReply) {
                                    await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                                        recipient: { comment_id: commentId },
                                        message: { text: ans.privateReply }
                                    }, { timeout: 12000 }).catch((e) => console.error('⚠️ فشل إرسال الخاص لتعليق IG:', e.response?.data || e.message));
                                }
                                console.log(`💬 ✅ تم الرد على تعليق إنستغرام (${commentId})`);
                            }
                        }
                    }
                } catch (e) {
                    console.error('⚠️ خطأ في Webhook Meta:', e.response?.data || e.message);
                }
                return;
            }
        }

        if (pathname.startsWith('/uploads/social/') && req.method === 'GET') {
            const fname = path.basename(decodeURIComponent(pathname.replace('/uploads/social/', ''))).replace(/[^a-zA-Z0-9._-]/g, '');
            const fpath = path.join(__dirname, 'data', 'social_uploads', fname);
            if (!fname || !fs.existsSync(fpath)) {
                res.writeHead(404);
                return res.end('Not found');
            }
            const ext = path.extname(fname).toLowerCase();
            const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
            res.writeHead(200, { 'Content-Type': mime });
            return fs.createReadStream(fpath).pipe(res);
        }

        // 📁 الملفات الثابتة للوحة التحكم وتطبيق الهاتف (PWA)
        if (pathname === '/styles.css') return serveStatic(res, 'styles.css', 'text/css; charset=utf-8');
        if (pathname === '/app.js') return serveStatic(res, 'app.js', 'application/javascript; charset=utf-8');
        if (pathname === '/manifest.json') return serveStatic(res, 'manifest.json', 'application/manifest+json; charset=utf-8');
        if (pathname === '/sw.js') return serveStatic(res, 'sw.js', 'application/javascript; charset=utf-8');
        if (pathname === '/icons/icon-192.png') return serveStatic(res, path.join('icons', 'icon-192.png'), 'image/png');
        if (pathname === '/icons/icon-512.png') return serveStatic(res, path.join('icons', 'icon-512.png'), 'image/png');

        // 🔑 صفحة ربط الواتساب (QR / Pairing)
        if (pathname === '/qr') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(renderQrPage());
        }

        // 📍 #6 صفحة تأكيد الموقع الجغرافي للزبون (GPS Pin)
        const pubGpsMatch = pathname.match(/^\/gps\/([a-f0-9]+)$/i);
        if (pubGpsMatch && req.method === 'GET') {
            const token = pubGpsMatch[1];
            const shOrders = await db.list('shopify_orders');
            const order = shOrders.find((o) => o.confirmToken === token);
            res.writeHead(order ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
            if (!order) return res.end('<html lang="ar" dir="rtl"><body style="font-family:sans-serif;background:#08101e;color:#f1f5f9;display:grid;place-items:center;min-height:100vh"><h2>❌ الرابط غير صالح</h2></body></html>');
            return res.end(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تحديد موقعك للتوصيل — ${getStoreName()}</title><style>body{font-family:system-ui,Tahoma,sans-serif;background:#08101e;color:#f1f5f9;margin:0;min-height:100vh;display:grid;place-items:center;padding:18px}.card{background:#0f172a;border:1px solid #1e293b;border-radius:18px;max-width:440px;width:100%;padding:24px;text-align:center}.btn{width:100%;background:linear-gradient(135deg,#38bdf8,#0284c7);color:#fff;border:none;border-radius:12px;padding:14px;font-size:16px;font-weight:800;cursor:pointer;margin-top:10px}.inp{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #334155;background:#111c33;color:#fff;margin-top:10px;font-size:14px}.ok{background:rgba(34,197,94,.16);border:1px solid #22c55e;border-radius:12px;padding:14px;color:#86efac;margin-top:14px}</style></head><body><div class="card"><h2>📍 تحديد موقع التسليم — ${getStoreName()}</h2><p style="color:#94a3b8;font-size:14px">مرحباً <b>${order.customerName}</b>! لتوصيل طلبيتك بسرعة بدون أخطاء، أرسل موقعك الجغرافي (GPS) أو اكتب أقرب معلم لعنوانك:</p><input id="landmark" class="inp" placeholder="أقرب معلم (مثال: أمام مسجد النور / حي 500 مسكن)" value="${String(order.landmark || '').replace(/"/g, '&quot;')}"><button id="gpsBtn" class="btn" onclick="sendGps()">📍 إرسال موقعي الحالي (GPS)</button><div id="resBox"></div></div><script>async function sendGps(){const btn=document.getElementById('gpsBtn');const box=document.getElementById('resBox');const landmark=document.getElementById('landmark').value.trim();btn.disabled=true;btn.textContent='⏳ جاري تحديد الموقع...';const postIt=async(lat,lng)=>{const r=await fetch('/api/public/gps/${token}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({lat,lng,landmark})});const d=await r.json();if(d.ok){box.innerHTML='<div class="ok">✅ تم حفظ موقعك بنجاح! شكراً لك 💚</div>';btn.style.display='none';}else{btn.disabled=false;btn.textContent='📍 إرسال موقعي الحالي (GPS)';box.innerHTML='<p style="color:#fca5a5">تعذر الحفظ</p>';}};if(navigator.geolocation){navigator.geolocation.getCurrentPosition(p=>postIt(p.coords.latitude,p.coords.longitude),()=>postIt(null,null),{timeout:8000});}else{postIt(null,null);}}</script></body></html>`);
        }

        const pubGpsPost = pathname.match(/^\/api\/public\/gps\/([a-f0-9]+)$/i);
        if (pubGpsPost && req.method === 'POST') {
            const token = pubGpsPost[1];
            const shOrders = await db.list('shopify_orders');
            const order = shOrders.find((o) => o.confirmToken === token);
            if (!order) return sendJson(res, 404, { error: 'الطلبية غير موجودة' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            if (b.lat && b.lng) {
                order.gpsLat = Number(b.lat);
                order.gpsLng = Number(b.lng);
                order.gpsMapsLink = `https://www.google.com/maps?q=${order.gpsLat},${order.gpsLng}`;
            }
            if (b.landmark) order.landmark = String(b.landmark).trim();
            order.gpsConfirmedAt = new Date().toISOString();
            order.history = [...(order.history || []), { at: order.gpsConfirmedAt, event: `حدد الزبون موقعه (GPS${order.landmark ? `: ${order.landmark}` : ''})` }];
            await db.upsert('shopify_orders', order);
            await sendAdminAlert(`📍 *الزبون حدد موقعه الجغرافي (GPS)!*\n👤 *${order.customerName}* (${order.phone})\n🗺️ ${order.gpsMapsLink || 'معلم: ' + (order.landmark || '-')}`).catch(() => {});
            return sendJson(res, 200, { ok: true, mapsLink: order.gpsMapsLink || '' });
        }

        // 📞 #24 Webhook مكالمة Twilio الصوتية الآلية (الضغط على 1 للتأكيد)
        const twilioHookMatch = pathname.match(/^\/api\/webhooks\/twilio-voice\/([^/]+)$/);
        if (twilioHookMatch && req.method === 'POST') {
            const id = decodeURIComponent(twilioHookMatch[1]);
            const raw = await readRawBody(req);
            const params = new URLSearchParams(raw.toString('utf8'));
            const digits = params.get('Digits');
            const order = await db.get('shopify_orders', id);
            res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
            if (digits === '1' && order) {
                order.confirmationStatus = 'confirmed';
                order.confirmedBy = 'مكالمة AI الصوتية (1)';
                order.updatedAt = new Date().toISOString();
                order.history = [...(order.history || []), { at: order.updatedAt, event: 'أكد الزبون الطلبية بالضغط على 1 في المكالمة الآلية' }];
                await db.upsert('shopify_orders', order);
                await sendAdminAlert(`📞✅ *تأكيد طلبية عبر المكالمة الصوتية الآلية!*\n👤 ${order.customerName} (${order.phone}) — ${order.shopifyOrderName || order.reference}`).catch(() => {});
                return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say language="ar-XA">شكراً لك، تم تأكيد طلبيتك بنجاح في متجر بي زد ستور.</Say></Response>');
            }
            if (digits === '2' && order) {
                order.confirmationStatus = 'cancelled';
                order.updatedAt = new Date().toISOString();
                order.history = [...(order.history || []), { at: order.updatedAt, event: 'ألغى الزبون الطلبية عبر المكالمة الآلية' }];
                await db.upsert('shopify_orders', order);
                return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say language="ar-XA">تم إلغاء الطلبية، شكراً لك.</Say></Response>');
            }
            const prodTxt = (order?.items || []).map((i) => i.name).join(' ') || 'منتج';
            const gatherUrl = `${getPublicBaseUrl()}/api/webhooks/twilio-voice/${encodeURIComponent(id)}`;
            return res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" action="${gatherUrl}" method="POST"><Say language="ar-XA">مرحباً ${order?.customerName || ''}، معك متجر بي زد ستور لتأكيد طلبيتك ${prodTxt} إلى ولاية ${order?.wilaya || ''} بمبلغ ${Math.round(Number(order?.totalAmount) || 0)} دينار. لتأكيد الطلبية اضغط رقم واحد، وللإلغاء اضغط رقم اثنان.</Say></Gather></Response>`);
        }

        // ✅ صفحة تأكيد إيميل الموظف وتحميل التطبيق (عامة من رابط الإيميل)
        if (pathname === '/staff-confirm' && req.method === 'GET') {
            const token = String(urlObj.searchParams.get('token') || '').trim();
            const staffList = Array.isArray(appSettings.staffUsers) ? appSettings.staffUsers : [];
            const idx = staffList.findIndex((u) => u.inviteToken && u.inviteToken === token);
            res.writeHead(idx >= 0 ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
            if (idx < 0) {
                return res.end('<html lang="ar" dir="rtl"><body style="font-family:Tahoma,sans-serif;background:#08101e;color:#f1f5f9;display:grid;place-items:center;min-height:100vh;text-align:center"><h2>❌ رابط التأكيد غير صالح أو منتهي</h2></body></html>');
            }
            const staff = staffList[idx];
            if (!staff.emailVerified) {
                staff.emailVerified = true;
                staff.verifiedAt = new Date().toISOString();
                staffList[idx] = staff;
                appSettings = await db.saveSettings({ staffUsers: staffList });
                await logActivity(staff.username, 'تأكيد إيميل الموظف', staff.email || staff.username);
            }
            const roleLbl = staff.role === 'admin' ? 'أدمن كامل' : (staff.role === 'tracking_only' ? 'موظف تتبع الطلبيات' : 'موظف تأكيد الطلبيات');
            const loginUrl = `/?invite=1&email=${encodeURIComponent(staff.email || staff.username)}`;
            return res.end(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تأكيد الحساب وتحميل التطبيق — ${getStoreName()}</title><link rel="manifest" href="/manifest.json"><style>body{font-family:Tahoma,Arial,sans-serif;background:#070d19;color:#f8fafc;margin:0;min-height:100vh;display:grid;place-items:center;padding:18px}.card{background:#0f172a;border:1px solid #1e293b;border-radius:20px;max-width:450px;width:100%;padding:26px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,.5)}.badge{display:inline-block;background:rgba(34,197,94,.16);color:#4ade80;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:700;margin-bottom:10px}.box{background:#111c33;border:1px solid #233354;border-radius:12px;padding:14px;text-align:right;margin:14px 0;font-size:14px;line-height:1.9}.btn{display:block;width:100%;box-sizing:border-box;text-decoration:none;border:none;border-radius:12px;padding:14px;font-size:15px;font-weight:800;cursor:pointer;margin-top:10px}.btn-g{background:linear-gradient(135deg,#22c55e,#16a34a);color:#fff}.btn-b{background:#0284c7;color:#fff}</style></head><body><div class="card"><div class="badge">✅ تم تأكيد الإيميل بنجاح</div><h2 style="margin:6px 0">مرحباً ${staff.username} في ${getStoreName()}</h2><p style="color:#94a3b8;font-size:13.5px">تم تفعيل حسابك بصلاحية: <b>${roleLbl}</b></p><div class="box"><div>📧 <b>الإيميل للدخول:</b> <span dir="ltr">${staff.email || staff.username}</span></div><div>🔑 <b>الكود الخاص بك:</b> مرسل في رسالة الإيميل</div></div><button id="pwaBtn" class="btn btn-g" onclick="triggerInstall()">📲 تحميل وتثبيت تطبيق ${getStoreName()} على الهاتف</button><a href="${loginUrl}" class="btn btn-b">🔐 دخول بالحساب والكود الآن ←</a><p style="color:#94a3b8;font-size:12px;margin-top:14px;line-height:1.6">على أندرويد: اضغط زر التثبيت أو قائمة المتصفح (⋮) ← "تثبيت التطبيق".<br>على آيفون: اضغط مشاركة (⬆️) ← "إضافة إلى الشاشة الرئيسية".</p></div><script>let dp=null;window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();dp=e;});async function triggerInstall(){if(dp){dp.prompt();await dp.userChoice;dp=null;}else{alert('للتثبيت على الهاتف: اضغط قائمة المتصفح (⋮) واختر "تثبيت التطبيق" أو "إضافة إلى الشاشة الرئيسية".');}}</script></body></html>`);
        }

        // ✅ صفحة تأكيد الطلبية للزبون بالزر الأخضر (عامة بدون تسجيل دخول)
        const pubConfirmMatch = pathname.match(/^\/confirm\/([a-f0-9]+)$/i);
        if (pubConfirmMatch && req.method === 'GET') {
            const token = pubConfirmMatch[1];
            const shOrders = await db.list('shopify_orders');
            const order = shOrders.find((o) => o.confirmToken === token);
            res.writeHead(order ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
            if (!order) {
                return res.end('<html lang="ar" dir="rtl"><body style="font-family:sans-serif;background:#08101e;color:#f1f5f9;display:grid;place-items:center;min-height:100vh;text-align:center"><div><h2>❌ رابط التأكيد غير صالح أو انتهت صلاحيته</h2></div></body></html>');
            }
            const alreadyConfirmed = order.confirmationStatus === 'sent_to_dhd';
            const itemsHtml = (order.items || []).map((i) => `<li>${i.name}${i.variant ? ` (${i.variant})` : ''} × ${i.qty}</li>`).join('');
            const deliveryTxt = order.freeDelivery ? 'مجاني لجميع الولايات 🎁' : `${order.stopDesk ? 'استلام من المكتب' : 'توصيل إلى المنزل'} (${order.wilaya})`;
            return res.end(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>تأكيد الطلبية — ${getStoreName()}</title>
  <style>
    body{font-family:system-ui,-apple-system,Segoe UI,Tahoma,sans-serif;background:#08101e;color:#f1f5f9;margin:0;min-height:100vh;display:grid;place-items:center;padding:18px}
    .card{background:#0f172a;border:1px solid #1e293b;border-radius:18px;max-width:440px;width:100%;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.45);text-align:center}
    .badge{display:inline-block;background:rgba(34,197,94,.16);color:#4ade80;padding:5px 12px;border-radius:999px;font-size:13px;font-weight:700;margin-bottom:10px}
    .box{background:#111c33;border:1px solid #233354;border-radius:12px;padding:14px;text-align:right;margin:14px 0;font-size:14px;line-height:1.8}
    .btn-green{width:100%;background:linear-gradient(135deg,#22c55e,#16a34a);color:#fff;border:none;border-radius:14px;padding:16px 20px;font-size:18px;font-weight:800;cursor:pointer;box-shadow:0 10px 26px rgba(34,197,94,.38);transition:transform .15s}
    .btn-green:active{transform:scale(.98)}
    .btn-green:disabled{opacity:.65;cursor:wait}
    .ok-box{background:rgba(34,197,94,.15);border:1px solid #22c55e;border-radius:12px;padding:16px;color:#86efac;font-weight:700;margin-top:12px}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${getStoreName()}</div>
    <h2 style="margin:6px 0">تأكيد طلبيتك رقم ${order.shopifyOrderName || order.reference}</h2>
    <div class="box">
      <div>👤 <b>الزبون:</b> ${order.customerName}</div>
      <div>📍 <b>الولاية:</b> ${order.wilaya} — ${order.commune}</div>
      <div>🚚 <b>التوصيل:</b> ${deliveryTxt}</div>
      <div>🛍️ <b>المنتجات:</b><ul style="margin:4px 0 0;padding-right:18px">${itemsHtml}</ul></div>
      <div style="margin-top:8px;font-size:17px;color:#4ade80">💰 <b>المبلغ الإجمالي: ${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج</b></div>
    </div>
    ${alreadyConfirmed
      ? `<div class="ok-box">✅ تم تأكيد طلبيتك ورفعها لشركة التوصيل DHD!<br>📦 رقم التتبع: <b>${order.dhdTracking || '-'}</b></div>`
      : `<button id="confirmBtn" class="btn-green" onclick="confirmOrderNow()">✅ قم بتأكيد الطلبية مرة أخرى</button><div id="resultBox"></div>`
    }
  </div>
  <script>
    async function confirmOrderNow() {
      const btn = document.getElementById('confirmBtn');
      const box = document.getElementById('resultBox');
      btn.disabled = true;
      btn.textContent = '⏳ جاري تأكيد الطلبية ورفعها لـ DHD...';
      try {
        const res = await fetch('/api/public/confirm/${token}', { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          btn.style.display = 'none';
          box.innerHTML = data.tracking
            ? '<div class="ok-box">✅ تم تأكيد الطلبية بنجاح ورفعها إلى DHD!<br>📦 رقم التتبع: <b>' + data.tracking + '</b><br>شكراً لثقتك بنا 💚</div>'
            : '<div class="ok-box">✅ تم تأكيد طلبيتك بنجاح! سيتم تجهيزها وشحنها قريباً 💚</div>';
        } else {
          btn.disabled = false;
          btn.textContent = '✅ قم بتأكيد الطلبية مرة أخرى';
          box.innerHTML = '<div style="color:#fca5a5;margin-top:10px">' + (data.message || data.error || 'حدث خطأ، حاول مجدداً') + '</div>';
        }
      } catch (e) {
        btn.disabled = false;
        btn.textContent = '✅ قم بتأكيد الطلبية مرة أخرى';
      }
    }
  </script>
</body>
</html>`);
        }

        const pubConfirmPost = pathname.match(/^\/api\/public\/confirm\/([a-f0-9]+)$/i);
        if (pubConfirmPost && req.method === 'POST') {
            const token = pubConfirmPost[1];
            const shOrders = await db.list('shopify_orders');
            const order = shOrders.find((o) => o.confirmToken === token);
            if (!order) return sendJson(res, 404, { error: 'الطلبية غير موجودة' });
            if (order.confirmationStatus === 'sent_to_dhd' && order.dhdTracking) {
                return sendJson(res, 200, { ok: true, tracking: order.dhdTracking, alreadyConfirmed: true });
            }
            order.confirmationStatus = 'whatsapp_confirmed';
            order.waConfirmedByCustomer = true;
            order.waConfirmedAt = new Date().toISOString();
            order.confirmedBy = 'الزبون (زر التأكيد - بانتظار الاتصال)';
            order.updatedAt = order.waConfirmedAt;
            order.history = [...(order.history || []), { at: order.updatedAt, event: 'أكد الزبون الطلبية بالضغط على الزر (بانتظار التأكيد النهائي بالاتصال)' }];
            await db.upsert('shopify_orders', order);
            await sendAdminAlert(
                `${order.isDraft ? '📝 *Draft*\n💬 *أكد الزبون طلبية الـ Draft بالزر!*' : '💬 *أكد الزبون الطلبية بالزر!*'}\n\n🛒 الطلب: *${order.shopifyOrderName || order.reference}*\n👤 الزبون: *${order.customerName}* (${order.phone})\n📍 ${order.wilaya} - ${order.commune}\n💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*\n\n📞 الحالة الآن: *مؤكدة بالواتساب (بانتظار التأكيد النهائي بالاتصال لإرسالها لـ DHD)*.`
            ).catch(() => {});
            return sendJson(res, 200, { ok: true, confirmedOnly: true, whatsappConfirmed: true });
        }

        // 🖥️ الواجهة الرئيسية + روابط مختصرة متوافقة مع السابق
        if (pathname === '/' || pathname === '/app' || pathname === '/dashboard') {
            return serveStatic(res, 'index.html', 'text/html; charset=utf-8');
        }
        if (pathname === '/orders') {
            res.writeHead(302, { Location: '/#orders' });
            return res.end();
        }
        if (pathname === '/stock') {
            res.writeHead(302, { Location: '/#inventory' });
            return res.end();
        }

        // 🔐 تسجيل الدخول (الأدمن أو موظف التأكيد)
        if (pathname === '/api/login' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const { password, username } = JSON.parse(raw.toString('utf8') || '{}');
            const pwInput = String(password || '').trim();
            const expectedPw = getDashboardPassword();
            if (!expectedPw || pwInput === expectedPw) {
                const token = makeSessionToken(expectedPw, 'admin', 'admin');
                return sendJson(res, 200, { ok: true, role: 'admin' }, {
                    'Set-Cookie': `bz_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`
                });
            }
            const staffList = Array.isArray(appSettings.staffUsers) ? appSettings.staffUsers : [];
            const pwHash = hashStaffPassword(pwInput);
            const idRaw = String(username || '').trim();
            const idLower = idRaw.toLowerCase();
            const staff = staffList.find((u) => u.passwordHash === pwHash && (!idRaw || (u.email && u.email.toLowerCase() === idLower) || u.username === idRaw));
            if (staff) {
                const token = makeSessionToken(staff.passwordHash, staff.role || 'confirm_only', staff._id);
                return sendJson(res, 200, { ok: true, role: staff.role || 'confirm_only', name: staff.username, email: staff.email || '' }, {
                    'Set-Cookie': `bz_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`
                });
            }
            return sendJson(res, 401, { error: 'كلمة السر غير صحيحة' });
        }

        if (pathname === '/api/logout' && req.method === 'POST') {
            return sendJson(res, 200, { ok: true }, {
                'Set-Cookie': 'bz_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0'
            });
        }

        // 🔒 حماية كل مسارات الإدارة والبيانات إذا تم تعيين كلمة سر
        let sessionUser = { role: 'admin', name: 'الأدمن' };
        if (pathname.startsWith('/api/') || pathname === '/send-delivery-updates' || pathname === '/reply-old-messenger') {
            sessionUser = getSessionUser(req);
            if (!sessionUser) {
                return sendJson(res, 401, { error: 'مطلوب تسجيل الدخول' });
            }
            if (sessionUser.role === 'confirm_only' || sessionUser.role === 'tracking_only') {
                const staffRestricted = ['/api/expenses', '/api/capital', '/api/dhd-settlements', '/api/ad-campaigns', '/api/meta-ads', '/api/settings', '/api/staff', '/api/backup.json', '/api/google-sheets', '/api/agents/accounting', '/api/partner-ledger', '/api/telegram', '/api/workers', '/api/worker-logs'];
                if (staffRestricted.some((p) => pathname.startsWith(p))) {
                    return sendJson(res, 403, { error: 'هذا القسم مخصص للأدمن فقط' });
                }
            }
        }

        if (pathname === '/send-delivery-updates') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            await sendDeliveryUpdates();
            return res.end('✅ تم إرسال الرسائل لجميع الزبائن.');
        }

        if (pathname === '/reply-old-messenger') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            const pageToken = process.env.META_PAGE_TOKEN || appSettings.metaPageToken || config.meta_page_token;
            if (!pageToken) return res.end('❌ ناقص META_PAGE_TOKEN — أضفه في الإعدادات أو في Render');
            const convRes = await axios.get(`https://graph.facebook.com/v21.0/me/conversations?fields=participants,messages.limit(3){message,from}&access_token=${encodeURIComponent(pageToken)}`);
            const meRes = await axios.get(`https://graph.facebook.com/v21.0/me?fields=id&access_token=${encodeURIComponent(pageToken)}`);
            const pageId = meRes.data?.id;
            let replied = 0;
            for (const conv of (convRes.data?.data || [])) {
                const lastMsg = conv.messages?.data?.[0];
                if (!lastMsg || !lastMsg.message || lastMsg.from?.id === pageId) continue;
                const senderId = lastMsg.from?.id;
                const ans = await generateMetaCustomerReply(lastMsg.message, false);
                if (ans.reply && senderId) {
                    await axios.post(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(pageToken)}`, {
                        recipient: { id: senderId },
                        message: { text: ans.reply }
                    });
                    replied++;
                }
            }
            return res.end(`✅ تم الرد على ${replied} محادثة قديمة في ماسنجر.`);
        }

        // ===== REST API =====
        if (pathname === '/api/dashboard' && req.method === 'GET') {
            return sendJson(res, 200, await buildDashboardPayload(sessionUser));
        }

        if (pathname === '/api/stats/by-date' && req.method === 'GET') {
            const targetDate = String(urlObj.searchParams.get('date') || '').trim() || getAlgiersDateStr(new Date());
            const shopifyOrders = await db.list('shopify_orders');
            const stats = computeDateStats({ dhdOrders: cachedOrders, shopifyOrders, targetDate });
            return sendJson(res, 200, { ok: true, stats });
        }

        if (pathname === '/api/dhd/meta' && req.method === 'GET') {
            return sendJson(res, 200, { wilayas: dhd.getWilayas(), fees: dhd.getFeesList() });
        }

        if (pathname === '/api/sync' && req.method === 'POST') {
            await dhd.loadDhdMetadata(config);
            await checkAndNotifyOrders();
            return sendJson(res, 200, { ok: true, count: cachedOrders.length });
        }

        if (pathname === '/api/whatsapp/reconnect' && req.method === 'POST') {
            if (isConnected) {
                return sendJson(res, 200, { ok: true, alreadyConnected: true, message: '✅ واتساب متصل بالفعل' });
            }
            if (waReconnectInProgress) {
                return sendJson(res, 200, { ok: true, message: '⏳ جاري محاولة إعادة الاتصال حالياً...' });
            }
            waReconnectInProgress = true;
            startWhatsApp()
                .catch((e) => console.error('⚠️ خطأ إعادة ربط واتساب:', e.message))
                .finally(() => { waReconnectInProgress = false; });
            return sendJson(res, 200, { ok: true, message: '🔄 تم إرسال أمر إعادة الاتصال بالواتساب، انتظر بضع ثوانٍ أو افتح /qr' });
        }

        if (pathname === '/api/export.csv' && req.method === 'GET') {
            const shopifyOrders = await db.list('shopify_orders');
            const headers = ['المصدر', 'المرجع/التتبع', 'الاسم', 'الهاتف', 'الولاية', 'البلدية', 'العنوان', 'النوع', 'المبلغ (دج)', 'حالة التأكيد', 'حالة التتبع', 'الجدولة/الحالة الحرة', 'السبب/ملاحظة', 'التاريخ'];
            const rows = [headers.map(csvCell).join(',')];
            for (const o of shopifyOrders) {
                rows.push([
                    'Shopify', o.dhdTracking || o.shopifyOrderName || o.reference, o.customerName, o.phone,
                    o.wilaya, o.commune || '', o.adresse, o.stopDesk ? 'مكتب' : 'منزل', o.totalAmount,
                    o.confirmationStatus, o.trackingStatus || '', o.deliverySchedule || o.customStatusNote || '',
                    o.dhdError || o.note || '', o.createdAt
                ].map(csvCell).join(','));
            }
            for (const o of cachedOrders) {
                const n = dhd.normalizeDhdStatus(o);
                rows.push([
                    'DHD', n.tracking, n.name, n.phone, n.wilayaName, '', n.address,
                    n.isStopDesk ? 'مكتب' : 'منزل', n.amount, n.labelAr, n.labelAr, '', n.reason || n.rawStatus, n.updatedAt
                ].map(csvCell).join(','));
            }
            res.writeHead(200, {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': `attachment; filename="bz-store-orders-${new Date().toISOString().slice(0, 10)}.csv"`
            });
            return res.end('\uFEFF' + rows.join('\n'));
        }

        // طلبية يدوية / تجريبية بنفس بنية Shopify
        if (pathname === '/api/shopify-orders/manual' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const body = JSON.parse(raw.toString('utf8') || '{}');
            const syntheticPayload = {
                id: `manual_${Date.now()}`,
                name: `#BZ-${String(Date.now()).slice(-4)}`,
                total_price: Number(body.totalAmount) || 0,
                subtotal_price: Number(body.totalAmount) || 0,
                phone: body.phone || '',
                note: body.note || '',
                _isTest: true,
                shipping_address: {
                    name: body.customerName || '',
                    phone: body.phone || '',
                    province: body.wilaya || String(body.wilayaId || ''),
                    city: body.commune || '',
                    address1: body.adresse || body.commune || ''
                },
                note_attributes: [
                    { name: 'wilaya', value: String(body.wilayaId || body.wilaya || '') },
                    { name: 'commune', value: String(body.commune || '') },
                    { name: 'stop_desk', value: body.stopDesk ? '1' : '0' }
                ],
                line_items: [
                    { title: body.productName || 'منتج', quantity: Number(body.qty) || 1, price: Number(body.totalAmount) || 0 }
                ]
            };
            const order = parseShopifyOrder(syntheticPayload, appSettings);
            const result = await handleIncomingShopifyOrder(order, Boolean(body.sendWhatsApp));
            return sendJson(res, 200, {
                ok: true,
                order: result.order,
                message: result.waSent
                    ? '✅ تم حفظ الطلبية وإرسال رسالة التأكيد للزبون في الواتساب'
                    : '✅ تم حفظ الطلبية (يمكنك إرسال التأكيد أو تأكيدها يدوياً)'
            });
        }

        // إجراءات جماعية على طلبيات شوبيفاي (Bulk Send DHD / Cancel)
        if (pathname === '/api/shopify-orders/bulk-dhd' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const { ids } = JSON.parse(raw.toString('utf8') || '{}');
            const list = Array.isArray(ids) ? ids : [];
            let okCount = 0;
            let failCount = 0;
            for (const id of list) {
                const order = await db.get('shopify_orders', id);
                if (!order || order.confirmationStatus === 'sent_to_dhd') continue;
                order.confirmationStatus = 'confirmed';
                order.confirmedBy = actor;
                order.lastUpdatedBy = actor;
                order.updatedAt = new Date().toISOString();
                order.history = [...(order.history || []), { at: order.updatedAt, event: `تأكيد جماعي وإرسال إلى DHD (${actor})` }];
                await db.upsert('shopify_orders', order);
                const r = await dispatchOrderToDhd(order);
                if (r.ok) okCount++;
                else failCount++;
            }
            await logActivity(actor, 'إرسال جماعي إلى DHD', `نجح: ${okCount} | فشل: ${failCount}`);
            return sendJson(res, 200, { ok: true, okCount, failCount, message: `🚚 تم إرسال ${okCount} طلبية لـ DHD بواسطة ${actor}${failCount > 0 ? ` (تعذر ${failCount})` : ''}` });
        }

        if (pathname === '/api/shopify-orders/bulk-cancel' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const { ids } = JSON.parse(raw.toString('utf8') || '{}');
            const list = Array.isArray(ids) ? ids : [];
            let count = 0;
            for (const id of list) {
                const order = await db.get('shopify_orders', id);
                if (!order) continue;
                order.confirmationStatus = 'cancelled';
                order.lastUpdatedBy = actor;
                order.updatedAt = new Date().toISOString();
                order.history = [...(order.history || []), { at: order.updatedAt, event: `إلغاء جماعي من لوحة التحكم (${actor})` }];
                await db.upsert('shopify_orders', order);
                count++;
            }
            await logActivity(actor, 'إلغاء جماعي للطلبيات', `عدد الطلبيات: ${count}`);
            return sendJson(res, 200, { ok: true, count, message: `❌ تم إلغاء ${count} طلبية` });
        }

        // تعديل بيانات طلبية شوبيفاي / الحالة / التتبع / الجدولة
        const shPutMatch = pathname.match(/^\/api\/shopify-orders\/([^/]+)$/);
        if (shPutMatch && req.method === 'PUT') {
            const id = decodeURIComponent(shPutMatch[1]);
            const order = await db.get('shopify_orders', id);
            if (!order) return sendJson(res, 404, { error: 'الطلبية غير موجودة' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const events = [];

            if (b.customerName !== undefined) order.customerName = String(b.customerName).trim();
            if (b.phone !== undefined) order.phone = String(b.phone).trim();
            if (b.wilayaId !== undefined) order.wilayaId = Number(b.wilayaId) || order.wilayaId;
            if (b.wilaya !== undefined) {
                order.wilaya = String(b.wilaya).trim();
                events.push(`تعديل الولاية: ${order.wilaya}`);
            }
            if (b.commune !== undefined) {
                order.commune = String(b.commune).trim();
                events.push(`تعديل البلدية: ${order.commune}`);
            }
            if (b.adresse !== undefined) order.adresse = String(b.adresse).trim();
            if (b.stopDesk !== undefined) order.stopDesk = Boolean(b.stopDesk);
            if (Array.isArray(b.items)) {
                order.items = b.items.map((it) => ({
                    name: String(it.name || '').trim() || 'منتج',
                    qty: Math.max(1, Number(it.qty) || 1),
                    price: Number(it.price) || 0,
                    productId: it.productId || ''
                }));
                events.push('تعديل المنتجات');
            } else if (b.productName !== undefined) {
                const qty = Math.max(1, Number(b.qty) || (order.items?.[0]?.qty || 1));
                order.items = [{ name: String(b.productName).trim() || 'منتج', qty, price: Number(b.totalAmount ?? order.totalAmount) || 0 }];
                events.push(`تعديل المنتج: ${order.items[0].name}`);
            }
            if (b.totalAmount !== undefined) {
                order.totalAmount = Math.max(0, Number(b.totalAmount) || 0);
                events.push(`تعديل المبلغ: ${order.totalAmount} دج`);
            }
            if (b.dhdTracking !== undefined) {
                order.dhdTracking = String(b.dhdTracking || '').trim() || null;
                events.push(`تعديل رقم التتبع: ${order.dhdTracking || '-'}`);
            }
            if (b.deliverySchedule !== undefined) {
                order.deliverySchedule = String(b.deliverySchedule || '').trim();
                if (order.deliverySchedule) events.push(`تعيين الحالة/الجدولة: ${order.deliverySchedule}`);
            }
            if (b.customStatusNote !== undefined) {
                order.customStatusNote = String(b.customStatusNote || '').trim();
            }
            const actor = getActorName(req, sessionUser);
            if (b.confirmationStatus !== undefined && b.confirmationStatus !== order.confirmationStatus) {
                order.confirmationStatus = String(b.confirmationStatus).trim();
                if (order.confirmationStatus === 'confirmed' || order.confirmationStatus === 'sent_to_dhd') {
                    order.confirmedBy = actor;
                }
                const statusLabels = {
                    pending_confirmation: 'بانتظار التأكيد',
                    confirmed: 'مؤكدة',
                    sent_to_dhd: 'أُرسلت لـ DHD',
                    no_answer: 'لم يرد',
                    phone_off: 'الهاتف مغلق',
                    cancelled: 'ملغاة',
                    dhd_error: 'خطأ في DHD'
                };
                events.push(`تغيير حالة التأكيد إلى: ${statusLabels[order.confirmationStatus] || order.confirmationStatus}`);
            }
            if (b.trackingStatus !== undefined && b.trackingStatus !== order.trackingStatus) {
                order.trackingStatus = String(b.trackingStatus).trim();
                const trackLabels = {
                    none: 'لم يُرسل بعد',
                    in_transit: 'قيد التوصيل',
                    contacted: 'تم الاتصال بالزبون',
                    delivered: 'تم التوصيل',
                    refused: 'رفض الزبون الطلبية'
                };
                events.push(`تحديث التتبع: ${trackLabels[order.trackingStatus] || order.trackingStatus}`);
            }

            order.lastUpdatedBy = actor;
            order.updatedAt = new Date().toISOString();
            if (events.length > 0) {
                order.history = [...(order.history || []), { at: order.updatedAt, event: `${events.join(' • ')} (${actor})` }];
                await logActivity(actor, `تعديل طلبية ${order.shopifyOrderName || order.reference}`, events.join(' • '));
            }
            await db.upsert('shopify_orders', order);
            googleSheets.pushOrderToGoogleSheet(order, appSettings).catch(() => {});
            return sendJson(res, 200, { ok: true, order, message: '✅ تم حفظ تعديلات الطلبية' });
        }

        // إجراءات طلبيات شوبيفاي
        const shMatch = pathname.match(/^\/api\/shopify-orders\/([^/]+)\/(confirm|send-dhd|resend|cancel|delete|no_answer|phone_off)$/);
        if (shMatch && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const id = decodeURIComponent(shMatch[1]);
            const action = shMatch[2];
            if (action === 'delete') {
                const order = await db.get('shopify_orders', id);
                await db.remove('shopify_orders', id);
                if (order && order.dhdTracking) {
                    cachedOrders = cachedOrders.filter((c) => String(c.tracking || '').trim() !== String(order.dhdTracking).trim());
                }
                const label = order?.shopifyOrderName || order?.reference || id;
                const details = `${order?.customerName || ''}${order?.dhdTracking ? ` | ${order.dhdTracking}` : ''}`.trim();
                await logActivity(actor, `حذف طلبية: ${label}`, details);
                await sendAdminAlert(
                    `🗑️ *تنبيه حذف طلبية من السيستيم*\n\n👤 *بواسطة:* ${actor}\n🛒 الطلبية: *${label}*${order?.dhdTracking ? `\n📦 التتبع: *${order.dhdTracking}*` : ''}\n👥 الزبون: *${order?.customerName || '-'}*`
                ).catch(() => {});
                return sendJson(res, 200, { ok: true, deletedBy: actor, message: `🗑️ تم حذف الطلبية بواسطة ${actor}` });
            }
            const order = await db.get('shopify_orders', id);
            if (!order) return sendJson(res, 404, { error: 'الطلبية غير موجودة' });

            if (action === 'resend') {
                const r = await sendOrderConfirmationWhatsApp(order);
                return r.ok
                    ? sendJson(res, 200, { ok: true, message: '📨 تم إعادة إرسال رسالة التأكيد' })
                    : sendJson(res, 400, { error: r.error });
            }
            if (action === 'cancel' || action === 'no_answer' || action === 'phone_off') {
                order.confirmationStatus = action === 'cancel' ? 'cancelled' : action;
                order.lastUpdatedBy = actor;
                order.updatedAt = new Date().toISOString();
                if (action === 'no_answer') {
                    order.callAttempts = Math.max(3, (Number(order.callAttempts) || 0) + 1);
                }
                const lbl = action === 'cancel' ? 'تم إلغاء الطلبية' : (action === 'no_answer' ? 'تحديث الحالة: لم يرد (3 محاولات)' : 'تحديث الحالة: الهاتف مغلق');
                order.history = [...(order.history || []), { at: order.updatedAt, event: `${lbl} (${actor})` }];
                await db.upsert('shopify_orders', order);
                await logActivity(actor, `${lbl} — ${order.shopifyOrderName || order.reference}`, order.customerName);
                googleSheets.pushOrderToGoogleSheet(order, appSettings).catch(() => {});
                if (action === 'cancel') cancelShopifyOrder(order, appSettings).catch(() => {});
                let partnerNotified = false;
                if (action === 'no_answer' && isConnected) {
                    const mustafaPhone = String(appSettings.partner2Phone || '0666473014').trim();
                    const mustafaJid = formatWhatsAppNumber(mustafaPhone);
                    if (mustafaJid) {
                        const prodTxt = (order.items || []).map((i) => `${i.name} ×${i.qty}`).join('، ') || 'طلبية';
                        const alertMsg =
`📞 *تنبيه: زبون لم يرد (بعد 3 مكالمات)*

👤 الزبون: *${order.customerName}*
📱 الهاتف: *${order.phone}*
📍 الولاية: ${order.wilaya} - ${order.commune}
🛒 المنتج: ${prodTxt}
💰 المبلغ: *${Math.round(Number(order.totalAmount) || 0).toLocaleString()} دج*
🆔 الطلب: *${order.shopifyOrderName || order.reference}*

أخي مصطفى، هذا الزبون لم يرد على المكالمات — من فضلك اتصل به أنت الآن! 🙏`;
                        try {
                            await sendWhatsAppMessage(mustafaJid, alertMsg);
                            partnerNotified = true;
                        } catch (e) {}
                    }
                }
                return sendJson(res, 200, {
                    ok: true,
                    partnerNotified,
                    message: action === 'no_answer'
                        ? (partnerNotified ? '✅ تم تسجيل "لم يرد" وإرسال تنبيه واتساب لمصطفى إبراهيمي!' : '✅ تم تسجيل "لم يرد" (تعذر إرسال واتساب لمصطفى — تأكد من ربط الواتساب)')
                        : `✅ ${lbl} (${actor})`
                });
            }
            if (action === 'confirm' || action === 'send-dhd') {
                order.confirmationStatus = 'confirmed';
                order.confirmedBy = actor;
                order.lastUpdatedBy = actor;
                order.updatedAt = new Date().toISOString();
                order.history = [...(order.history || []), { at: order.updatedAt, event: `تأكيد من لوحة التحكم وإرسال إلى DHD (${actor})` }];
                await db.upsert('shopify_orders', order);
                await logActivity(actor, `تأكيد طلبية ${order.shopifyOrderName || order.reference}`, order.customerName);
                const dhdRes = await dispatchOrderToDhd(order);
                return dhdRes.ok
                    ? sendJson(res, 200, { ok: true, tracking: dhdRes.tracking, confirmedBy: actor, message: `🚚 تم التأكيد بواسطة ${actor} والتسجيل في DHD: ${dhdRes.tracking}` })
                    : sendJson(res, 200, { ok: false, message: `⚠️ تأكدت الطلبية بواسطة ${actor} لكن تعذر إرسالها لـ DHD: ${dhdRes.error}` });
            }
        }

        // CRUD المخزون
        if (pathname === '/api/inventory' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const prod = {
                _id: db.genId('prd'),
                name: String(b.name || '').trim(),
                sku: String(b.sku || '').trim(),
                shopifyMatch: String(b.shopifyMatch || '').trim(),
                imageUrl: String(b.imageUrl || '').trim(),
                costPrice: Number(b.costPrice) || 0,
                sellPrice: Number(b.sellPrice) || 0,
                quantity: Math.max(0, parseInt(b.quantity, 10) || 0),
                lowStockThreshold: Math.max(0, parseInt(b.lowStockThreshold, 10) || 5),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            };
            if (!prod.name) return sendJson(res, 400, { error: 'اسم المنتج مطلوب' });
            await db.upsert('inventory', prod);
            if (prod.quantity > 0) {
                await db.upsert('stock_movements', {
                    _id: db.genId('mov'),
                    productId: prod._id,
                    productName: prod.name,
                    type: 'in',
                    qty: prod.quantity,
                    note: 'رصيد افتتاحي',
                    date: new Date().toISOString()
                });
            }
            return sendJson(res, 200, { ok: true, product: prod });
        }

        const invMoveMatch = pathname.match(/^\/api\/inventory\/([^/]+)\/movement$/);
        if (invMoveMatch && req.method === 'POST') {
            const id = decodeURIComponent(invMoveMatch[1]);
            const prod = await db.get('inventory', id);
            if (!prod) return sendJson(res, 404, { error: 'المنتج غير موجود' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const qty = Math.max(0, parseInt(b.qty, 10) || 0);
            const type = ['in', 'out', 'return', 'adjust'].includes(b.type) ? b.type : 'in';
            const oldQty = Number(prod.quantity) || 0;
            let newQty = oldQty;
            if (type === 'in' || type === 'return') newQty = oldQty + qty;
            else if (type === 'out') newQty = Math.max(0, oldQty - qty);
            else newQty = qty;
            prod.quantity = newQty;
            prod.updatedAt = new Date().toISOString();
            await db.upsert('inventory', prod);
            await db.upsert('stock_movements', {
                _id: db.genId('mov'),
                productId: prod._id,
                productName: prod.name,
                type,
                qty,
                note: String(b.note || '').trim() || `من ${oldQty} إلى ${newQty}`,
                date: new Date().toISOString()
            });
            return sendJson(res, 200, { ok: true, product: prod });
        }

        const invIdMatch = pathname.match(/^\/api\/inventory\/([^/]+)$/);
        if (invIdMatch && req.method === 'PUT') {
            const id = decodeURIComponent(invIdMatch[1]);
            const existing = await db.get('inventory', id);
            if (!existing) return sendJson(res, 404, { error: 'المنتج غير موجود' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const updated = {
                ...existing,
                name: String(b.name ?? existing.name).trim(),
                sku: String(b.sku ?? existing.sku).trim(),
                shopifyMatch: String(b.shopifyMatch ?? existing.shopifyMatch).trim(),
                imageUrl: b.imageUrl !== undefined ? String(b.imageUrl || '').trim() : (existing.imageUrl || ''),
                costPrice: Number(b.costPrice ?? existing.costPrice) || 0,
                sellPrice: Number(b.sellPrice ?? existing.sellPrice) || 0,
                quantity: Math.max(0, parseInt(b.quantity ?? existing.quantity, 10) || 0),
                lowStockThreshold: Math.max(0, parseInt(b.lowStockThreshold ?? existing.lowStockThreshold, 10) || 5),
                updatedAt: new Date().toISOString()
            };
            await db.upsert('inventory', updated);
            return sendJson(res, 200, { ok: true, product: updated });
        }
        if (invIdMatch && req.method === 'DELETE') {
            await db.remove('inventory', decodeURIComponent(invIdMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // المصاريف
        if (pathname === '/api/expenses' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const exp = {
                _id: db.genId('exp'),
                title: String(b.title || '').trim(),
                category: String(b.category || 'أخرى').trim(),
                amount: Math.max(0, Number(b.amount) || 0),
                date: b.date || new Date().toISOString().slice(0, 10),
                createdAt: new Date().toISOString()
            };
            if (!exp.title) return sendJson(res, 400, { error: 'البيان مطلوب' });
            await db.upsert('expenses', exp);
            return sendJson(res, 200, { ok: true, expense: exp });
        }
        const expMatch = pathname.match(/^\/api\/expenses\/([^/]+)$/);
        if (expMatch && req.method === 'DELETE') {
            await db.remove('expenses', decodeURIComponent(expMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // حركة الصندوق / رأس المال / مسحوبات الشركاء
        if (pathname === '/api/capital' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const cap = {
                _id: db.genId('cap'),
                type: ['capital_in', 'cod_collected', 'withdrawal', 'partner_withdrawal'].includes(b.type) ? b.type : 'capital_in',
                partner: b.partner ? String(b.partner) : '',
                amount: Math.max(0, Number(b.amount) || 0),
                note: String(b.note || '').trim(),
                date: b.date || new Date().toISOString().slice(0, 10),
                createdAt: new Date().toISOString()
            };
            await db.upsert('capital_logs', cap);
            await logActivity('الإدارة', cap.type === 'partner_withdrawal' ? 'تسجيل سحب شريك' : 'حركة صندوق', `${cap.amount} دج — ${cap.note || cap.partner || cap.type}`);
            return sendJson(res, 200, { ok: true, entry: cap });
        }
        const capMatch = pathname.match(/^\/api\/capital\/([^/]+)$/);
        if (capMatch && req.method === 'DELETE') {
            await db.remove('capital_logs', decodeURIComponent(capMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // إزالة من القائمة السوداء
        const blMatch = pathname.match(/^\/api\/blacklist\/([^/]+)$/);
        if (blMatch && req.method === 'DELETE') {
            await db.remove('blacklist', decodeURIComponent(blMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // تسوية أموال DHD (كشف الحساب والدفعات)
        if (pathname === '/api/dhd-settlements' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const doc = {
                _id: db.genId('stl'),
                amount: Math.max(0, Number(b.amount) || 0),
                reference: String(b.reference || '').trim(),
                note: String(b.note || '').trim(),
                date: b.date || new Date().toISOString().slice(0, 10),
                createdAt: new Date().toISOString()
            };
            if (!doc.amount) return sendJson(res, 400, { error: 'المبلغ مطلوب' });
            await db.upsert('dhd_settlements', doc);
            return sendJson(res, 200, { ok: true, settlement: doc });
        }
        const stlMatch = pathname.match(/^\/api\/dhd-settlements\/([^/]+)$/);
        if (stlMatch && req.method === 'DELETE') {
            await db.remove('dhd_settlements', decodeURIComponent(stlMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // حاسبة الإعلانات (حملات Facebook / TikTok / Instagram)
        if (pathname === '/api/ad-campaigns' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const doc = {
                _id: db.genId('ad'),
                name: String(b.name || '').trim() || 'حملة إعلانية',
                platform: String(b.platform || 'Facebook').trim(),
                productName: String(b.productName || 'كل المتجر').trim(),
                spend: Math.max(0, Number(b.spend) || 0),
                date: b.date || new Date().toISOString().slice(0, 10),
                createdAt: new Date().toISOString()
            };
            if (!doc.spend) return sendJson(res, 400, { error: 'مصروف الإعلان مطلوب' });
            await db.upsert('ad_campaigns', doc);
            return sendJson(res, 200, { ok: true, campaign: doc });
        }
        const adMatch = pathname.match(/^\/api\/ad-campaigns\/([^/]+)$/);
        if (adMatch && req.method === 'DELETE') {
            await db.remove('ad_campaigns', decodeURIComponent(adMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // ربط حساب إعلانات Meta Business (Ad Account) ومزامنة الحملات
        if (pathname === '/api/meta-ads/accounts' && req.method === 'GET') {
            const token = metaAds.getMetaAdsToken(appSettings, config);
            const accounts = await metaAds.listAdAccounts(token);
            return sendJson(res, 200, { ok: true, accounts });
        }

        if (pathname === '/api/meta-ads/sync' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const token = metaAds.getMetaAdsToken(appSettings, config);
            const adAccountId = String(b.adAccountId || appSettings.metaAdAccountId || '').trim();
            const datePreset = String(b.datePreset || 'last_30d').trim();
            const currencyRate = Number(b.currencyRate || appSettings.metaCurrencyRate || 245) || 245;

            const [existingCampaigns, inventory] = await Promise.all([
                db.list('ad_campaigns'),
                db.list('inventory')
            ]);
            const result = await metaAds.fetchMetaCampaignInsights({
                token,
                adAccountId,
                datePreset,
                currencyRate,
                existingCampaigns,
                inventory
            });
            for (const c of result.campaigns) {
                await db.upsert('ad_campaigns', c);
            }
            if (adAccountId !== appSettings.metaAdAccountId || currencyRate !== appSettings.metaCurrencyRate) {
                appSettings = await db.saveSettings({ metaAdAccountId: adAccountId, metaCurrencyRate: currencyRate });
            }
            return sendJson(res, 200, {
                ok: true,
                syncedCount: result.campaigns.length,
                currency: result.accountCurrency,
                rate: result.rate
            });
        }

        // الموظفان الذكيان (موظف المحاسبة + موظف تتبع الطلبيات)
        if ((pathname === '/api/agents/accounting' || pathname === '/api/agents/tracking') && req.method === 'POST') {
            const raw = await readRawBody(req);
            const { question, history } = JSON.parse(raw.toString('utf8') || '{}');
            const [shopifyOrders, inventory, expenses, capitalLogs, dhdSettlements, adCampaigns, blacklist] = await Promise.all([
                db.list('shopify_orders'),
                db.list('inventory'),
                db.list('expenses'),
                db.list('capital_logs'),
                db.list('dhd_settlements'),
                db.list('ad_campaigns'),
                db.list('blacklist')
            ]);
            const summary = computeFinancialSummary({
                dhdOrders: cachedOrders,
                shopifyOrders,
                inventory,
                expenses,
                capitalLogs,
                dhdSettlements,
                adCampaigns,
                lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
            });
            const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
            const out = pathname.endsWith('accounting')
                ? await askAccountingAgent({ question, summary, recentExpenses: expenses, geminiKey, history: Array.isArray(history) ? history : [] })
                : await askTrackingAgent({ question, summary, dhdOrders: cachedOrders, shopifyOrders, blacklist, geminiKey, history: Array.isArray(history) ? history : [] });
            return sendJson(res, 200, out);
        }

        // 🔍 فحص وسحب طلبات الـ Draft المفتوحة من Shopify Admin API
        if (pathname === '/api/shopify/draft-orders/sync' && req.method === 'POST') {
            const drafts = await fetchShopifyDraftOrders(appSettings);
            let added = 0;
            for (const d of drafts) {
                const r = await handleIncomingDraftOrder(d);
                if (r && r.ok) added++;
            }
            await logActivity('الفريق', 'فحص طلبات Draft من Shopify', `المفتوحة: ${drafts.length} | الجديدة: ${added}`);
            return sendJson(res, 200, { ok: true, totalOpen: drafts.length, added, message: `📝 تم فحص ${drafts.length} طلبية Draft (جديد: ${added})` });
        }

        // حفظ الإعدادات
        if (pathname === '/api/settings' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const patch = {
                storeName: String(b.storeName || 'BZ STORE').trim(),
                storeUrl: String(b.storeUrl || '').trim(),
                adminPhones: Array.isArray(b.adminPhones) ? b.adminPhones.map((s) => String(s).trim()).filter(Boolean) : getAdminPhones(),
                lowStockThreshold: Math.max(0, parseInt(b.lowStockThreshold, 10) || 5),
                defaultWilayaFee: Math.max(0, Number(b.defaultWilayaFee) || 600),
                autoConfirmMessage: Boolean(b.autoConfirmMessage),
                autoSendToDhdOnConfirm: Boolean(b.autoSendToDhdOnConfirm),
                autoFollowUp: b.autoFollowUp !== undefined ? Boolean(b.autoFollowUp) : (appSettings.autoFollowUp !== false),
                followUpDelayMinutes: b.followUpDelayMinutes !== undefined ? Math.max(15, Number(b.followUpDelayMinutes) || 120) : (appSettings.followUpDelayMinutes ?? 120)
            };
            if (b.partner1Name !== undefined) patch.partner1Name = String(b.partner1Name).trim() || 'الشريك 1';
            if (b.partner1Share !== undefined) patch.partner1Share = Math.min(100, Math.max(0, Number(b.partner1Share) || 50));
            if (b.partner2Name !== undefined) patch.partner2Name = String(b.partner2Name).trim() || 'الشريك 2';
            if (b.partner2Share !== undefined) patch.partner2Share = Math.min(100, Math.max(0, Number(b.partner2Share) || 50));
            if (b.googleSheetWebhookUrl !== undefined) patch.googleSheetWebhookUrl = String(b.googleSheetWebhookUrl || '').trim();
            if (b.googleSheetAutoSync !== undefined) patch.googleSheetAutoSync = Boolean(b.googleSheetAutoSync);
            if (b.shopifyStoreDomain !== undefined) patch.shopifyStoreDomain = String(b.shopifyStoreDomain || '').trim();
            if (b.shopifyAdminToken !== undefined && String(b.shopifyAdminToken).trim()) patch.shopifyAdminToken = String(b.shopifyAdminToken).trim();
            if (b.autoRecoverDrafts !== undefined) patch.autoRecoverDrafts = Boolean(b.autoRecoverDrafts);
            if (b.telegramBotToken !== undefined && String(b.telegramBotToken).trim()) {
                patch.telegramBotToken = String(b.telegramBotToken).trim();
            }
            if (b.elevenlabsApiKey !== undefined && String(b.elevenlabsApiKey).trim()) {
                patch.elevenlabsApiKey = String(b.elevenlabsApiKey).trim();
            }
            if (b.elevenlabsVoiceId !== undefined) {
                patch.elevenlabsVoiceId = String(b.elevenlabsVoiceId || '').trim() || 'pNInz6obpgDQGcFmaJgB';
            }
            if (b.autoVoiceTracking !== undefined) {
                patch.autoVoiceTracking = Boolean(b.autoVoiceTracking);
            }
            if (b.telegramNightlyHour !== undefined) patch.telegramNightlyHour = String(b.telegramNightlyHour || '23:00').trim();
            if (b.monthlyProfitGoal !== undefined) patch.monthlyProfitGoal = Math.max(1000, Number(b.monthlyProfitGoal) || 100000);
            if (b.maxCampaignCpaAlert !== undefined) patch.maxCampaignCpaAlert = Math.max(100, Number(b.maxCampaignCpaAlert) || 1200);
            if (b.maxReturnRateAlert !== undefined) patch.maxReturnRateAlert = Math.min(95, Math.max(5, Number(b.maxReturnRateAlert) || 30));
            if (b.syncTelegramToFinance !== undefined) patch.syncTelegramToFinance = Boolean(b.syncTelegramToFinance);
            if (b.dashboardPin && String(b.dashboardPin).trim()) {
                patch.dashboardPin = String(b.dashboardPin).trim();
            }
            if (b.metaAdsToken !== undefined && String(b.metaAdsToken).trim()) {
                patch.metaAdsToken = String(b.metaAdsToken).trim();
            }
            if (b.metaAdAccountId !== undefined) {
                patch.metaAdAccountId = String(b.metaAdAccountId || '').trim();
            }
            if (b.metaCurrencyRate !== undefined) {
                patch.metaCurrencyRate = Math.max(1, Number(b.metaCurrencyRate) || 245);
            }
            if (b.metaPageToken !== undefined && String(b.metaPageToken).trim()) {
                patch.metaPageToken = String(b.metaPageToken).trim();
            }
            if (b.metaAutoReply !== undefined) patch.metaAutoReply = Boolean(b.metaAutoReply);
            if (b.metaAutoCommentReply !== undefined) patch.metaAutoCommentReply = Boolean(b.metaAutoCommentReply);
            if (b.facebookPageId !== undefined) patch.facebookPageId = String(b.facebookPageId || '').trim();
            if (b.instagramBusinessId !== undefined) patch.instagramBusinessId = String(b.instagramBusinessId || '').trim();
            if (b.autoSocialPublish !== undefined) patch.autoSocialPublish = Boolean(b.autoSocialPublish);
            if (b.socialPublishTime !== undefined) patch.socialPublishTime = String(b.socialPublishTime || '18:00').trim() || '18:00';
            if (b.workAlarmEnabled !== undefined) patch.workAlarmEnabled = Boolean(b.workAlarmEnabled);
            if (b.adminWorkAlarmTime !== undefined) patch.adminWorkAlarmTime = String(b.adminWorkAlarmTime || '09:00').trim() || '09:00';
            if (b.staffWorkAlarmTime !== undefined) patch.staffWorkAlarmTime = String(b.staffWorkAlarmTime || '10:00').trim() || '10:00';
            if (b.smtpHost !== undefined) patch.smtpHost = String(b.smtpHost || '').trim();
            if (b.smtpPort !== undefined) patch.smtpPort = Number(b.smtpPort) || 465;
            if (b.smtpUser !== undefined) patch.smtpUser = String(b.smtpUser || '').trim();
            if (b.smtpPass !== undefined && String(b.smtpPass).trim()) patch.smtpPass = String(b.smtpPass).trim();
            if (b.resendApiKey !== undefined && String(b.resendApiKey).trim()) patch.resendApiKey = String(b.resendApiKey).trim();
            if (b.commissionPerDelivered !== undefined) patch.commissionPerDelivered = Math.max(0, Number(b.commissionPerDelivered) || 0);
            if (b.vapiApiKey !== undefined && String(b.vapiApiKey).trim()) patch.vapiApiKey = String(b.vapiApiKey).trim();
            if (b.vapiAssistantId !== undefined) patch.vapiAssistantId = String(b.vapiAssistantId || '').trim();
            if (b.vapiPhoneNumberId !== undefined) patch.vapiPhoneNumberId = String(b.vapiPhoneNumberId || '').trim();
            if (b.twilioAccountSid !== undefined && String(b.twilioAccountSid).trim()) patch.twilioAccountSid = String(b.twilioAccountSid).trim();
            if (b.twilioAuthToken !== undefined && String(b.twilioAuthToken).trim()) patch.twilioAuthToken = String(b.twilioAuthToken).trim();
            if (b.twilioFromPhone !== undefined) patch.twilioFromPhone = String(b.twilioFromPhone || '').trim();
            appSettings = await db.saveSettings(patch);
            if (patch.telegramBotToken) {
                await telegramBot.initTelegramWebhook(patch.telegramBotToken, getPublicBaseUrl());
            }
            await logActivity('الإدارة', 'تحديث إعدادات النظام', patch.storeName);
            return sendJson(res, 200, { ok: true });
        }

        // 🤝 دفتر الشركاء (شراكة عمل - تيليجرام + الموقع)
        const tgFileMatch = pathname.match(/^\/api\/telegram\/file\/([^/]+)$/);
        if (tgFileMatch && req.method === 'GET') {
            const tgTok = telegramBot.getTelegramToken(appSettings, config);
            if (!tgTok) return sendJson(res, 400, { error: 'توكن تيليجرام غير مضبوط' });
            const f = await telegramBot.downloadTelegramFile(tgTok, decodeURIComponent(tgFileMatch[1]));
            res.writeHead(200, { 'Content-Type': f.contentType || 'image/jpeg' });
            return res.end(f.buffer);
        }

        if (pathname === '/api/partner-ledger' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const partnerKey = b.partnerKey === 'partner2' ? 'partner2' : 'partner1';
            const partnerName = partnerKey === 'partner2' ? (appSettings.partner2Name || 'مصطفى إبراهيمي') : (appSettings.partner1Name || 'زينو بوزكري');
            const entry = {
                _id: db.genId('led'),
                partnerKey,
                partnerName,
                type: ['transfer', 'usd_purchase', 'expense', 'capital_in', 'withdrawal', 'settlement'].includes(b.type) ? b.type : 'expense',
                amountDzd: Math.max(0, Math.round(Number(b.amountDzd) || 0)),
                amountUsd: Math.max(0, Number(b.amountUsd) || 0),
                description: String(b.description || '').trim() || 'عملية مالية',
                photoFileId: '',
                status: 'confirmed',
                confirmedBy: actor,
                confirmedAt: new Date().toISOString(),
                createdAt: new Date().toISOString()
            };
            await db.upsert('partner_ledger', entry);
            await logActivity(actor, 'إضافة عملية في دفتر الشركاء', `${entry.partnerName}: ${entry.amountDzd} دج`);
            return sendJson(res, 200, { ok: true, entry });
        }

        const ledConfirmMatch = pathname.match(/^\/api\/partner-ledger\/([^/]+)\/confirm$/);
        if (ledConfirmMatch && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const entry = await db.get('partner_ledger', decodeURIComponent(ledConfirmMatch[1]));
            if (!entry) return sendJson(res, 404, { error: 'العملية غير موجودة' });
            entry.status = 'confirmed';
            entry.confirmedBy = actor;
            entry.confirmedAt = new Date().toISOString();
            await db.upsert('partner_ledger', entry);
            await logActivity(actor, 'تأكيد عملية شريك', `${entry.description} (${entry.amountDzd} دج)`);
            return sendJson(res, 200, { ok: true, entry });
        }

        const ledDelMatch = pathname.match(/^\/api\/partner-ledger\/([^/]+)$/);
        if (ledDelMatch && req.method === 'DELETE') {
            await db.remove('partner_ledger', decodeURIComponent(ledDelMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // إرسال رسالة واتساب مباشرة (للأدمن)
        if (pathname === '/api/whatsapp/send' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const jid = formatWhatsAppNumber(b.phone);
            const text = String(b.message || '').trim();
            if (!jid || !text) return sendJson(res, 400, { error: 'رقم الهاتف أو الرسالة غير صالح' });
            await sendWhatsAppMessage(jid, text);
            if (b.orderId) {
                const ord = await db.get('shopify_orders', b.orderId);
                if (ord) {
                    ord.history = [...(ord.history || []), { at: new Date().toISOString(), event: `إرسال رسالة واتساب مباشرة: "${text.slice(0, 60)}"` }];
                    await db.upsert('shopify_orders', ord);
                }
            }
            await logActivity('الفريق', `إرسال رسالة واتساب إلى ${b.phone}`, text.slice(0, 50));
            return sendJson(res, 200, { ok: true, jid });
        }

        // 📊 مزامنة Google Sheets المتطورة
        if (pathname === '/api/google-sheets/sync' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            if (b.webhookUrl) {
                appSettings = await db.saveSettings({
                    googleSheetWebhookUrl: String(b.webhookUrl).trim(),
                    googleSheetAutoSync: b.autoSync !== undefined ? Boolean(b.autoSync) : Boolean(appSettings.googleSheetAutoSync)
                });
            }
            const [shopifyOrders, inventory, expenses, capitalLogs, dhdSettlements, adCampaigns] = await Promise.all([
                db.list('shopify_orders'), db.list('inventory'), db.list('expenses'),
                db.list('capital_logs'), db.list('dhd_settlements'), db.list('ad_campaigns')
            ]);
            const summary = computeFinancialSummary({
                dhdOrders: cachedOrders, shopifyOrders, inventory, expenses, capitalLogs, dhdSettlements, adCampaigns,
                settings: appSettings, lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
            });
            const dhdOrders = cachedOrders.map((o) => ({ ...o, norm: dhd.normalizeDhdStatus(o) }));
            const result = await googleSheets.syncAllToGoogleSheet({
                shopifyOrders, dhdOrders, inventory, summary, settings: appSettings
            });
            await logActivity('الإدارة', 'مزامنة Google Sheet', `${result.ordersSynced} طلبية • ${result.inventorySynced} منتج`);
            return sendJson(res, 200, result);
        }

        // 💾 تحميل نسخة احتياطية كاملة للمتجر (Backup JSON)
        if (pathname === '/api/backup.json' && req.method === 'GET') {
            const [shopifyOrders, inventory, stockMovements, expenses, capitalLogs, dhdSettlements, adCampaigns, blacklist, activityLogs] = await Promise.all([
                db.list('shopify_orders'), db.list('inventory'), db.list('stock_movements'),
                db.list('expenses'), db.list('capital_logs'), db.list('dhd_settlements'),
                db.list('ad_campaigns'), db.list('blacklist'), db.list('activity_logs')
            ]);
            const backup = {
                exportedAt: new Date().toISOString(),
                store: getStoreName(),
                shopifyOrders, inventory, stockMovements, expenses, capitalLogs,
                dhdSettlements, adCampaigns, blacklist, activityLogs
            };
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': `attachment; filename="bz-store-backup-${new Date().toISOString().slice(0, 10)}.json"`
            });
            return res.end(JSON.stringify(backup, null, 2));
        }

        // 👥 إدارة حسابات الموظفين بصلاحيات محددة (بالإيميل + كود تلقائي + رابط تأكيد وتحميل التطبيق)
        if (pathname === '/api/staff' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const username = String(b.username || '').trim();
            const email = String(b.email || '').trim().toLowerCase();
            const phone = String(b.phone || '').trim();
            let pw = String(b.password || '').trim();
            if (!pw) pw = String(Math.floor(100000 + Math.random() * 900000));
            const role = ['admin', 'confirm_only', 'tracking_only'].includes(b.role) ? b.role : 'confirm_only';
            if (!username && !email) return sendJson(res, 400, { error: 'اسم الموظف أو الإيميل مطلوب' });
            const current = Array.isArray(appSettings.staffUsers) ? appSettings.staffUsers : [];
            const inviteToken = crypto.randomBytes(12).toString('hex');
            const newUser = {
                _id: db.genId('stf'),
                username: username || email.split('@')[0],
                email,
                phone,
                passwordHash: hashStaffPassword(pw),
                role,
                inviteToken,
                emailVerified: false,
                createdAt: new Date().toISOString()
            };
            appSettings = await db.saveSettings({ staffUsers: [...current, newUser] });
            const roleLbl = role === 'admin' ? 'أدمن كامل' : (role === 'tracking_only' ? 'موظف تتبع الطلبيات فقط' : 'موظف تأكيد الطلبيات فقط');
            await logActivity('الإدارة', 'إضافة حساب موظف', `${newUser.username}${email ? ` (${email})` : ''}${phone ? ` — ${phone}` : ''} — ${roleLbl}`);

            const inviteUrl = `${getPublicBaseUrl()}/staff-confirm?token=${encodeURIComponent(inviteToken)}`;
            let emailRes = { ok: false };
            if (email) {
                emailRes = await emailService.sendStaffInviteEmail({
                    toEmail: email,
                    staffName: newUser.username,
                    roleLabel: roleLbl,
                    inviteCode: pw,
                    inviteUrl,
                    storeName: getStoreName(),
                    settings: appSettings
                });
            }
            let waOrSmsRes = { waOk: false, smsOk: false };
            if (phone) {
                const waInvite =
`مرحباً ${newUser.username} 👋

تمت إضافتك كموظف في نظام *${getStoreName()}* (${roleLbl}) ✅

📧 الإيميل: *${email}*
🔑 كود الدخول: *${pw}*

📲 اضغط على الرابط لتأكيد حسابك وتحميل التطبيق على هاتفك:
${inviteUrl}`;
                const smsInvite = `${getStoreName()}: مرحباً ${newUser.username}، حسابك جاهز (${roleLbl}). الإيميل: ${email} | الكود: ${pw} | الرابط: ${inviteUrl}`;
                waOrSmsRes = await notifyCustomerBoth(phone, waInvite, smsInvite);
            }
            const subjectEnc = encodeURIComponent(`تأكيد حسابك في ${getStoreName()} وتحميل التطبيق`);
            const bodyEnc = encodeURIComponent(`مرحباً ${newUser.username}،\nتمت إضافتك في ${getStoreName()} (${roleLbl}).\nالإيميل: ${email}\nكود الدخول: ${pw}\nاضغط على الرابط لتأكيد الإيميل وتحميل التطبيق:\n${inviteUrl}`);
            const mailtoUrl = email ? `mailto:${encodeURIComponent(email)}?subject=${subjectEnc}&body=${bodyEnc}` : '';

            return sendJson(res, 200, {
                ok: true,
                user: { _id: newUser._id, username: newUser.username, email, phone, role, emailVerified: false },
                inviteUrl,
                inviteCode: pw,
                emailSent: Boolean(emailRes.ok),
                emailError: emailRes.error || '',
                waSent: Boolean(waOrSmsRes.waOk),
                smsSent: Boolean(waOrSmsRes.smsOk),
                mailtoUrl
            });
        }
        const staffDelMatch = pathname.match(/^\/api\/staff\/([^/]+)$/);
        if (staffDelMatch && req.method === 'DELETE') {
            const id = decodeURIComponent(staffDelMatch[1]);
            const nextList = (appSettings.staffUsers || []).filter((u) => u._id !== id);
            appSettings = await db.saveSettings({ staffUsers: nextList });
            await logActivity('الإدارة', 'حذف حساب موظف', id);
            return sendJson(res, 200, { ok: true });
        }

        // 👷 العمال والأجور + رسائل واتساب للعمال
        if (pathname === '/api/workers' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const name = String(b.name || '').trim();
            const phone = String(b.phone || '').trim();
            if (!name || !phone) return sendJson(res, 400, { error: 'اسم العامل ورقم الهاتف مطلوبان' });
            const worker = {
                _id: b._id || db.genId('wrk'),
                name,
                phone,
                roleTitle: String(b.roleTitle || '').trim() || 'عامل',
                dailyRate: Math.max(0, Number(b.dailyRate) || 0),
                note: String(b.note || '').trim(),
                createdAt: new Date().toISOString()
            };
            await db.upsert('workers', worker);
            await logActivity(getActorName(req, sessionUser), 'تسجيل عامل', `${name} (${phone})`);
            return sendJson(res, 200, { ok: true, worker });
        }
        const workerDelMatch = pathname.match(/^\/api\/workers\/([^/]+)$/);
        if (workerDelMatch && req.method === 'DELETE') {
            const id = decodeURIComponent(workerDelMatch[1]);
            await db.remove('workers', id);
            await logActivity(getActorName(req, sessionUser), 'حذف عامل', id);
            return sendJson(res, 200, { ok: true });
        }
        if (pathname === '/api/worker-logs' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const workerId = String(b.workerId || '').trim();
            const worker = workerId ? await db.get('workers', workerId) : null;
            if (!worker) return sendJson(res, 404, { error: 'العامل غير موجود' });
            const logItem = {
                _id: db.genId('wlg'),
                workerId: worker._id,
                workerName: worker.name,
                workerPhone: worker.phone,
                date: String(b.date || new Date().toISOString().slice(0, 10)).slice(0, 10),
                duration: String(b.duration || '').trim() || 'يوم كامل',
                amount: Math.max(0, Number(b.amount) || 0),
                paid: Boolean(b.paid),
                note: String(b.note || '').trim(),
                createdAt: new Date().toISOString()
            };
            await db.upsert('worker_logs', logItem);
            await logActivity(getActorName(req, sessionUser), 'تسجيل يومية عامل', `${worker.name}: ${logItem.duration} — ${logItem.amount} دج`);
            return sendJson(res, 200, { ok: true, log: logItem });
        }
        const wlogToggleMatch = pathname.match(/^\/api\/worker-logs\/([^/]+)\/toggle-paid$/);
        if (wlogToggleMatch && req.method === 'POST') {
            const id = decodeURIComponent(wlogToggleMatch[1]);
            const item = await db.get('worker_logs', id);
            if (!item) return sendJson(res, 404, { error: 'السجل غير موجود' });
            item.paid = !item.paid;
            item.paidAt = item.paid ? new Date().toISOString() : null;
            await db.upsert('worker_logs', item);
            return sendJson(res, 200, { ok: true, paid: item.paid });
        }
        const wlogDelMatch = pathname.match(/^\/api\/worker-logs\/([^/]+)$/);
        if (wlogDelMatch && req.method === 'DELETE') {
            const id = decodeURIComponent(wlogDelMatch[1]);
            await db.remove('worker_logs', id);
            return sendJson(res, 200, { ok: true });
        }
        if (pathname === '/api/workers/message' && req.method === 'POST') {
            if (!isConnected) return sendJson(res, 400, { error: 'واتساب غير متصل حالياً' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const workerId = String(b.workerId || 'all').trim();
            const message = String(b.message || '').trim();
            if (!message) return sendJson(res, 400, { error: 'اكتب نص الرسالة أولاً' });
            const allWorkers = await db.list('workers');
            const targets = workerId === 'all' ? allWorkers : allWorkers.filter((w) => w._id === workerId);
            if (targets.length === 0) return sendJson(res, 404, { error: 'لا يوجد عمال محددون' });
            let sentCount = 0;
            let failCount = 0;
            for (const w of targets) {
                const waId = formatWhatsAppNumber(w.phone);
                if (!waId) { failCount++; continue; }
                try {
                    await sendWhatsAppMessage(waId, `مرحباً *${w.name}* 👋\n\n${message}\n\n— إدارة *${getStoreName()}*`);
                    sentCount++;
                } catch (e) {
                    failCount++;
                }
            }
            await logActivity(getActorName(req, sessionUser), 'إرسال رسالة واتساب للعمال', `نجح: ${sentCount} | فشل: ${failCount}`);
            return sendJson(res, 200, { ok: true, sentCount, failCount, message: `📲 تم إرسال الرسالة إلى ${sentCount} عامل${failCount > 0 ? ` (تعذر ${failCount})` : ''}` });
        }

        // 🔎 البحث عن المنتجات (Product Research — Ad Library + Instagram + Facebook DZ)
        if (pathname === '/api/product-research/search' && req.method === 'POST') {
            const raw = await readRawBody(req, 5 * 1024 * 1024);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const query = String(b.query || '').trim();
            const imageBase64 = String(b.imageBase64 || '');
            const imageMime = String(b.imageMime || 'image/jpeg');
            const platform = ['all', 'facebook', 'instagram'].includes(b.platform) ? b.platform : 'all';
            if (!query && !imageBase64) {
                return sendJson(res, 400, { error: 'يرجى كتابة اسم المنتج أو رفع صورة له' });
            }
            const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
            const analysis = await productResearch.analyzeProductForResearch({ query, imageBase64, imageMime, geminiKey });
            const links = productResearch.buildSearchLinks(analysis.keywords || [], platform);
            const metaToken = metaAds.getMetaAdsToken(appSettings, config) || process.env.META_PAGE_TOKEN || config.meta_page_token;
            const adLibrary = await productResearch.queryMetaAdLibrary({ keywords: analysis.keywords || [], token: metaToken, platform });
            return sendJson(res, 200, { ok: true, analysis, links, adLibrary });
        }

        if (pathname === '/api/product-research/save' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const doc = {
                _id: db.genId('prd_res'),
                nameAr: String(b.nameAr || 'منتج').trim(),
                nameFr: String(b.nameFr || '').trim(),
                category: String(b.category || 'عام').trim(),
                winScore: Number(b.winScore) || 0,
                status: ['studying', 'testing', 'winner', 'rejected'].includes(b.status) ? b.status : 'studying',
                recommendedPriceDzd: Number(b.recommendedPriceDzd) || 0,
                estimatedCostDzd: Number(b.estimatedCostDzd) || 0,
                keywords: Array.isArray(b.keywords) ? b.keywords : [],
                note: String(b.note || '').trim(),
                savedBy: actor,
                createdAt: new Date().toISOString()
            };
            await db.upsert('product_research', doc);
            await logActivity(actor, 'حفظ منتج في Product Research', doc.nameAr);
            return sendJson(res, 200, { ok: true, item: doc });
        }

        if (pathname === '/api/voice/test' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const phone = b.phone || getAdminPhones()[0] || config.my_phone_number;
            const waId = formatWhatsAppNumber(phone);
            if (!waId || !isConnected) return sendJson(res, 400, { error: 'واتساب غير متصل أو رقم غير صالح' });
            const txt = String(b.text || `السلام عليكم، هذا اختبار للفوكال الذكي من متجر ${getStoreName()}. طلبيتك راهي في الطريق وستصلك قريباً إن شاء الله.`).trim();
            const ok = await sendVoiceNote(waId, txt);
            return ok
                ? sendJson(res, 200, { ok: true, message: '🎙️ تم إرسال الفوكال التجريبي عبر الواتساب!' })
                : sendJson(res, 400, { error: 'تأكد من إضافة ElevenLabs API Key الصحيح في الإعدادات' });
        }

        const prIdMatch = pathname.match(/^\/api\/product-research\/([^/]+)$/);
        if (prIdMatch && req.method === 'PUT') {
            const id = decodeURIComponent(prIdMatch[1]);
            const existing = await db.get('product_research', id);
            if (!existing) return sendJson(res, 404, { error: 'المنتج غير موجود' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            if (b.status && ['studying', 'testing', 'winner', 'rejected'].includes(b.status)) {
                existing.status = b.status;
            }
            if (b.note !== undefined) existing.note = String(b.note).trim();
            existing.updatedAt = new Date().toISOString();
            await db.upsert('product_research', existing);
            return sendJson(res, 200, { ok: true, item: existing });
        }
        if (prIdMatch && req.method === 'DELETE') {
            await db.remove('product_research', decodeURIComponent(prIdMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // 🔄 سحب الطلبيات المفتوحة/المفقودة من Shopify Admin API
        if (pathname === '/api/shopify/orders/sync' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const rawOrders = await fetchRecentShopifyOrders(appSettings, 50);
            let imported = 0;
            for (const rawOrd of rawOrders) {
                const parsed = parseShopifyOrder(rawOrd, appSettings);
                const exists = await db.get('shopify_orders', parsed._id);
                if (!exists) {
                    await db.upsert('shopify_orders', parsed);
                    imported++;
                }
            }
            await logActivity(actor, 'سحب طلبيات Shopify', `المفحوصة: ${rawOrders.length} | الجديدة: ${imported}`);
            return sendJson(res, 200, { ok: true, checked: rawOrders.length, imported, message: `🔄 تم فحص ${rawOrders.length} طلبية من Shopify (تم استيراد ${imported} جديدة)` });
        }

        // 🧹 تنظيف كل الطلبيات التجريبية (#BZ-...)
        if (pathname === '/api/shopify-orders/cleanup-test' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const all = await db.list('shopify_orders');
            let removed = 0;
            for (const o of all) {
                if (o.isTest || String(o.shopifyOrderName || '').startsWith('#BZ-') || String(o.shopifyOrderId || '').startsWith('manual_')) {
                    await db.remove('shopify_orders', o._id);
                    removed++;
                }
            }
            await logActivity(actor, 'تنظيف الطلبيات التجريبية', `تم حذف ${removed} طلبية`);
            return sendJson(res, 200, { ok: true, removed, message: `🧹 تم حذف ${removed} طلبية تجريبية بنجاح` });
        }

        // 🏭 إدارة ديون وفواتير الموردين (#11 ربط تلقائي بالمخزون)
        if (pathname === '/api/suppliers' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const doc = {
                _id: db.genId('sup'),
                name: String(b.name || '').trim() || 'مورد',
                productName: String(b.productName || '').trim(),
                productId: String(b.productId || '').trim(),
                qty: Math.max(0, parseInt(b.qty, 10) || 0),
                totalAmount: Math.max(0, Number(b.totalAmount) || 0),
                paidAmount: Math.max(0, Number(b.paidAmount) || 0),
                note: String(b.note || '').trim(),
                date: b.date || new Date().toISOString().slice(0, 10),
                createdAt: new Date().toISOString()
            };
            if (!doc.totalAmount) return sendJson(res, 400, { error: 'المبلغ الإجمالي مطلوب' });
            await db.upsert('suppliers', doc);

            // ربط مباشر بالمخزون إذا تم اختيار منتج وكمية
            let stockUpdatedMsg = '';
            if (doc.productId && doc.qty > 0) {
                const prod = await db.get('inventory', doc.productId);
                if (prod) {
                    const oldQty = Number(prod.quantity) || 0;
                    const oldCost = Number(prod.costPrice) || 0;
                    const newUnitCost = Math.round(doc.totalAmount / doc.qty);
                    prod.quantity = oldQty + doc.qty;
                    if (newUnitCost > 0) {
                        prod.costPrice = oldQty > 0 && oldCost > 0
                            ? Math.round(((oldQty * oldCost) + doc.totalAmount) / prod.quantity)
                            : newUnitCost;
                    }
                    prod.updatedAt = new Date().toISOString();
                    await db.upsert('inventory', prod);
                    await db.upsert('stock_movements', {
                        _id: db.genId('mov'),
                        productId: prod._id,
                        productName: prod.name,
                        type: 'in',
                        qty: doc.qty,
                        orderRef: doc._id,
                        note: `شراء من المورد ${doc.name} (${doc.totalAmount.toLocaleString()} دج)`,
                        date: new Date().toISOString()
                    });
                    stockUpdatedMsg = ` + زيادة ${doc.qty} قطعة في مخزون ${prod.name}`;
                }
            }
            await logActivity(actor, 'إضافة فاتورة مورد', `${doc.name}: ${doc.totalAmount} دج${stockUpdatedMsg}`);
            return sendJson(res, 200, { ok: true, supplier: doc, stockUpdated: Boolean(stockUpdatedMsg) });
        }
        const supPayMatch = pathname.match(/^\/api\/suppliers\/([^/]+)\/pay$/);
        if (supPayMatch && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const sup = await db.get('suppliers', decodeURIComponent(supPayMatch[1]));
            if (!sup) return sendJson(res, 404, { error: 'الفاتورة غير موجودة' });
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const addAmt = Math.max(0, Number(b.amount) || 0);
            sup.paidAmount = Math.min(sup.totalAmount, (Number(sup.paidAmount) || 0) + addAmt);
            sup.updatedAt = new Date().toISOString();
            await db.upsert('suppliers', sup);
            await logActivity(actor, 'تسديد دفعة للمورد', `${sup.name}: +${addAmt} دج`);
            return sendJson(res, 200, { ok: true, supplier: sup });
        }
        const supDelMatch = pathname.match(/^\/api\/suppliers\/([^/]+)$/);
        if (supDelMatch && req.method === 'DELETE') {
            await db.remove('suppliers', decodeURIComponent(supDelMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // 📱 النشر التلقائي اليومي على فيسبوك وإنستغرام
        if (pathname === '/api/social/detect-pages' && req.method === 'POST') {
            const pageToken = process.env.META_PAGE_TOKEN || appSettings.metaPageToken || config.meta_page_token;
            if (!pageToken) return sendJson(res, 400, { error: 'أضف Meta Page Access Token في الإعدادات أولاً' });
            const detected = await socialPublisher.detectMetaPagesAndInstagram(pageToken);
            appSettings = await db.saveSettings({
                facebookPageId: detected.facebookPageId || appSettings.facebookPageId,
                instagramBusinessId: detected.instagramBusinessId || appSettings.instagramBusinessId
            });
            return sendJson(res, 200, { ok: true, ...detected });
        }

        if (pathname === '/api/social/generate-caption' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
            const caption = await socialPublisher.generateProductPostCaption({
                productName: b.productName,
                priceDzd: b.priceDzd,
                storeName: getStoreName(),
                storeUrl: getStoreUrl()
            }, geminiKey);
            return sendJson(res, 200, { ok: true, caption });
        }

        if (pathname === '/api/social/upload-image' && req.method === 'POST') {
            const raw = await readRawBody(req, 6 * 1024 * 1024);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const dataUrl = String(b.dataUrl || '');
            const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
            if (!m) return sendJson(res, 400, { error: 'صيغة الصورة غير مدعومة (PNG/JPG/WEBP)' });
            const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
            const dir = path.join(__dirname, 'data', 'social_uploads');
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const fname = `post_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
            fs.writeFileSync(path.join(dir, fname), Buffer.from(m[2], 'base64'));
            const publicUrl = `${getPublicBaseUrl()}/uploads/social/${fname}`;
            return sendJson(res, 200, { ok: true, imageUrl: publicUrl });
        }

        if (pathname === '/api/social/posts' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const caption = String(b.caption || '').trim();
            if (!caption) return sendJson(res, 400, { error: 'اكتب وصف المنشور أو ولّده بالذكاء الاصطناعي' });
            const post = {
                _id: db.genId('soc'),
                productName: String(b.productName || 'منتج').trim(),
                priceDzd: Number(b.priceDzd) || 0,
                imageUrl: String(b.imageUrl || '').trim(),
                caption,
                publishFacebook: b.publishFacebook !== false,
                publishInstagram: b.publishInstagram !== false,
                status: 'scheduled',
                fbPostId: '',
                igPostId: '',
                error: '',
                createdBy: actor,
                createdAt: new Date().toISOString()
            };
            await db.upsert('social_posts', post);
            if (b.publishNow) {
                const resPub = await publishSocialPostNow(post);
                await logActivity(actor, 'نشر منشور منتج (FB/IG)', post.productName);
                return sendJson(res, 200, { ok: resPub.ok, post: resPub.post, message: resPub.message });
            }
            await logActivity(actor, 'جدولة منشور للنشر اليومي', post.productName);
            return sendJson(res, 200, { ok: true, post, message: '📅 تم حفظ المنشور في قائمة النشر التلقائي اليومي' });
        }

        const socPubMatch = pathname.match(/^\/api\/social\/posts\/([^/]+)\/publish$/);
        if (socPubMatch && req.method === 'POST') {
            const post = await db.get('social_posts', decodeURIComponent(socPubMatch[1]));
            if (!post) return sendJson(res, 404, { error: 'المنشور غير موجود' });
            const resPub = await publishSocialPostNow(post);
            await logActivity(getActorName(req, sessionUser), 'نشر منشور مجدول الآن', post.productName);
            return sendJson(res, 200, { ok: resPub.ok, post: resPub.post, message: resPub.message });
        }

        const socDelMatch = pathname.match(/^\/api\/social\/posts\/([^/]+)$/);
        if (socDelMatch && req.method === 'DELETE') {
            await db.remove('social_posts', decodeURIComponent(socDelMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // 📍 #6 إرسال رابط تحديد الموقع الجغرافي (GPS) للزبون في الواتساب
        const reqGpsMatch = pathname.match(/^\/api\/shopify-orders\/([^/]+)\/request-gps$/);
        if (reqGpsMatch && req.method === 'POST') {
            const ord = await db.get('shopify_orders', decodeURIComponent(reqGpsMatch[1]));
            if (!ord) return sendJson(res, 404, { error: 'الطلبية غير موجودة' });
            if (!isConnected) return sendJson(res, 400, { error: 'الواتساب غير متصل حالياً' });
            const token = ord.confirmToken || crypto.randomBytes(10).toString('hex');
            if (!ord.confirmToken) {
                ord.confirmToken = token;
                await db.upsert('shopify_orders', ord);
            }
            const waId = formatWhatsAppNumber(ord.phone);
            if (!waId) return sendJson(res, 400, { error: 'رقم هاتف الزبون غير صالح للواتساب' });
            const gpsUrl = `${getPublicBaseUrl()}/gps/${token}`;
            await sendWhatsAppMessage(
                waId,
                `مرحباً ${getHonorific(ord.customerName)} *${ord.customerName}* 👋\n\n📍 لتسريع توصيل طلبيتك رقم *${ord.shopifyOrderName || ord.reference}* في ولاية *${ord.wilaya}*، اضغط على الرابط التالي لتحديد موقعك (GPS) أو كتابة أقرب معلم للموزع:\n👉 ${gpsUrl}\n\nشكراً لك 💚`
            );
            ord.history = [...(ord.history || []), { at: new Date().toISOString(), event: 'تم إرسال رابط تحديد الموقع (GPS) للزبون' }];
            await db.upsert('shopify_orders', ord);
            return sendJson(res, 200, { ok: true, message: `📍 تم إرسال رابط GPS للزبون ${ord.customerName}` });
        }

        // 📞 #24 مكالمة ذكاء اصطناعي صوتية لتأكيد الطلبية (Vapi.ai أو Twilio)
        const aiCallMatch = pathname.match(/^\/api\/shopify-orders\/([^/]+)\/ai-call$/);
        if (aiCallMatch && req.method === 'POST') {
            const ord = await db.get('shopify_orders', decodeURIComponent(aiCallMatch[1]));
            if (!ord) return sendJson(res, 404, { error: 'الطلبية غير موجودة' });
            let e164 = dhd.cleanLocalPhone(ord.phone);
            if (/^0[567]\d{8}$/.test(e164)) e164 = `+213${e164.slice(1)}`;
            else if (!e164.startsWith('+')) return sendJson(res, 400, { error: 'رقم الهاتف غير صالح للمكالمة' });

            const vapiKey = process.env.VAPI_API_KEY || appSettings.vapiApiKey;
            const vapiAssistant = process.env.VAPI_ASSISTANT_ID || appSettings.vapiAssistantId;
            const vapiPhoneId = process.env.VAPI_PHONE_NUMBER_ID || appSettings.vapiPhoneNumberId;
            if (vapiKey && vapiAssistant && vapiPhoneId) {
                try {
                    const vr = await axios.post('https://api.vapi.ai/call/phone', {
                        assistantId: vapiAssistant,
                        phoneNumberId: vapiPhoneId,
                        customer: { number: e164, name: ord.customerName },
                        assistantOverrides: {
                            firstMessage: `السلام عليكم ${getHonorific(ord.customerName)} ${ord.customerName}، معك متجر ${getStoreName()} لتأكيد طلبيتك إلى ولاية ${ord.wilaya} بمبلغ ${Math.round(Number(ord.totalAmount) || 0)} دينار. هل نأكدولك الطلبية؟`
                        }
                    }, { headers: { Authorization: `Bearer ${vapiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 });
                    ord.history = [...(ord.history || []), { at: new Date().toISOString(), event: `مكالمة AI صوتية عبر Vapi (${vr.data?.id || 'initiated'})` }];
                    await db.upsert('shopify_orders', ord);
                    return sendJson(res, 200, { ok: true, provider: 'vapi', message: `📞 تم إطلاق مكالمة AI للزبون ${ord.customerName} (${e164})` });
                } catch (ve) {
                    return sendJson(res, 400, { error: ve.response?.data?.message || ve.message });
                }
            }

            const twSid = process.env.TWILIO_ACCOUNT_SID || appSettings.twilioAccountSid;
            const twTok = process.env.TWILIO_AUTH_TOKEN || appSettings.twilioAuthToken;
            const twFrom = process.env.TWILIO_FROM_PHONE || appSettings.twilioFromPhone;
            if (twSid && twTok && twFrom) {
                try {
                    const authHdr = Buffer.from(`${twSid}:${twTok}`).toString('base64');
                    const voiceUrl = `${getPublicBaseUrl()}/api/webhooks/twilio-voice/${encodeURIComponent(ord._id)}`;
                    const form = new URLSearchParams({ To: e164, From: twFrom, Url: voiceUrl });
                    await axios.post(`https://api.twilio.com/2010-04-01/Accounts/${twSid}/Calls.json`, form.toString(), {
                        headers: { Authorization: `Basic ${authHdr}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                        timeout: 15000
                    });
                    ord.history = [...(ord.history || []), { at: new Date().toISOString(), event: 'مكالمة تأكيد صوتية آلية عبر Twilio' }];
                    await db.upsert('shopify_orders', ord);
                    return sendJson(res, 200, { ok: true, provider: 'twilio', message: `📞 جاري الاتصال بـ ${ord.customerName} (${e164}) عبر Twilio` });
                } catch (te) {
                    return sendJson(res, 400, { error: te.response?.data?.message || te.message });
                }
            }
            return sendJson(res, 400, { error: 'أضف مفاتيح Vapi.ai أو Twilio Voice في الإعدادات لتفعيل المكالمات الصوتية الآلية' });
        }

        // 🤝 #8 تصفية الشهر الآلية بين الشريكين + PDF
        if (pathname === '/api/finance/monthly-closing' && req.method === 'POST') {
            const actor = getActorName(req, sessionUser);
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const month = String(b.month || getAlgiersDateStr(new Date()).slice(0, 7)).trim();
            const payload = await buildDashboardPayload(sessionUser);
            const s = payload.summary;
            const pSum = payload.partnerLedgerSummary;
            const doc = {
                _id: db.genId('cls'),
                month,
                netProfit: Math.round(s.profit.net || 0),
                deliveredRevenue: Math.round(s.revenue.delivered || 0),
                operatingExpenses: Math.round(s.costs.operatingExpenses || 0),
                cashboxBalance: Math.round(s.cashbox.balance || 0),
                partner1Name: s.partners.partner1.name,
                partner1Share: s.partners.partner1.share,
                partner1Remaining: Math.round(s.partners.partner1.remaining || 0),
                partner2Name: s.partners.partner2.name,
                partner2Share: s.partners.partner2.share,
                partner2Remaining: Math.round(s.partners.partner2.remaining || 0),
                telegramBalanceSummary: pSum?.balanceSummary || '',
                closedBy: actor,
                createdAt: new Date().toISOString()
            };
            await db.upsert('monthly_closings', doc);
            await logActivity(actor, `اعتماد وإقفال شهر ${month}`, `صافي الربح: ${doc.netProfit.toLocaleString()} دج`);
            return sendJson(res, 200, { ok: true, closing: doc, message: `✅ تم اعتماد وإقفال حسابات شهر ${month}` });
        }

        if (pathname === '/api/print/monthly-closing' && req.method === 'GET') {
            const id = urlObj.searchParams.get('id') || '';
            let doc = id ? await db.get('monthly_closings', id) : null;
            if (!doc) {
                const payload = await buildDashboardPayload(sessionUser);
                const s = payload.summary;
                doc = {
                    month: getAlgiersDateStr(new Date()).slice(0, 7),
                    netProfit: Math.round(s.profit.net || 0),
                    deliveredRevenue: Math.round(s.revenue.delivered || 0),
                    operatingExpenses: Math.round(s.costs.operatingExpenses || 0),
                    cashboxBalance: Math.round(s.cashbox.balance || 0),
                    partner1Name: s.partners.partner1.name,
                    partner1Share: s.partners.partner1.share,
                    partner1Remaining: Math.round(s.partners.partner1.remaining || 0),
                    partner2Name: s.partners.partner2.name,
                    partner2Share: s.partners.partner2.share,
                    partner2Remaining: Math.round(s.partners.partner2.remaining || 0),
                    telegramBalanceSummary: payload.partnerLedgerSummary?.balanceSummary || '',
                    closedBy: 'معاينة حالية',
                    createdAt: new Date().toISOString()
                };
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><title>تصفية شهر ${doc.month} — ${getStoreName()}</title><style>body{font-family:Tahoma,sans-serif;padding:24px;color:#0f172a;max-width:780px;margin:auto}table{width:100%;border-collapse:collapse;margin:16px 0}th,td{border:1px solid #cbd5e1;padding:10px;text-align:right}th{background:#f1f5f9}.signs{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:28px}.sbox{border:1px dashed #64748b;padding:16px;text-align:center;min-height:70px;border-radius:8px}@media print{.no-print{display:none}}</style></head><body><div style="display:flex;justify-content:space-between;align-items:center"><h2>🤝 كشف التصفية الشهرية بين الشريكين — ${getStoreName()}</h2><button class="no-print" onclick="window.print()" style="padding:8px 16px;cursor:pointer">🖨️ طباعة / PDF</button></div><p><b>الشهر:</b> ${doc.month} • <b>اعتمدها:</b> ${doc.closedBy}</p><table><tr><th>البند</th><th>المبلغ</th></tr><tr><td>إجمالي المبيعات المسلمة</td><td>${Number(doc.deliveredRevenue).toLocaleString()} دج</td></tr><tr><td>المصاريف التشغيلية (شاملة تيليجرام والأجور)</td><td>${Number(doc.operatingExpenses).toLocaleString()} دج</td></tr><tr><td><b>صافي الربح النهائي</b></td><td><b>${Number(doc.netProfit).toLocaleString()} دج</b></td></tr><tr><td>رصيد الصندوق</td><td>${Number(doc.cashboxBalance).toLocaleString()} دج</td></tr><tr><td>صافي مستحقات <b>${doc.partner1Name}</b> (${doc.partner1Share}%)</td><td><b>${Number(doc.partner1Remaining).toLocaleString()} دج</b></td></tr><tr><td>صافي مستحقات <b>${doc.partner2Name}</b> (${doc.partner2Share}%)</td><td><b>${Number(doc.partner2Remaining).toLocaleString()} دج</b></td></tr><tr><td>ميزان شراكة عمل (تيليجرام)</td><td>${doc.telegramBalanceSummary || '-'}</td></tr></table><div class="signs"><div class="sbox">إمضاء: ${doc.partner1Name}</div><div class="sbox">إمضاء: ${doc.partner2Name}</div></div></body></html>`);
        }

        // 📢 إرسال رسالة اعتذار التأخر وموعد الاستلام يوم السبت لطلبيات DHD
        if (pathname === '/api/dhd/saturday-apology' && req.method === 'POST') {
            const raw = await readRawBody(req);
            let b = {};
            try { b = JSON.parse(raw.toString('utf8') || '{}'); } catch (_) {}
            const limit = b.scope === 'all' ? 500 : (Number(b.limit) || 10);
            const orders = (await dhd.fetchAllDhdOrders(config, 5)) || [];
            const active = orders
                .map(o => ({ raw: o, n: dhd.normalizeDhdStatus(o) }))
                .filter(x => x.n.phone && !x.n.isDelivered && !x.n.isReturn && !x.n.isCancelled);
            // أولوية للطلبيات في حالة "إلى الولاية" (to_wilaya) ثم المكتب ثم الباقي
            active.sort((a, b2) => {
                const rank = (k) => k === 'to_wilaya' ? 0 : (k === 'at_hub' ? 1 : 2);
                return rank(a.n.key) - rank(b2.n.key);
            });

            const today = getAlgiersDateStr();
            const sentKey = `SATURDAY_APOLOGY_${today}`;
            const seenPhones = new Set();
            let sentCount = 0;
            let waCount = 0;
            let smsCount = 0;
            const details = [];

            for (const item of active) {
                if (details.length >= limit && b.scope !== 'all') break;
                const n = item.n;
                const phoneDigits = db.normalizePhoneDigits(n.phone);
                if (!phoneDigits || seenPhones.has(phoneDigits)) continue;
                if (db.hasSentOrder(n.tracking, sentKey)) continue;
                seenPhones.add(phoneDigits);

                const honor = getHonorific(n.name);
                const waText =
`مرحباً ${honor} ${n.name} 👋

نعتذر منك كثيراً عن التأخر البسيط في استلام طلبيتك رقم *${n.tracking}* من متجر *${getStoreName()}* 🙏

📦 نؤكد لك أن الاستلام سيكون يوم *السبت إن شاء الله*.
نشكرك على صبرك وثقتك بنا، ونتمنى لك يوماً سعيداً 💚`;
                const smsText = `${getStoreName()}: مرحباً ${honor} ${n.name}، نعتذر عن التأخر في طلبيتك ${n.tracking}، والاستلام سيكون يوم السبت إن شاء الله. شكراً لتفهمك.`;

                const resSend = await notifyCustomerBoth(n.phone, waText, smsText);
                if (resSend.waOk) waCount++;
                if (resSend.smsOk) smsCount++;
                if (resSend.waOk || resSend.smsOk) {
                    await db.markSentOrder(n.tracking, sentKey);
                    sentCount++;
                }
                details.push({ tracking: n.tracking, name: n.name, phone: n.phone, waOk: !!resSend.waOk, smsOk: !!resSend.smsOk });
            }

            const actorName = sessionUser?.name || 'الأدمن';
            await logActivity(actorName, 'إرسال اعتذار التأخر وموعد السبت (DHD)', `تم إرسال ${sentCount} رسالة (واتساب: ${waCount}، SMS: ${smsCount})`);
            return sendJson(res, 200, {
                ok: true,
                sentCount,
                waCount,
                smsCount,
                waConnected: !!isConnected,
                totalActive: active.length,
                details,
                message: sentCount > 0
                    ? `✅ تم إرسال رسالة الاعتذار وموعد السبت لـ ${sentCount} زبون (واتساب: ${waCount} | SMS: ${smsCount})`
                    : (!isConnected ? '⚠️ واتساب غير متصل حالياً على السيرفر، تأكد من ربط الواتساب ثم أعد المحاولة' : 'ℹ️ لا توجد طلبيات جديدة للإرسال أو تم إرسالها مسبقاً اليوم')
            });
        }

        // ⭐ #17 آراء وتقييمات الزبائن
        if (pathname === '/api/reviews' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const rev = {
                _id: db.genId('rev'),
                customerName: String(b.customerName || 'زبون').trim(),
                phone: String(b.phone || '').trim(),
                rating: Math.min(5, Math.max(1, Number(b.rating) || 5)),
                comment: String(b.comment || '').trim(),
                tracking: String(b.tracking || '').trim(),
                createdAt: new Date().toISOString()
            };
            if (!rev.comment) return sendJson(res, 400, { error: 'نص التقييم مطلوب' });
            await db.upsert('customer_reviews', rev);
            return sendJson(res, 200, { ok: true, review: rev });
        }
        const revDelMatch = pathname.match(/^\/api\/reviews\/([^/]+)$/);
        if (revDelMatch && req.method === 'DELETE') {
            await db.remove('customer_reviews', decodeURIComponent(revDelMatch[1]));
            return sendJson(res, 200, { ok: true });
        }

        // 🔔 إرسال التنبيهات الذكية فوراً على الواتساب فقط (تيليجرام مخصص لحسابات الشراكة)
        if (pathname === '/api/smart-alerts/dispatch' && req.method === 'POST') {
            const sentCount = await dispatchSmartAlerts(true);
            return sendJson(res, 200, { ok: true, sentCount, message: sentCount > 0 ? `🔔 تم إرسال ${sentCount} تنبيه ذكي للواتساب` : '✅ لا توجد تنبيهات ذكية حرجة حالياً' });
        }

        // ⚡ أتمتة إعادة توجيه الروتور لزبون آخر في نفس الولاية
        if (pathname === '/api/return-resell/notify' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const returnTracking = String(b.returnTracking || '').trim();
            const candidateId = String(b.candidateId || '').trim();
            const cand = candidateId ? await db.get('shopify_orders', candidateId) : null;
            if (!cand) return sendJson(res, 404, { error: 'طلبية الزبون المرشح غير موجودة' });

            const honor = getHonorific(cand.customerName);
            const prodTxt = (cand.items || []).map((i) => i.name).join(' + ') || 'المنتج';
            let waSent = false;
            if (isConnected && cand.phone) {
                const waId = formatWhatsAppNumber(cand.phone);
                if (waId) {
                    const msgText = `مرحباً ${honor} *${cand.customerName}* 👋\n\n⚡ *خبر سار!* طلبيتك (*${prodTxt}*) راهي متوفرة حالياً في ولاية *${cand.wilaya}* وتقدر توصلك سريعاً!\n💰 المبلغ: *${Math.round(Number(cand.totalAmount) || 0).toLocaleString()} دج*\n\nهل نأكدولك توجيهها لعنوانك (${cand.commune || cand.wilaya}) اليوم؟ رد بنعم فقط. 💚`;
                    try {
                        await sendWhatsAppMessage(waId, msgText);
                        waSent = true;
                    } catch (e) {}
                }
            }
            cand.history = [...(cand.history || []), { at: new Date().toISOString(), event: `اقتراح توجيه روتور سريع (${returnTracking})` }];
            await db.upsert('shopify_orders', cand);
            await sendAdminAlert(
                `⚡ *توجيه روتور في نفس الولاية*\n\n📦 طرد الروتور: *${returnTracking}*\n👤 الزبون الجديد: *${cand.customerName}* (${cand.phone})\n📍 ${cand.wilaya} - ${cand.commune}\n💰 المبلغ: *${Math.round(Number(cand.totalAmount) || 0).toLocaleString()} دج*\n\n${waSent ? '✅ تم إرسال رسالة تأكيد سريع للزبون في الواتساب.' : '⚠️ تواصل مع الزبون أو الموزع لتحويل الطرد.'}`
            ).catch(() => {});
            await logActivity(getActorName(req, sessionUser), 'إشعار توجيه روتور', `${returnTracking} -> ${cand.customerName}`);
            return sendJson(res, 200, { ok: true, waSent, message: waSent ? `📲 تم إرسال عرض التوصيل السريع إلى ${cand.customerName} وإشعار الأدمن` : '✅ تم إشعار الأدمن ببيانات التحويل' });
        }

        if (pathname === '/api/return-resell/mark-done' && req.method === 'POST') {
            const raw = await readRawBody(req);
            const b = JSON.parse(raw.toString('utf8') || '{}');
            const returnTracking = String(b.returnTracking || '').trim();
            const candidateId = String(b.candidateId || '').trim();
            const actor = getActorName(req, sessionUser);
            const cand = candidateId ? await db.get('shopify_orders', candidateId) : null;
            if (cand) {
                cand.confirmationStatus = 'sent_to_dhd';
                cand.dhdTracking = returnTracking || cand.dhdTracking;
                cand.resoldReturnDone = true;
                cand.resoldFromTracking = returnTracking;
                cand.resoldAssignedTracking = returnTracking;
                cand.confirmedBy = actor;
                cand.updatedAt = new Date().toISOString();
                cand.history = [...(cand.history || []), { at: cand.updatedAt, event: `تم إعادة توجيه الروتور (${returnTracking}) لهذا الزبون بواسطة ${actor}` }];
                await db.upsert('shopify_orders', cand);
            }
            const shOrdersAll = await db.list('shopify_orders');
            const origRet = shOrdersAll.find((o) => o.dhdTracking === returnTracking && o._id !== candidateId);
            if (origRet) {
                origRet.resoldDone = true;
                origRet.history = [...(origRet.history || []), { at: new Date().toISOString(), event: `تم إعادة بيع الطرد لزبون آخر في نفس الولاية (${cand?.customerName || ''})` }];
                await db.upsert('shopify_orders', origRet);
            }
            await logActivity(actor, 'اعتماد إعادة توجيه روتور', `${returnTracking} -> ${cand?.customerName || candidateId}`);
            return sendJson(res, 200, { ok: true, message: `✅ تم تحويل الروتور ${returnTracking} بنجاح وتفادي خسارة الرجوع!` });
        }

        // 🏷️ تحميل / عرض البوردورو الرسمي مباشرة من DHD Express (PDF) مع fallback تلقائي
        if (pathname === '/api/print/dhd-label' && req.method === 'GET') {
            const tracking = String(urlObj.searchParams.get('tracking') || '').trim();
            const orderId = String(urlObj.searchParams.get('id') || '').trim();
            let tr = tracking;
            if (!tr && orderId) {
                const ord = await db.get('shopify_orders', orderId);
                if (ord && ord.dhdTracking) tr = ord.dhdTracking;
            }
            if (tr) {
                const pdfRes = await dhd.fetchDhdLabelPdf(tr, config);
                if (pdfRes.ok && pdfRes.buffer) {
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Disposition': `inline; filename="bordereau-${tr}.pdf"`
                    });
                    return res.end(pdfRes.buffer);
                }
            }
            // Fallback إلى البوردورو المطابق لـ DHD إذا لم يتوفر PDF من المنصة أو لم تُرسل بعد
            const redirectUrl = orderId
                ? `/api/print/orders?ids=${encodeURIComponent(orderId)}`
                : `/api/print/orders${tr ? `?tracking=${encodeURIComponent(tr)}` : ''}`;
            res.writeHead(302, { Location: redirectUrl });
            return res.end();
        }

        // 🖨️ صفحة طباعة البوردورو المطابق لـ DHD Express (نفس التصميم والمعلومات والباركود)
        if (pathname === '/api/print/orders' && req.method === 'GET') {
            const idsParam = urlObj.searchParams.get('ids') || '';
            const trackingParam = String(urlObj.searchParams.get('tracking') || '').trim();
            const filterIds = idsParam ? idsParam.split(',').filter(Boolean) : [];
            const all = await db.list('shopify_orders');
            let list = [];
            if (filterIds.length > 0) {
                list = all.filter((o) => filterIds.includes(String(o._id)));
            } else if (trackingParam) {
                list = all.filter((o) => String(o.dhdTracking || '') === trackingParam);
                if (list.length === 0) {
                    const cachedMatch = cachedOrders.find((c) => String(c.tracking || '') === trackingParam);
                    if (cachedMatch) {
                        const n = dhd.normalizeDhdStatus(cachedMatch);
                        list = [{
                            _id: trackingParam,
                            reference: cachedMatch.reference || trackingParam,
                            customerName: n.name,
                            phone: n.phone,
                            wilayaId: n.wilayaId,
                            wilaya: n.wilayaName,
                            commune: cachedMatch.commune || n.address,
                            adresse: n.address,
                            stopDesk: n.isStopDesk,
                            totalAmount: n.amount,
                            dhdTracking: n.tracking,
                            items: [{ name: cachedMatch.produit || 'منتج', qty: 1 }],
                            createdAt: cachedMatch.created_at
                        }];
                    }
                }
            } else {
                list = all.filter((o) => o.confirmationStatus === 'confirmed' || o.confirmationStatus === 'sent_to_dhd').slice(0, 30);
            }
            const storeName = getStoreName();
            const senderPhone = (appSettings.adminPhones || [])[0] || '0772744137';
            const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            const cardsHtml = list.map((o, idx) => {
                const trCode = String(o.dhdTracking || o.reference || o.shopifyOrderName || o._id || '').trim();
                const refCode = String(o.shopifyOrderName || o.reference || '-').trim();
                const wilayaNum = o.wilayaId || dhd.resolveWilayaId(o.wilaya) || '';
                const wilayaNumStr = wilayaNum ? String(wilayaNum).padStart(2, '0') : '--';
                const productsText = (o.items || []).map((i) => `${i.name}${i.qty > 1 ? ` ×${i.qty}` : ''}`).join(' + ') || 'طلبية';
                const weightKg = dhd.calculateOrderWeight(o) || 1;
                const amountDzd = Math.round(Number(o.totalAmount) || 0).toLocaleString('fr-FR');
                const dateStr = new Date(o.dhdSentAt || o.createdAt || Date.now()).toLocaleDateString('fr-DZ');
                return `
                  <div class="bordereau">
                    <div class="b-top">
                      <div class="b-brand">
                        <div class="dhd-logo">DHD <span>EXPRESS</span></div>
                        <div class="b-sub">Bordereau d'expédition</div>
                      </div>
                      <div class="b-wilaya-box">
                        <div class="b-wilaya-code">${escHtml(wilayaNumStr)}</div>
                        <div class="b-wilaya-name">${escHtml(o.wilaya || '')}</div>
                      </div>
                      <div class="b-mode ${o.stopDesk ? 'desk' : 'home'}">
                        ${o.stopDesk ? 'STOP DESK<br><small>توصيل للمكتب</small>' : 'À DOMICILE<br><small>توصيل للمنزل</small>'}
                      </div>
                    </div>

                    <div class="b-barcode-row">
                      <svg class="barcode-svg" data-code="${escHtml(trCode)}" id="bc_${idx}"></svg>
                      <div class="b-track-num">${escHtml(trCode)}</div>
                      <div class="b-ref-row">
                        <span><b>Réf:</b> ${escHtml(refCode)}</span>
                        <span><b>Date:</b> ${escHtml(dateStr)}</span>
                        <span><b>Poids:</b> ${weightKg} kg</span>
                      </div>
                    </div>

                    <div class="b-parties">
                      <div class="b-box">
                        <div class="b-box-title">EXPÉDITEUR (المرسل)</div>
                        <div><b>${escHtml(storeName)}</b></div>
                        <div dir="ltr" style="text-align:right">Tél: ${escHtml(senderPhone)}</div>
                      </div>
                      <div class="b-box">
                        <div class="b-box-title">DESTINATAIRE (المستلم)</div>
                        <div><b>${escHtml(o.customerName || '-')}</b></div>
                        <div dir="ltr" style="text-align:right"><b>Tél:</b> ${escHtml(o.phone || '-')}${o.phone2 ? ` / ${escHtml(o.phone2)}` : ''}</div>
                        <div><b>Commune:</b> ${escHtml(o.commune || '-')} — <b>Wilaya:</b> ${escHtml(o.wilaya || '-')}</div>
                        ${o.adresse ? `<div><b>Adresse:</b> ${escHtml(o.adresse)}</div>` : ''}
                      </div>
                    </div>

                    <div class="b-product">
                      <div><b>Produit / Contenu:</b> ${escHtml(productsText)}</div>
                      ${o.note || o.deliverySchedule ? `<div><b>Remarque:</b> ${escHtml([o.deliverySchedule, o.note].filter(Boolean).join(' | '))}</div>` : ''}
                    </div>

                    <div class="b-bottom">
                      <div class="b-cod">
                        <div class="b-cod-lbl">MONTANT À RECOUVRER (COD)</div>
                        <div class="b-cod-val">${amountDzd} DA</div>
                      </div>
                      <div class="b-sign">
                        <div>Signature / Cachet</div>
                        ${o.dhdTracking ? `<a class="no-print pdf-link" href="/api/print/dhd-label?tracking=${encodeURIComponent(o.dhdTracking)}" target="_blank">📄 PDF DHD الرسمي</a>` : ''}
                      </div>
                    </div>
                  </div>
                `;
            }).join('');

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><title>بوردورو DHD — ${escHtml(storeName)}</title>
<script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
<style>
*{box-sizing:border-box}
body{font-family:Tahoma,Arial,sans-serif;padding:12px;margin:0;color:#000;background:#f8fafc}
.top-bar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;max-width:900px;margin:0 auto 14px;background:#fff;padding:10px 14px;border:1px solid #cbd5e1;border-radius:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(380px,1fr));gap:14px;max-width:900px;margin:0 auto}
.bordereau{background:#fff;border:2px solid #000;border-radius:4px;padding:10px;page-break-inside:avoid;font-size:12px;line-height:1.45}
.b-top{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000;padding-bottom:6px;margin-bottom:6px;gap:6px}
.dhd-logo{font-size:18px;font-weight:900;letter-spacing:.5px;color:#b91c1c}
.dhd-logo span{color:#0f172a}
.b-sub{font-size:10px;color:#475569}
.b-wilaya-box{border:2px solid #000;padding:3px 10px;text-align:center;min-width:85px}
.b-wilaya-code{font-size:20px;font-weight:900;line-height:1}
.b-wilaya-name{font-size:11px;font-weight:700}
.b-mode{padding:4px 8px;border:1.5px solid #000;font-weight:800;text-align:center;font-size:11px;line-height:1.2}
.b-mode.desk{background:#fef3c7}
.b-mode.home{background:#e0f2fe}
.b-barcode-row{text-align:center;border-bottom:1.5px dashed #000;padding-bottom:6px;margin-bottom:6px}
.barcode-svg{max-width:100%;height:46px}
.b-track-num{font-family:monospace;font-size:14px;font-weight:900;letter-spacing:1.2px;margin-top:2px}
.b-ref-row{display:flex;justify-content:space-between;font-size:11px;margin-top:4px;color:#1e293b}
.b-parties{display:grid;grid-template-columns:1fr 1.4fr;gap:6px;margin-bottom:6px}
.b-box{border:1px solid #000;padding:6px;border-radius:2px}
.b-box-title{font-size:10px;font-weight:900;border-bottom:1px solid #cbd5e1;margin-bottom:4px;padding-bottom:2px;color:#334155}
.b-product{border:1px solid #000;padding:6px;margin-bottom:6px;background:#f8fafc}
.b-bottom{display:flex;justify-content:space-between;align-items:stretch;gap:8px}
.b-cod{flex:1.3;border:2px solid #000;padding:6px 10px;text-align:center;background:#f1f5f9}
.b-cod-lbl{font-size:10px;font-weight:800}
.b-cod-val{font-size:20px;font-weight:900;margin-top:2px}
.b-sign{flex:1;border:1px dashed #64748b;padding:6px;text-align:center;font-size:10px;color:#475569;display:flex;flex-direction:column;justify-content:space-between;align-items:center}
.pdf-link{display:inline-block;margin-top:4px;padding:3px 7px;background:#0f172a;color:#fff;text-decoration:none;border-radius:4px;font-size:10px}
@media print{body{background:#fff;padding:0}.no-print{display:none}.grid{grid-template-columns:1fr 1fr;gap:8px;max-width:100%}.bordereau{border-width:1.5px}}
</style></head><body>
<div class="top-bar no-print">
  <div><b>🏷️ بوردورو DHD Express — ${escHtml(storeName)} (${list.length})</b></div>
  <div style="display:flex;gap:8px">
    <button onclick="window.print()" style="padding:8px 16px;font-size:14px;cursor:pointer;background:#16a34a;color:#fff;border:none;border-radius:6px;font-weight:700">🖨️ طباعة البوردورو / PDF</button>
  </div>
</div>
<div class="grid">${cardsHtml || '<p>لا توجد طلبيات محددة أو مؤكدة للطباعة.</p>'}</div>
<script>
document.querySelectorAll('.barcode-svg').forEach(function(el){
  var code = el.getAttribute('data-code') || 'BZSTORE';
  try {
    if (window.JsBarcode) JsBarcode(el, code, { format: 'CODE128', width: 1.7, height: 42, displayValue: false, margin: 0 });
  } catch (e) {}
});
</script>
</body></html>`);
        }

        // 🖨️ التقرير المالي الشهري للطباعة (PDF)
        if (pathname === '/api/print/finance' && req.method === 'GET') {
            const payload = await buildDashboardPayload(sessionUser);
            const s = payload.summary;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><title>التقرير المالي — ${getStoreName()}</title><style>body{font-family:system-ui,Tahoma,sans-serif;padding:24px;color:#0f172a;max-width:800px;margin:auto} table{width:100%;border-collapse:collapse;margin:16px 0} th,td{border:1px solid #cbd5e1;padding:10px;text-align:right} th{background:#f1f5f9} @media print{.no-print{display:none}}</style></head><body><div style="display:flex;justify-content:space-between;align-items:center"><h2>📊 التقرير المالي الرسمي — ${getStoreName()}</h2><button class="no-print" onclick="window.print()" style="padding:8px 16px;font-size:15px;cursor:pointer">🖨️ طباعة PDF</button></div><p>تاريخ التقرير: ${new Date().toLocaleDateString('fr-DZ')}</p><table><tr><th>البند</th><th>القيمة</th></tr><tr><td>المبيعات المسلمة (${s.orders.delivered} طلبية)</td><td>${Math.round(s.revenue.delivered).toLocaleString()} دج</td></tr><tr><td>أموال غير محصلة عند DHD</td><td>${Math.round(s.dhdSettlement.remainingNet).toLocaleString()} دج</td></tr><tr><td>تكلفة البضاعة المباعة (COGS)</td><td>${Math.round(s.costs.cogs).toLocaleString()} دج</td></tr><tr><td>رسوم التوصيل + خسائر الروتور</td><td>${Math.round(s.costs.deliveryFees + s.costs.returnFees).toLocaleString()} دج</td></tr><tr><td>المصاريف التشغيلية (بما فيها تيليجرام)</td><td>${Math.round(s.costs.operatingExpenses).toLocaleString()} دج</td></tr><tr><td><b>صافي الربح الحقيقي</b></td><td><b>${Math.round(s.profit.net).toLocaleString()} دج</b></td></tr><tr><td><b>رصيد الصندوق</b></td><td><b>${Math.round(s.cashbox.balance).toLocaleString()} دج</b></td></tr><tr><td>حصة ${s.partners.partner1.name} (${s.partners.partner1.share}%) — المتبقي</td><td>${Math.round(s.partners.partner1.remaining).toLocaleString()} دج</td></tr><tr><td>حصة ${s.partners.partner2.name} (${s.partners.partner2.share}%) — المتبقي</td><td>${Math.round(s.partners.partner2.remaining).toLocaleString()} دج</td></tr></table></body></html>`);
        }

        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
    } catch (err) {
        console.error('❌ خطأ في السيرفر:', err.message);
        if (!res.headersSent) sendJson(res, 500, { error: err.message });
        else res.end();
    }
});

server.listen(PORT, () => {
    console.log(`🌐 سيرفر BZ STORE (لوحة التحكم + البوت) شغال على المنفذ: ${PORT}`);
});

// 🚀 تشغيل واتساب عبر Baileys (سريع وبدون كروم)
async function publishSocialPostNow(post) {
    const pageToken = process.env.META_PAGE_TOKEN || appSettings.metaPageToken || config.meta_page_token;
    if (!pageToken) {
        post.status = 'failed';
        post.error = 'ناقص Meta Page Access Token في الإعدادات';
        await db.upsert('social_posts', post);
        return { ok: false, post, message: `⚠️ ${post.error}` };
    }
    let fbId = appSettings.facebookPageId || '';
    let igId = appSettings.instagramBusinessId || '';
    if (!fbId || (post.publishInstagram && !igId)) {
        try {
            const det = await socialPublisher.detectMetaPagesAndInstagram(pageToken);
            fbId = fbId || det.facebookPageId;
            igId = igId || det.instagramBusinessId;
            if (fbId || igId) {
                appSettings = await db.saveSettings({ facebookPageId: fbId, instagramBusinessId: igId });
            }
        } catch (e) {}
    }

    const errors = [];
    if (post.publishFacebook) {
        const rFb = await socialPublisher.publishToFacebookPage({
            pageId: fbId,
            pageToken,
            caption: post.caption,
            imageUrl: post.imageUrl
        });
        if (rFb.ok) post.fbPostId = rFb.id;
        else errors.push(`FB: ${rFb.error}`);
    }
    if (post.publishInstagram) {
        const rIg = await socialPublisher.publishToInstagram({
            igUserId: igId,
            pageToken,
            caption: post.caption,
            imageUrl: post.imageUrl
        });
        if (rIg.ok) post.igPostId = rIg.id;
        else errors.push(`IG: ${rIg.error}`);
    }

    const anyOk = Boolean(post.fbPostId || post.igPostId);
    post.status = anyOk ? 'published' : 'failed';
    post.error = errors.join(' | ');
    post.publishedAt = anyOk ? new Date().toISOString() : '';
    await db.upsert('social_posts', post);

    const summaryMsg = anyOk
        ? `📣 تم نشر منشور "${post.productName}"${post.fbPostId ? ' على فيسبوك' : ''}${post.igPostId ? ' وإنستغرام' : ''}!${errors.length ? ` (تنبيه: ${errors.join(' | ')})` : ''}`
        : `⚠️ تعذر النشر: ${errors.join(' | ')}`;
    return { ok: anyOk, post, message: summaryMsg };
}

async function runDailySocialPublishCycle() {
    try {
        const posts = await db.list('social_posts');
        const nextPost = posts
            .filter((p) => p.status === 'scheduled')
            .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0))[0];

        let targetPost = nextPost;
        if (!targetPost) {
            const inv = await db.list('inventory');
            if (inv.length === 0) return;
            const dayIdx = Math.floor(Date.now() / 86400000) % inv.length;
            const prod = inv[dayIdx];
            const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;
            const caption = await socialPublisher.generateProductPostCaption({
                productName: prod.name,
                priceDzd: prod.sellPrice,
                storeName: getStoreName(),
                storeUrl: getStoreUrl()
            }, geminiKey);
            targetPost = {
                _id: db.genId('soc'),
                productName: prod.name,
                priceDzd: Number(prod.sellPrice) || 0,
                imageUrl: String(prod.imageUrl || '').trim(),
                caption,
                publishFacebook: true,
                publishInstagram: Boolean(prod.imageUrl),
                status: 'scheduled',
                fbPostId: '',
                igPostId: '',
                error: '',
                createdBy: 'النشر اليومي التلقائي',
                createdAt: new Date().toISOString()
            };
            await db.upsert('social_posts', targetPost);
        }

        const resPub = await publishSocialPostNow(targetPost);
        if (resPub.ok) {
            await sendAdminAlert(`📣 *النشر التلقائي اليومي (FB & IG)*\n\n🛍️ المنتج: *${targetPost.productName}*\n${resPub.message}`).catch(() => {});
        }
    } catch (e) {
        console.error('⚠️ خطأ في النشر اليومي التلقائي:', e.message);
    }
}

async function runMidnightDailyReset() {
    try {
        const yesterday = new Date(Date.now() - 3600 * 1000 * 2);
        const yDate = getAlgiersDateStr(yesterday);
        const shOrders = await db.list('shopify_orders');
        const snap = computeDateStats({ dhdOrders: cachedOrders, shopifyOrders: shOrders, targetDate: yDate });
        await db.upsert('daily_snapshots', { _id: `snap_${yDate}`, ...snap, savedAt: new Date().toISOString() });
        await logActivity('النظام (00:00)', 'تحديث الـ 24 ساعة وتصفير عداد اليوم', `أمس ${yDate}: شحن ${snap.shippedCount} | توصيل ${snap.deliveredCount} | روتور ${snap.returnedCount}`);
        if (isConnected) {
            await sendToAdmins(
                `🌙 *تحديث الـ 24 ساعة (12:00 ليلاً)*\n\nتم تصفير عداد اليوم بنجاح وبداية يوم جديد! 🔄\n\n📊 *حصيلة يوم ${yDate}:*\n🚚 بعثنا: *${snap.shippedCount}* طلبية\n✅ ليفرينا: *${snap.deliveredCount}* (${Math.round(snap.deliveredRevenue).toLocaleString()} دج)\n🚨 روتور: *${snap.returnedCount}*`
            ).catch(() => {});
        }
    } catch (e) {}
}

async function sendWorkStartWhatsAppAlarm(alarmTime = '10:00') {
    try {
        await sendToAdmins(`🔔 *منبه بدء العمل (${alarmTime} صباحاً)*\n\nتم بدء العمل حالاً في *${getStoreName()}*! تم تنبيه الموظفين والعمال في الموقع والواتساب. ✅`).catch(() => {});
        const workers = await db.list('workers');
        for (const w of workers) {
            const waId = formatWhatsAppNumber(w.phone);
            if (!waId) continue;
            await sendWhatsAppMessage(waId, `🔔 *منبه العمل — ${getStoreName()} (${alarmTime} صباحاً)*\n\nصباح الخير *${w.name}* 👋\nتم بدء العمل حالاً! بالتوفيق في يومك 💪`).catch(() => {});
        }
    } catch (e) {}
}

async function startWhatsApp() {
    const {
        default: makeWASocket,
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestBaileysVersion,
        downloadMediaMessage
    } = await import('@whiskeysockets/baileys');

    const authDir = path.join(__dirname, 'baileys_auth');
    let state, saveCreds, clearMongoAuth = null;
    const mongoDb = db.getMongoDb();
    if (mongoDb || process.env.MONGODB_URI) {
        console.log('🍃 جاري ربط جلسة الواتساب بـ MongoDB...');
        const { useMongoDBAuthState } = require('./mongoAuth');
        const mongoAuth = await useMongoDBAuthState(process.env.MONGODB_URI, process.env.MONGODB_DB || 'dhd_whatsapp', mongoDb);
        state = mongoAuth.state;
        saveCreds = mongoAuth.saveCreds;
        clearMongoAuth = mongoAuth.clearAll;
        console.log('✅ تم تفعيل حفظ الجلسة في MongoDB!');
    } else {
        const localAuth = await useMultiFileAuthState(authDir);
        state = localAuth.state;
        saveCreds = localAuth.saveCreds;
    }
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: ['DHD Tracker', 'Chrome', '120.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            isConnected = false;
            console.log('\n==================================================');
            console.log('📱 تم توليد الـ QR (Baileys)...');
            console.log('==================================================\n');
            qrcode.generate(qr, { small: true });

            try {
                currentQrDataUrl = await qrcodeImage.toDataURL(qr);
            } catch (err) {
                console.error('خطأ تحويل الـ QR:', err);
            }

            if (!pairingRequested && !sock.authState.creds.registered && config.my_phone_number) {
                pairingRequested = true;
                setTimeout(async () => {
                    try {
                        const code = await sock.requestPairingCode(config.my_phone_number);
                        currentPairingCode = code;
                        console.log(`🔑 كود الربط بالأرقام (${config.my_phone_number}): ${code}`);
                    } catch (err) {
                        console.log('⚠️ تعذر توليد كود الأرقام، اعتمد على الـ QR:', err.message);
                    }
                }, 1500);
            }
        }

        if (connection === 'open') {
            isConnected = true;
            currentQrDataUrl = null;
            currentPairingCode = null;
            pairingRequested = false;
            if (waDisconnectAlertTimer) {
                clearTimeout(waDisconnectAlertTimer);
                waDisconnectAlertTimer = null;
            }
            if (waDisconnectedAlertSent) {
                waDisconnectedAlertSent = false;
                const tgTok = telegramBot.getTelegramToken(appSettings, config);
                const groupId = appSettings.telegramGroupId;
                if (tgTok && groupId) {
                    axios.post(`https://api.telegram.org/bot${tgTok}/sendMessage`, {
                        chat_id: groupId,
                        text: `✅ *تم استرجاع اتصال واتساب (${getStoreName()}) بنجاح!*`,
                        parse_mode: 'Markdown'
                    }).catch(() => {});
                }
            }
            console.log(`\n✅ تم الاتصال بنجاح بـ واتساب الرقم (${config.my_phone_number})!`);
            console.log(`⏰ الأوقات المحددة للتقرير اليومي هي: ${(config.scheduled_times || []).join(' - ')}`);

            console.log('\n🔄 جاري فحص طلبيات منصة DHD Express الحقيقية الآن...\n');
            await checkAndNotifyOrders();

            if (!intervalsStarted) {
                intervalsStarted = true;

const sentSmartAlertCache = new Map();

async function dispatchSmartAlerts(forceAll = false) {
    try {
        const [shopifyOrders, inventory, expenses, capitalLogs, dhdSettlements, adCampaigns, partnerLedger, suppliers] = await Promise.all([
            db.list('shopify_orders'), db.list('inventory'), db.list('expenses'),
            db.list('capital_logs'), db.list('dhd_settlements'), db.list('ad_campaigns'),
            db.list('partner_ledger'), db.list('suppliers')
        ]);
        const summary = computeFinancialSummary({
            dhdOrders: cachedOrders, shopifyOrders, inventory, expenses, capitalLogs,
            dhdSettlements, adCampaigns, partnerLedger, suppliers, settings: appSettings,
            lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
        });
        const alerts = summary.smartAlerts || [];
        const now = Date.now();
        const toSend = alerts.filter((a) => {
            if (forceAll) return true;
            const prev = sentSmartAlertCache.get(a.key) || 0;
            return (now - prev) > 12 * 3600000;
        });
        if (toSend.length === 0) return 0;

        toSend.forEach((a) => sentSmartAlertCache.set(a.key, now));
        const msgText = `🔔 *نظام التنبيهات الذكي — ${getStoreName()}*\n\n` +
            toSend.map((a) => `*${a.title}*\n   ${a.detail}`).join('\n\n');

        if (isConnected) await sendToAdmins(msgText).catch(() => {});
        return toSend.length;
    } catch (e) {
        return 0;
    }
}

async function sendTelegramNightlyReport() {
    try {
        const tgTok = telegramBot.getTelegramToken(appSettings, config);
        const groupId = appSettings.telegramGroupId;
        if (!tgTok || !groupId) return;
        const payload = await buildDashboardPayload();
        const s = payload.summary;
        const pSum = payload.partnerLedgerSummary;
        const msg =
`🌙 *التقرير الليلي التلقائي — ${getStoreName()}* (${new Date().toLocaleDateString('fr-DZ')})

📦 *الطلبيات:* مسلّمة ${s.orders.delivered} (${s.orders.deliveryRate}%) | روتور ${s.orders.returned + s.orders.cancelled} (${s.orders.returnRate}%)
💰 *المبيعات المسلمة:* ${Math.round(s.revenue.delivered).toLocaleString()} دج
💸 *المصاريف (مع تيليجرام):* ${Math.round(s.costs.operatingExpenses).toLocaleString()} دج
🏆 *صافي الربح الحقيقي:* ${Math.round(s.profit.net).toLocaleString()} دج
🏦 *رصيد الصندوق:* ${Math.round(s.cashbox.balance).toLocaleString()} دج
${pSum ? `\n🤝 *دفتر الشراكة (شراكة عمل):*\n⚖️ ${pSum.balanceSummary}` : ''}`;

        await axios.post(`https://api.telegram.org/bot${tgTok}/sendMessage`, {
            chat_id: groupId,
            text: msg,
            parse_mode: 'Markdown'
        }, { timeout: 10000 });
        console.log('🌙 ✅ تم إرسال التقرير الليلي في قروب تيليجرام');
    } catch (e) {}
}

                // ✅ فحص طلبيات DHD كل دقيقة (لتنبيهات محاولات الموزع في نفس الدقيقة)
                setInterval(async () => {
                    console.log('\n🔄 [فحص كل دقيقة] جاري فحص تحديثات DHD...');
                    await checkAndNotifyOrders();
                }, 60 * 1000);

                // ✅ تذكير المعلّقين + التنبيهات الذكية كل 5 دقائق
                setInterval(async () => {
                    if (isConnected) {
                        await runAutoFollowUpCycle();
                        await dispatchSmartAlerts(false);
                    }
                }, 5 * 60 * 1000);

                // ⏰ تقرير يومي في الأوقات المجدولة + تقرير تيليجرام الليلي (23:00)
                setInterval(() => {
                    const now = new Date();
                    const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
                    const tgHour = appSettings.telegramNightlyHour || '23:00';
                    if (currentTime === tgHour && lastCheckedMinute !== `tg_${currentTime}`) {
                        lastCheckedMinute = `tg_${currentTime}`;
                        sendTelegramNightlyReport();
                    }
                    const socHour = appSettings.socialPublishTime || '18:00';
                    if (appSettings.autoSocialPublish && currentTime === socHour && lastCheckedMinute !== `soc_${currentTime}`) {
                        lastCheckedMinute = `soc_${currentTime}`;
                        runDailySocialPublishCycle();
                    }
                    if (currentTime === '00:00' && lastCheckedMinute !== `midnight_${getAlgiersDateStr(now)}`) {
                        lastCheckedMinute = `midnight_${getAlgiersDateStr(now)}`;
                        runMidnightDailyReset();
                    }
                    if (!isConnected) return;
                    if (appSettings.workAlarmEnabled !== false) {
                        const adminAlarm = appSettings.adminWorkAlarmTime || '09:00';
                        if (currentTime === adminAlarm && lastCheckedMinute !== `walm_adm_${currentTime}`) {
                            lastCheckedMinute = `walm_adm_${currentTime}`;
                            sendToAdmins(`⏰ *منبه العمل اليومي (${adminAlarm} صباحاً)*\n\nصباح الخير ${appSettings.partner1Name || 'زينو'} و${appSettings.partner2Name || 'مصطفى'}! ☀️\nحان وقت بدء التحضير ومتابعة طلبيات *${getStoreName()}* ليوم جديد. بالتوفيق! 💪`).catch(() => {});
                        }
                        const staffAlarm = appSettings.staffWorkAlarmTime || '10:00';
                        if (currentTime === staffAlarm && lastCheckedMinute !== `walm_stf_${currentTime}`) {
                            lastCheckedMinute = `walm_stf_${currentTime}`;
                            sendWorkStartWhatsAppAlarm(staffAlarm);
                        }
                    }
                    if ((config.scheduled_times || []).includes(currentTime) && lastCheckedMinute !== currentTime) {
                        lastCheckedMinute = currentTime;
                        console.log(`\n⏰ حان الوقت المجدول (${currentTime})! جاري إرسال التقرير اليومي...`);
                        sendDailyReport();
                    }
                }, 30000);

                // ✅ Keep-Alive كل 4 دقائق على /health
                const SERVICE_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
                setInterval(async () => {
                    try {
                        await axios.get(`${SERVICE_URL}/health`, { timeout: 8000 });
                        console.log('📡 [Keep-Alive] ping نجح ✅');
                    } catch (e) {
                        console.log('⚠️ [Keep-Alive] فشل البينج');
                    }
                }, 4 * 60 * 1000);
            }
        }

        if (connection === 'close') {
            isConnected = false;
            currentQrDataUrl = null;
            currentPairingCode = null;
            pairingRequested = false;

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            waLastDisconnectReason = String(statusCode || lastDisconnect?.error?.message || 'غير معروف');
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`\n🔴 واتساب انقطع! (كود: ${waLastDisconnectReason})`);

            if (!waDisconnectAlertTimer && !waDisconnectedAlertSent) {
                waDisconnectAlertTimer = setTimeout(async () => {
                    waDisconnectAlertTimer = null;
                    if (isConnected || waDisconnectedAlertSent) return;
                    waDisconnectedAlertSent = true;
                    const tgTok = telegramBot.getTelegramToken(appSettings, config);
                    const groupId = appSettings.telegramGroupId;
                    if (tgTok && groupId) {
                        const qrUrl = `${getPublicBaseUrl()}/qr`;
                        await axios.post(`https://api.telegram.org/bot${tgTok}/sendMessage`, {
                            chat_id: groupId,
                            text: `🚨 *تنبيه عاجل: واتساب ${getStoreName()} منفصل منذ أكثر من دقيقتين!*\n\n⚠️ السبب: \`${waLastDisconnectReason}\`\n🔑 أعد الربط فوراً من هنا:\n${qrUrl}`,
                            parse_mode: 'Markdown'
                        }).catch(() => {});
                    }
                }, 2 * 60 * 1000);
            }

            if (!shouldReconnect) {
                console.log('🗑️ تم تسجيل الخروج، جاري حذف الجلسة وإعادة التشغيل...');
                try {
                    if (clearMongoAuth) await clearMongoAuth();
                    else if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
                } catch (e) {}
            }

            console.log('🔄 جاري إعادة الاتصال خلال 5 ثواني...');
            setTimeout(() => startWhatsApp(), 5000);
        }
    });

    // 📞 الرد التلقائي على مكالمات الواتساب (عند الاتصال مرتين يبعث فوراً) + مؤقت 5 دقائق للرسائل غير المجاب عليها
    const waCallTracker = new Map();
    const waUnansweredTimers = new Map();
    const waBusyLastSent = new Map();

    sock.ev.on('call', async (calls) => {
        if (!Array.isArray(calls)) return;
        for (const c of calls) {
            try {
                const caller = c?.from || c?.chatId;
                if (!caller || caller.endsWith('@g.us') || c?.isGroup) continue;
                const st = String(c?.status || '').toLowerCase();
                const now = Date.now();
                const rec = waCallTracker.get(caller) || { count: 0, lastCallAt: 0, lastRepliedAt: 0, answered: false };
                if (st === 'accept') {
                    rec.answered = true;
                    waCallTracker.set(caller, rec);
                    continue;
                }
                if (st === 'offer') {
                    rec.count = (now - rec.lastCallAt > 20 * 60 * 1000) ? 1 : (rec.count + 1);
                    rec.lastCallAt = now;
                    rec.answered = false;
                    waCallTracker.set(caller, rec);
                    if (rec.count >= 2 && (now - rec.lastRepliedAt > 30 * 60 * 1000)) {
                        rec.lastRepliedAt = now;
                        rec.count = 0;
                        waCallTracker.set(caller, rec);
                        await sendWhatsAppMessage(caller, `مرحباً 👋\nمسؤول المحل مشغول الآن، بعد شوية يعاود يتصل بيك إن شاء الله، أو اتصل بمسؤول المحل الثاني على الرقم: *0666643014*\nشكراً لتفهمك 💚 (${getStoreName()})`).catch(() => {});
                    }
                } else if ((st === 'timeout' || st === 'reject') && !rec.answered) {
                    if (rec.count >= 2 && (now - rec.lastRepliedAt > 30 * 60 * 1000)) {
                        rec.lastRepliedAt = now;
                        rec.count = 0;
                        waCallTracker.set(caller, rec);
                        await sendWhatsAppMessage(caller, `مرحباً 👋\nمسؤول المحل مشغول الآن، بعد شوية يعاود يتصل بيك إن شاء الله، أو اتصل بمسؤول المحل الثاني على الرقم: *0666643014*\nشكراً لتفهمك 💚 (${getStoreName()})`).catch(() => {});
                    }
                }
            } catch (e) {}
        }
    });

    // 💬 معالجة رسائل الواتساب (أوامر الأدمن + تأكيد طلبيات Shopify + تتبع + الذكاء الاصطناعي + فوكال)
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            try {
                if (!msg.message) continue;
                const from = msg.key.remoteJid;
                if (!from || from.endsWith('@g.us')) continue;

                // إذا ردّ مسؤول المحل بنفسه، ألغِ مؤقت الـ 5 دقائق فوراً واحفظ في قاعدة البيانات
                if (msg.key.fromMe) {
                    const pendingT = waUnansweredTimers.get(from);
                    if (pendingT) {
                        clearTimeout(pendingT);
                        waUnansweredTimers.delete(from);
                    }
                    if (appSettings.waPendingReplies && appSettings.waPendingReplies[from]) {
                        const nextPending = { ...(appSettings.waPendingReplies || {}) };
                        delete nextPending[from];
                        appSettings = await db.saveSettings({ waPendingReplies: nextPending });
                    }
                } else {
                    const prevT = waUnansweredTimers.get(from);
                    if (prevT) clearTimeout(prevT);
                    const dueAt = Date.now() + 5 * 60 * 1000;
                    const nextPending = { ...(appSettings.waPendingReplies || {}), [from]: { dueAt } };
                    appSettings = await db.saveSettings({ waPendingReplies: nextPending });
                    const timerId = setTimeout(() => {
                        waUnansweredTimers.delete(from);
                        processDueWaBusyReplies().catch(() => {});
                    }, 5 * 60 * 1000 + 1500);
                    waUnansweredTimers.set(from, timerId);
                }

                const rawText =
                    msg.message.conversation ||
                    msg.message.extendedTextMessage?.text ||
                    '';
                const text = rawText.toLowerCase().trim();
                const senderPhone = await extractSenderPhone(msg);
                const senderNorm = db.normalizePhoneDigits(senderPhone);
                const adminNumbers = getAdminPhones().map((p) => db.normalizePhoneDigits(p)).filter(Boolean);
                const isAdmin = Boolean(msg.key.fromMe || adminNumbers.includes(senderNorm));
                const geminiKey = process.env.GEMINI_API_KEY || config.gemini_api_key;

                // ===== أوامر الأدمن =====
                if (isAdmin && (text === 'الغاء الباسورد' || text === 'إلغاء الباسورد' || text === 'حذف الباسورد')) {
                    appSettings = await db.saveSettings({ dashboardPin: '' });
                    await sendWhatsAppMessage(from, '🔓 تم إلغاء كلمة سر لوحة التحكم بنجاح! تقدر تدخل مباشرة للموقع وتعيّن كلمة سر جديدة من الإعدادات.');
                    continue;
                }

                if (isAdmin && (text.startsWith('باسورد جديد ') || text.startsWith('تغيير الباسورد '))) {
                    const newPin = rawText.trim().split(/\s+/).slice(2).join(' ').trim();
                    if (newPin.length >= 3) {
                        appSettings = await db.saveSettings({ dashboardPin: newPin });
                        await sendWhatsAppMessage(from, `🔐 تم تغيير كلمة سر لوحة التحكم بنجاح إلى: *${newPin}*`);
                    } else {
                        await sendWhatsAppMessage(from, '⚠️ كلمة السر لازم تكون 3 أحرف أو أرقام على الأقل.');
                    }
                    continue;
                }

                if (isAdmin && (text === 'تقرير' || text === 'حالة')) {
                    console.log('📊 تم طلب التقرير الفوري عبر الواتساب...');
                    await sendDailyReport();
                    continue;
                }

                if (isAdmin && (text === 'محاسبة' || text === 'مالية' || text === 'أرباح')) {
                    const [shopifyOrders, inventory, expenses, capitalLogs] = await Promise.all([
                        db.list('shopify_orders'), db.list('inventory'), db.list('expenses'), db.list('capital_logs')
                    ]);
                    const summary = computeFinancialSummary({
                        dhdOrders: cachedOrders, shopifyOrders, inventory, expenses, capitalLogs,
                        lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
                    });
                    const out = await askAccountingAgent({ question: 'اعطيني ملخص مالي مختصر', summary, recentExpenses: expenses, geminiKey });
                    await sendWhatsAppMessage(from, out.reply);
                    continue;
                }

                if (isAdmin && (text === 'متابعة' || text === 'تتبع الكل')) {
                    const [shopifyOrders, inventory, expenses, capitalLogs, blacklist] = await Promise.all([
                        db.list('shopify_orders'), db.list('inventory'), db.list('expenses'), db.list('capital_logs'), db.list('blacklist')
                    ]);
                    const summary = computeFinancialSummary({
                        dhdOrders: cachedOrders, shopifyOrders, inventory, expenses, capitalLogs,
                        lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
                    });
                    const out = await askTrackingAgent({ question: 'اعطيني تقرير التتبع والأولويات العاجلة', summary, dhdOrders: cachedOrders, shopifyOrders, blacklist, geminiKey });
                    await sendWhatsAppMessage(from, out.reply);
                    continue;
                }

                if (isAdmin && (text === 'ستوك' || text === 'stock' || text === 'المخزون')) {
                    const inv = await db.list('inventory');
                    if (inv.length > 0) {
                        let msgTxt = '🏪 *المخزون الحالي في المحل:*\n\n';
                        for (const p of inv) {
                            const low = (Number(p.quantity) || 0) <= (Number(p.lowStockThreshold) || 5) ? ' ⚠️' : '';
                            msgTxt += `🔹 *${p.name}*: *${p.quantity}* قطعة${low}\n   شراء: ${p.costPrice} دج | بيع: ${p.sellPrice} دج\n\n`;
                        }
                        await sendWhatsAppMessage(from, msgTxt.trim());
                    } else {
                        const stock = getStockSummary(cachedOrders || []);
                        const entries = Object.entries(stock);
                        if (entries.length === 0) {
                            await sendWhatsAppMessage(from, '📦 لا توجد بيانات منتجات متوفرة حالياً.');
                        } else {
                            let stockMsg = '📦 *تقرير المخزون (من DHD):*\n\n';
                            for (const [name, s] of entries) {
                                stockMsg += `🔹 *${name}*\n   ✔️ تباعت: *${s.sold}* | 🚗 في الطريق: *${s.inDelivery}* | 🚨 رجعت: *${s.returned}*\n\n`;
                            }
                            await sendWhatsAppMessage(from, stockMsg.trim());
                        }
                    }
                    continue;
                }

                // ✅ تأكيد طلبية من الأدمن/الشريك عبر واتساب (مثال: تأكيد #1683)
                if (isAdmin && /^(تأكيد|تاكيد|ok|confirm)\s+#?[\w-]+$/i.test(rawText.trim())) {
                    const qRef = rawText.trim().split(/\s+/)[1].replace(/^#/, '').toLowerCase();
                    const adminActor = getAdminNameByPhone(senderNorm);
                    const shOrders = await db.list('shopify_orders');
                    const target = shOrders.find((o) =>
                        String(o.shopifyOrderName || '').replace(/^#/, '').toLowerCase() === qRef ||
                        String(o.reference || '').toLowerCase().includes(qRef)
                    );
                    if (target) {
                        target.confirmationStatus = 'confirmed';
                        target.confirmedBy = adminActor;
                        target.lastUpdatedBy = adminActor;
                        target.updatedAt = new Date().toISOString();
                        target.history = [...(target.history || []), { at: target.updatedAt, event: `أكدها ${adminActor} عبر الواتساب` }];
                        await db.upsert('shopify_orders', target);
                        await logActivity(adminActor, `تأكيد طلبية ${target.shopifyOrderName || target.reference} عبر واتساب`, target.customerName);
                        const dhdRes = await dispatchOrderToDhd(target);
                        await sendWhatsAppMessage(
                            from,
                            dhdRes.ok
                                ? `✅ تم تأكيد الطلبية *${target.shopifyOrderName}* باسم *${adminActor}* وإرسالها لـ DHD: *${dhdRes.tracking}*`
                                : `✅ تم تأكيد الطلبية *${target.shopifyOrderName}* باسم *${adminActor}* (تعذر DHD: ${dhdRes.error})`
                        );
                        continue;
                    }
                }

                // 🔍 بحث سريع للأدمن برقم التتبع أو الهاتف
                if (isAdmin && cachedOrders.length > 0) {
                    const cleanQuery = text.replace(/\s+/g, '');
                    if (cleanQuery.length >= 6 && !/^(تقرير|محاسبة|متابعة)/.test(cleanQuery)) {
                        const digitsQuery = cleanQuery.replace(/\D/g, '');
                        const found = cachedOrders.find((o) => {
                            const tr = String(o.tracking || o.reference || '').toLowerCase();
                            const ph = String(o.phone || o.phone_2 || o.telephone || o.telephone_2 || '').replace(/\D/g, '');
                            return (tr && tr.includes(cleanQuery)) || (digitsQuery.length >= 6 && ph && ph.includes(digitsQuery));
                        });
                        if (found) {
                            const n = dhd.normalizeDhdStatus(found);
                            const searchReply =
`🔍 *نتيجة البحث عن الطلبية:*

📦 التتبع: *${n.tracking}*
📌 الحالة: *${n.labelAr}* (${n.rawStatus})${n.reason ? `\n📝 السبب: ${n.reason}` : ''}
👤 الزبون: *${n.name}*
📞 الهاتف: *${n.phone || '-'}*
📍 الولاية/العنوان: ${n.wilayaName} — ${n.address}
💰 السومة: *${n.amount.toLocaleString()} دج*`;
                            await sendWhatsAppMessage(from, searchReply);
                            continue;
                        }
                    }
                }

                if (msg.key.fromMe) continue;

                // ⭐ #17 التقاط تقييم وآراء الزبون بعد تسليم الطلبية
                if (senderNorm && (rawText.trim() || msg.message?.imageMessage)) {
                    const deliveredMatch = cachedOrders.find((o) => {
                        const ns = dhd.normalizeDhdStatus(o);
                        const p = o.phone || o.phone_2 || o.telephone || '';
                        return ns.isDelivered && p && db.normalizePhoneDigits(p) === senderNorm && db.hasSentOrder(ns.tracking, 'REVIEW');
                    });
                    const isReviewLike = Boolean(msg.message?.imageMessage) || /ممتاز|روعة|روعه|مليح|هايل|يعطيكم\s*الصحة|شكراً|شكرا|بارك|ثقة|ننصح|تقييم|⭐|🌟|5\/5|10\/10|top|super|merci|parfait/i.test(rawText);
                    if (deliveredMatch && isReviewLike) {
                        const ns = dhd.normalizeDhdStatus(deliveredMatch);
                        const existingRevs = await db.list('customer_reviews');
                        const already = existingRevs.some((r) => r.tracking === ns.tracking && (Date.now() - new Date(r.createdAt).getTime()) < 24 * 3600 * 1000);
                        if (!already) {
                            let imgDataUrl = '';
                            if (msg.message?.imageMessage) {
                                try {
                                    const buf = await downloadMediaMessage(msg, 'buffer', {});
                                    imgDataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
                                } catch (e) {}
                            }
                            await db.upsert('customer_reviews', {
                                _id: db.genId('rev'),
                                customerName: ns.name,
                                phone: ns.phone,
                                tracking: ns.tracking,
                                rating: 5,
                                comment: rawText.trim() || 'تقييم بالصورة من الزبون ⭐',
                                imageDataUrl: imgDataUrl,
                                createdAt: new Date().toISOString()
                            });
                            await sendAdminAlert(`⭐ *وصل تقييم جديد 5 نجوم من الزبون!*\n👤 *${ns.name}* (${ns.tracking})\n💬 "${rawText.trim() || 'أرسل صورة للمنتج'}"`).catch(() => {});
                        }
                    }
                }

                // ===== ✅ رد الزبون على تأكيد طلبية Shopify =====
                if (rawText.trim()) {
                    const shOrders = await db.list('shopify_orders');
                    let pendingOrder = shOrders.find((o) =>
                        (o.confirmationStatus === 'pending_confirmation' || o.confirmationStatus === 'draft_pending') &&
                        db.normalizePhoneDigits(o.phone) === senderNorm &&
                        senderNorm !== ''
                    );
                    if (!pendingOrder && shOrders.some((o) => o.confirmationStatus === 'pending_confirmation')) {
                        console.log(`🔎 لم يتم مطابقة طلبية منتظرة مع senderNorm="${senderNorm}" (from=${from})`);
                    }
                    if (pendingOrder) {
                        const decision = await detectOrderConfirmationIntent(rawText, pendingOrder, geminiKey);
                        if (decision.intent === 'confirm') {
                            if (decision.note) {
                                pendingOrder.note = [pendingOrder.note, decision.note].filter(Boolean).join(' | ');
                            }
                            pendingOrder.confirmationStatus = 'whatsapp_confirmed';
                            pendingOrder.waConfirmedByCustomer = true;
                            pendingOrder.waConfirmedAt = new Date().toISOString();
                            pendingOrder.confirmedBy = 'الزبون (واتساب - بانتظار الاتصال)';
                            pendingOrder.updatedAt = pendingOrder.waConfirmedAt;
                            pendingOrder.history = [...(pendingOrder.history || []), { at: pendingOrder.updatedAt, event: `أكد الزبون الطلبية عبر الواتساب (بانتظار التأكيد النهائي): "${rawText.slice(0, 60)}"` }];
                            await db.upsert('shopify_orders', pendingOrder);

                            const honor = getHonorific(pendingOrder.customerName);
                            await sock.sendMessage(from, { text: `✅ شكراً لتأكيدك ${honor} *${pendingOrder.customerName}*! تم تسجيل تأكيدك لطلبيتك رقم *${pendingOrder.shopifyOrderName || pendingOrder.reference}*، وسيتواصل معك فريقنا هاتفياً للتأكيد النهائي قبل الشحن. 💚` }, { quoted: msg });
                            await sendToAdmins(
                                `${pendingOrder.isDraft ? '📝 *Draft*\n💬 *أكد الزبون طلبية الـ Draft عبر الواتساب!*' : '💬 *أكد الزبون الطلبية عبر الواتساب!*'}\n\n🛒 الطلب: *${pendingOrder.shopifyOrderName || pendingOrder.reference}*\n👤 الزبون: *${pendingOrder.customerName}* (${pendingOrder.phone})\n📍 ${pendingOrder.wilaya} - ${pendingOrder.commune}\n💰 المبلغ: *${Math.round(Number(pendingOrder.totalAmount) || 0).toLocaleString()} دج*\n\n📞 الحالة الآن: *مؤكدة بالواتساب (لم تُرسل لـ DHD — بانتظار التأكيد النهائي بالاتصال في السيستيم)*.`
                            );
                            continue;
                        }
                        if (decision.intent === 'cancel') {
                            pendingOrder.confirmationStatus = 'cancelled';
                            pendingOrder.note = [pendingOrder.note, decision.note || `إلغاء عبر واتساب: ${rawText}`].filter(Boolean).join(' | ');
                            pendingOrder.updatedAt = new Date().toISOString();
                            pendingOrder.history = [...(pendingOrder.history || []), { at: new Date().toISOString(), event: `ألغى الزبون الطلبية عبر الواتساب: "${rawText.slice(0, 60)}"` }];
                            await db.upsert('shopify_orders', pendingOrder);
                            await sock.sendMessage(from, { text: `تم إلغاء طلبيتك رقم *${pendingOrder.shopifyOrderName || pendingOrder.reference}* بكل لطف ${getHonorific(pendingOrder.customerName)}. إذا بدّلت رايك في أي وقت رانا في الخدمة! 💚` }, { quoted: msg });
                            await sendToAdmins(`❌ *إلغاء طلبية من الزبون*\n📦 ${pendingOrder.shopifyOrderName} — ${pendingOrder.customerName} (${pendingOrder.phone})`);
                            continue;
                        }
                    }
                }

                // ===== تتبع طلبية الزبون (إصلاح حقول Ecotrack + عدم التعارض مع سؤال "شحال التوصيل") =====
                const isPriceQuestion = text.includes('توصيل') || text.includes('سعر') || text.includes('livraison') || text.includes('tarif');
                const isTrackingQuery = !isPriceQuestion && (
                    text.includes('تتبع') ||
                    text.includes('فين') ||
                    text.includes('وين') ||
                    text.includes('طلبيتي') ||
                    text.includes('وصلت')
                );

                if (isTrackingQuery && cachedOrders.length > 0) {
                    const userOrder = cachedOrders.find((o) => {
                        const p = o.phone || o.phone_2 || o.telephone || o.telephone_2 || '';
                        return p && db.normalizePhoneDigits(p) === senderNorm;
                    });
                    if (userOrder) {
                        const n = dhd.normalizeDhdStatus(userOrder);
                        const honor = getHonorific(n.name);
                        const replyMsg =
`مرحباً ${honor} ${n.name} 👋

📋 حالة طلبك الحالية هي: *${n.labelAr}*
📦 رقم التتبع: *${n.tracking}*
📍 الولاية/العنوان: ${n.wilayaName} — ${n.address}
💰 المبلغ: ${n.amount.toLocaleString()} دج

شكراً لك ${honor}، يسعدنا دائماً خدمتك! 💚`;
                        await sock.sendMessage(from, { text: replyMsg }, { quoted: msg });
                        console.log(`🤖 💬 تم الرد الآلي التلقائي على الزبون: ${from}`);
                        continue;
                    }
                }

                // 🌐 الرد التلقائي برابط الموقع
                const storeUrl = getStoreUrl();
                const isSiteQuery =
                    text.includes('سيت') ||
                    text.includes('موقع') ||
                    text.includes('رابط') ||
                    text.includes('site') ||
                    text.includes('lien') ||
                    text.includes('link');
                if (isSiteQuery && storeUrl) {
                    const siteReply =
`أهلاً بك! 👋

🛍️ تفضل رابط متجرنا الإلكتروني للطلب مباشرة:
${storeUrl}

اختر المنتج اللي يعجبك واملأ معلوماتك، والتوصيل متوفر لجميع الولايات عبر DHD Express! 💚`;
                    await sock.sendMessage(from, { text: siteReply }, { quoted: msg });
                    console.log(`🌐 ✅ تم إرسال رابط المتجر للزبون: ${from}`);
                    continue;
                }

                // 🤖 بوت الذكاء الاصطناعي (نص + فوكال + أسعار التوصيل + ذاكرة المحادثة)
                const isAudio = Boolean(msg.message.audioMessage);
                if (geminiKey && (isAudio || rawText.trim().length > 1)) {
                    if (!global.chatHistory) global.chatHistory = new Map();
                    const history = global.chatHistory.get(from) || [];

                    const userOrder = cachedOrders.find((o) => {
                        const p = o.phone || o.phone_2 || o.telephone || o.telephone_2 || '';
                        return p && db.normalizePhoneDigits(p) === senderNorm;
                    });
                    const ns = userOrder ? dhd.normalizeDhdStatus(userOrder) : null;
                    const customerHonor = ns ? getHonorific(ns.name) : '';
                    const orderContext = ns
                        ? `معلومات طلبية الزبون (اسمه: ${ns.name}، خاطبه بـ "${customerHonor}"): رقم التتبع=${ns.tracking}, الحالة=${ns.labelAr} (${ns.rawStatus}), السومة=${ns.amount} دج, العنوان=${ns.wilayaName} - ${ns.address}.`
                        : 'لا توجد طلبية مسجلة حالياً بهذا الرقم.';
                    const storeContext = storeUrl ? `رابط المتجر الإلكتروني للطلب: ${storeUrl}.` : '';
                    const feesContext = dhd.getFeesText() ? `\nجدول أسعار التوصيل الحقيقية من DHD Express (الولاية: سعر المنزل | سعر المكتب Stop Desk):\n${dhd.getFeesText()}` : '';
                    const pricingRules = `قواعد الأسعار والتوصيل الرسمية في ${getStoreName()}:
- حاملة الأحذية (Porte-chaussures): 3 رفوف السعر الحقيقي 19,500 دج | 5 رفوف السعر الحقيقي 25,000 دج، والتوصيل مجاني لجميع الولايات.
- رفوف التنظيم (الرف العمودي متعدد الاستعمالات): التوصيل حسب الولاية (إذا سأل الزبون، اطلب منه يعطيك الولاية واعطيه سعر التوصيل من جدول DHD).`;
                    const systemPrompt = `أنت مساعد خدمة زبائن لمتجر إلكتروني جزائري (${getStoreName()}) يتعامل مع شركة التوصيل DHD Express. رد على الزبون بدقة حسب سؤاله (سواء كان نص أو رسالة صوتية) وبأسلوب طبيعي مختصر بالدارجة الجزائرية، وتفكر سياق المحادثة السابقة. مهم جداً: إذا عرفت اسم الزبون أو نوعه، خاطب الرجل بـ "أخي" وخاطب المرأة بـ "أختي" (مثلاً: مرحباً أختي / شكراً لك أختي). إذا سأل الزبون عن سعر التوصيل ولم يذكر ولايته وبلديته، اطلب منه يذكرلك الولاية والبلدية باش تعطيه السعر بدقة. وإذا ذكر الولاية، أعطيه سعر التوصيل للمنزل وسعر التوصيل للمكتب (Stop Desk) من الجدول التالي بدقة. ${pricingRules} ${storeContext} ${orderContext} ${feesContext}`;

                    let userParts = [{ text: rawText }];
                    if (isAudio) {
                        try {
                            const audioBuffer = await downloadMediaMessage(msg, 'buffer', {});
                            const mime = msg.message.audioMessage.mimetype || 'audio/ogg; codecs=opus';
                            userParts = [
                                { inlineData: { mimeType: mime.split(';')[0], data: audioBuffer.toString('base64') } },
                                { text: 'اسمع هاذ الرسالة الصوتية تاع الزبون وجاوبو على حساب واش قال فيها بالدارجة الجزائرية.' }
                            ];
                        } catch (dlErr) {
                            console.error('⚠️ تعذر تحميل الفوكال:', dlErr.message);
                        }
                    }

                    const contents = [
                        { role: 'user', parts: [{ text: systemPrompt }] },
                        { role: 'model', parts: [{ text: 'فهمت، راني واجد نعاون الزبون بدقة.' }] },
                        ...history,
                        { role: 'user', parts: userParts }
                    ];

                    try {
                        const aiRes = await axios.post(
                            `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`,
                            { contents },
                            { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 15000 }
                        );
                        const aiText = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                        if (aiText) {
                            history.push({ role: 'user', parts: [{ text: isAudio ? '[رسالة صوتية من الزبون]' : rawText }] });
                            history.push({ role: 'model', parts: [{ text: aiText }] });
                            if (history.length > 8) history.splice(0, history.length - 8);
                            global.chatHistory.set(from, history);

                            let sentAsVoice = false;
                            if (isAudio) {
                                sentAsVoice = await sendVoiceNote(from, aiText, { quoted: msg });
                            }
                            if (!sentAsVoice) {
                                await sock.sendMessage(from, { text: aiText }, { quoted: msg });
                                console.log(`🤖 ✨ تم الرد بالذكاء الاصطناعي على الزبون: ${from}`);
                            }
                        }
                    } catch (aiErr) {
                        console.error('⚠️ خطأ في رد الذكاء الاصطناعي:', aiErr.response?.status, JSON.stringify(aiErr.response?.data || aiErr.message));
                        const fallbackMsg = ns
                            ? `أهلاً بك! 👋 طلبيتك رقم *${ns.tracking}* راهي في حالة: *${ns.labelAr}* (${ns.amount.toLocaleString()} دج). يسعدنا خدمتك! 💚`
                            : `أهلاً بك! 👋 شكراً لتواصلك مع متجرنا. إذا عندك استفسار على طلبيتك ابعثلنا كلمة *تتبع* أو رقم الهاتف اللي طلبت بيه وراح نجاوبوك فوراً! 💚`;
                        await sock.sendMessage(from, { text: fallbackMsg }, { quoted: msg });
                    }
                }
            } catch (e) {
                console.error('خطأ في الرد الآلي:', e.message);
            }
        }
    });
}

// 📦 حساب ملخص المخزون (من طلبيات DHD كبديل عند خلو المخزون اليدوي)
function getStockSummary(orders) {
    const summary = {};
    for (const order of orders) {
        const n = dhd.normalizeDhdStatus(order);
        const items = parseOrderItems(order);
        for (const item of items) {
            if (!summary[item.name]) summary[item.name] = { sold: 0, inDelivery: 0, returned: 0 };
            if (n.isDelivered) summary[item.name].sold += item.qty;
            else if (n.isReturn || n.isCancelled) summary[item.name].returned += item.qty;
            else summary[item.name].inDelivery += item.qty;
        }
    }
    return summary;
}

async function sendVoiceNote(waId, spokenText, sendOpts = undefined) {
    const elevenKey = process.env.ELEVENLABS_API_KEY || appSettings.elevenlabsApiKey || config.elevenlabs_api_key;
    const elevenVoiceId = process.env.ELEVENLABS_VOICE_ID || appSettings.elevenlabsVoiceId || config.elevenlabs_voice_id || 'pNInz6obpgDQGcFmaJgB';
    if (!elevenKey || !elevenVoiceId || !waId || !spokenText || !isConnected) return false;
    try {
        let buf = null;
        let isOgg = false;
        // 1) محاولة جلب صيغة OGG/Opus الأصلية للواتساب (ptt: true)
        try {
            const oggRes = await axios.post(
                `https://api.elevenlabs.io/v1/text-to-speech/${elevenVoiceId}?output_format=opus_48000_64`,
                { text: spokenText, model_id: 'eleven_multilingual_v2' },
                {
                    headers: { 'xi-api-key': elevenKey, 'Content-Type': 'application/json', 'Accept': 'audio/ogg' },
                    responseType: 'arraybuffer',
                    timeout: 15000
                }
            );
            buf = Buffer.from(oggRes.data);
            isOgg = buf.length > 4 && buf.slice(0, 4).toString('ascii') === 'OggS';
        } catch (e) {}

        // 2) في حال عدم توفر Opus، نستخدم MP3 مع ptt: false حتى يشتغل بدون أي خلل على أندرويد
        if (!buf || buf.length < 100) {
            const mp3Res = await axios.post(
                `https://api.elevenlabs.io/v1/text-to-speech/${elevenVoiceId}`,
                { text: spokenText, model_id: 'eleven_multilingual_v2' },
                {
                    headers: { 'xi-api-key': elevenKey, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
                    responseType: 'arraybuffer',
                    timeout: 15000
                }
            );
            buf = Buffer.from(mp3Res.data);
            isOgg = false;
        }

        const msgPayload = isOgg
            ? { audio: buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }
            : { audio: buf, mimetype: 'audio/mpeg', ptt: false };
        await sock.sendMessage(waId, msgPayload, sendOpts);
        console.log(`🎙️ ✅ تم إرسال فوكال (${isOgg ? 'OGG/Opus PTT' : 'MP3'}) إلى ${waId}`);
        return true;
    } catch (e) {
        console.error('⚠️ تعذر إرسال فوكال ElevenLabs:', e.message);
        return false;
    }
}

async function notifyCustomerBoth(phone, waText, smsText, voiceText = '') {
    let waOk = false;
    let smsOk = false;
    let voiceOk = false;
    if (phone && waText && isConnected) {
        const waId = formatWhatsAppNumber(phone);
        if (waId) {
            try {
                await sendWhatsAppMessage(waId, waText);
                waOk = true;
            } catch (e) {}
            if (waOk && voiceText && appSettings.autoVoiceTracking !== false) {
                voiceOk = await sendVoiceNote(waId, voiceText);
            }
        }
    }
    if (phone && smsText) {
        const r = await sendCustomerSMS(phone, smsText).catch(() => ({ ok: false }));
        smsOk = Boolean(r && r.ok);
    }
    return { waOk, smsOk, voiceOk };
}

// ✅ فحص كل طلبيات DHD وإرسال إشعارات المراحل الجديدة (واتساب + SMS في نفس الوقت)
async function checkAndNotifyOrders() {
    console.log(`[${new Date().toLocaleTimeString()}] 🔍 جاري فحص الطلبيات من DHD Express...`);
    const previousCachedOrders = Array.isArray(cachedOrders) ? cachedOrders : [];
    const orders = await dhd.fetchAllDhdOrders(config);
    if (!orders) return;

    cachedOrders = orders;
    console.log(`📦 إجمالي الطلبيات: ${cachedOrders.length}`);

    // جلب تفاصيل الموصل ومكتب الولاية: الأولوية القصوى لطلبيات "قيد التوصيل" ثم "لم يرد" ثم "في المركز" (حتى 60 طلبية)
    const activeToEnrich = cachedOrders
        .map((o) => ({ o, nn: dhd.normalizeDhdStatus(o) }))
        .filter((x) => x.nn.isInDelivery || x.nn.isTentative || x.nn.isAtHub)
        .sort((a, b) => {
            const rank = (nn) => nn.isInDelivery ? 0 : (nn.isTentative ? 1 : 2);
            return rank(a.nn) - rank(b.nn);
        })
        .slice(0, 60)
        .map((x) => x.o);
    for (let i = 0; i < activeToEnrich.length; i += 15) {
        const chunk = activeToEnrich.slice(i, i + 15);
        await Promise.all(chunk.map((o) => dhd.fetchTrackingInfo(o.tracking, config).catch(() => null)));
    }

    // مطابقة تلقائية: إذا حُذفت طلبية من DHD تُحذف أوتوماتيكياً من الطلبيات المؤكدة في السيستيم
    if (orders.length > 0) {
        const dhdTrackingSet = new Set();
        for (const o of orders) {
            const tr = String(o.tracking || '').trim();
            const ref = String(o.reference || '').trim();
            if (tr) dhdTrackingSet.add(tr);
            if (ref) dhdTrackingSet.add(ref);
        }
        try {
            const shOrders = await db.list('shopify_orders');
            const removedTrackings = new Set();
            for (const so of shOrders) {
                if (so.confirmationStatus !== 'sent_to_dhd' || !so.dhdTracking) continue;
                const tr = String(so.dhdTracking).trim();
                if (dhdTrackingSet.has(tr)) continue;
                const sentAgeMs = Date.now() - new Date(so.dhdSentAt || so.updatedAt || so.createdAt || 0).getTime();
                if (!Number.isFinite(sentAgeMs) || sentAgeMs < 120000) continue;

                await db.remove('shopify_orders', so._id);
                removedTrackings.add(tr);
                const label = so.shopifyOrderName || so.reference || tr;
                await logActivity('مزامنة DHD (حذف تلقائي)', `تم حذف الطلبية من DHD وإزالتها تلقائياً: ${label}`, `${so.customerName || ''} | ${tr}`);
                sendAdminAlert(
                    `🗑️ *تنبيه مزامنة DHD: حذف تلقائي*\n\nتم حذف الطلبية *${label}* (${tr}) من حساب DHD Express، وتمت إزالتها تلقائياً من الطلبيات المؤكدة في السيستيم.\n👤 الزبون: *${so.customerName || '-'}*`
                ).catch(() => {});
            }
            for (const prev of previousCachedOrders) {
                const pt = String(prev.tracking || '').trim();
                if (!pt || dhdTrackingSet.has(pt) || removedTrackings.has(pt)) continue;
                await logActivity('مزامنة DHD (حذف تلقائي)', `رصد حذف طلبية من DHD: ${pt}`, String(prev.client || prev.nom_client || ''));
            }
        } catch (syncErr) {
            console.error('⚠️ خطأ أثناء مطابقة الحذف التلقائي مع DHD:', syncErr.message);
        }

        // ⚡ تنبيه تلقائي عند رصد روتور قابل لإعادة التوجيه لزبون في نفس الولاية
        try {
            const shListForResell = await db.list('shopify_orders');
            const resellMatches = computeReturnResellMatches({ dhdOrders: cachedOrders, shopifyOrders: shListForResell });
            for (const m of resellMatches) {
                const alertKey = `RESELL_${m.returnTracking}_${m.candidateId}`;
                if (db.hasSentOrder(alertKey, 'RESELL_ALERT')) continue;
                await sendAdminAlert(
                    `⚡ *فرصة استرجاع روتور بدون خسارة!*\n\n📦 طرد روتور في *${m.returnWilaya}*: *${m.returnTracking}*\n🛍️ المنتج: *${m.returnProduct}*\n\n👤 يوجد زبون في نفس الولاية ينتظر نفس المنتج:\n• الاسم: *${m.candidateName}* (${m.candidatePhone})\n• البلدية: *${m.candidateCommune}*\n• المبلغ: *${Math.round(m.candidateAmount).toLocaleString()} دج*\n\nافتح تبويب *تتبع الطلبيات ← إعادة توجيه الروتور* لتحويل الطرد مع الموزع مباشرة!`
                );
                await db.markSentOrder(alertKey, 'RESELL_ALERT');
            }
        } catch (resellErr) {}
    }

    if (!isConnected) return;

    let countSent = 0;
    const storeUrl = getStoreUrl();

    for (const order of cachedOrders) {
        const n = dhd.normalizeDhdStatus(order);
        const trackingCode = n.tracking;
        if (!trackingCode) continue;

        const customerName = n.name;
        const honor = getHonorific(customerName);
        const customerPhone = n.phone;
        const city = n.address || n.wilayaName || 'مدينتك';
        const price = n.amount;
        const trInfo = dhd.getCachedTrackingInfo(trackingCode) || {};
        const driverName = order.driver_name || trInfo.driverName || '';
        const driverPhone = order.driver_phone || trInfo.driverPhone || '';
        const deskInfo = order.desk_details || {};
        const deskLookup = dhd.getDeskInfoForOrder(n.wilayaId, n.wilayaName, trInfo.currentStation || deskInfo.hub_name || '', order.commune || city);
        const officeName = deskInfo.hub_name || deskInfo.name || trInfo.currentStation || deskLookup?.officeName || `مكتب DHD Express - ${n.wilayaName}`;
        const officeAddress = deskInfo.hub_location_adresse || deskLookup?.officeAddress || `مكتب DHD Express بـ ${city}`;
        const officePhone = deskInfo.hub_location_phone || deskLookup?.officePhone || driverPhone;
        const officeMapsLink = deskInfo.hub_location_map || deskLookup?.officeMap || `https://www.google.com/maps/search/DHD+Express+${encodeURIComponent(n.wilayaName + ' ' + city)}`;
        const officePhoneLine = officePhone ? `🏢 *هاتف مكتب التوصيل (${officeName}):* *${officePhone}*\n` : '';
        const driverPhoneLine = (driverName || driverPhone)
            ? `🚚 *بريد التوصيل مع الموزع:*\n👤 *اسم الموزع:* *${driverName || 'المندوب'}*${driverPhone ? `\n📞 *رقم هاتف الموزع:* *${driverPhone}*` : ''}\n`
            : '';

        console.log(`🔎 [${trackingCode}] status="${n.rawStatus}" (${n.key}) | stopDesk=${n.isStopDesk} | phone=${customerPhone} | delivered=${n.isDelivered}`);

        // 0) 📦 قيد التحضير (preparing) -> واتساب + SMS
        if (n.key === 'preparing' && !db.hasSentOrder(trackingCode, 'PREPARING')) {
            const prepWa =
`مرحباً ${honor} ${customerName} 👋

📦 طلبيتك رقم *${trackingCode}* من متجر *${getStoreName()}* راهي الآن *قيد التحضير والتغليف*!
📍 الوجهة: *${n.wilayaName}* — ${city}
💰 المبلغ عند الاستلام: *${price.toLocaleString()} دج*

غير تخرج في الطريق راح نبعثولك إشعار في الواتساب والـ SMS، شكراً لك ${honor}! 💚`;
            const prepSms = `${getStoreName()}: مرحباً ${honor} ${customerName}، طلبيتك ${trackingCode} قيد التحضير وسيتم شحنها إلى ${n.wilayaName} (${price} دج). شكراً لك ${honor}.`;
            const sent = await notifyCustomerBoth(customerPhone, prepWa, prepSms);
            if (sent.waOk || sent.smsOk) countSent++;
            await db.markSentOrder(trackingCode, 'PREPARING');
        }

        // 1) ✅ تم التسليم -> رسالة التقييم للزبون (واتساب + SMS)
        if (n.isDelivered && !db.hasSentOrder(trackingCode, 'REVIEW')) {
            const storeLinkLine = storeUrl ? `\n🛍️ تصفح جديدنا دائماً عبر متجرنا:\n${storeUrl}\n` : '';
            const reviewMsg =
`مرحباً ${honor} ${customerName} 👋

🎉 تم تسليم طلبيتك رقم *${trackingCode}* بنجاح!

نتمنى أن تكون الطلبية والخدمة قد نالت إعجابك 💚
كيف كانت تجربتك معنا؟ ⭐⭐⭐⭐⭐
${storeLinkLine}
شكراً لك ${honor} لاختيارك متجرنا، يسعدنا دائماً خدمتك! 🛍️`;
            const reviewSms = `${getStoreName()}: مبروك ${honor} ${customerName}! تم تسليم طلبيتك ${trackingCode} بنجاح. شكراً لك ${honor}!`;
            const sent = await notifyCustomerBoth(customerPhone, reviewMsg, reviewSms);
            if (sent.waOk || sent.smsOk) countSent++;
            console.log(`🌟 ✅ تم إرسال [التقييم واتساب+SMS]: ${customerName} (${customerPhone}) - ${trackingCode}`);
            await db.markSentOrder(trackingCode, 'REVIEW');
        }

        // 2) 💰 إشعار لكل الأدمن عند التسليم (السومة + الاسم + الولاية)
        if (n.isDelivered && !db.hasSentOrder(trackingCode, 'DELIVERED_ADMIN')) {
            const adminMsg =
`💰 *مبروك! تم تسليم طلبية (Livré)*

📦 رقم التتبع: *${trackingCode}*
👤 الزبون: *${customerName}*
📍 الولاية/العنوان: *${n.wilayaName} — ${city}*
💵 السومة اللي لحقتك: *${price.toLocaleString()} دج*`;
            await sendToAdmins(adminMsg);
            countSent++;
            console.log(`💰 ✅ تم إرسال [إشعار التسليم للأدمن]: ${customerName} - ${price} دج`);
            await db.markSentOrder(trackingCode, 'DELIVERED_ADMIN');
        }

        // 3) 📵 كل محاولة توصيل فاشلة / لم يرد (Tentative) -> رسالة SMS + واتساب في كل مرة تتكرر المحاولة
        const tentStamp = String(
            order.last_updated_at ||
            order.updated_at ||
            n.updatedAt ||
            order.tentatives ||
            order.status_reason ||
            ''
        ).trim();
        const tentKey = `TENTATIVE_${n.rawStatus}_${tentStamp}`;
        const productLabel = String(order.produit || '').trim() || parseOrderItems(order).map((i) => i.name).join(' + ') || 'طلبيتك';
        if (n.isTentative && !db.hasSentOrder(trackingCode, tentKey)) {
            const tentativeMsg =
`مرحباً ${honor} ${customerName} 👋

📵 موزع شركة التوصيل *DHD Express* اتصل بيك الآن بخصوص طلبية *${productLabel}* (رقم *${trackingCode}*) ولم يجد رد!

${driverPhoneLine}📍 الولاية/العنوان: ${n.wilayaName} — ${city}
💰 المبلغ: ${price.toLocaleString()} دج

من فضلك عاود اتصل بالموزع أو ارفد الهاتف في المحاولة الجاية باش توصلك طلبيتك وما ترجعش. شكراً لك ${honor} 💚`;
            const tentSms = `${getStoreName()}: مرحباً ${honor} ${customerName}، موزع التوصيل راه اتصل بيك بخصوص طلبية (${productLabel}) ولم يرد${driverPhone ? ` — من فضلك اتصل بيه ولا ارفد الهاتف: ${driverPhone}` : ' — من فضلك ارفد الهاتف عند الاتصال بك'}.`;
            const tentVoice = `السلام عليكم ${honor} ${customerName}، معك متجر ${getStoreName()}. الموزع راه اتصل بيك على جال طلبية ${productLabel} وما رفدتش، عيشك عاود اتصل بيه ولا ارفد التليفون، شكراً لك ${honor}.`;
            const sent = await notifyCustomerBoth(customerPhone, tentativeMsg, tentSms, tentVoice);
            if (sent.waOk || sent.smsOk) {
                countSent++;
                console.log(`📵 ✅ تم إرسال [تنبيه محاولة الموزع #${tentStamp || 'new'} SMS+واتساب]: ${customerName} (${customerPhone}) - ${trackingCode}`);
                await db.markSentOrder(trackingCode, tentKey);
            }
        }

        // 4) 🚨 روتور / إلغاء -> تنبيه لكل الأدمن + Blacklist + إرجاع المخزون تلقائياً
        if ((n.isReturn || n.isCancelled) && !db.hasSentOrder(trackingCode, 'RETOUR_RESCUE')) {
            const rescueMsg =
`🚨 *تنبيه عاجل لإنقاذ طلبية (Retour / رفض)*

الطلبية رقم *${trackingCode}* دخلت حالة إلغاء/مرتجعة!
📌 الحالة: *${n.rawStatus || 'retour'}*
👤 الزبون: *${customerName}*
📞 هاتف الزبون: *${customerPhone || 'غير متوفر'}*
📍 الولاية/المدينة: ${n.wilayaName} — ${city}
💰 المبلغ: ${price.toLocaleString()} دج
⚠️ السبب: ${n.reason || 'طلب الزبون الإرجاع / رفض الاستلام'}

يرجى الاتصال بالزبون فوراً لمعرفة السبب وإنقاذ الطلبية قبل إعادتها للمصدر!`;
            await sendToAdmins(rescueMsg);
            await db.addToBlacklist(customerPhone, n.reason || n.rawStatus, trackingCode);
            if (n.isReturn) await restoreStockForOrder(trackingCode);
            console.log(`🚨 ✅ تم إرسال [إنقاذ الروتور للأدمن]: ${trackingCode}`);
            await db.markSentOrder(trackingCode, 'RETOUR_RESCUE');
            countSent++;
        }

        // 5) 🏢 استلام من المكتب (Stop Desk) -> واتساب + SMS (اسم المكتب + الموقع + الولاية + الهاتف)
        if (n.isStopDesk && !n.isDelivered && !n.isReturn && !n.isCancelled && (n.isAtHub || n.isInDelivery) && !db.hasSentOrder(trackingCode, 'DESK')) {
            const customerMsg =
`مرحباً ${honor} ${customerName} 👋

🏢 طلبيتك رقم *${trackingCode}* وصلت وهي الآن متوفرة في *${officeName}*!

🏙️ الولاية: *${n.wilayaName}*
📍 عنوان المكتب: *${officeAddress}*
🗺️ موقع المكتب على الخريطة (Google Maps):
${officeMapsLink}

${officePhoneLine}${driverPhoneLine}💰 المبلغ المستحق: ${price.toLocaleString()} دج

يرجى التوجه إلى المكتب الموضح أعلاه لاستلام طلبيتك.
شكراً لك ${honor} لثقتك بنا 💚`;
            const deskSms = `${getStoreName()}: مرحباً ${honor} ${customerName}، طلبيتك ${trackingCode} وصلت إلى ${officeName} (${n.wilayaName}) - ${officeAddress}${officePhone ? ` هاتف: ${officePhone}` : ''}. المبلغ: ${price} دج. الموقع: ${officeMapsLink}`;
            const deskVoice = `السلام عليكم ${honor} ${customerName}، معك متجر ${getStoreName()}. نبشرك بلي طلبيتك وصلت إلى مكتب دي إتش دي في ولاية ${n.wilayaName}. رانا بعثنالك عنوان المكتب والموقع في الميساج، تقدر تروح تستلمها وشكراً لك ${honor}.`;
            const sent = await notifyCustomerBoth(customerPhone, customerMsg, deskSms, deskVoice);
            if (sent.waOk || sent.smsOk) countSent++;
            console.log(`🏢 ✅ تم إرسال [رسالة المكتب واتساب+SMS]: ${customerName} (${customerPhone})`);
            await db.markSentOrder(trackingCode, 'DESK');
        }

        // 6) 🚚 في الطريق إلى الولاية (vers_wilaya) -> واتساب + SMS
        if (!n.isStopDesk && n.isToWilaya && !db.hasSentOrder(trackingCode, 'TO_WILAYA')) {
            const wilayaMsg =
`مرحباً ${honor} ${customerName} 👋

🚚 طلبيتك رقم *${trackingCode}* راهي الآن في الطريق إلى ولايتك (*${n.wilayaName}*) مع شركة *DHD Express*!

💰 المبلغ المستحق عند الاستلام: *${price.toLocaleString()} دج*

غير توصل لمركز التوزيع ويخرج معاك الموزع راح نبعثولك إشعار ثاني، شكراً لك ${honor}! 💚`;
            const wilayaSms = `${getStoreName()}: مرحباً ${honor} ${customerName}، طلبيتك ${trackingCode} في الطريق إلى ولاية ${n.wilayaName} (${price} دج).`;
            const sent = await notifyCustomerBoth(customerPhone, wilayaMsg, wilayaSms);
            if (sent.waOk || sent.smsOk) countSent++;
            console.log(`🚚 ✅ تم إرسال [في الطريق للولاية واتساب+SMS]: ${customerName} (${customerPhone})`);
            await db.markSentOrder(trackingCode, 'TO_WILAYA');
        }

        // 7) 📍 وصول الطلبية لمركز الطرود بالولاية -> واتساب + SMS
        if (!n.isStopDesk && n.isAtHub && !db.hasSentOrder(trackingCode, 'ARRIVED_WILAYA')) {
            const hubMsg =
`مرحباً ${honor} ${customerName} 👋

📍 طلبيتك رقم *${trackingCode}* وصلت الآن إلى مركز التوزيع بولايتك (*${n.wilayaName}*)!

قريباً جداً راح يتصل بيك الموزع لتسليم الطلبية.
💰 المبلغ المستحق: ${price.toLocaleString()} دج

يرجى إبقاء هاتفك قريباً منك، شكراً لك ${honor}! 💚`;
            const hubSms = `${getStoreName()}: مرحباً ${honor} ${customerName}، طلبيتك ${trackingCode} وصلت إلى ولاية ${n.wilayaName} (${officeAddress}) وسيتصل بك الموزع قريباً (${price} دج).`;
            const hubVoice = `السلام عليكم ${honor} ${customerName}، معك متجر ${getStoreName()}. طلبيتك وصلت الآن لمركز التوزيع في ولاية ${n.wilayaName}، وقريب جداً راح يتصل بيك الموزع لتسليمها، شكراً لك ${honor}.`;
            const sent = await notifyCustomerBoth(customerPhone, hubMsg, hubSms, hubVoice);
            if (sent.waOk || sent.smsOk) countSent++;
            console.log(`📍 ✅ تم إرسال [وصول لمركز الولاية واتساب+SMS]: ${customerName} (${customerPhone})`);
            await db.markSentOrder(trackingCode, 'ARRIVED_WILAYA');
        }

        // 8) 🚗 التوصيلات الجارية (en_livraison) -> واتساب + SMS للزبون برقم الموصل + رسالة واتساب للموصل
        if (n.isInDelivery && !db.hasSentOrder(trackingCode, 'HOME')) {
            const customerMsg =
`مرحباً ${honor} ${customerName} 👋

🚗 طلبيتك رقم *${trackingCode}* وصلت وهي الآن في *التوصيلات الجارية* مع موزع شركة DHD Express!

${officePhoneLine}${driverPhoneLine}📍 الولاية/المدينة: ${n.wilayaName} — ${city}
💰 المبلغ المستحق: ${price.toLocaleString()} دج

يرجى التواصل مع الموزع وإبقاء الهاتف قريباً منك لاستلام الطلبية.
شكراً لك ${honor} لثقتك بنا 💚`;
            const driverSmsPart = driverPhone ? ` هاتف الموزع: ${driverPhone}${driverName ? ` (${driverName})` : ''}.` : '';
            const officeSmsPart = officePhone && officePhone !== driverPhone ? ` مكتب التوصيل: ${officePhone}.` : '';
            const homeSms = `${getStoreName()}: مرحباً ${honor} ${customerName}، طلبيتك ${trackingCode} وصلت وهي في التوصيلات الجارية اليوم بـ ${n.wilayaName} (${price} دج).${driverSmsPart}${officeSmsPart}`;
            const homeVoice = `السلام عليكم ${honor} ${customerName}، معك متجر ${getStoreName()}. نبشرك بلي طلبيتك وصلت وهي الآن في التوصيلات الجارية في ولاية ${n.wilayaName}. رانا بعثنالك رقم الموزع في الميساج، عيشك ارفد التليفون باش تستلمها وشكراً لك ${honor}.`;
            const sent = await notifyCustomerBoth(customerPhone, customerMsg, homeSms, homeVoice);
            if (sent.waOk || sent.smsOk) countSent++;
            console.log(`🚗 ✅ تم إرسال [التوصيلات الجارية واتساب+SMS]: ${customerName} (${customerPhone}) - موزع: ${driverPhone || 'بدون'}`);
            await db.markSentOrder(trackingCode, 'HOME');
        }

        // 📲 رسالة للموزع (الموصل) في الواتساب عند خروج الطلبية في التوصيلات الجارية
        if (n.isInDelivery && driverPhone && isConnected && !db.hasSentOrder(trackingCode, 'DRIVER_NOTIFIED')) {
            const drvWaId = formatWhatsAppNumber(driverPhone);
            if (drvWaId) {
                const drvMsg =
`السلام عليكم أخي الموزع${driverName ? ` *${driverName}*` : ''} 👋
معك متجر *${getStoreName()}* بخصوص طرد التوصيلات الجارية:

📦 رقم التتبع: *${trackingCode}*
🛍️ المنتج: *${productLabel}*
👤 الزبون: *${customerName}*
📞 هاتف الزبون: *${customerPhone}*
📍 العنوان: *${n.wilayaName} — ${city}*
💰 المبلغ: *${price.toLocaleString()} دج*

بارك الله فيك، إذا ما ردش الزبون علمنا ولا عاودلو باش يرفد عليك. شكراً! 🙏`;
                try {
                    await sendWhatsAppMessage(drvWaId, drvMsg);
                    await db.markSentOrder(trackingCode, 'DRIVER_NOTIFIED');
                    countSent++;
                    console.log(`📲 ✅ تم إرسال [إشعار للموزع في الواتساب]: ${driverPhone} - ${trackingCode}`);
                } catch (drvErr) {
                    console.error(`⚠️ تعذر إرسال رسالة للموزع (${driverPhone}):`, drvErr.message);
                }
            }
        }

        // 9) ⏳ تنبيه الطلبيات المعلّقة أكثر من 48 ساعة -> لكل الأدمن
        const updatedAtStr = n.updatedAt || order.created_at;
        if (updatedAtStr && !n.isDelivered && !n.isReturn && !n.isCancelled && !db.hasSentOrder(trackingCode, 'STUCK_48H')) {
            const updatedTime = new Date(updatedAtStr).getTime();
            const hoursDiff = (Date.now() - updatedTime) / (1000 * 60 * 60);
            if (!isNaN(hoursDiff) && hoursDiff >= 48) {
                const stuckMsg =
`⏳ *تنبيه طلبية معلّقة (+48 ساعة)*

الطلبية رقم *${trackingCode}* راهي في نفس الحالة (*${n.labelAr}*) منذ أكثر من *${Math.floor(hoursDiff)} ساعة*!
👤 الزبون: *${customerName}* (${customerPhone || 'بدون هاتف'})
📍 الولاية/العنوان: ${n.wilayaName} — ${city}
💰 المبلغ: ${price.toLocaleString()} دج

ينصح بالتواصل مع شركة التوصيل لمتابعتها قبل ما ترجع روتور.`;
                await sendToAdmins(stuckMsg);
                countSent++;
                console.log(`⏳ ✅ تم إرسال [تنبيه طلبية معلقة 48h]: ${trackingCode}`);
                await db.markSentOrder(trackingCode, 'STUCK_48H');
            }
        }
    }

    console.log(`✅ [فحص منتهي] تم إرسال ${countSent} رسالة جديدة.\n`);
}

// 📦 إرسال تحديثات القيد التوصيل يدوياً
async function sendDeliveryUpdates() {
    if (!cachedOrders || cachedOrders.length === 0) {
        console.log('⚠️ لا توجد طلبات مخزنة لإرسال تحديثات القيد التوصيل');
        return;
    }
    let sent = 0;
    for (const order of cachedOrders) {
        const n = dhd.normalizeDhdStatus(order);
        if (!n.isDelivered && !n.isPostponed && !n.isReturn && !n.isCancelled && !n.isStopDesk && n.phone) {
            const waId = formatWhatsAppNumber(n.phone);
            const msg = `🟢 طلبك الآن *قيد التوصيل*\n📦 رقم التتبع: ${n.tracking}\n📍 المدينة: ${n.address}\n💰 المبلغ: ${n.amount.toLocaleString()} دج`;
            if (waId) {
                await sendWhatsAppMessage(waId, msg);
                sent++;
            }
        }
    }
    console.log(`✅ تم إرسال رسائل القيد التوصيل إلى ${sent} زبائن.`);
}

// ⏰ التقرير اليومي المالي + اللوجستي (محدّث لحقول Ecotrack الحقيقية + كل الأدمن)
async function sendDailyReport() {
    const orders = await dhd.fetchAllDhdOrders(config);
    if (orders) cachedOrders = orders;

    const [shopifyOrders, inventory, expenses, capitalLogs] = await Promise.all([
        db.list('shopify_orders'),
        db.list('inventory'),
        db.list('expenses'),
        db.list('capital_logs')
    ]);
    const s = computeFinancialSummary({
        dhdOrders: cachedOrders,
        shopifyOrders,
        inventory,
        expenses,
        capitalLogs,
        lowStockThreshold: Number(appSettings.lowStockThreshold ?? 5)
    });

    console.log('\n==================================================');
    console.log(`📊 [تقرير BZ STORE - ${new Date().toLocaleTimeString()}]`);
    console.log(`📦 إجمالي DHD: ${s.orders.totalDhd} | مسلّمة: ${s.orders.delivered} | صافي الربح: ${s.profit.net} DA`);
    console.log('==================================================\n');

    const reportMsg =
`📊 *التقرير اليومي المالي وتتبع الطلبيات — ${getStoreName()}*

✔️ المسلّمة (Livré): *${s.orders.delivered}* (${s.orders.deliveryRate}%)
💰 المبيعات المسلمة: *${Math.round(s.revenue.delivered).toLocaleString()} دج*
   ├ محصّلة: *${Math.round(s.revenue.collected).toLocaleString()} دج*
   └ عند DHD: *${Math.round(s.revenue.pendingDhdCash).toLocaleString()} دج*
🏆 صافي الربح المقدر: *${Math.round(s.profit.net).toLocaleString()} دج*

📦 طلبيات DHD الكلية: *${s.orders.totalDhd}*
🚚 إلى الولاية: *${s.orders.toWilaya}* | 📍 المركز: *${s.orders.atHub}* | 🚗 مع الموزع: *${s.orders.inDelivery}*
📵 لم يرد/مؤجلة: *${s.orders.tentative + s.orders.postponed}* | 🚨 روتور/ملغاة: *${s.orders.returned + s.orders.cancelled}*
🛒 شوبيفاي بانتظار التأكيد: *${s.shopify.pendingConfirmation}*
🏪 المخزون في المحل: *${s.inventory.totalUnits}* قطعة (${Math.round(s.inventory.costValue).toLocaleString()} دج)

⏰ ${new Date().toLocaleTimeString()} - ${new Date().toLocaleDateString()}`;

    await sendToAdmins(reportMsg);
}

async function processDueWaBusyReplies() {
    if (!isConnected || !sock) return;
    const pending = appSettings.waPendingReplies;
    if (!pending || typeof pending !== 'object') return;
    const now = Date.now();
    const lastSentMap = appSettings.waBusyLastSent || {};
    let changed = false;
    const nextPending = { ...pending };
    const nextLastSent = { ...lastSentMap };

    for (const [jid, rec] of Object.entries(pending)) {
        const dueAt = Number(rec?.dueAt) || 0;
        if (!dueAt || now < dueAt) continue;
        delete nextPending[jid];
        changed = true;
        const lastBusy = Number(nextLastSent[jid]) || 0;
        if (now - lastBusy < 2 * 60 * 60 * 1000) continue;
        nextLastSent[jid] = now;
        await sendWhatsAppMessage(
            jid,
            `مرحباً 👋\nمسؤول المحل مشغول الآن، بعد شوية يعاود يتصل بيك إن شاء الله، أو اتصل بمسؤول المحل الثاني على الرقم: *0666643014*\nشكراً لتفهمك 💚 (${getStoreName()})`
        ).catch(() => {});
    }

    if (changed) {
        appSettings = await db.saveSettings({ waPendingReplies: nextPending, waBusyLastSent: nextLastSent });
    }
}

// بدء التشغيل
async function bootstrap() {
    await db.initDB();
    appSettings = await db.getSettings({
        storeName: 'BZ STORE',
        storeUrl: config.store_url || '',
        adminPhones: Array.isArray(config.admin_phones) ? config.admin_phones : [config.my_phone_number]
    });
    await Promise.all([
        db.loadSentOrders(),
        dhd.loadDhdMetadata(config)
    ]);
    // تحميل الطلبيات مباشرة باش لوحة التحكم تعرض البيانات فوراً حتى قبل ربط الواتساب
    const initialOrders = await dhd.fetchAllDhdOrders(config);
    if (initialOrders) {
        cachedOrders = initialOrders;
        console.log(`📦 تم تحميل ${cachedOrders.length} طلبية من DHD للوحة التحكم.`);
        const initialInDelivery = cachedOrders.filter((o) => dhd.normalizeDhdStatus(o).isInDelivery).slice(0, 25);
        if (initialInDelivery.length > 0) {
            Promise.all(initialInDelivery.map((o) => dhd.fetchTrackingInfo(o.tracking, config).catch(() => null))).catch(() => {});
        }
    }
    setInterval(() => { processDueDraftOrders().catch(() => {}); }, 60 * 1000);
    setInterval(() => { processDueWaBusyReplies().catch(() => {}); }, 30 * 1000);
    processDueDraftOrders().catch(() => {});
    processDueWaBusyReplies().catch(() => {});
    const tgTok = telegramBot.getTelegramToken(appSettings, config);
    if (tgTok) {
        await telegramBot.initTelegramWebhook(tgTok, getPublicBaseUrl());
    }
    if (process.env.DISABLE_WHATSAPP !== '1') {
        await startWhatsApp();
    } else {
        console.log('ℹ️ تم تعطيل WhatsApp مؤقتاً (DISABLE_WHATSAPP=1)');
    }
}

bootstrap();

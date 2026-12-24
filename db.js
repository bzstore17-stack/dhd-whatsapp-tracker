const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');

const DATA_DIR = path.join(__dirname, 'data');
const DB_NAME = process.env.MONGODB_DB || 'dhd_whatsapp';

const COLLECTIONS = [
    'sent_orders',
    'shopify_orders',
    'inventory',
    'stock_movements',
    'expenses',
    'capital_logs',
    'dhd_settlements',
    'ad_campaigns',
    'blacklist',
    'activity_logs',
    'partner_ledger',
    'product_research',
    'suppliers',
    'workers',
    'worker_logs',
    'social_posts',
    'daily_snapshots',
    'customer_reviews',
    'monthly_closings',
    'settings'
];

let mongoClient = null;
let mongoDb = null;
let mode = 'local';
const localCache = new Map();

function ensureDataDir() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
}

function getLocalFile(col) {
    return path.join(DATA_DIR, `${col}.json`);
}

function loadLocalCollection(col) {
    if (localCache.has(col)) return localCache.get(col);
    ensureDataDir();
    const file = getLocalFile(col);
    let arr = [];
    if (fs.existsSync(file)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (Array.isArray(parsed)) arr = parsed;
        } catch (e) {
            console.error(`⚠️ تعذر قراءة ${col}.json:`, e.message);
        }
    }
    localCache.set(col, arr);
    return arr;
}

function persistLocalCollection(col) {
    ensureDataDir();
    const file = getLocalFile(col);
    const data = localCache.get(col) || [];
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
}

async function initDB() {
    const uri = process.env.MONGODB_URI;
    if (uri) {
        try {
            mongoClient = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
            await mongoClient.connect();
            mongoDb = mongoClient.db(DB_NAME);
            mode = 'mongodb';
            console.log(`🍃 ✅ تم الاتصال بقاعدة البيانات MongoDB (${DB_NAME})`);
            return { mode, db: mongoDb, client: mongoClient };
        } catch (e) {
            console.error('⚠️ تعذر الاتصال بـ MongoDB، سيتم استخدام التخزين المحلي مؤقتاً:', e.message);
            mongoClient = null;
            mongoDb = null;
        }
    }
    mode = 'local';
    ensureDataDir();
    for (const col of COLLECTIONS) loadLocalCollection(col);
    console.log('💾 تم تفعيل التخزين المحلي (data/*.json)');
    return { mode, db: null, client: null };
}

function getStatus() {
    return { mode, connected: mode === 'mongodb' ? !!mongoDb : true, dbName: DB_NAME };
}

function getMongoClient() {
    return mongoClient;
}

function getMongoDb() {
    return mongoDb;
}

function genId(prefix = 'id') {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

async function list(col) {
    if (mode === 'mongodb' && mongoDb) {
        return await mongoDb.collection(col).find({}).toArray();
    }
    return [...loadLocalCollection(col)];
}

async function get(col, id) {
    if (mode === 'mongodb' && mongoDb) {
        return await mongoDb.collection(col).findOne({ _id: String(id) });
    }
    return loadLocalCollection(col).find((d) => String(d._id) === String(id)) || null;
}

async function upsert(col, doc) {
    const item = { ...doc, _id: String(doc._id || genId(col.slice(0, 3))) };
    if (mode === 'mongodb' && mongoDb) {
        const { _id, ...rest } = item;
        await mongoDb.collection(col).updateOne(
            { _id },
            { $set: rest },
            { upsert: true }
        );
        return item;
    }
    const arr = loadLocalCollection(col);
    const idx = arr.findIndex((d) => String(d._id) === item._id);
    if (idx >= 0) arr[idx] = { ...arr[idx], ...item };
    else arr.push(item);
    persistLocalCollection(col);
    return item;
}

async function remove(col, id) {
    const sid = String(id);
    if (mode === 'mongodb' && mongoDb) {
        const res = await mongoDb.collection(col).deleteOne({ _id: sid });
        return res.deletedCount > 0;
    }
    const arr = loadLocalCollection(col);
    const idx = arr.findIndex((d) => String(d._id) === sid);
    if (idx < 0) return false;
    arr.splice(idx, 1);
    persistLocalCollection(col);
    return true;
}

async function getSettings(defaults = {}) {
    const doc = await get('settings', 'app_settings');
    return {
        _id: 'app_settings',
        storeName: 'BZ STORE',
        storeUrl: '',
        autoConfirmMessage: true,
        autoSendToDhdOnConfirm: false,
        autoSendToDhdOnSms: false,
        defaultStopDesk: false,
        defaultWilayaFee: 600,
        lowStockThreshold: 5,
        boutiqueName: 'BZ STORE',
        adminPhones: [],
        dashboardPin: '',
        metaAdsToken: '',
        metaAdAccountId: '',
        metaCurrencyRate: 245,
        metaPageToken: '',
        metaAutoReply: true,
        metaAutoCommentReply: true,
        facebookPageId: '',
        instagramBusinessId: '',
        autoSocialPublish: false,
        socialPublishTime: '18:00',
        workAlarmEnabled: true,
        adminWorkAlarmTime: '09:00',
        staffWorkAlarmTime: '10:00',
        smtpHost: '',
        smtpPort: 465,
        smtpUser: '',
        smtpPass: '',
        resendApiKey: '',
        commissionPerDelivered: 100,
        vapiApiKey: '',
        vapiAssistantId: '',
        vapiPhoneNumberId: '',
        twilioAccountSid: '',
        twilioAuthToken: '',
        twilioFromPhone: '',
        autoFollowUp: true,
        followUpDelayMinutes: 120,
        partner1Name: 'زينو بوزكري',
        partner1Share: 50,
        partner2Name: 'مصطفى إبراهيمي',
        partner2Share: 50,
        googleSheetWebhookUrl: '',
        googleSheetAutoSync: false,
        shopifyStoreDomain: 'bz-store-8167.myshopify.com',
        shopifyAdminToken: '',
        autoRecoverDrafts: true,
        telegramBotToken: '',
        telegramGroupId: '',
        telegramPartner1UserId: '',
        telegramPartner2UserId: '',
        elevenlabsApiKey: '',
        elevenlabsVoiceId: 'pNInz6obpgDQGcFmaJgB',
        autoVoiceTracking: true,
        telegramNightlyHour: '23:00',
        monthlyProfitGoal: 100000,
        maxCampaignCpaAlert: 1200,
        maxReturnRateAlert: 30,
        syncTelegramToFinance: true,
        staffUsers: [],
        ...defaults,
        ...(doc || {})
    };
}

async function saveSettings(patch) {
    const current = await getSettings();
    const updated = { ...current, ...patch, _id: 'app_settings', updatedAt: new Date().toISOString() };
    return await upsert('settings', updated);
}

// منع تكرار إشعارات DHD (متوافق مع sent_orders.json القديم + MongoDB)
const sentOrdersCache = new Set();
const LEGACY_SENT_FILE = path.join(__dirname, 'sent_orders.json');

async function loadSentOrders() {
    if (fs.existsSync(LEGACY_SENT_FILE)) {
        try {
            const arr = JSON.parse(fs.readFileSync(LEGACY_SENT_FILE, 'utf8'));
            if (Array.isArray(arr)) arr.forEach((k) => sentOrdersCache.add(String(k)));
        } catch (e) {}
    }
    const docs = await list('sent_orders');
    docs.forEach((d) => {
        if (d._id) sentOrdersCache.add(String(d._id));
    });
    console.log(`✅ تم تحميل ${sentOrdersCache.size} إشعار سابق (منع التكرار)`);
    return sentOrdersCache.size;
}

function hasSentOrder(trackingCode, messageType) {
    return sentOrdersCache.has(`${trackingCode}_${messageType}`);
}

async function markSentOrder(trackingCode, messageType) {
    const key = `${trackingCode}_${messageType}`;
    if (sentOrdersCache.has(key)) return;
    sentOrdersCache.add(key);
    try {
        fs.writeFileSync(LEGACY_SENT_FILE, JSON.stringify([...sentOrdersCache], null, 2));
    } catch (e) {}
    try {
        await upsert('sent_orders', { _id: key, createdAt: new Date().toISOString() });
    } catch (e) {
        console.error('⚠️ تعذر حفظ sent_order:', e.message);
    }
}

function normalizePhoneDigits(phone) {
    if (!phone) return '';
    let clean = String(phone).replace(/\D/g, '');
    if (clean.startsWith('00213')) clean = clean.substring(2);
    else if (clean.startsWith('0')) clean = '213' + clean.substring(1);
    else if (!clean.startsWith('213') && clean.length === 9) clean = '213' + clean;
    return clean;
}

async function addToBlacklist(phone, reason, tracking) {
    const norm = normalizePhoneDigits(phone);
    if (!norm) return null;
    const existing = await get('blacklist', norm);
    const count = (existing?.returnCount || 0) + 1;
    return await upsert('blacklist', {
        _id: norm,
        phone: norm,
        returnCount: count,
        lastReason: reason || existing?.lastReason || 'روتور',
        lastTracking: tracking || existing?.lastTracking || '',
        updatedAt: new Date().toISOString(),
        createdAt: existing?.createdAt || new Date().toISOString()
    });
}

async function isBlacklisted(phone) {
    const norm = normalizePhoneDigits(phone);
    if (!norm) return null;
    return await get('blacklist', norm);
}

module.exports = {
    initDB,
    getStatus,
    getMongoClient,
    getMongoDb,
    genId,
    list,
    get,
    upsert,
    remove,
    getSettings,
    saveSettings,
    loadSentOrders,
    hasSentOrder,
    markSentOrder,
    normalizePhoneDigits,
    addToBlacklist,
    isBlacklisted
};

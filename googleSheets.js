const axios = require('axios');

function formatOrderRow(o) {
    const items = (o.items || []).map((i) => `${i.name}${i.variant ? ` (${i.variant})` : ''} ×${i.qty}`).join('، ');
    const confirmLabels = {
        pending_confirmation: 'بانتظار التأكيد',
        confirmed: 'مؤكدة',
        sent_to_dhd: 'أُرسلت لـ DHD',
        no_answer: 'لم يرد',
        phone_off: 'الهاتف مغلق',
        cancelled: 'ملغاة',
        dhd_error: 'خطأ في DHD'
    };
    const trackLabels = {
        none: 'لم يُرسل بعد',
        in_transit: 'قيد التوصيل',
        contacted: 'تم الاتصال بالزبون',
        delivered: 'تم التوصيل',
        refused: 'رفض الزبون الطلبية'
    };
    return {
        id: String(o._id || ''),
        orderRef: String(o.shopifyOrderName || o.reference || ''),
        createdAt: String(o.createdAt || '').slice(0, 16).replace('T', ' '),
        customerName: String(o.customerName || ''),
        phone: String(o.phone || ''),
        wilaya: String(o.wilaya || ''),
        commune: String(o.commune || ''),
        deliveryType: o.stopDesk ? 'مكتب (Stop Desk)' : 'توصيل للمنزل',
        products: items || '-',
        qty: (o.items || []).reduce((s, i) => s + (Number(i.qty) || 1), 0) || 1,
        totalAmount: Math.round(Number(o.totalAmount) || 0),
        confirmationStatus: confirmLabels[o.confirmationStatus] || String(o.confirmationStatus || ''),
        scheduleNote: String(o.deliverySchedule || o.customStatusNote || ''),
        dhdTracking: String(o.dhdTracking || ''),
        trackingStatus: trackLabels[o.trackingStatus] || (o.confirmationStatus === 'sent_to_dhd' ? 'قيد التوصيل' : '-'),
        confirmedBy: String(o.confirmedBy || ''),
        note: String(o.note || o.dhdError || '')
    };
}

async function pushOrderToGoogleSheet(order, settings = {}) {
    const url = String(settings.googleSheetWebhookUrl || '').trim();
    if (!url || !settings.googleSheetAutoSync || !order) return { skipped: true };
    try {
        const res = await axios.post(url, {
            action: 'upsert_order',
            order: formatOrderRow(order)
        }, { timeout: 8000 });
        return { ok: true, data: res.data };
    } catch (e) {
        console.error('⚠️ تعذر إرسال الطلبية إلى Google Sheet:', e.message);
        return { ok: false, error: e.message };
    }
}

async function syncAllToGoogleSheet({ shopifyOrders = [], dhdOrders = [], inventory = [], summary = {}, settings = {} }) {
    const url = String(settings.googleSheetWebhookUrl || '').trim();
    if (!url) throw new Error('يرجى إدخال رابط Google Apps Script Web App أولاً');

    const payload = {
        action: 'full_sync',
        syncedAt: new Date().toISOString(),
        orders: shopifyOrders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).map(formatOrderRow),
        dhdOrders: dhdOrders.slice(0, 500).map((o) => {
            const n = o.norm || {};
            return {
                tracking: String(n.tracking || o.tracking || ''),
                name: String(n.name || o.client || ''),
                phone: String(n.phone || o.phone || ''),
                wilaya: String(n.wilayaName || ''),
                amount: Math.round(Number(n.amount) || 0),
                status: String(n.labelAr || n.rawStatus || ''),
                reason: String(n.reason || '')
            };
        }),
        inventory: inventory.map((p) => ({
            name: String(p.name || ''),
            sku: String(p.sku || ''),
            quantity: Number(p.quantity) || 0,
            costPrice: Math.round(Number(p.costPrice) || 0),
            sellPrice: Math.round(Number(p.sellPrice) || 0),
            stockValue: Math.round((Number(p.quantity) || 0) * (Number(p.costPrice) || 0))
        })),
        finance: {
            deliveredRevenue: Math.round(summary?.revenue?.delivered || 0),
            pendingDhdCash: Math.round(summary?.revenue?.pendingDhdCash || 0),
            operatingExpenses: Math.round(summary?.costs?.operatingExpenses || 0),
            adSpend: Math.round(summary?.ads?.totalSpend || 0),
            netProfit: Math.round(summary?.profit?.net || 0),
            cashboxBalance: Math.round(summary?.cashbox?.balance || 0),
            partner1Name: summary?.partners?.partner1?.name || 'الشريك 1',
            partner1Remaining: Math.round(summary?.partners?.partner1?.remaining || 0),
            partner2Name: summary?.partners?.partner2?.name || 'الشريك 2',
            partner2Remaining: Math.round(summary?.partners?.partner2?.remaining || 0)
        }
    };

    const res = await axios.post(url, payload, { timeout: 20000 });
    return {
        ok: true,
        ordersSynced: payload.orders.length,
        dhdSynced: payload.dhdOrders.length,
        inventorySynced: payload.inventory.length,
        response: res.data
    };
}

function getAppsScriptTemplate() {
    return `// كود Google Apps Script المتطور لمتجر BZ STORE (4 أوراق تلقائية + تحديث فوري)
function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (data.action === 'upsert_order' && data.order) {
      upsertOrderRow(ss, data.order);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, mode: 'upsert' })).setMimeType(ContentService.MimeType.JSON);
    }
    if (data.action === 'full_sync') {
      syncOrdersSheet(ss, data.orders || []);
      syncDhdSheet(ss, data.dhdOrders || []);
      syncInventorySheet(ss, data.inventory || []);
      syncFinanceSheet(ss, data.finance || {}, data.syncedAt || '');
      return ContentService.createTextOutput(JSON.stringify({ ok: true, mode: 'full_sync' })).setMimeType(ContentService.MimeType.JSON);
    }
    return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

function getOrCreateSheet(ss, name, headers, color) {
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  sheet.setRightToLeft(true);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    var r = sheet.getRange(1, 1, 1, headers.length);
    r.setBackground(color).setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function orderToArr(o) {
  return [o.id, o.orderRef, o.createdAt, o.customerName, o.phone, o.wilaya, o.commune, o.deliveryType, o.products, o.qty, o.totalAmount, o.confirmationStatus, o.confirmedBy || '', o.scheduleNote, o.dhdTracking, o.trackingStatus, o.note];
}

function upsertOrderRow(ss, o) {
  var headers = ['المعرف', 'رقم الطلب', 'التاريخ', 'الزبون', 'الهاتف', 'الولاية', 'البلدية', 'التوصيل', 'المنتجات', 'الكمية', 'المبلغ (دج)', 'حالة التأكيد', 'أكدها', 'الجدولة/الحالة الحرة', 'تتبع DHD', 'حالة التتبع', 'ملاحظات'];
  var sheet = getOrCreateSheet(ss, '🛒 طلبيات التأكيد', headers, '#0f172a');
  var vals = sheet.getDataRange().getValues();
  var rowIdx = -1;
  for (var i = 1; i < vals.length; i++) {
    if (String(vals[i][0]) === String(o.id)) { rowIdx = i + 1; break; }
  }
  var row = orderToArr(o);
  if (rowIdx > 0) sheet.getRange(rowIdx, 1, 1, row.length).setValues([row]);
  else sheet.appendRow(row);
}

function syncOrdersSheet(ss, orders) {
  var headers = ['المعرف', 'رقم الطلب', 'التاريخ', 'الزبون', 'الهاتف', 'الولاية', 'البلدية', 'التوصيل', 'المنتجات', 'الكمية', 'المبلغ (دج)', 'حالة التأكيد', 'أكدها', 'الجدولة/الحالة الحرة', 'تتبع DHD', 'حالة التتبع', 'ملاحظات'];
  var sheet = getOrCreateSheet(ss, '🛒 طلبيات التأكيد', headers, '#0f172a');
  sheet.clearContents();
  sheet.appendRow(headers);
  var r = sheet.getRange(1, 1, 1, headers.length);
  r.setBackground('#0f172a').setFontColor('#ffffff').setFontWeight('bold');
  if (orders.length > 0) {
    sheet.getRange(2, 1, orders.length, headers.length).setValues(orders.map(orderToArr));
  }
}

function syncDhdSheet(ss, list) {
  var headers = ['رقم التتبع', 'الزبون', 'الهاتف', 'الولاية', 'المبلغ (دج)', 'الحالة', 'ملاحظة/سبب'];
  var sheet = getOrCreateSheet(ss, '🚚 تتبع DHD', headers, '#0369a1');
  sheet.clearContents();
  sheet.appendRow(headers);
  sheet.getRange(1, 1, 1, headers.length).setBackground('#0369a1').setFontColor('#ffffff').setFontWeight('bold');
  if (list.length > 0) {
    sheet.getRange(2, 1, list.length, headers.length).setValues(list.map(function(x){ return [x.tracking, x.name, x.phone, x.wilaya, x.amount, x.status, x.reason]; }));
  }
}

function syncInventorySheet(ss, inv) {
  var headers = ['المنتج', 'SKU', 'الكمية المتوفرة', 'سعر الشراء', 'سعر البيع', 'قيمة المخزون'];
  var sheet = getOrCreateSheet(ss, '🏪 المخزون', headers, '#6d28d9');
  sheet.clearContents();
  sheet.appendRow(headers);
  sheet.getRange(1, 1, 1, headers.length).setBackground('#6d28d9').setFontColor('#ffffff').setFontWeight('bold');
  if (inv.length > 0) {
    sheet.getRange(2, 1, inv.length, headers.length).setValues(inv.map(function(p){ return [p.name, p.sku, p.quantity, p.costPrice, p.sellPrice, p.stockValue]; }));
  }
}

function syncFinanceSheet(ss, f, syncedAt) {
  var headers = ['البند المالي', 'القيمة (دج)'];
  var sheet = getOrCreateSheet(ss, '💰 الملخص المالي', headers, '#15803d');
  sheet.clearContents();
  sheet.appendRow(headers);
  sheet.getRange(1, 1, 1, 2).setBackground('#15803d').setFontColor('#ffffff').setFontWeight('bold');
  var rows = [
    ['آخر تحديث', syncedAt],
    ['المبيعات المسلمة', f.deliveredRevenue || 0],
    ['أموال غير محصلة عند DHD', f.pendingDhdCash || 0],
    ['المصاريف التشغيلية', f.operatingExpenses || 0],
    ['مصروف الإعلانات', f.adSpend || 0],
    ['صافي الربح الحقيقي', f.netProfit || 0],
    ['رصيد الصندوق', f.cashboxBalance || 0],
    ['مستحقات ' + (f.partner1Name || 'الشريك 1'), f.partner1Remaining || 0],
    ['مستحقات ' + (f.partner2Name || 'الشريك 2'), f.partner2Remaining || 0]
  ];
  sheet.getRange(2, 1, rows.length, 2).setValues(rows);
}`;
}

module.exports = {
    pushOrderToGoogleSheet,
    syncAllToGoogleSheet,
    getAppsScriptTemplate
};

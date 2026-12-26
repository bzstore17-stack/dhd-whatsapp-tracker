const { normalizeDhdStatus, stripText } = require('./dhd');

function parseOrderItems(order) {
    if (Array.isArray(order?.items) && order.items.length > 0) {
        return order.items.map((p) => ({
            name: String(p.name || p.title || 'منتج').trim(),
            sku: String(p.sku || '').trim(),
            qty: Math.max(1, parseInt(p.qty || p.quantity || 1, 10) || 1),
            price: parseFloat(p.price || 0) || 0
        }));
    }
    if (Array.isArray(order?.order_products) && order.order_products.length > 0) {
        return order.order_products.map((p) => ({
            name: String(p.product_name || p.name || p.reference || 'منتج').trim(),
            sku: String(p.reference || p.sku || '').trim(),
            qty: Math.max(1, parseInt(p.quantity || p.qte || 1, 10) || 1),
            price: parseFloat(p.price || p.unit_price || 0) || 0
        }));
    }
    if (typeof order?.products === 'string' && order.products.trim()) {
        return order.products.split(/[,\n+]/).map((part) => {
            const trimmed = part.trim();
            if (!trimmed) return null;
            const qtyMatch = trimmed.match(/^(.*?)\s*[x×*]\s*(\d+)\s*$/i);
            if (qtyMatch) {
                return { name: qtyMatch[1].trim() || trimmed, sku: '', qty: parseInt(qtyMatch[2], 10) || 1, price: 0 };
            }
            return { name: trimmed, sku: '', qty: 1, price: 0 };
        }).filter(Boolean);
    }
    return [{ name: 'منتج غير محدد', sku: '', qty: 1, price: 0 }];
}

function matchInventoryProduct(inventory, item) {
    if (!Array.isArray(inventory) || inventory.length === 0) return null;
    const skuLow = stripText(item?.sku);
    const nameLow = stripText(item?.name);

    if (skuLow) {
        const bySku = inventory.find((p) => stripText(p.sku) === skuLow && skuLow !== '');
        if (bySku) return bySku;
    }
    if (nameLow) {
        const exact = inventory.find((p) => stripText(p.name) === nameLow);
        if (exact) return exact;

        const byKeyword = inventory.find((p) => {
            const kws = String(p.shopifyMatch || '')
                .split(',')
                .map(stripText)
                .filter((k) => k.length >= 2);
            return kws.some((k) => nameLow.includes(k) || k.includes(nameLow));
        });
        if (byKeyword) return byKeyword;

        const partial = inventory.find((p) => {
            const pn = stripText(p.name);
            return pn.length >= 3 && (nameLow.includes(pn) || pn.includes(nameLow));
        });
        if (partial) return partial;
    }
    return null;
}

function computeFinancialSummary({
    dhdOrders = [],
    shopifyOrders = [],
    inventory = [],
    expenses = [],
    capitalLogs = [],
    dhdSettlements = [],
    adCampaigns = [],
    partnerLedger = [],
    suppliers = [],
    settings = {},
    lowStockThreshold = 5
}) {
    let deliveredRevenue = 0;
    let collectedRevenue = 0;
    let pendingDhdCash = 0;
    let pendingDhdDeliveryFees = 0;
    const unpaidDhdOrders = [];
    let inTransitRevenue = 0;
    let totalDeliveryFees = 0;
    let totalReturnFees = 0;
    let estimatedCogs = 0;
    let unmatchedCostOrders = 0;

    let countDelivered = 0;
    let countDeliveredPaid = 0;
    let countDeliveredUnpaid = 0;
    let countReturned = 0;
    let countCancelled = 0;
    let countTentative = 0;
    let countPostponed = 0;
    let countInDelivery = 0;
    let countToWilaya = 0;
    let countAtHub = 0;
    let countPreparing = 0;
    let countStuck48h = 0;

    const nowMs = Date.now();
    const wilayaStatsMap = {};
    const productStatsMap = {};

    let excludedShelfDeliveredCount = 0;
    let excludedShelfDeliveredRevenue = 0;
    const isExcludedShelfOrder = (itemsList) => {
        if (settings.excludeShelfFromDelivered === false) return false;
        const txt = (itemsList || []).map((it) => stripText(it.name || '')).join(' ');
        if (!txt) return false;
        const isShoeRack = txt.includes('احذية') || txt.includes('حاملة') || txt.includes('porte') || txt.includes('chaussure');
        const isShelf = txt.includes('رفوف') || txt.includes('تنظيم') || txt.includes('etagere') || txt.includes('shelf');
        return isShelf && !isShoeRack;
    };

    for (const order of dhdOrders) {
        const ns = normalizeDhdStatus(order);
        const wKey = ns.wilayaName || 'غير محددة';
        if (!wilayaStatsMap[wKey]) {
            wilayaStatsMap[wKey] = {
                wilaya: wKey,
                total: 0,
                delivered: 0,
                returned: 0,
                inTransit: 0,
                revenue: 0
            };
        }
        wilayaStatsMap[wKey].total++;

        if (ns.updatedAt && !ns.isDelivered && !ns.isReturn && !ns.isCancelled) {
            const hours = (nowMs - new Date(ns.updatedAt).getTime()) / (1000 * 60 * 60);
            if (!isNaN(hours) && hours >= 48) countStuck48h++;
        }

        const items = parseOrderItems(order);
        for (const item of items) {
            const matched = matchInventoryProduct(inventory, item);
            const pKey = matched ? matched.name : item.name;
            if (!productStatsMap[pKey]) {
                productStatsMap[pKey] = {
                    name: pKey,
                    sold: 0,
                    inDelivery: 0,
                    returned: 0,
                    revenue: 0,
                    cost: matched ? Number(matched.costPrice || 0) : null,
                    sellPrice: matched ? Number(matched.sellPrice || 0) : null,
                    inStock: matched ? Number(matched.quantity || 0) : null
                };
            }
            if (ns.isDelivered) {
                productStatsMap[pKey].sold += item.qty;
                productStatsMap[pKey].revenue += item.price > 0 ? item.price * item.qty : 0;
            } else if (ns.isReturn || ns.isCancelled) {
                productStatsMap[pKey].returned += item.qty;
            } else {
                productStatsMap[pKey].inDelivery += item.qty;
            }
        }

        if (ns.isDelivered) {
            if (isExcludedShelfOrder(items)) {
                excludedShelfDeliveredCount++;
                excludedShelfDeliveredRevenue += ns.amount;
                continue;
            }
            countDelivered++;
            deliveredRevenue += ns.amount;
            totalDeliveryFees += ns.deliveryFee;
            wilayaStatsMap[wKey].delivered++;
            wilayaStatsMap[wKey].revenue += ns.amount;

            if (ns.isDeliveredPaid) {
                countDeliveredPaid++;
                collectedRevenue += ns.amount;
            } else {
                countDeliveredUnpaid++;
                pendingDhdCash += ns.amount;
                pendingDhdDeliveryFees += ns.deliveryFee;
                unpaidDhdOrders.push({
                    tracking: ns.tracking,
                    name: ns.name,
                    wilaya: ns.wilayaName,
                    amount: ns.amount,
                    deliveryFee: ns.deliveryFee,
                    netAmount: Math.max(0, ns.amount - ns.deliveryFee),
                    updatedAt: ns.updatedAt
                });
            }

            let orderCost = 0;
            let matchedAny = false;
            for (const item of items) {
                const matched = matchInventoryProduct(inventory, item);
                if (matched && Number(matched.costPrice) > 0) {
                    orderCost += Number(matched.costPrice) * item.qty;
                    matchedAny = true;
                }
            }
            if (matchedAny) estimatedCogs += orderCost;
            else unmatchedCostOrders++;
        } else if (ns.isReturn) {
            countReturned++;
            totalReturnFees += ns.returnFee > 0 ? ns.returnFee : 0;
            wilayaStatsMap[wKey].returned++;
        } else if (ns.isCancelled) {
            countCancelled++;
            wilayaStatsMap[wKey].returned++;
        } else {
            inTransitRevenue += ns.amount;
            wilayaStatsMap[wKey].inTransit++;
            if (ns.isTentative) countTentative++;
            else if (ns.isPostponed) countPostponed++;
            else if (ns.isInDelivery) countInDelivery++;
            else if (ns.isAtHub) countAtHub++;
            else if (ns.isToWilaya) countToWilaya++;
            else countPreparing++;
        }
    }

    // المصاريف التشغيلية
    let totalOperatingExpenses = 0;
    let totalSupplierPurchases = 0;
    const expensesByCategory = {};
    for (const e of expenses) {
        const amt = Number(e.amount) || 0;
        const cat = e.category || 'أخرى';
        expensesByCategory[cat] = (expensesByCategory[cat] || 0) + amt;
        if (cat === 'شراء سلعة') {
            totalSupplierPurchases += amt;
        } else {
            totalOperatingExpenses += amt;
        }
    }

    // رأس المال وحركة الصندوق
    let totalCapitalIn = 0;
    let totalWithdrawals = 0;
    let manualCashIn = 0;
    for (const c of capitalLogs) {
        const amt = Number(c.amount) || 0;
        if (c.type === 'capital_in') totalCapitalIn += amt;
        else if (c.type === 'withdrawal' || c.type === 'partner_withdrawal') totalWithdrawals += amt;
        else if (c.type === 'cod_collected') manualCashIn += amt;
    }

    // ربط عمليات تيليجرام المؤكدة (شراكة عمل) بالمحاسبة تلقائياً
    let telegramExpensesDzd = 0;
    if (settings.syncTelegramToFinance !== false && Array.isArray(partnerLedger)) {
        for (const le of partnerLedger) {
            if (le.status !== 'confirmed') continue;
            const amt = Number(le.amountDzd) || 0;
            if (amt <= 0) continue;
            if (le.type === 'expense' || le.type === 'usd_purchase') {
                totalOperatingExpenses += amt;
                telegramExpensesDzd += amt;
                const cat = le.type === 'usd_purchase' ? 'شراء دولار (تيليجرام)' : 'مصاريف شراكة (تيليجرام)';
                expensesByCategory[cat] = (expensesByCategory[cat] || 0) + amt;
            } else if (le.type === 'capital_in') {
                totalCapitalIn += amt;
            } else if (le.type === 'withdrawal') {
                totalWithdrawals += amt;
            } else if (le.type === 'settlement') {
                manualCashIn += amt;
            }
        }
    }

    // تقييم المخزون الحالي في المحل
    let inventoryCostValue = 0;
    let inventorySaleValue = 0;
    let totalUnitsInStock = 0;
    const lowStockItems = [];
    for (const p of inventory) {
        const qty = Math.max(0, Number(p.quantity) || 0);
        const cost = Number(p.costPrice) || 0;
        const sell = Number(p.sellPrice) || 0;
        const thresh = p.lowStockThreshold !== undefined ? Number(p.lowStockThreshold) : lowStockThreshold;
        totalUnitsInStock += qty;
        inventoryCostValue += qty * cost;
        inventorySaleValue += qty * sell;
        if (qty <= thresh) {
            lowStockItems.push({ _id: p._id, name: p.name, quantity: qty, threshold: thresh });
        }
    }

    // تسوية أموال DHD (الدفعات المقبوضة من DHD)
    let totalDhdSettled = 0;
    for (const st of dhdSettlements) {
        totalDhdSettled += Number(st.amount) || 0;
    }
    const netExpectedFromDhd = Math.max(0, pendingDhdCash - pendingDhdDeliveryFees - totalReturnFees);
    const remainingDhdGross = Math.max(0, pendingDhdCash - totalDhdSettled);
    const remainingDhdNet = Math.max(0, netExpectedFromDhd - totalDhdSettled);

    // حاسبة الإعلانات (CPA و ROAS الحقيقي بعد الروتور)
    let totalAdSpend = 0;
    const adReports = adCampaigns.map((camp) => {
        const spend = Number(camp.spend) || 0;
        totalAdSpend += spend;
        const targetProduct = stripText(camp.productName || '');
        const isAllStore = !targetProduct || targetProduct === 'كل المتجر' || targetProduct === 'all';
        const matchedProd = !isAllStore ? matchInventoryProduct(inventory, { name: camp.productName, sku: camp.sku || '' }) : null;

        let campOrders = 0;
        let campDelivered = 0;
        let campReturned = 0;
        let campRevenue = 0;
        let campCogs = 0;
        let campDelivFees = 0;
        let campReturnFees = 0;

        let excludedShelfDeliveredCount = 0;
    let excludedShelfDeliveredRevenue = 0;
    const isExcludedShelfOrder = (itemsList) => {
        if (settings.excludeShelfFromDelivered === false) return false;
        const txt = (itemsList || []).map((it) => stripText(it.name || '')).join(' ');
        if (!txt) return false;
        const isShoeRack = txt.includes('احذية') || txt.includes('حاملة') || txt.includes('porte') || txt.includes('chaussure');
        const isShelf = txt.includes('رفوف') || txt.includes('تنظيم') || txt.includes('etagere') || txt.includes('shelf');
        return isShelf && !isShoeRack;
    };

    for (const order of dhdOrders) {
            const ns = normalizeDhdStatus(order);
            const items = parseOrderItems(order);
            let matches = isAllStore;
            let matchedQty = 0;
            if (!isAllStore) {
                for (const it of items) {
                    const invMatch = matchInventoryProduct(inventory, it);
                    const sameProd = (matchedProd && invMatch && invMatch._id === matchedProd._id) ||
                        stripText(it.name).includes(targetProduct) ||
                        targetProduct.includes(stripText(it.name));
                    if (sameProd) {
                        matches = true;
                        matchedQty += it.qty;
                    }
                }
            } else {
                matchedQty = items.reduce((acc, i) => acc + i.qty, 0);
            }
            if (!matches) continue;

            campOrders++;
            if (ns.isDelivered) {
                campDelivered++;
                campRevenue += ns.amount;
                campDelivFees += ns.deliveryFee;
                if (matchedProd && Number(matchedProd.costPrice) > 0) {
                    campCogs += Number(matchedProd.costPrice) * (matchedQty || 1);
                } else {
                    for (const it of items) {
                        const m = matchInventoryProduct(inventory, it);
                        if (m && Number(m.costPrice) > 0) campCogs += Number(m.costPrice) * it.qty;
                    }
                }
            } else if (ns.isReturn || ns.isCancelled) {
                campReturned++;
                campReturnFees += ns.returnFee;
            }
        }

        // تتبع مسار شوبيفاي -> تأكيد -> DHD لهذه الحملة
        let shBrought = 0;
        let shConfirmed = 0;
        let shUnconfirmed = 0;
        let shSentDhd = 0;
        const campNameClean = stripText(camp.name || '');

        for (const sh of shopifyOrders) {
            const utmClean = stripText(sh.utmCampaign || '');
            let shMatch = isAllStore || (utmClean && (utmClean === campNameClean || utmClean === String(camp.metaCampaignId || '')));
            if (!shMatch && !isAllStore) {
                for (const it of (sh.items || [])) {
                    const invMatch = matchInventoryProduct(inventory, it);
                    if ((matchedProd && invMatch && invMatch._id === matchedProd._id) ||
                        stripText(it.name).includes(targetProduct) ||
                        targetProduct.includes(stripText(it.name))) {
                        shMatch = true;
                        break;
                    }
                }
            }
            if (!shMatch) continue;
            shBrought++;
            if (sh.confirmationStatus === 'confirmed' || sh.confirmationStatus === 'sent_to_dhd') shConfirmed++;
            else shUnconfirmed++;
            if (sh.confirmationStatus === 'sent_to_dhd') shSentDhd++;
        }

        const broughtOrders = Math.max(shBrought, campOrders);
        const confirmedOrders = shBrought > 0 ? shConfirmed : campOrders;
        const unconfirmedOrders = shUnconfirmed;
        const sentToDhd = Math.max(shSentDhd, campOrders);

        const cpaOrder = broughtOrders > 0 ? Math.round(spend / broughtOrders) : 0;
        const realCpa = campDelivered > 0 ? Math.round(spend / campDelivered) : 0;
        const roas = spend > 0 ? Number((campRevenue / spend).toFixed(2)) : 0;
        const netProfit = campRevenue - spend - campCogs - campDelivFees - campReturnFees;
        const verdict = campDelivered === 0
            ? (broughtOrders > 0 ? 'pending' : 'no_orders')
            : (netProfit > 0 ? 'profitable' : 'loss');

        return {
            _id: camp._id,
            source: camp.source || 'manual',
            status: camp.status || '',
            name: camp.name || camp.productName || 'حملة إعلانية',
            platform: camp.platform || 'Facebook',
            productName: camp.productName || 'كل المتجر',
            spend,
            rawSpend: camp.rawSpend ?? null,
            currency: camp.currency || 'DZD',
            impressions: camp.impressions || 0,
            clicks: camp.clicks || 0,
            date: camp.date || '',
            orders: broughtOrders,
            confirmedOrders,
            unconfirmedOrders,
            sentToDhd,
            delivered: campDelivered,
            returned: campReturned,
            cpaOrder,
            realCpa,
            revenue: campRevenue,
            roas,
            netProfit,
            verdict
        };
    });

    const overallRealCpa = countDelivered > 0 && totalAdSpend > 0 ? Math.round(totalAdSpend / countDelivered) : 0;
    const overallRoas = totalAdSpend > 0 ? Number((deliveredRevenue / totalAdSpend).toFixed(2)) : 0;

    // طلبيات Shopify قيد التأكيد
    const shopifyPending = shopifyOrders.filter((o) => o.confirmationStatus === 'pending_confirmation').length;
    const shopifyConfirmed = shopifyOrders.filter((o) => o.confirmationStatus === 'confirmed' || o.confirmationStatus === 'sent_to_dhd').length;
    const shopifyCancelled = shopifyOrders.filter((o) => o.confirmationStatus === 'cancelled').length;
    const shopifyDhdError = shopifyOrders.filter((o) => o.confirmationStatus === 'dhd_error').length;

    const closedCount = countDelivered + countReturned + countCancelled;
    const deliveryRate = closedCount > 0 ? Math.round((countDelivered / closedCount) * 100) : 0;
    const returnRate = closedCount > 0 ? Math.round(((countReturned + countCancelled) / closedCount) * 100) : 0;

    const grossProfit = deliveredRevenue - totalDeliveryFees - estimatedCogs;
    const netProfit = grossProfit - totalReturnFees - totalOperatingExpenses;
    const cashboxBalance = totalCapitalIn + collectedRevenue + totalDhdSettled + manualCashIn - totalDeliveryFees - totalReturnFees - totalOperatingExpenses - totalSupplierPurchases - totalWithdrawals;

    // حساب الشركاء وتقسيم الأرباح
    const p1Share = Math.min(100, Math.max(0, Number(settings.partner1Share ?? 50)));
    const p2Share = Math.min(100, Math.max(0, Number(settings.partner2Share ?? (100 - p1Share))));
    const p1Name = String(settings.partner1Name || 'زينو بوزكري').trim();
    const p2Name = String(settings.partner2Name || 'مصطفى إبراهيمي').trim();
    let p1Withdrawn = 0;
    let p2Withdrawn = 0;
    for (const c of capitalLogs) {
        if (c.type === 'partner_withdrawal' || (c.type === 'withdrawal' && c.partner)) {
            const amt = Number(c.amount) || 0;
            if (c.partner === 'partner1') p1Withdrawn += amt;
            else if (c.partner === 'partner2') p2Withdrawn += amt;
        }
    }
    if (settings.syncTelegramToFinance !== false && Array.isArray(partnerLedger)) {
        for (const le of partnerLedger) {
            if (le.status === 'confirmed' && le.type === 'withdrawal') {
                const amt = Number(le.amountDzd) || 0;
                if (le.partnerKey === 'partner2') p2Withdrawn += amt;
                else p1Withdrawn += amt;
            }
        }
    }
    const p1Entitled = Math.round((netProfit * p1Share) / 100);
    const p2Entitled = Math.round((netProfit * p2Share) / 100);
    const partners = {
        partner1: { name: p1Name, share: p1Share, entitled: p1Entitled, withdrawn: p1Withdrawn, remaining: p1Entitled - p1Withdrawn },
        partner2: { name: p2Name, share: p2Share, entitled: p2Entitled, withdrawn: p2Withdrawn, remaining: p2Entitled - p2Withdrawn }
    };

    // ديون الموردين (Fournisseurs)
    let suppliersTotal = 0;
    let suppliersPaid = 0;
    for (const sup of suppliers) {
        suppliersTotal += Number(sup.totalAmount) || 0;
        suppliersPaid += Number(sup.paidAmount) || 0;
    }
    const supplierDebt = {
        totalAmount: suppliersTotal,
        paidAmount: suppliersPaid,
        remainingDebt: Math.max(0, suppliersTotal - suppliersPaid),
        count: suppliers.length
    };

    // منحنى المبيعات والأرباح اليومي (آخر 14 يوم)
    const dailyMap = new Map();
    for (let i = 13; i >= 0; i--) {
        const d = new Date(nowMs - i * 86400000).toISOString().slice(0, 10);
        dailyMap.set(d, { date: d, label: d.slice(5), orders: 0, delivered: 0, revenue: 0, profit: 0 });
    }
    for (const o of dhdOrders) {
        const ns = normalizeDhdStatus(o);
        const dStr = String(o.created_at || o.updated_at || ns.updatedAt || '').slice(0, 10);
        if (!dailyMap.has(dStr)) continue;
        const slot = dailyMap.get(dStr);
        slot.orders++;
        if (ns.isDelivered) {
            slot.delivered++;
            slot.revenue += ns.amount;
            let cogs = 0;
            for (const it of parseOrderItems(o)) {
                const m = matchInventoryProduct(inventory, it);
                if (m && Number(m.costPrice) > 0) cogs += Number(m.costPrice) * it.qty;
            }
            slot.profit += (ns.amount - ns.deliveryFee - cogs);
        } else if (ns.isReturn || ns.isCancelled) {
            slot.profit -= ns.returnFee;
        }
    }
    const dailySeries = Array.from(dailyMap.values());

    // الهدف الشهري
    const goalTarget = Math.max(1000, Number(settings.monthlyProfitGoal) || 100000);
    const goalPct = Math.max(0, Math.min(100, Math.round((netProfit / goalTarget) * 100)));
    const monthlyGoal = { target: goalTarget, current: netProfit, percent: goalPct };

    const wilayaStats = Object.values(wilayaStatsMap)
        .map((w) => {
            const closed = w.delivered + w.returned;
            return {
                ...w,
                successRate: closed > 0 ? Math.round((w.delivered / closed) * 100) : 0,
                returnRate: closed > 0 ? Math.round((w.returned / closed) * 100) : 0
            };
        })
        .sort((a, b) => b.total - a.total);

    const productStats = Object.values(productStatsMap).sort((a, b) => (b.sold + b.inDelivery) - (a.sold + a.inDelivery));

    // نظام التنبيهات الذكي 🔔
    const smartAlerts = [];
    const maxCpaThresh = Number(settings.maxCampaignCpaAlert) || 1200;
    const maxRetThresh = Number(settings.maxReturnRateAlert) || 30;

    // 1) منتج راه يخسر
    for (const p of productStats) {
        const closedP = (p.sold || 0) + (p.returned || 0);
        const retPctP = closedP > 0 ? Math.round((p.returned / closedP) * 100) : 0;
        if (closedP >= 3 && retPctP >= 45) {
            smartAlerts.push({
                key: `losing_prod_${p.name}`,
                severity: 'danger',
                category: 'منتج راه يخسر',
                title: `📉 منتج خاسر: ${p.name}`,
                detail: `نسبة الروتور وصلت ${retPctP}% (${p.returned} روتور من أصل ${closedP} مغلقة). يُنصح بمراجعة الجودة أو السعر.`
            });
        }
    }

    // 2) حملة إعلانية تجاوزت الميزانية / CPA مرتفع
    for (const c of adReports) {
        if (c.spend > 0 && (c.netProfit < 0 || (c.realCpa > maxCpaThresh && c.delivered > 0))) {
            smartAlerts.push({
                key: `bad_ad_${c._id}`,
                severity: 'danger',
                category: 'حملة إعلانية',
                title: `📣 حملة تجاوزت التكلفة: ${c.name}`,
                detail: `صرفت ${Math.round(c.spend).toLocaleString()} دج • صافي الربح: ${Math.round(c.netProfit).toLocaleString()} دج • CPA الحقيقي: ${c.realCpa} دج.`
            });
        }
    }

    // 3) ارتفاع نسبة الروتور
    if (closedCount >= 5 && returnRate >= maxRetThresh) {
        smartAlerts.push({
            key: 'high_return_rate',
            severity: 'danger',
            category: 'ارتفاع الروتور',
            title: `🚨 ارتفاع خطير في نسبة الروتور (${returnRate}%)`,
            detail: `${countReturned + countCancelled} طلبية مرتجعة/ملغاة مقابل ${countDelivered} مسلّمة. راجع تأكيد الطلبيات قبل الإرسال.`
        });
    }

    // 4) نقص غير عادي في الستوك
    for (const item of lowStockItems) {
        smartAlerts.push({
            key: `low_stock_${item._id}`,
            severity: item.quantity <= 0 ? 'danger' : 'warn',
            category: 'نقص الستوك',
            title: `🏪 نقص مخزون: ${item.name} (${item.quantity} متبقي)`,
            detail: item.quantity <= 0 ? 'المنتج نفد تماماً من المحل! أعد التموين فوراً.' : `الكمية أقل من الحد الأدنى (${item.lowStockThreshold || lowStockThreshold}).`
        });
    }

    // 5) أموال تأخر تحصيلها من شركة التوصيل (أكثر من 5 أيام)
    const oldUnpaid = unpaidDhdOrders.filter((u) => {
        const dt = new Date(u.updatedAt || 0).getTime();
        return dt > 0 && (nowMs - dt) > 5 * 86400000;
    });
    if (remainingDhdNet > 0 && (oldUnpaid.length > 0 || countDeliveredUnpaid >= 5)) {
        smartAlerts.push({
            key: 'delayed_dhd_cash',
            severity: 'warn',
            category: 'تحصيل DHD',
            title: `⏳ أموال متأخرة عند DHD (${Math.round(remainingDhdNet).toLocaleString()} دج)`,
            detail: `${countDeliveredUnpaid} طلبية مسلّمة غير محصّلة (${oldUnpaid.length} منها أقدم من 5 أيام). اطلب التسوية من DHD.`
        });
    }

    // 6) طلبيات بقات بلا تأكيد (+12 ساعة)
    const stalePending = shopifyOrders.filter((o) => {
        if (o.confirmationStatus !== 'pending_confirmation') return false;
        const dt = new Date(o.createdAt || 0).getTime();
        return dt > 0 && (nowMs - dt) > 12 * 3600000;
    });
    if (stalePending.length > 0) {
        smartAlerts.push({
            key: 'unconfirmed_orders_stale',
            severity: 'warn',
            category: 'طلبيات بلا تأكيد',
            title: `⌛ ${stalePending.length} طلبية بقات بلا تأكيد (+12 ساعة)`,
            detail: `آخرها: ${stalePending[0].shopifyOrderName || stalePending[0].customerName}. يرجى الاتصال بالزبائن يدوياً أو عبر SMS.`
        });
    }

    const todayStats = computeDateStats({ dhdOrders, shopifyOrders });
    const staffKpis = computeStaffKpis({ dhdOrders, shopifyOrders, commissionPerDelivered: Number(settings.commissionPerDelivered ?? 100) });

    return {
        revenue: {
            delivered: deliveredRevenue,
            collected: collectedRevenue,
            pendingDhdCash,
            inTransit: inTransitRevenue
        },
        costs: {
            deliveryFees: totalDeliveryFees,
            returnFees: totalReturnFees,
            cogs: estimatedCogs,
            operatingExpenses: totalOperatingExpenses,
            telegramExpensesDzd,
            supplierPurchases: totalSupplierPurchases,
            expensesByCategory,
            unmatchedCostOrders
        },
        profit: {
            gross: grossProfit,
            net: netProfit
        },
        cashbox: {
            balance: cashboxBalance,
            capitalIn: totalCapitalIn,
            manualCashIn,
            withdrawals: totalWithdrawals
        },
        dhdSettlement: {
            grossDue: pendingDhdCash,
            deliveryFeesOnUnpaid: pendingDhdDeliveryFees,
            returnFeesTotal: totalReturnFees,
            netExpected: netExpectedFromDhd,
            totalSettled: totalDhdSettled,
            remainingGross: remainingDhdGross,
            remainingNet: remainingDhdNet,
            unpaidOrders: unpaidDhdOrders.slice(0, 50)
        },
        ads: {
            totalSpend: totalAdSpend,
            overallRealCpa,
            overallRoas,
            campaigns: adReports
        },
        inventory: {
            productsCount: inventory.length,
            totalUnits: totalUnitsInStock,
            costValue: inventoryCostValue,
            saleValue: inventorySaleValue,
            potentialProfit: inventorySaleValue - inventoryCostValue,
            lowStockItems
        },
        orders: {
            totalDhd: dhdOrders.length,
            delivered: countDelivered,
            deliveredPaid: countDeliveredPaid,
            deliveredUnpaid: countDeliveredUnpaid,
            returned: countReturned,
            cancelled: countCancelled,
            tentative: countTentative,
            postponed: countPostponed,
            inDelivery: countInDelivery,
            toWilaya: countToWilaya,
            atHub: countAtHub,
            preparing: countPreparing,
            stuck48h: countStuck48h,
            deliveryRate,
            returnRate
        },
        shopify: {
            total: shopifyOrders.length,
            pendingConfirmation: shopifyPending,
            confirmedOrSent: shopifyConfirmed,
            cancelled: shopifyCancelled,
            dhdError: shopifyDhdError
        },
        wilayaStats,
        productStats,
        partners,
        supplierDebt,
        dailySeries,
        monthlyGoal,
        smartAlerts,
        todayStats,
        staffKpis
    };
}

function normalizeMatchText(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function sameWilaya(a, b) {
    if (a.wilayaId && b.wilayaId && Number(a.wilayaId) === Number(b.wilayaId)) return true;
    const wa = normalizeMatchText(a.wilayaName || a.wilaya);
    const wb = normalizeMatchText(b.wilayaName || b.wilaya);
    return Boolean(wa && wb && (wa === wb || wa.includes(wb) || wb.includes(wa)));
}

function productOverlapScore(prodA, prodB) {
    const a = normalizeMatchText(prodA);
    const b = normalizeMatchText(prodB);
    if (!a || !b) return 0;
    if (a === b || a.includes(b) || b.includes(a)) return 2;
    const tokensA = a.split(' ').filter((w) => w.length >= 3);
    const tokensB = new Set(b.split(' ').filter((w) => w.length >= 3));
    let common = 0;
    for (const t of tokensA) {
        if (tokensB.has(t)) common++;
    }
    return common >= 2 ? 2 : (common === 1 ? 1 : 0);
}

// ⚡ مطابقة الطرود المرتجعة (روتور في الولاية) مع زبائن نفس الولاية لإعادة التوجيه السريع
function computeReturnResellMatches({ dhdOrders = [], shopifyOrders = [] } = {}) {
    const resoldTrackings = new Set(
        shopifyOrders
            .filter((o) => o.resoldReturnDone && o.resoldFromTracking)
            .map((o) => String(o.resoldFromTracking).trim())
    );
    const activeCandidates = shopifyOrders.filter((o) =>
        ['pending_confirmation', 'confirmed', 'no_answer', 'phone_off'].includes(o.confirmationStatus) &&
        !o.resoldAssignedTracking
    );
    if (activeCandidates.length === 0) return [];

    const returnedUnits = [];
    const seenTrack = new Set();

    for (const o of dhdOrders) {
        const ns = normalizeDhdStatus(o);
        if (!ns.isReturn || !ns.tracking || seenTrack.has(ns.tracking) || resoldTrackings.has(ns.tracking)) continue;
        seenTrack.add(ns.tracking);
        const prod = String(o.produit || '').trim() || parseOrderItems(o).map((i) => i.name).join(' + ') || 'منتج';
        returnedUnits.push({
            tracking: ns.tracking,
            customerName: ns.name,
            phone: ns.phone,
            wilayaId: ns.wilayaId,
            wilayaName: ns.wilayaName,
            productText: prod,
            amount: ns.amount,
            rawStatus: ns.rawStatus || 'روتور',
            updatedAt: ns.updatedAt
        });
    }

    for (const so of shopifyOrders) {
        if (so.trackingStatus !== 'refused' || !so.dhdTracking || seenTrack.has(so.dhdTracking) || resoldTrackings.has(so.dhdTracking) || so.resoldDone) continue;
        seenTrack.add(so.dhdTracking);
        returnedUnits.push({
            tracking: so.dhdTracking,
            customerName: so.customerName,
            phone: so.phone,
            wilayaId: so.wilayaId,
            wilayaName: so.wilaya,
            productText: (so.items || []).map((i) => i.name).join(' + ') || 'منتج',
            amount: Number(so.totalAmount) || 0,
            rawStatus: 'رفض الزبون الطلبية',
            updatedAt: so.updatedAt
        });
    }

    const matches = [];
    for (const ret of returnedUnits) {
        const scored = [];
        for (const cand of activeCandidates) {
            if (!sameWilaya(ret, cand)) continue;
            const candProd = (cand.items || []).map((i) => i.name).join(' + ') || '';
            const pScore = productOverlapScore(ret.productText, candProd);
            if (pScore <= 0) continue;
            scored.push({
                candidateId: cand._id,
                candidateRef: cand.shopifyOrderName || cand.reference,
                candidateName: cand.customerName,
                candidatePhone: cand.phone,
                candidateWilaya: cand.wilaya,
                candidateCommune: cand.commune,
                candidateProduct: candProd,
                candidateAmount: Number(cand.totalAmount) || 0,
                candidateStatus: cand.confirmationStatus,
                matchScore: pScore
            });
        }
        if (scored.length === 0) continue;
        scored.sort((a, b) => b.matchScore - a.matchScore || (a.candidateStatus === 'confirmed' ? -1 : 1));
        const best = scored[0];
        matches.push({
            returnTracking: ret.tracking,
            returnCustomer: ret.customerName,
            returnWilaya: ret.wilayaName,
            returnProduct: ret.productText,
            returnAmount: ret.amount,
            returnStatus: ret.rawStatus,
            matchQuality: best.matchScore >= 2 ? 'تطابق تام (نفس الولاية والمنتج)' : 'تطابق قريب (نفس الولاية)',
            ...best,
            alternativesCount: scored.length - 1
        });
    }
    return matches;
}

function getAlgiersDateStr(d = new Date()) {
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers' }).format(d);
    } catch (e) {
        return new Date(d.getTime() + 3600000).toISOString().slice(0, 10);
    }
}

function toAlgiersDateStr(raw) {
    if (!raw) return '';
    const s = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s) && !s.includes('T')) return s.slice(0, 10);
    const dt = new Date(s);
    if (isNaN(dt.getTime())) return s.slice(0, 10);
    return getAlgiersDateStr(dt);
}

// إحصائيات يوم محدد (للتحديث كل 24 ساعة عند 00:00 + فحص أي تاريخ مثل 16 ماي)
function computeDateStats({ dhdOrders = [], shopifyOrders = [], targetDate = '' } = {}) {
    const dateStr = targetDate || getAlgiersDateStr(new Date());
    let shippedCount = 0;
    let inDeliveryCount = 0;
    let deliveredCount = 0;
    let returnedCount = 0;
    let deliveredRevenue = 0;

    const ordersList = [];
    for (const o of dhdOrders) {
        const ns = normalizeDhdStatus(o);
        const createdD = toAlgiersDateStr(o.created_at);
        const livredD = toAlgiersDateStr(o.livred_at || o.last_updated_at || ns.updatedAt);
        const retD = toAlgiersDateStr(o.return_asked_at || o.last_updated_at || ns.updatedAt);
        const updD = toAlgiersDateStr(o.last_updated_at || ns.updatedAt || o.created_at);

        const isShippedOnDate = createdD === dateStr;
        const isDeliveredOnDate = ns.isDelivered && (livredD === dateStr || (!o.livred_at && createdD === dateStr));
        const isReturnedOnDate = (ns.isReturn || ns.isCancelled) && (retD === dateStr || (!o.return_asked_at && createdD === dateStr));
        const isInDeliveryOnDate = ns.isInDelivery && (updD === dateStr || createdD === dateStr);

        if (isShippedOnDate) shippedCount++;
        if (isDeliveredOnDate) {
            deliveredCount++;
            deliveredRevenue += ns.amount;
        }
        if (isReturnedOnDate) returnedCount++;
        if (isInDeliveryOnDate) inDeliveryCount++;

        if (isShippedOnDate || isDeliveredOnDate || isReturnedOnDate || isInDeliveryOnDate) {
            ordersList.push({
                tracking: ns.tracking,
                client: ns.name,
                phone: ns.phone,
                wilaya: ns.wilayaName,
                amount: ns.amount,
                status: ns.labelAr,
                color: ns.color,
                createdAt: createdD
            });
        }
    }

    let newShopifyCount = 0;
    let confirmedCount = 0;
    for (const so of shopifyOrders) {
        if (toAlgiersDateStr(so.createdAt) === dateStr) newShopifyCount++;
        if ((so.confirmationStatus === 'confirmed' || so.confirmationStatus === 'sent_to_dhd') && toAlgiersDateStr(so.updatedAt || so.createdAt) === dateStr) {
            confirmedCount++;
        }
    }

    return {
        date: dateStr,
        shippedCount,
        inDeliveryCount,
        deliveredCount,
        returnedCount,
        newShopifyCount,
        confirmedCount,
        deliveredRevenue,
        orders: ordersList.slice(0, 60)
    };
}

// 🏆 حساب أداء وعمولات موظفي التأكيد على الطلبيات المسلّمة (#22)
function computeStaffKpis({ dhdOrders = [], shopifyOrders = [], commissionPerDelivered = 100 } = {}) {
    const dhdByTrack = new Map();
    for (const d of dhdOrders) {
        const ns = normalizeDhdStatus(d);
        if (ns.tracking) dhdByTrack.set(ns.tracking, ns);
    }

    const map = new Map();
    for (const o of shopifyOrders) {
        const who = String(o.confirmedBy || '').trim();
        if (!who) continue;
        if (!map.has(who)) {
            map.set(who, { name: who, confirmed: 0, delivered: 0, returned: 0, inTransit: 0, deliveryRate: 0, commissionDzd: 0 });
        }
        const st = map.get(who);
        st.confirmed++;
        const dhdMatch = o.dhdTracking ? dhdByTrack.get(String(o.dhdTracking).trim()) : null;
        const isDel = o.trackingStatus === 'delivered' || Boolean(dhdMatch?.isDelivered);
        const isRet = o.trackingStatus === 'refused' || Boolean(dhdMatch?.isReturn || dhdMatch?.isCancelled);
        if (isDel) st.delivered++;
        else if (isRet) st.returned++;
        else st.inTransit++;
    }

    const rate = Math.max(0, Number(commissionPerDelivered) || 0);
    return Array.from(map.values())
        .map((st) => {
            const closed = st.delivered + st.returned;
            return {
                ...st,
                deliveryRate: closed > 0 ? Math.round((st.delivered / closed) * 100) : 0,
                commissionDzd: Math.round(st.delivered * rate)
            };
        })
        .sort((a, b) => b.delivered - a.delivered || b.confirmed - a.confirmed);
}

module.exports = {
    parseOrderItems,
    matchInventoryProduct,
    computeFinancialSummary,
    computeReturnResellMatches,
    computeDateStats,
    computeStaffKpis,
    getAlgiersDateStr
};

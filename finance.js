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
    const p1Name = String(settings.partner1Name || 'الشريك 1').trim();
    const p2Name = String(settings.partner2Name || 'الشريك 2').trim();
    let p1Withdrawn = 0;
    let p2Withdrawn = 0;
    for (const c of capitalLogs) {
        if (c.type === 'partner_withdrawal' || (c.type === 'withdrawal' && c.partner)) {
            const amt = Number(c.amount) || 0;
            if (c.partner === 'partner1') p1Withdrawn += amt;
            else if (c.partner === 'partner2') p2Withdrawn += amt;
        }
    }
    const p1Entitled = Math.round((netProfit * p1Share) / 100);
    const p2Entitled = Math.round((netProfit * p2Share) / 100);
    const partners = {
        partner1: { name: p1Name, share: p1Share, entitled: p1Entitled, withdrawn: p1Withdrawn, remaining: p1Entitled - p1Withdrawn },
        partner2: { name: p2Name, share: p2Share, entitled: p2Entitled, withdrawn: p2Withdrawn, remaining: p2Entitled - p2Withdrawn }
    };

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
        partners
    };
}

module.exports = {
    parseOrderItems,
    matchInventoryProduct,
    computeFinancialSummary
};

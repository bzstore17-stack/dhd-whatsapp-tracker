const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');

const finance = require('./finance');
const dhd = require('./dhd');
const telegramBot = require('./telegramBot');

function runUnitTests() {
    // 1) DHD phone & status normalization
    assert.strictEqual(dhd.cleanLocalPhone('+213 666 47 30 14'), '0666473014');
    const stDeliv = dhd.normalizeDhdStatus({ tracking: 'DHD1', status: 'en_livraison', wilaya_id: 16, montant: 3500 });
    assert.strictEqual(stDeliv.isInDelivery, true);
    assert.strictEqual(stDeliv.key, 'in_delivery');

    // 2) Shelf exclusion in finance while keeping shoe-rack delivered revenue
    const dhdOrders = [
        { tracking: 'T-SHOE', status: 'livre_non_encaisse', montant: '4500', products: 'حاملة أحذية porte-chaussures' },
        { tracking: 'T-SHELF', status: 'livre_non_encaisse', montant: '3200', products: 'رفوف تنظيم étagère 170x30' }
    ];
    const sumExcl = finance.computeFinancialSummary({ dhdOrders, settings: { excludeShelfFromDelivered: true } });
    assert.strictEqual(sumExcl.orders.delivered, 1);
    assert.strictEqual(sumExcl.revenue.delivered, 4500);

    const sumIncl = finance.computeFinancialSummary({ dhdOrders, settings: { excludeShelfFromDelivered: false } });
    assert.strictEqual(sumIncl.orders.delivered, 2);
    assert.strictEqual(sumIncl.revenue.delivered, 7700);

    // 3) Partner Ledger USD buy/spend summary
    const ledger = [
        { status: 'confirmed', partnerKey: 'partner1', type: 'usd_purchase', amountDzd: 25000, amountUsd: 100 },
        { status: 'confirmed', partnerKey: 'partner2', type: 'usd_spend', amountDzd: 0, amountUsd: 35 }
    ];
    const pSum = telegramBot.computePartnerLedgerSummary(ledger, {});
    assert.strictEqual(pSum.totalUsdBought, 100);
    assert.strictEqual(pSum.totalUsdSpent, 35);
    assert.strictEqual(pSum.usdRemaining, 65);

    console.log('UNIT_TESTS_PASSED');
}

function httpRequest(port, reqPath, method = 'GET', body = null) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, path: reqPath, method, headers: { 'Content-Type': 'application/json' } },
            (res) => {
                let data = '';
                res.on('data', (c) => { data += c; });
                res.on('end', () => resolve({ status: res.statusCode, body: data }));
            }
        );
        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

async function runIntegrationTest() {
    const port = 3987;
    const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
        env: { ...process.env, PORT: String(port), DISABLE_WHATSAPP: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        // Wait for server to respond
        let ready = false;
        for (let i = 0; i < 25; i++) {
            try {
                const r = await httpRequest(port, '/');
                if (r.status === 200) { ready = true; break; }
            } catch (_) {}
            await new Promise((r) => setTimeout(r, 400));
        }
        assert.strictEqual(ready, true, 'Server failed to start within timeout');

        const dash = await httpRequest(port, '/api/dashboard');
        assert.ok(dash.status === 200 || dash.status === 401, `Unexpected /api/dashboard status: ${dash.status}`);
        console.log('INTEGRATION_TESTS_PASSED');
    } finally {
        child.kill('SIGTERM');
    }
}

(async () => {
    runUnitTests();
    await runIntegrationTest();
    process.exit(0);
})().catch((err) => {
    console.error('TEST_FAILED:', err);
    process.exit(1);
});

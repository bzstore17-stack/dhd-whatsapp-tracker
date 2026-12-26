/* BZ STORE — Business Management Dashboard Controller */
const state = {
  dashboard: null,
  ordersTab: 'pending',
  shFilter: 'all',
  shDateMode: 'today',
  shDateCustom: '',
  shSearch: '',
  confSearch: '',
  ptFilter: 'in_delivery',
  dhdFilter: 'in_delivery',
  dhdSearch: '',
  invSearch: '',
  statsPeriod: 'month',
  wilayas: [],
  agentHistory: { accounting: [], tracking: [] }
};

function getAlgiersYmd(input = new Date()) {
  try {
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch (e) {
    return '';
  }
}

function setShDateMode(mode, btn) {
  state.shDateMode = mode;
  if (mode !== 'custom') {
    state.shDateCustom = '';
    const picker = document.getElementById('shDatePicker');
    if (picker) picker.value = '';
  }
  document.querySelectorAll('#shDateBar [data-sh-date]').forEach((b) => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderOrders();
}

function setShCustomDate(val) {
  if (!val) return setShDateMode('today', document.querySelector('#shDateBar [data-sh-date="today"]'));
  state.shDateMode = 'custom';
  state.shDateCustom = val;
  document.querySelectorAll('#shDateBar [data-sh-date]').forEach((b) => b.classList.remove('active'));
  renderOrders();
}

function switchOrdersTab(tab) {
  state.ordersTab = tab;
  document.querySelectorAll('#ordersSubTabs [data-orders-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.ordersTab === tab);
  });
  ['pending', 'confirmed', 'tracking'].forEach((t) => {
    const el = document.getElementById(`ordersSub-${t}`);
    if (el) el.style.display = t === tab ? 'block' : 'none';
  });
}

// ===== PWA, Sound & Live Notifications =====
let deferredInstallPrompt = null;
let swRegistration = null;
let audioCtx = null;
let alertsEnabled = localStorage.getItem('bz_alerts_enabled') !== '0';

function getAudioCtx() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playAlertSound(kind = 'order') {
  if (!alertsEnabled) return;
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const notes = kind === 'confirm'
      ? [587.33, 783.99, 1046.5]   // D5 -> G5 -> C6 (نجاح)
      : [659.25, 880.0, 1174.66];  // E5 -> A5 -> D6 (طلبية جديدة)
    const now = ctx.currentTime;
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.22, now + i * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.3);
    });
  } catch (e) {}
}

function updateAlertBtnUI() {
  const btn = document.getElementById('alertControlBtn');
  if (btn) {
    btn.textContent = alertsEnabled ? '🔔 التنبيهات: مفعلة' : '🔕 التنبيهات: صامتة';
    btn.className = alertsEnabled ? 'btn btn-info' : 'btn';
  }
}

async function sendLiveNotification(title, body, url = '/#orders', soundKind = 'order') {
  if (!alertsEnabled) return;
  playAlertSound(soundKind);
  toast(`${title} — ${body}`);
  try { if (navigator.vibrate) navigator.vibrate([180, 80, 180]); } catch (e) {}
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    const opts = {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      vibrate: [180, 80, 180],
      data: { url }
    };
    try {
      if (swRegistration && swRegistration.showNotification) {
        await swRegistration.showNotification(title, opts);
      } else {
        new Notification(title, opts);
      }
    } catch (e) {}
  }
}

async function toggleAlertsAndTest() {
  alertsEnabled = !alertsEnabled;
  localStorage.setItem('bz_alerts_enabled', alertsEnabled ? '1' : '0');
  document.getElementById('productResearchForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = document.getElementById('prQueryInput').value.trim();
    const platform = document.getElementById('prPlatformSelect').value;
    if (!query && !prImageData.base64) {
      return toast('⚠️ اكتب اسم المنتج أو ارفع صورة له', true);
    }
    const btn = document.getElementById('prSearchBtn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ جاري التحليل والبحث في الجزائر...'; }
    try {
      const res = await api('/api/product-research/search', {
        method: 'POST',
        body: JSON.stringify({ query, imageBase64: prImageData.base64, imageMime: prImageData.mime, platform })
      });
      lastPrResult = res;
      document.getElementById('prResultsBox').style.display = 'block';

      const a = res.analysis || {};
      const score = Number(a.winScore) || 75;
      const scoreCls = score >= 80 ? 'text-green' : (score >= 60 ? 'text-warn' : 'text-red');
      document.getElementById('prAnalysisContent').innerHTML = `
        <div class="kpi-grid">
          <div class="kpi-card" style="--kpi-color:#38bdf8">
            <div class="kpi-label"><span>المنتج المكتشف</span><span>📦</span></div>
            <div class="kpi-value" style="font-size:18px">${esc(a.productNameAr || '-')}</div>
            <div class="kpi-sub">${esc(a.productNameFr || '')} • ${esc(a.category || '')}</div>
          </div>
          <div class="kpi-card" style="--kpi-color:#22c55e">
            <div class="kpi-label"><span>مؤشر نجاح المنتج في الجزائر</span><span>⭐</span></div>
            <div class="kpi-value ${scoreCls}">${score}/100</div>
            <div class="kpi-sub">الطلب: ${esc(a.demandLevel || '-')} • المنافسة: ${esc(a.competitionLevel || '-')}</div>
          </div>
          <div class="kpi-card" style="--kpi-color:#f59e0b">
            <div class="kpi-label"><span>تقييم السوق والروتور</span><span>🇩🇿</span></div>
            <div class="kpi-sub" style="font-size:13px;color:var(--text);line-height:1.5">${esc(a.saturationNote || '')}</div>
          </div>
        </div>
        <div style="margin-top:10px">
          <b>🎯 زوايا إعلانية مقترحة (Hooks بالدارجة):</b>
          <ul style="margin:6px 0 0;padding-right:20px;line-height:1.8">${(a.adAngles || []).map((ang) => `<li>${esc(ang)}</li>`).join('')}</ul>
        </div>
      `;

      // تحديث محاكي الربحية تلقائياً
      if (document.getElementById('simCost')) document.getElementById('simCost').value = Number(a.estimatedCostDzd) || 1500;
      if (document.getElementById('simPrice')) document.getElementById('simPrice').value = Number(a.recommendedPriceDzd) || 3500;
      recalcPrProfitSim();

      // حقيبة الإطلاق (نصوص إعلانية + استهداف + وصف شوبيفاي)
      const copies = Array.isArray(a.adCopies) ? a.adCopies : [];
      const tgt = a.targeting || {};
      const kitBox = document.getElementById('prCreativeKitBox');
      if (kitBox) {
        kitBox.innerHTML = `
          <div class="grid-2" style="margin-bottom:12px">
            ${copies.map((c, idx) => `
              <div class="panel" style="margin:0;background:rgba(15,23,42,0.5)">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                  <b>${esc(c.title || `نسخة ${idx + 1}`)}</b>
                  <button type="button" class="btn btn-sm btn-info" onclick="copyRawText(this.dataset.copy)" data-copy="${esc(c.text || '')}">📋 نسخ</button>
                </div>
                <div style="font-size:13px;line-height:1.65;white-space:pre-line">${esc(c.text || '')}</div>
              </div>
            `).join('')}
          </div>
          <div class="grid-2">
            <div class="panel" style="margin:0;background:rgba(15,23,42,0.5)">
              <b>🎯 الاستهداف المقترح (Meta Ads DZ):</b>
              <div style="margin-top:8px;font-size:13px;line-height:1.8">
                <div>👥 <b>العمر:</b> ${esc(tgt.age || '22 - 50')} | <b>الجنس:</b> ${esc(tgt.gender || 'الكل')}</div>
                <div>🏷️ <b>الاهتمامات:</b> ${(tgt.interests || []).map((it) => `<span class="badge badge-blue" style="margin:2px">${esc(it)}</span>`).join(' ')}</div>
              </div>
            </div>
            <div class="panel" style="margin:0;background:rgba(15,23,42,0.5)">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                <b>🛍️ وصف جاهز لصفحة Shopify:</b>
                <button type="button" class="btn btn-sm btn-info" onclick="copyRawText(this.dataset.copy)" data-copy="${esc(a.shopifyDescriptionAr || '')}">📋 نسخ</button>
              </div>
              <div style="font-size:13px;line-height:1.65">${esc(a.shopifyDescriptionAr || '')}</div>
            </div>
          </div>
        `;
      }

      const links = res.links || [];
      document.getElementById('prLinksGrid').innerHTML = `
        <table>
          <thead><tr><th>كلمة البحث</th><th>Ad Library (الكل)</th><th>إعلانات فيديو 🎥</th><th>FB Ads DZ</th><th>IG Ads DZ</th><th>Ouedkniss DZ</th><th>AliExpress / 1688</th></tr></thead>
          <tbody>
            ${links.map((l) => `<tr>
              <td><b>${esc(l.keyword)}</b></td>
              <td><a href="${esc(l.adLibraryAll)}" target="_blank" class="btn btn-sm btn-primary">📣 الكل</a></td>
              <td><a href="${esc(l.adLibraryVideo)}" target="_blank" class="btn btn-sm btn-warn">🎥 فيديو</a></td>
              <td><a href="${esc(l.adLibraryFb)}" target="_blank" class="btn btn-sm btn-info">📘 FB</a></td>
              <td><a href="${esc(l.adLibraryIg)}" target="_blank" class="btn btn-sm">📸 IG</a></td>
              <td><a href="${esc(l.ouedknissSearch)}" target="_blank" class="btn btn-sm">🇩🇿 واد كنيس</a></td>
              <td>
                <a href="${esc(l.aliexpressSearch)}" target="_blank" class="btn btn-sm">🛒 AliExpress</a>
                <a href="${esc(l.alibabaSearch)}" target="_blank" class="btn btn-sm">🏭 Alibaba</a>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      `;

      const lib = res.adLibrary || {};
      const libBox = document.getElementById('prAdLibraryBox');
      if (lib.available && Array.isArray(lib.ads) && lib.ads.length > 0) {
        libBox.innerHTML = `<div class="grid-2">${lib.ads.map((ad) => `
          <div class="panel" style="margin:0;background:rgba(15,23,42,0.55)">
            <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:6px;flex-wrap:wrap">
              <b>${esc(ad.pageName)}</b>
              <div style="display:flex;gap:4px">
                ${ad.isWinnerSignal ? `<span class="badge badge-green">🔥 شغال ${ad.runningDays} يوم</span>` : (ad.runningDays ? `<span class="badge badge-amber">${ad.runningDays} يوم</span>` : '')}
                <span class="badge badge-blue">${esc((ad.platforms || []).join(' + ') || 'Meta')}</span>
              </div>
            </div>
            <div class="text-muted" style="font-size:12px;margin-bottom:8px">الكلمة: ${esc(ad.matchedKeyword || '')} • بدأ: ${esc(String(ad.startedAt || '').slice(0, 10))}</div>
            <div style="font-size:13px;line-height:1.6;margin-bottom:10px">${esc((ad.body || ad.title || '').slice(0, 240))}</div>
            ${ad.snapshotUrl ? `<a href="${esc(ad.snapshotUrl)}" target="_blank" class="btn btn-sm btn-info">👁️ معاينة الإعلان الأصلي</a>` : ''}
          </div>
        `).join('')}</div>`;
      } else if (lib.available) {
        libBox.innerHTML = '<div class="empty">لم يُعثر على إعلانات مطابقة عبر API بهذه الكلمة — جرب روابط الكلمات البديلة بالأعلى.</div>';
      } else {
        libBox.innerHTML = `<div class="empty">${esc(lib.reason || 'استخدم روابط Ad Library المباشرة بالأعلى لعرض كل الإعلانات النشطة في الجزائر.')}</div>`;
      }
      toast('✅ تم التحليل وتجهيز روابط البحث في الجزائر!');
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🔎 تحليل وبحث في Ad Library و IG و FB (الجزائر)'; }
    }
  });

  document.getElementById('partnerLedgerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/partner-ledger', {
        method: 'POST',
        body: JSON.stringify({
          partnerKey: document.getElementById('plPartnerKey').value,
          type: document.getElementById('plType').value,
          amountDzd: Number(document.getElementById('plDzd').value) || 0,
          amountUsd: Number(document.getElementById('plUsd').value) || 0,
          description: document.getElementById('plDesc').value.trim()
        })
      });
      document.getElementById('partnerLedgerForm').reset();
      closeModal('partnerLedgerModal');
      toast('✅ تم توثيق العملية في دفتر الشركاء');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('staffForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/staff', {
        method: 'POST',
        body: JSON.stringify({
          username: document.getElementById('staffUsername').value.trim(),
          email: document.getElementById('staffEmail')?.value.trim() || '',
          phone: document.getElementById('staffPhone')?.value.trim() || '',
          password: document.getElementById('staffPassword').value.trim(),
          role: document.getElementById('staffRole').value
        })
      });
      document.getElementById('staffForm').reset();
      const box = document.getElementById('staffInviteResultBox');
      if (box && res.inviteUrl) {
        box.style.display = 'block';
        box.innerHTML = `
          <div><b>${res.emailSent ? '✅ تم إضافة الموظف وإرسال الإيميل تلقائياً!' : (res.waSent || res.smsSent ? '✅ تم إضافة الموظف وإرسال الدعوة له عبر الواتساب/SMS مباشرة!' : '✅ تم إضافة الموظف وتجهيز رابط الدعوة!')}</b></div>
          ${(res.waSent || res.smsSent) ? `<div class="text-green" style="font-size:12px;margin-top:4px">📲 تم الإرسال للموظف (${res.waSent ? 'واتساب ✅' : ''}${res.waSent && res.smsSent ? ' + ' : ''}${res.smsSent ? 'SMS ✅' : ''})</div>` : ''}
          ${!res.emailSent && res.emailError ? `<div class="text-red" style="font-size:12px;margin-top:4px">⚠️ ${esc(res.emailError)}</div>` : ''}
          <div style="font-size:12.5px;margin:6px 0">🔗 رابط الموظف (الدخول + تحميل التطبيق): <code dir="ltr">${esc(res.inviteUrl)}</code> • 🔑 الكود: <code dir="ltr">${esc(res.inviteCode)}</code></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm btn-primary" onclick="navigator.clipboard.writeText('${esc(res.inviteUrl)}\\nالإيميل: ${esc(res.user?.email || '')}\\nالكود: ${esc(res.inviteCode)}');toast('✅ تم نسخ الرابط والكود')">📋 نسخ الرابط والكود</button>
            ${res.mailtoUrl ? `<a href="${esc(res.mailtoUrl)}" class="btn btn-sm btn-info">📧 إرسال عبر تطبيق الإيميل</a>` : ''}
          </div>
        `;
      }
      toast(res.emailSent ? '✅ تم إضافة الموظف وإرسال الإيميل بنجاح' : '✅ تم إضافة حساب الموظف');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('workerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/workers', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('wrkName').value.trim(),
          phone: document.getElementById('wrkPhone').value.trim(),
          roleTitle: document.getElementById('wrkRole').value.trim(),
          dailyRate: Number(document.getElementById('wrkRate').value) || 0
        })
      });
      document.getElementById('workerForm').reset();
      toast('✅ تم تسجيل العامل بنجاح');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('workerLogForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/worker-logs', {
        method: 'POST',
        body: JSON.stringify({
          workerId: document.getElementById('wlogWorkerId').value,
          date: document.getElementById('wlogDate').value || new Date().toISOString().slice(0, 10),
          duration: document.getElementById('wlogDuration').value.trim(),
          amount: Number(document.getElementById('wlogAmount').value) || 0,
          paid: document.getElementById('wlogPaid').checked,
          note: document.getElementById('wlogNote').value.trim()
        })
      });
      document.getElementById('workerLogForm').reset();
      toast('✅ تم تسجيل اليومية والأجرة');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('workerMsgForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('wrkMsgBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/workers/message', {
        method: 'POST',
        body: JSON.stringify({
          workerId: document.getElementById('wrkMsgTarget').value,
          message: document.getElementById('wrkMsgText').value.trim()
        })
      });
      document.getElementById('wrkMsgText').value = '';
      toast(res.message || '✅ تم إرسال الرسالة للعمال');
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  updateAlertBtnUI();
  if (alertsEnabled) {
    getAudioCtx();
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch (e) {}
    }
    await sendLiveNotification('🔔 تم تفعيل التنبيهات الصوتية', 'ستصلك إشعارات وصوت فوري عند كل طلبية أو تأكيد جديد.', '/#orders', 'confirm');
  } else {
    toast('🔕 تم إيقاف صوت وإشعارات التنبيهات');
  }
}

async function installPwa() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice.catch(() => ({}));
    if (choice.outcome === 'accepted') {
      toast('📲 جاري تثبيت تطبيق BZ STORE على هاتفك!');
    }
    deferredInstallPrompt = null;
    const topBtn = document.getElementById('installPwaBtn');
    if (topBtn) topBtn.style.display = 'none';
  } else {
    const m = document.getElementById('staffAppDownloadModal');
    if (m) m.classList.add('open');
    toast('📲 للتثبيت: اضغط قائمة المتصفح (⋮) ثم "تثبيت التطبيق" أو "إضافة إلى الشاشة الرئيسية"');
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  ['installPwaBtn', 'installPwaSidebarBtn'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'inline-flex';
  });
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  toast('✅ تم تثبيت تطبيق BZ STORE على جهازك بنجاح!');
});

['pointerdown', 'keydown'].forEach((ev) => {
  window.addEventListener(ev, () => { if (alertsEnabled) getAudioCtx(); }, { once: true, passive: true });
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js')
      .then((reg) => { swRegistration = reg; })
      .catch(() => {});
  });
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtMoney(n) {
  return `${Math.round(Number(n) || 0).toLocaleString('en-US')} دج`;
}

function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(0, 16);
  return d.toLocaleString('fr-DZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function toast(msg, isError = false) {
  const c = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function getActiveActorName() {
  return localStorage.getItem('bz_actor_name') || state.dashboard?.settings?.partner1Name || 'زينو بوزكري';
}

function setActiveActorName(name) {
  const clean = String(name || '').trim() || 'زينو بوزكري';
  localStorage.setItem('bz_actor_name', clean);
  const sel = document.getElementById('activeOperatorSelect');
  if (sel) sel.value = clean;
  const loginSel = document.getElementById('loginActorName');
  if (loginSel) loginSel.value = clean;
  toast(`👤 تم التبديل إلى: ${clean}`);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      'X-Actor-Name': encodeURIComponent(getActiveActorName()),
      ...(opts.headers || {})
    },
    ...opts
  });
  if (res.status === 401) {
    document.getElementById('loginScreen').style.display = 'grid';
    throw new Error('مطلوب تسجيل الدخول');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `خطأ ${res.status}`);
  return data;
}

function switchView(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const target = document.getElementById(`view-${name}`);
  if (target) target.classList.add('active');
  document.querySelectorAll('[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === name);
  });
  try { history.replaceState(null, '', `#${name}`); } catch (e) {}
}

function closeModal(id) {
  const d = document.getElementById(id);
  if (d && d.open) d.close();
}

function openModal(id) {
  const d = document.getElementById(id);
  if (d && !d.open) d.showModal();
}

function copyText(elId) {
  const text = document.getElementById(elId)?.textContent || '';
  navigator.clipboard?.writeText(text)
    .then(() => toast('✅ تم النسخ!'))
    .catch(() => toast(text));
}

function renderStatus() {
  const s = state.dashboard?.status || {};
  const setSt = (dotId, txtId, ok, label) => {
    const dot = document.getElementById(dotId);
    const txt = document.getElementById(txtId);
    if (dot) dot.className = `dot ${ok ? 'ok' : 'bad'}`;
    if (txt) txt.textContent = label;
  };
  setSt('stWaDot', 'stWaTxt', s.whatsappConnected, s.whatsappConnected ? 'متصل' : 'غير متصل');
  setSt('stDbDot', 'stDbTxt', s.dbConnected, s.dbMode === 'mongodb' ? 'MongoDB' : 'محلي');
  setSt('stDhdDot', 'stDhdTxt', s.dhdConfigured, s.dhdConfigured ? 'جاهز' : 'ناقص');
  const mtDot = document.getElementById('mtWaDot');
  if (mtDot) mtDot.className = `dot ${s.whatsappConnected ? 'ok' : 'bad'}`;
  const mtBadge = document.getElementById('mobileActorBadge');
  if (mtBadge) mtBadge.textContent = getActiveActorName();

  const qrBtn = document.getElementById('qrLinkSidebar');
  const reconBtn = document.getElementById('reconnectWaBtn');
  const waBanner = document.getElementById('waDisconnectedBanner');
  if (qrBtn) qrBtn.style.display = s.whatsappConnected ? 'none' : 'inline-flex';
  if (reconBtn) reconBtn.style.display = s.whatsappConnected ? 'none' : 'block';
  if (waBanner) waBanner.style.display = s.whatsappConnected ? 'none' : 'flex';

  const secBanner = document.getElementById('securityBanner');
  if (secBanner) secBanner.style.display = s.authEnabled ? 'none' : 'flex';

  const origin = window.location.origin;
  document.getElementById('shopifyWebhookUrl').textContent = `${origin}/webhooks/shopify/orders-create`;
  if (document.getElementById('shopifyDraftWebhookUrl')) {
    document.getElementById('shopifyDraftWebhookUrl').textContent = `${origin}/webhooks/shopify/draft-orders`;
  }
  document.getElementById('metaWebhookUrl').textContent = `${origin}/webhook`;
  document.getElementById('qrPageUrl').textContent = `${origin}/qr`;

  const list = [
    ['🟢 واتساب (Baileys)', s.whatsappConnected, s.whatsappConnected ? `متصل (${esc(s.phone || '')})` : 'غير متصل — افتح صفحة QR'],
    ['🍃 قاعدة البيانات', s.dbConnected, s.dbMode === 'mongodb' ? 'متصل بـ MongoDB Atlas' : 'تخزين محلي مؤقت (data/*.json)'],
    ['🚚 DHD Express API', s.dhdConfigured, `${s.wilayasLoaded || 0} ولاية محمّلة`],
    ['🤖 الذكاء الاصطناعي (Gemini)', s.geminiConfigured, s.geminiConfigured ? 'مفعّل' : 'غير مضبوط (GEMINI_API_KEY)'],
    ['📩 SMS المجاني (Traccar)', s.smsConfigured, s.smsConfigured ? 'مفعّل' : 'غير مضبوط'],
    ['💬 ماسنجر / إنستغرام (Meta)', s.metaConfigured, s.metaConfigured ? 'مربوط' : 'غير مضبوط'],
    ['🔒 Shopify HMAC Secret', s.shopifySecretConfigured, s.shopifySecretConfigured ? 'محمي بتوقيع HMAC' : 'اختياري (SHOPIFY_WEBHOOK_SECRET)'],
    ['🛡️ SESSION_SECRET & التشغيل', s.sessionSecretFromEnv, `${s.sessionSecretFromEnv ? 'مفتاح مستقل آمن' : 'افتراضي (أضف SESSION_SECRET في Render)'} • تشغيل: ${Math.floor((s.uptimeSeconds || 0) / 60)} د`]
  ];
  document.getElementById('integrationsStatus').innerHTML = list.map(([lbl, ok, desc]) =>
    `<div class="ledger-row"><span>${lbl}</span><span class="badge ${ok ? 'badge-green' : 'badge-amber'}">${desc}</span></div>`
  ).join('');
}

function renderOverview() {
  const sum = state.dashboard.summary;
  const { revenue, profit, cashbox, inventory, orders, shopify } = sum;

  document.getElementById('overviewUpdated').textContent =
    `آخر تحديث: ${new Date().toLocaleTimeString('fr-DZ')} • طلبيات DHD: ${orders.totalDhd} • شوبيفاي: ${shopify.total}`;

  const pendBadge = document.getElementById('badgePending');
  if (shopify.pendingConfirmation > 0) {
    pendBadge.style.display = 'inline-block';
    pendBadge.textContent = shopify.pendingConfirmation;
  } else pendBadge.style.display = 'none';

  const lowBadge = document.getElementById('badgeLowStock');
  const lowBanner = document.getElementById('lowStockBanner');
  if (inventory.lowStockItems.length > 0) {
    lowBadge.style.display = 'inline-block';
    lowBadge.textContent = inventory.lowStockItems.length;
    lowBanner.style.display = 'flex';
    lowBanner.innerHTML = `<span>⚠️ <b>تنبيه مخزون منخفض:</b> ${inventory.lowStockItems.map((i) => `${esc(i.name)} (${i.quantity})`).join('، ')}</span><button class="btn btn-sm" onclick="switchView('inventory')">عرض المخزون</button>`;
  } else {
    lowBadge.style.display = 'none';
    lowBanner.style.display = 'none';
  }

  document.getElementById('overviewKpis').innerHTML = `
    <div class="kpi-card" style="--kpi-color:${profit.net >= 0 ? '#22c55e' : '#ef4444'}">
      <div class="kpi-label"><span>صافي الربح الحقيقي</span><span>🏆</span></div>
      <div class="kpi-value ${profit.net >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(profit.net)}</div>
      <div class="kpi-sub">بعد التوصيل والسلعة والمصاريف والروتور</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#38bdf8">
      <div class="kpi-label"><span>المبيعات المسلمة</span><span>✔️</span></div>
      <div class="kpi-value">${fmtMoney(revenue.delivered)}</div>
      <div class="kpi-sub">${orders.delivered} طلبية مسلّمة (${orders.deliveryRate}%)</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#f59e0b">
      <div class="kpi-label"><span>أموال عند DHD (غير محصلة)</span><span>⏳</span></div>
      <div class="kpi-value text-warn">${fmtMoney(revenue.pendingDhdCash)}</div>
      <div class="kpi-sub">${orders.deliveredUnpaid} طلبية مسلّمة تنتظر القبض</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#a78bfa">
      <div class="kpi-label"><span>قيمة المخزون في المحل</span><span>🏪</span></div>
      <div class="kpi-value">${fmtMoney(inventory.costValue)}</div>
      <div class="kpi-sub">${inventory.totalUnits} قطعة (بيع متوقع: ${fmtMoney(inventory.saleValue)})</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#22c55e">
      <div class="kpi-label"><span>رصيد الصندوق المقدر</span><span>🏦</span></div>
      <div class="kpi-value">${fmtMoney(cashbox.balance)}</div>
      <div class="kpi-sub">رأس المال + المحصّل − المصاريف</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#ef4444">
      <div class="kpi-label"><span>نسبة الروتور</span><span>🚨</span></div>
      <div class="kpi-value text-red">${orders.returnRate}%</div>
      <div class="kpi-sub">${orders.returned + orders.cancelled} طلبية مرتجعة/ملغاة</div>
    </div>
  `;

  document.getElementById('pipelineBox').innerHTML = `
    <div class="pipe-step"><span class="pipe-num text-warn">${shopify.pendingConfirmation}</span><span class="pipe-lbl"><span class="sky-pulse-dot"></span>بانتظار تأكيد واتساب</span></div>
    <div class="pipe-step"><span class="pipe-num text-info">${orders.preparing + orders.toWilaya}</span><span class="pipe-lbl"><span class="sky-pulse-dot"></span>تحضير / إلى الولاية</span></div>
    <div class="pipe-step"><span class="pipe-num" style="color:#67e8f9">${orders.atHub}</span><span class="pipe-lbl"><span class="sky-pulse-dot"></span>في المركز / المكتب</span></div>
    <div class="pipe-step"><span class="pipe-num text-info">${orders.inDelivery}</span><span class="pipe-lbl"><span class="sky-pulse-dot"></span>قيد التوصيل</span></div>
    <div class="pipe-step"><span class="pipe-num text-warn">${orders.tentative + orders.postponed}</span><span class="pipe-lbl">لم يرد / مؤجلة</span></div>
    <div class="pipe-step"><span class="pipe-num text-green">${orders.delivered}</span><span class="pipe-lbl">تم التسليم ✔️</span></div>
    <div class="pipe-step"><span class="pipe-num text-red">${orders.returned + orders.cancelled}</span><span class="pipe-lbl">روتور / ملغاة</span></div>
  `;
  renderOverviewWaveChart();
  renderAuroraProgressRings();

  const bars = [
    ['المبيعات المسلمة', revenue.delivered, '#22c55e'],
    ['مبيعات في الطريق', revenue.inTransit, '#38bdf8'],
    ['تكلفة السلعة المباعة', sum.costs.cogs, '#a78bfa'],
    ['مصاريف التوصيل', sum.costs.deliveryFees, '#f59e0b'],
    ['المصاريف التشغيلية', sum.costs.operatingExpenses, '#fb7185'],
    ['خسائر الروتور', sum.costs.returnFees, '#ef4444']
  ];
  const maxVal = Math.max(1, ...bars.map((b) => b[1]));
  document.getElementById('overviewChart').innerHTML = bars.map(([lbl, val, color]) => `
    <div class="bar-row">
      <span>${lbl}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round((val / maxVal) * 100)}%;background:${color}"></div></div>
      <span class="bar-val">${fmtMoney(val)}</span>
    </div>
  `).join('');

  const smartAlerts = Array.isArray(sum.smartAlerts) ? sum.smartAlerts : [];
  const alerts = [];
  if (shopify.pendingConfirmation > 0) alerts.push(['badge-amber', `${shopify.pendingConfirmation} طلبية شوبيفاي بانتظار تأكيد الزبون في الواتساب`]);
  if (shopify.dhdError > 0) alerts.push(['badge-red', `${shopify.dhdError} طلبية تعذر إرسالها لـ DHD — تحتاج مراجعة`]);
  if (orders.tentative > 0) alerts.push(['badge-amber', `${orders.tentative} طلبية لم يرد صاحبها على الموزع`]);
  if (orders.stuck48h > 0) alerts.push(['badge-red', `${orders.stuck48h} طلبية معلّقة أكثر من 48 ساعة`]);
  if (sum.costs.unmatchedCostOrders > 0) alerts.push(['badge-purple', `${sum.costs.unmatchedCostOrders} طلبية مسلّمة بدون سعر شراء مسجل في المخزون`]);
  if (inventory.lowStockItems.length > 0) alerts.push(['badge-red', `${inventory.lowStockItems.length} منتج وصل للحد الأدنى في المحل`]);

  const smartHtml = smartAlerts.map((a) => {
    const cls = a.severity === 'danger' ? 'badge-red' : (a.severity === 'warn' ? 'badge-amber' : 'badge-info');
    return `<div class="ledger-row" style="gap:8px;align-items:flex-start"><span class="badge ${cls}" style="white-space:normal;text-align:right;line-height:1.5"><b>${esc(a.title || 'تنبيه')}</b> — ${esc(a.detail || '')}</span></div>`;
  }).join('');
  const baseHtml = alerts.map(([cls, txt]) => `<div class="ledger-row"><span class="badge ${cls}" style="white-space:normal;text-align:right;line-height:1.5">${esc(txt)}</span></div>`).join('');

  document.getElementById('urgentAlertsBox').innerHTML = (smartHtml || baseHtml)
    ? `${smartHtml}${baseHtml}`
    : '<div class="empty">✅ كل شيء ممتاز! لا توجد تنبيهات ذكية أو عاجلة حالياً.</div>';

  renderDailyStatsBox(sum.todayStats || null);

  const actBox = document.getElementById('activityLogBox');
  if (actBox) {
    const acts = state.dashboard.activityLogs || [];
    actBox.innerHTML = acts.length === 0
      ? '<div class="empty">لا يوجد سجل نشاطات بعد.</div>'
      : acts.map((a) => `<div class="ledger-row"><span><b>${esc(a.actor)}</b> — ${esc(a.action)}${a.details ? ` <span class="text-muted">(${esc(a.details)})</span>` : ''}</span><span class="text-muted" style="font-size:11.5px">${fmtDate(a.at)}</span></div>`).join('');
  }
}

function renderOrders() {
  const shOrders = (state.dashboard.shopifyOrders || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const isConfirmedOrder = (o) => o.confirmationStatus === 'confirmed' || o.confirmationStatus === 'sent_to_dhd';

  const pendingOrdersAllRaw = shOrders.filter((o) => !isConfirmedOrder(o));
  const todayYmd = getAlgiersYmd(new Date());
  const yestYmd = getAlgiersYmd(new Date(Date.now() - 86400000));
  const weekStartYmd = getAlgiersYmd(new Date(Date.now() - 6 * 86400000));

  const pendingOrdersAll = pendingOrdersAllRaw.filter((o) => {
    if (state.shDateMode === 'all') return true;
    const oYmd = getAlgiersYmd(o.createdAt || o.updatedAt);
    if (!oYmd) return state.shDateMode === 'today';
    if (state.shDateMode === 'today') return oYmd === todayYmd;
    if (state.shDateMode === 'yesterday') return oYmd === yestYmd;
    if (state.shDateMode === 'week') return oYmd >= weekStartYmd && oYmd <= todayYmd;
    if (state.shDateMode === 'custom' && state.shDateCustom) return oYmd === state.shDateCustom;
    return true;
  });

  const confirmedOrdersAll = shOrders.filter((o) => isConfirmedOrder(o));
  const dateInfoEl = document.getElementById('shDateCountInfo');
  if (dateInfoEl) dateInfoEl.textContent = `${pendingOrdersAll.length} طلبية`;

  const allOrdersInDateRange = shOrders.filter((o) => {
    if (state.shDateMode === 'all') return true;
    const oYmd = getAlgiersYmd(o.createdAt || o.updatedAt);
    if (!oYmd) return state.shDateMode === 'today';
    if (state.shDateMode === 'today') return oYmd === todayYmd;
    if (state.shDateMode === 'yesterday') return oYmd === yestYmd;
    if (state.shDateMode === 'week') return oYmd >= weekStartYmd && oYmd <= todayYmd;
    if (state.shDateMode === 'custom' && state.shDateCustom) return oYmd === state.shDateCustom;
    return true;
  });
  const confInDateRange = allOrdersInDateRange.filter(isConfirmedOrder).length;
  const ratePct = allOrdersInDateRange.length > 0 ? Math.round((confInDateRange / allOrdersInDateRange.length) * 100) : 0;
  const rateEl = document.getElementById('shConfirmRateBadge');
  if (rateEl) {
    rateEl.textContent = `✅ نسبة التأكيد: ${ratePct}% (${confInDateRange}/${allOrdersInDateRange.length})`;
  }

  document.getElementById('shopifyCount').textContent = pendingOrdersAll.length;
  if (document.getElementById('tabPendingCount')) document.getElementById('tabPendingCount').textContent = pendingOrdersAll.length;
  if (document.getElementById('tabConfirmedCount')) document.getElementById('tabConfirmedCount').textContent = confirmedOrdersAll.length;
  if (document.getElementById('confirmedOrdersCount')) document.getElementById('confirmedOrdersCount').textContent = confirmedOrdersAll.length;

  const sq = (state.shSearch || '').toLowerCase().trim();
  const shFiltered = pendingOrdersAll.filter((o) => {
    if (state.shFilter !== 'all' && o.confirmationStatus !== state.shFilter) return false;
    if (!sq) return true;
    return [o.shopifyOrderName, o.reference, o.customerName, o.phone, o.wilaya, o.commune, o.dhdTracking, o.deliverySchedule, o.customStatusNote]
      .some((f) => String(f || '').toLowerCase().includes(sq));
  });

  const shStatusBadge = {
    pending_confirmation: ['badge-amber', '⏳ بانتظار التأكيد'],
    whatsapp_confirmed: ['badge-info', '💬 أكدها الزبون (واتساب)'],
    draft_pending: ['badge-purple', '📝 مسودة (Draft)'],
    confirmed: ['badge-blue', '✅ مؤكدة'],
    sent_to_dhd: ['badge-green', '🚚 أُرسلت لـ DHD'],
    no_answer: ['badge-amber', '📵 لم يرد'],
    phone_off: ['badge-purple', '🔇 الهاتف مغلق'],
    dhd_error: ['badge-red', '❌ خطأ في DHD'],
    cancelled: ['badge-slate', '❌ ملغاة']
  };

  document.getElementById('shopifyOrdersBody').innerHTML = shFiltered.length === 0
    ? '<tr><td colspan="9" class="empty">لا توجد طلبيات شوبيفاي في هذا القسم — يمكنك إضافة طلبية تجريبية أو ربط Webhook شوبيفاي.</td></tr>'
    : shFiltered.map((o) => {
      const [cls, lbl] = shStatusBadge[o.confirmationStatus] || ['badge-slate', o.confirmationStatus];
      const itemsStr = (o.items || []).map((i) => `${esc(i.name)} ×${i.qty}`).join('، ');
      const riskBadge = o.blacklistWarning ? '<div class="badge badge-red" style="margin-top:4px">⚠️ روتور سابق</div>' : '';
      const dupBadge = o.duplicateWarning ? `<div class="badge badge-red" style="margin-top:4px">🔁 طلبية مكررة (${esc(o.duplicateOf || 'نفس الزبون')})</div>` : '';
      const noWaBadge = o.noWhatsApp ? `<div class="badge badge-amber" style="margin-top:4px">${o.smsSent ? '📵 بدون واتساب (أُرسل SMS)' : '📵 بدون واتساب'}</div>` : '';
      const errNote = o.dhdError ? `<div class="text-red" style="font-size:11px;margin-top:3px">${esc(o.dhdError)}</div>` : '';
      const schedText = o.deliverySchedule || o.customStatusNote || '';
      const oid = esc(o._id);

      const confirmSelect = `
        <select class="input" style="padding:4px 6px;font-size:11.5px;min-width:130px" onchange="handleInlineConfirmChoice('${oid}', this.value, this)">
          <option value="">-- اختيار التأكيد --</option>
          <option value="confirm">✅ تأكيد وإرسال DHD</option>
          <option value="no_answer" ${o.confirmationStatus === 'no_answer' ? 'selected' : ''}>📵 لم يرد</option>
          <option value="phone_off" ${o.confirmationStatus === 'phone_off' ? 'selected' : ''}>🔇 الهاتف مغلق</option>
          <option value="cancel" ${o.confirmationStatus === 'cancelled' ? 'selected' : ''}>❌ إلغاء</option>
        </select>`;

      const btns = [
        o.confirmationStatus === 'whatsapp_confirmed'
          ? `<button class="btn btn-sm btn-primary" onclick="shopifyAction('${oid}','confirm')" title="تأكيد نهائي بعد الاتصال وإرسالها لـ DHD">✅ تأكيد نهائي ← DHD</button>`
          : '',
        confirmSelect,
        `<button class="btn btn-sm btn-info" onclick="openWaChatModal('${oid}')" title="محادثة واتساب مباشرة">💬 محادثة</button>`,
        `<button class="btn btn-sm btn-warn" onclick="triggerAiVoiceCall('${oid}', this)" title="مكالمة ذكاء اصطناعي للتأكيد">📞 مكالمة AI</button>`,
        `<button class="btn btn-sm" onclick="requestOrderGps('${oid}', this)" title="طلب الموقع الجغرافي GPS">📍 GPS</button>`,
        `<button class="btn btn-sm" onclick="shopifyAction('${oid}','resend')" title="إعادة إرسال تأكيد">🔄</button>`,
        `<button class="btn btn-sm" onclick="openEditOrderModal('${oid}','editOrdConfirmStatus')" title="تعديل كامل">✏️</button>`,
        `<button class="btn btn-sm" onclick="openOrderHistoryModal('${oid}')" title="السجل">📜</button>`,
        `<button class="btn btn-sm" onclick="shopifyAction('${oid}','delete')" title="حذف">🗑️</button>`
      ];

      return `<tr>
        <td><input type="checkbox" class="ord-select-cb" value="${oid}" onchange="updateBulkSelectionBar()"></td>
        <td><b>${esc(o.shopifyOrderName || o.reference)}</b><div class="text-muted" style="font-size:11px;margin-top:2px">🕒 ${fmtDate(o.createdAt)}</div>${o.isDraft ? '<div class="badge badge-purple" style="font-size:10px;margin-top:3px">Draft</div>' : ''}${o.isTest ? '<div class="text-muted" style="font-size:10px">تجريبية</div>' : ''}</td>
        <td>
          <b>${esc(o.customerName)}</b>
          <div dir="ltr" style="font-size:12.5px;text-align:right;margin-top:2px"><a href="tel:${esc(o.phone)}" style="color:#4ade80;font-weight:700;text-decoration:none">📞 ${esc(o.phone)}</a></div>
          ${riskBadge}${dupBadge}${noWaBadge}
        </td>
        <td>
          ${esc(o.wilaya)}<div class="text-muted" style="font-size:12px">${esc(o.commune)} • ${o.stopDesk ? 'مكتب' : 'منزل'}</div>
          ${o.gpsMapsLink ? `<div style="margin-top:3px"><a href="${esc(o.gpsMapsLink)}" target="_blank" class="badge badge-green" style="font-size:10.5px;text-decoration:none">📍 موقع GPS</a></div>` : (o.landmark ? `<div class="text-muted" style="font-size:11px">📍 ${esc(o.landmark)}</div>` : '')}
          <button class="btn btn-sm" style="margin-top:4px;padding:2px 6px;font-size:10.5px" onclick="openEditOrderModal('${oid}','editOrdWilaya')">✏️ ولاية/بلدية</button>
        </td>
        <td>
          ${itemsStr}
          <div><button class="btn btn-sm" style="margin-top:4px;padding:2px 6px;font-size:10.5px" onclick="openEditOrderModal('${oid}','editOrdProduct')">✏️ المنتج</button></div>
        </td>
        <td>
          <b>${fmtMoney(o.totalAmount)}</b>
          <div><button class="btn btn-sm" style="margin-top:4px;padding:2px 6px;font-size:10.5px" onclick="openEditOrderModal('${oid}','editOrdTotal')">✏️ المبلغ</button></div>
        </td>
        <td style="min-width:170px">
          <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">
            <span class="badge ${cls}">${lbl}</span>
            <button class="btn btn-sm" style="padding:2px 6px;font-size:10.5px" onclick="openEditOrderModal('${oid}','editOrdConfirmStatus')">✏️</button>
          </div>
          ${o.confirmedBy ? `<div style="margin-top:4px"><span class="badge badge-info" style="font-size:11px">✍️ أكدها: ${esc(o.confirmedBy)}</span></div>` : ''}
          <div style="margin-top:6px;display:flex;gap:4px;align-items:center">
            <input class="input" style="padding:3px 6px;font-size:11px;min-width:110px" list="schedulePresetsList" value="${esc(schedText)}" placeholder="توصيل اليوم / حر..." onchange="updateOrderField('${oid}', { deliverySchedule: this.value })">
          </div>
          ${errNote}
        </td>
        <td>
          ${o.dhdTracking ? `<code>${esc(o.dhdTracking)}</code>` : '-'}
          <div><button class="btn btn-sm" style="margin-top:4px;padding:2px 6px;font-size:10.5px" onclick="openEditOrderModal('${oid}','editOrdTracking')">✏️ التتبع</button></div>
        </td>
        <td><div class="actions-cell">${btns.join('')}</div></td>
      </tr>`;
    }).join('');

  // ===== الطلبيات المؤكدة (قسم مستقل تلقائياً) =====
  const cq = (state.confSearch || '').toLowerCase().trim();
  const confFiltered = confirmedOrdersAll.filter((o) => {
    if (!cq) return true;
    return [o.shopifyOrderName, o.reference, o.customerName, o.phone, o.wilaya, o.commune, o.dhdTracking, o.confirmedBy, o.deliverySchedule]
      .some((f) => String(f || '').toLowerCase().includes(cq));
  });
  const confBody = document.getElementById('confirmedOrdersBody');
  if (confBody) {
    confBody.innerHTML = confFiltered.length === 0
      ? '<tr><td colspan="8" class="empty">لا توجد طلبيات مؤكدة بعد — بمجرد تأكيد أي طلبية تنتقل هنا تلقائياً.</td></tr>'
      : confFiltered.map((o) => {
        const [cls, lbl] = shStatusBadge[o.confirmationStatus] || ['badge-green', o.confirmationStatus];
        const itemsStr = (o.items || []).map((i) => `${esc(i.name)} ×${i.qty}`).join('، ');
        const oid = esc(o._id);
        const schedText = o.deliverySchedule || o.customStatusNote || '';
        const acts = [];
        if (o.confirmationStatus === 'confirmed') {
          acts.push(`<button class="btn btn-sm btn-primary" onclick="shopifyAction('${oid}','send-dhd')">🚚 إرسال لـ DHD</button>`);
        }
        if (o.dhdTracking) {
          acts.push(`<a class="btn btn-sm btn-warn" href="/api/print/dhd-label?tracking=${encodeURIComponent(o.dhdTracking)}" target="_blank" title="بوردورو DHD الرسمي">🏷️ بوردورو DHD</a>`);
        } else {
          acts.push(`<a class="btn btn-sm" href="/api/print/orders?ids=${oid}" target="_blank" title="طباعة بوردورو">🏷️ بوردورو</a>`);
        }
        acts.push(`<button class="btn btn-sm btn-info" onclick="openWaChatModal('${oid}')" title="محادثة واتساب">💬 محادثة</button>`);
        acts.push(`<button class="btn btn-sm" onclick="openEditOrderModal('${oid}','editOrdConfirmStatus')" title="تعديل">✏️</button>`);
        acts.push(`<button class="btn btn-sm" onclick="openOrderHistoryModal('${oid}')" title="السجل">📜</button>`);
        acts.push(`<button class="btn btn-sm btn-danger" onclick="shopifyAction('${oid}','delete')" title="حذف الطلبية">🗑️</button>`);
        return `<tr>
          <td><b>${esc(o.shopifyOrderName || o.reference)}</b><div class="text-muted" style="font-size:11px;margin-top:2px">🕒 ${fmtDate(o.createdAt)}</div></td>
          <td><b>${esc(o.customerName)}</b><div dir="ltr" style="font-size:12.5px;text-align:right;margin-top:2px"><a href="tel:${esc(o.phone)}" style="color:#4ade80;font-weight:700;text-decoration:none">📞 ${esc(o.phone)}</a></div></td>
          <td>${esc(o.wilaya)}<div class="text-muted" style="font-size:12px">${esc(o.commune)} • ${o.stopDesk ? 'مكتب' : 'منزل'}</div></td>
          <td>${itemsStr}</td>
          <td><b>${fmtMoney(o.totalAmount)}</b></td>
          <td>
            <span class="badge ${cls}">${lbl}</span>
            ${o.confirmedBy ? `<div style="margin-top:4px"><span class="badge badge-info" style="font-size:11px">✍️ أكدها: ${esc(o.confirmedBy)}</span></div>` : ''}
            ${schedText ? `<div style="margin-top:4px"><span class="badge badge-purple" style="font-size:11px">${esc(schedText)}</span></div>` : ''}
          </td>
          <td>${o.dhdTracking ? `<code>${esc(o.dhdTracking)}</code>` : '-'}</td>
          <td><div class="actions-cell">${acts.join('')}</div></td>
        </tr>`;
      }).join('');
  }

  // ===== تتبع الطلبيات بعد الإرسال (Post-Dispatch Tracking) =====
  const resellList = state.dashboard.returnResellMatches || [];
  const resellCnt = document.getElementById('resellMatchCount');
  if (resellCnt) resellCnt.textContent = resellList.length;
  const resellBody = document.getElementById('returnResellBody');
  if (resellBody) {
    resellBody.innerHTML = resellList.length === 0
      ? '<tr><td colspan="5" class="empty">لا توجد فرص إعادة توجيه روتور متاحة حالياً.</td></tr>'
      : resellList.map((m) => `<tr>
        <td><code>${esc(m.returnTracking)}</code><div class="text-muted" style="font-size:11.5px">${esc(m.returnCustomer || '')} • ${esc(m.returnStatus || 'روتور')}</div></td>
        <td><b>${esc(m.returnWilaya)}</b><div class="text-muted" style="font-size:12px">${esc(m.returnProduct)} (${fmtMoney(m.returnAmount)})</div></td>
        <td><b>${esc(m.candidateName)}</b><div class="text-muted" dir="ltr" style="font-size:12px;text-align:right">${esc(m.candidatePhone)}</div><div class="text-muted" style="font-size:11.5px">${esc(m.candidateCommune || '')} • ${esc(m.candidateRef || '')}</div></td>
        <td><span class="badge ${m.matchScore >= 2 ? 'badge-green' : 'badge-amber'}">${esc(m.matchQuality)}</span>${m.alternativesCount > 0 ? `<div class="text-muted" style="font-size:11px">+${m.alternativesCount} زبون آخر</div>` : ''}</td>
        <td><div class="actions-cell">
          <button class="btn btn-sm btn-primary" onclick="notifyReturnResell('${esc(m.returnTracking)}','${esc(m.candidateId)}',this)">📲 تواصل وتوجيه</button>
          <button class="btn btn-sm btn-info" onclick="markReturnResellDone('${esc(m.returnTracking)}','${esc(m.candidateId)}',this)">✅ تم التحويل</button>
        </div></td>
      </tr>`).join('');
  }

  const sentOrders = shOrders.filter((o) =>
    o.confirmationStatus === 'sent_to_dhd' || Boolean(o.dhdTracking) || (o.trackingStatus && o.trackingStatus !== 'none')
  );
  const trackCounts = { in_delivery: 0, tentative: 0, in_transit: 0, contacted: 0, delivered: 0, refused: 0 };
  const getEffTrack = (o) => {
    if (o.trackingStatus && o.trackingStatus !== 'none') return o.trackingStatus;
    if (o.dhdLive?.isDelivered) return 'delivered';
    if (o.dhdLive?.isReturn) return 'refused';
    if (o.dhdLive?.isTentative) return 'tentative';
    if (o.dhdLive?.isInDelivery) return 'in_delivery';
    return 'in_transit';
  };
  sentOrders.forEach((o) => {
    const t = getEffTrack(o);
    if (trackCounts[t] !== undefined) trackCounts[t]++;
    if (o.dhdLive?.isInDelivery && t !== 'in_delivery') trackCounts.in_delivery++;
    if (o.dhdLive?.isTentative && t !== 'tentative') trackCounts.tentative++;
  });

  document.getElementById('postTrackCount').textContent = sentOrders.length;
  const ptSum = document.getElementById('postTrackSummary');
  if (ptSum) {
    ptSum.innerHTML = `
      <span class="badge badge-info">🚗 توصيلات جارية: ${trackCounts.in_delivery}</span>
      <span class="badge badge-amber">📵 لم يرد: ${trackCounts.tentative}</span>
      <span class="badge badge-blue">🚚 في الطريق: ${trackCounts.in_transit}</span>
      <span class="badge badge-amber">📞 تم الاتصال: ${trackCounts.contacted}</span>
      <span class="badge badge-green">✅ تم التوصيل: ${trackCounts.delivered}</span>
      <span class="badge badge-red">🚫 رفض: ${trackCounts.refused}</span>
    `;
  }

  const ptBadgeMap = {
    in_delivery: ['badge-info', '🚗 التوصيلات الجارية'],
    tentative: ['badge-amber', '📵 لم يرد على الموصل'],
    in_transit: ['badge-blue', '🚚 قيد التوصيل'],
    contacted: ['badge-amber', '📞 تم الاتصال بالزبون'],
    delivered: ['badge-green', '✅ تم التوصيل'],
    refused: ['badge-red', '🚫 رفض الزبون الطلبية']
  };
  const ptFiltered = state.ptFilter === 'all'
    ? sentOrders
    : sentOrders.filter((o) => {
      if (state.ptFilter === 'in_delivery') return getEffTrack(o) === 'in_delivery' || Boolean(o.dhdLive?.isInDelivery);
      if (state.ptFilter === 'tentative') return getEffTrack(o) === 'tentative' || Boolean(o.dhdLive?.isTentative);
      return getEffTrack(o) === state.ptFilter;
    });
  const ptBody = document.getElementById('postTrackBody');
  if (ptBody) {
    ptBody.innerHTML = ptFiltered.length === 0
      ? '<tr><td colspan="7" class="empty">لا توجد طلبيات مرسلة في هذا القسم بعد.</td></tr>'
      : ptFiltered.map((o) => {
        const oid = esc(o._id);
        const eff = getEffTrack(o);
        const [pCls, pLbl] = ptBadgeMap[eff] || ptBadgeMap.in_transit;
        const itemsStr = (o.items || []).map((i) => `${esc(i.name)} ×${i.qty}`).join('، ');
        const sched = o.deliverySchedule || o.customStatusNote || '';
        const dl = o.dhdLive || {};
        const drvInfo = (dl.driverPhone || dl.driverName)
          ? `<div style="margin-top:4px;font-size:11.5px;color:#38bdf8">🚗 <b>رقم الليفرور:</b> ${esc(dl.driverName || 'المندوب')} ${dl.driverPhone ? `<a href="tel:${esc(dl.driverPhone)}" dir="ltr" style="color:#4ade80;font-weight:700">${esc(dl.driverPhone)}</a>` : '<span class="text-muted">(غير مسجل في DHD)</span>'}</div>`
          : (dl.isInDelivery ? `<div style="margin-top:4px;font-size:11px;color:#94a3b8">🚗 <b>رقم الليفرور:</b> لم يُدرج في DHD بعد</div>` : '');
        const offInfo = (dl.officePhone || dl.officeName)
          ? `<div style="margin-top:2px;font-size:11.5px;color:#fbbf24">🏢 <b>المكتب:</b> ${esc(dl.officeName || 'مكتب DHD')} ${dl.officePhone ? `<a href="tel:${esc(dl.officePhone)}" dir="ltr" style="color:#fde68a;font-weight:700">${esc(dl.officePhone)}</a>` : ''}</div>`
          : '';
        const dhdLiveBadge = dl.labelAr
          ? `<div style="margin-top:4px"><span class="badge badge-${esc(dl.color || 'blue')}" style="font-size:11px">DHD: ${esc(dl.labelAr)}</span></div>`
          : '';
        return `<tr>
          <td><b>${esc(o.shopifyOrderName || o.reference)}</b><div><code>${esc(o.dhdTracking || '-')}</code></div></td>
          <td><b>${esc(o.customerName)}</b><div dir="ltr" style="font-size:12px;text-align:right"><a href="tel:${esc(o.phone)}" style="color:#4ade80;font-weight:700">${esc(o.phone)}</a></div></td>
          <td><b>${esc(o.wilaya)}</b> <span class="text-muted" style="font-size:12px">(${esc(o.commune)})</span>${drvInfo}${offInfo}</td>
          <td>${itemsStr}<div><b>${fmtMoney(o.totalAmount)}</b></div></td>
          <td>${sched ? `<span class="badge badge-purple">${esc(sched)}</span>` : '<span class="text-muted">—</span>'}</td>
          <td><span class="badge ${pCls}">${eff === 'in_delivery' ? '<span class="sky-pulse-dot"></span>' : ''}${pLbl}</span>${dhdLiveBadge}${o.confirmedBy ? `<div style="margin-top:4px"><span class="badge badge-info" style="font-size:11px">✍️ ${esc(o.confirmedBy)}</span></div>` : ''}</td>
          <td>
            <div class="actions-cell">
              <button class="btn btn-sm ${eff === 'contacted' ? 'btn-warn' : ''}" onclick="updateOrderField('${oid}', { trackingStatus: 'contacted' })">📞 تم الاتصال</button>
              <button class="btn btn-sm ${eff === 'delivered' ? 'btn-primary' : ''}" onclick="updateOrderField('${oid}', { trackingStatus: 'delivered' })">✅ تم التوصيل</button>
              <button class="btn btn-sm ${eff === 'refused' ? 'btn-danger' : ''}" onclick="updateOrderField('${oid}', { trackingStatus: 'refused' })">🚫 رفض الزبون</button>
              <button class="btn btn-sm" onclick="openWaChatModal('${oid}')" title="واتساب الزبون">💬</button>
              <button class="btn btn-sm" onclick="openOrderHistoryModal('${oid}')" title="سجل الطلبية">📜 السجل</button>
            </div>
          </td>
        </tr>`;
      }).join('');
  }

  const dhdList = state.dashboard.dhdOrders || [];
  renderDhdJourneyCards(dhdList);
  document.getElementById('dhdCount').textContent = dhdList.length;
  if (document.getElementById('tabTrackingCount')) {
    document.getElementById('tabTrackingCount').textContent = Math.max(sentOrders.length, dhdList.length);
  }
  const q = state.dhdSearch.toLowerCase().trim();
  const dhdFiltered = dhdList.filter((o) => {
    const k = o.norm.key;
    if (state.dhdFilter === 'delivered' && !o.norm.isDelivered) return false;
    else if (state.dhdFilter === 'returned' && !o.norm.isReturn && !o.norm.isCancelled) return false;
    else if (!['all', 'delivered', 'returned'].includes(state.dhdFilter) && k !== state.dhdFilter) return false;
    if (!q) return true;
    return [o.norm.tracking, o.norm.name, o.norm.phone, o.norm.wilayaName, o.norm.address, o.norm.rawStatus, o.driverName, o.driverPhone, o.officePhone]
      .some((f) => String(f || '').toLowerCase().includes(q));
  });

  document.getElementById('dhdOrdersBody').innerHTML = dhdFiltered.length === 0
    ? '<tr><td colspan="7" class="empty">لا توجد طلبيات مطابقة للبحث.</td></tr>'
    : dhdFiltered.map((o) => {
      const n = o.norm;
      const drvLine = (o.driverPhone || o.driverName)
        ? `<div style="margin-top:3px;font-size:11.5px;color:#38bdf8">🚗 <b>رقم الليفرور:</b> ${esc(o.driverName || 'المندوب')} ${o.driverPhone ? `<a href="tel:${esc(o.driverPhone)}" dir="ltr" style="color:#4ade80;font-weight:700">${esc(o.driverPhone)}</a>` : '<span class="text-muted">(غير مسجل في DHD)</span>'}</div>`
        : (n.isInDelivery ? `<div style="margin-top:3px;font-size:11px;color:#94a3b8">🚗 <b>رقم الليفرور:</b> لم يُدرج في DHD بعد</div>` : '');
      const offLine = (o.officePhone || o.officeName)
        ? `<div style="margin-top:2px;font-size:11.5px;color:#fbbf24">🏢 <b>المكتب:</b> ${esc(o.officeName || 'مكتب DHD')} ${o.officePhone ? `<a href="tel:${esc(o.officePhone)}" dir="ltr" style="color:#fde68a;font-weight:700">${esc(o.officePhone)}</a>` : ''}</div>`
        : '';
      return `<tr>
        <td><b>${esc(n.tracking)}</b></td>
        <td>${esc(n.name)}</td>
        <td dir="ltr" style="text-align:right"><a href="tel:${esc(n.phone)}" style="color:#4ade80;font-weight:700">${esc(n.phone)}</a></td>
        <td><b>${esc(n.wilayaName)}</b><div class="text-muted" style="font-size:12px">${esc(n.address)}</div>${drvLine}${offLine}</td>
        <td><b>${fmtMoney(n.amount)}</b></td>
        <td><span class="badge badge-${esc(n.color)}">${n.isInDelivery ? '<span class="sky-pulse-dot"></span>' : ''}${esc(n.labelAr)}</span></td>
        <td class="text-muted" style="font-size:12px">${esc(n.reason || n.rawStatus || '-')}</td>
      </tr>`;
    }).join('');
}

function renderInventory() {
  const inv = state.dashboard.inventory || [];
  const sum = state.dashboard.summary.inventory;

  document.getElementById('invKpis').innerHTML = `
    <div class="kpi-card" style="--kpi-color:#38bdf8"><div class="kpi-label"><span>عدد المنتجات</span><span>🏷️</span></div><div class="kpi-value">${sum.productsCount}</div></div>
    <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>إجمالي القطع في المحل</span><span>📦</span></div><div class="kpi-value">${sum.totalUnits}</div></div>
    <div class="kpi-card" style="--kpi-color:#a78bfa"><div class="kpi-label"><span>رأس المال في المخزون</span><span>💵</span></div><div class="kpi-value">${fmtMoney(sum.costValue)}</div></div>
    <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>الربح المتوقع بعد البيع</span><span>✨</span></div><div class="kpi-value text-green">${fmtMoney(sum.potentialProfit)}</div></div>
  `;

  const dl = document.getElementById('productsDatalist');
  dl.innerHTML = inv.map((p) => `<option value="${esc(p.name)}"></option>`).join('');

  const q = state.invSearch.toLowerCase().trim();
  const filtered = inv.filter((p) => !q || `${p.name} ${p.sku || ''}`.toLowerCase().includes(q));

  document.getElementById('inventoryBody').innerHTML = filtered.length === 0
    ? '<tr><td colspan="9" class="empty">المخزون فارغ حالياً — أضف منتجات المحل لحساب الأرباح وتنقص الكميات أوتوماتيكياً.</td></tr>'
    : filtered.map((p) => {
      const qty = Number(p.quantity) || 0;
      const cost = Number(p.costPrice) || 0;
      const sell = Number(p.sellPrice) || 0;
      const margin = sell - cost;
      const thresh = Number(p.lowStockThreshold ?? 5);
      const badge = qty === 0
        ? '<span class="badge badge-red">نفذ</span>'
        : (qty <= thresh ? '<span class="badge badge-amber">منخفض</span>' : '<span class="badge badge-green">متوفر</span>');
      const thumb = p.imageUrl
        ? `<img src="${esc(p.imageUrl)}" alt="${esc(p.name)}" style="width:42px;height:42px;object-fit:cover;border-radius:8px;border:1px solid var(--border);flex-shrink:0">`
        : `<div style="width:42px;height:42px;border-radius:8px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;font-size:18px;flex-shrink:0">📦</div>`;
      return `<tr>
        <td><div style="display:flex;align-items:center;gap:10px">${thumb}<div><b>${esc(p.name)}</b><div class="text-muted" style="font-size:11.5px">سعر البيع: <b class="text-green">${fmtMoney(sell)}</b></div></div></div></td>
        <td>${esc(p.sku || '-')}</td>
        <td>${fmtMoney(cost)}</td>
        <td>${fmtMoney(sell)}</td>
        <td class="${margin >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(margin)}</td>
        <td><b style="font-size:16px">${qty}</b></td>
        <td>${fmtMoney(qty * cost)}</td>
        <td>${badge}</td>
        <td><div class="actions-cell">
          <button class="btn btn-sm btn-primary" onclick="openMovementModal('${esc(p._id)}','${esc(p.name)}')">± كمية</button>
          <button class="btn btn-sm" onclick="editProduct('${esc(p._id)}')">تعديل</button>
          <button class="btn btn-sm btn-danger" onclick="deleteProduct('${esc(p._id)}')">🗑️</button>
        </div></td>
      </tr>`;
    }).join('');

  const movs = (state.dashboard.stockMovements || []).slice().sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 50);
  const movLabel = {
    in: ['badge-green', '➕ شراء/إدخال'],
    out: ['badge-red', '➖ بيع/شحن'],
    return: ['badge-amber', '↩️ رجوع روتور'],
    adjust: ['badge-blue', '🔧 تعديل يدوي']
  };
  document.getElementById('movementsBody').innerHTML = movs.length === 0
    ? '<tr><td colspan="5" class="empty">لا توجد حركات مخزون مسجلة بعد.</td></tr>'
    : movs.map((m) => {
      const [cls, lbl] = movLabel[m.type] || ['badge-slate', m.type];
      return `<tr>
        <td class="text-muted">${fmtDate(m.date)}</td>
        <td><b>${esc(m.productName)}</b></td>
        <td><span class="badge ${cls}">${lbl}</span></td>
        <td><b>${m.qty}</b></td>
        <td>${esc(m.note || m.orderRef || '-')}</td>
      </tr>`;
    }).join('');

  const suppliers = state.dashboard.suppliers || [];
  const supDebt = state.dashboard.summary?.supplierDebt || { totalAmount: 0, paidAmount: 0, remainingDebt: 0 };
  const supBar = document.getElementById('suppliersSummaryBar');
  if (supBar) {
    supBar.innerHTML = `إجمالي الفواتير: <b>${fmtMoney(supDebt.totalAmount)}</b> • المدفوع: <b class="text-green">${fmtMoney(supDebt.paidAmount)}</b> • المتبقي (دين): <b class="${supDebt.remainingDebt > 0 ? 'text-red' : 'text-green'}">${fmtMoney(supDebt.remainingDebt)}</b>`;
  }
  const supBody = document.getElementById('suppliersBody');
  if (supBody) {
    supBody.innerHTML = suppliers.length === 0
      ? '<tr><td colspan="6" class="empty">لا توجد فواتير موردين مسجلة بعد.</td></tr>'
      : suppliers.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).map((sp) => {
        const total = Number(sp.totalAmount) || 0;
        const paid = Number(sp.paidAmount) || 0;
        const rem = Math.max(0, total - paid);
        return `<tr>
          <td><b>${esc(sp.name)}</b></td>
          <td>${esc(sp.productName || sp.note || '-')}</td>
          <td>${fmtMoney(total)}</td>
          <td class="text-green">${fmtMoney(paid)}</td>
          <td class="${rem > 0 ? 'text-red' : 'text-green'}"><b>${fmtMoney(rem)}</b></td>
          <td><div class="actions-cell">
            ${rem > 0 ? `<button class="btn btn-sm btn-primary" onclick="paySupplier('${esc(sp._id)}', ${rem})">💵 تسديد</button>` : '<span class="badge badge-green">خالص</span>'}
            <button class="btn btn-sm btn-danger" onclick="deleteSupplier('${esc(sp._id)}')">🗑️</button>
          </div></td>
        </tr>`;
      }).join('');
  }
}

function renderFinance() {
  const s = state.dashboard.summary;
  const { revenue, costs, profit, cashbox, orders, wilayaStats } = s;

  document.getElementById('finKpis').innerHTML = `
    <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>صافي الربح</span><span>🏆</span></div><div class="kpi-value ${profit.net >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(profit.net)}</div></div>
    <div class="kpi-card" style="--kpi-color:#38bdf8"><div class="kpi-label"><span>المبيعات المحصّلة</span><span>✅</span></div><div class="kpi-value">${fmtMoney(revenue.collected)}</div><div class="kpi-sub">${orders.deliveredPaid} طلبية مدفوعة</div></div>
    <div class="kpi-card" style="--kpi-color:#f59e0b"><div class="kpi-label"><span>فري التوصيل DHD</span><span>🚚</span></div><div class="kpi-value text-warn">${fmtMoney(costs.deliveryFees)}</div><div class="kpi-sub">عند DHD غير محصل: ${fmtMoney(revenue.pendingDhdCash)}</div></div>
    <div class="kpi-card" style="--kpi-color:#ef4444"><div class="kpi-label"><span>إجمالي المصاريف</span><span>💸</span></div><div class="kpi-value text-red">${fmtMoney(costs.operatingExpenses + costs.supplierPurchases)}</div></div>
    <div class="kpi-card" style="--kpi-color:#a78bfa"><div class="kpi-label"><span>رصيد الصندوق المقدر</span><span>🏦</span></div><div class="kpi-value">${fmtMoney(cashbox.balance)}</div></div>
  `;
  const dhdLiveBadge = document.getElementById('dhdFeesLiveBadge');
  if (dhdLiveBadge) dhdLiveBadge.textContent = `مصاريف توصيل DHD الفعلية: ${fmtMoney(costs.deliveryFees)}`;
  recalcDhdProfitSplit();

  const goalBox = document.getElementById('monthlyGoalBox');
  if (goalBox && s.monthlyGoal) {
    const mg = s.monthlyGoal;
    const pct = Math.max(0, Math.min(100, Number(mg.percent) || 0));
    const rem = Math.max(0, (Number(mg.target) || 0) - (Number(mg.current) || 0));
    goalBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;margin-bottom:8px">
        <span>صافي الربح الحالي: <b class="${mg.current >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(mg.current)}</b></span>
        <span>الهدف: <b>${fmtMoney(mg.target)}</b> (${pct}%)</span>
      </div>
      <div class="bar-track" style="height:14px"><div class="bar-fill" style="width:${pct}%;background:${pct >= 100 ? '#22c55e' : '#38bdf8'}"></div></div>
      <div class="text-muted" style="font-size:12px;margin-top:8px">${rem > 0 ? `المتبقي لتحقيق الهدف: ${fmtMoney(rem)}` : '🎉 مبروك! تم تحقيق الهدف الشهري للربح الصافي!'}</div>
    `;
  }

  const chartBox = document.getElementById('dailyChartBox');
  if (chartBox) {
    const series = Array.isArray(s.dailySeries) ? s.dailySeries : [];
    const maxRev = Math.max(1, ...series.map((d) => Number(d.revenue) || 0));
    chartBox.innerHTML = series.length === 0
      ? '<div class="empty">لا توجد بيانات مبيعات آخر 14 يوم.</div>'
      : series.slice(-7).map((d) => `
        <div class="bar-row">
          <span style="min-width:65px;font-size:12px">${esc(d.label || String(d.date || '').slice(5))}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.round(((Number(d.revenue) || 0) / maxRev) * 100)}%;background:#22c55e"></div></div>
          <span class="bar-val">${d.orders} ط • ${fmtMoney(d.revenue)}</span>
        </div>
      `).join('');
  }

  document.getElementById('pnlBox').innerHTML = `
    <div class="ledger-row"><span>(+) إجمالي المبيعات المسلمة (${orders.delivered} طلبية)</span><b class="text-green">${fmtMoney(revenue.delivered)}</b></div>
    <div class="ledger-row"><span>(−) مصاريف التوصيل (DHD)</span><b class="text-red">− ${fmtMoney(costs.deliveryFees)}</b></div>
    <div class="ledger-row"><span>(−) تكلفة السلعة المباعة (COGS)${costs.unmatchedCostOrders > 0 ? ` <small class="text-warn">(${costs.unmatchedCostOrders} بلا تكلفة)</small>` : ''}</span><b class="text-red">− ${fmtMoney(costs.cogs)}</b></div>
    <div class="ledger-row"><span><b>= الربح الإجمالي</b></span><b>${fmtMoney(profit.gross)}</b></div>
    <div class="ledger-row"><span>(−) خسائر الروتور</span><b class="text-red">− ${fmtMoney(costs.returnFees)}</b></div>
    <div class="ledger-row"><span>(−) المصاريف التشغيلية (إعلانات، تغليف، رواتب...)</span><b class="text-red">− ${fmtMoney(costs.operatingExpenses)}</b></div>
    <div class="ledger-row total"><span>🏆 صافي الربح الحقيقي</span><span class="${profit.net >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(profit.net)}</span></div>
  `;

  const catEntries = Object.entries(costs.expensesByCategory || {});
  const maxCat = Math.max(1, ...catEntries.map((x) => x[1]));
  document.getElementById('expenseCatChart').innerHTML = catEntries.length === 0
    ? '<div class="empty">سجّل مصاريفك (إعلانات، تغليف، شراء سلعة...) باش تشوف التحليل.</div>'
    : catEntries.map(([cat, val]) => `
      <div class="bar-row">
        <span>${esc(cat)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.round((val / maxCat) * 100)}%;background:#f59e0b"></div></div>
        <span class="bar-val">${fmtMoney(val)}</span>
      </div>
    `).join('');

  const exps = (state.dashboard.expenses || []).slice().sort((a, b) => new Date(b.date) - new Date(a.date));
  document.getElementById('expensesBody').innerHTML = exps.length === 0
    ? '<tr><td colspan="5" class="empty">لا توجد مصاريف مسجلة.</td></tr>'
    : exps.map((e) => `<tr>
      <td class="text-muted">${esc(String(e.date || '').slice(0, 10))}</td>
      <td>${esc(e.title)}</td>
      <td><span class="badge badge-amber">${esc(e.category)}</span></td>
      <td class="text-red"><b>${fmtMoney(e.amount)}</b></td>
      <td><button class="btn btn-sm btn-danger" onclick="deleteExpense('${esc(e._id)}')">✕</button></td>
    </tr>`).join('');

  const caps = (state.dashboard.capitalLogs || []).slice().sort((a, b) => new Date(b.date) - new Date(a.date));
  const capLabels = { capital_in: ['badge-green', 'رأس مال'], cod_collected: ['badge-info', 'قبض DHD'], withdrawal: ['badge-red', 'سحب'], partner_withdrawal: ['badge-purple', 'سحب شريك'] };
  document.getElementById('capitalBody').innerHTML = caps.length === 0
    ? '<tr><td colspan="5" class="empty">لا توجد حركات صندوق مسجلة.</td></tr>'
    : caps.map((c) => {
      const [cls, lbl] = capLabels[c.type] || ['badge-slate', c.type];
      return `<tr>
        <td class="text-muted">${esc(String(c.date || '').slice(0, 10))}</td>
        <td><span class="badge ${cls}">${lbl}</span></td>
        <td>${esc(c.note || '-')}</td>
        <td><b>${fmtMoney(c.amount)}</b></td>
        <td><button class="btn btn-sm btn-danger" onclick="deleteCapital('${esc(c._id)}')">✕</button></td>
      </tr>`;
    }).join('');

  // ===== حساب الشركاء =====
  const partners = s.partners;
  const partnersBox = document.getElementById('partnersKpis');
  if (partners && partnersBox) {
    const p1 = partners.partner1;
    const p2 = partners.partner2;
    partnersBox.innerHTML = [p1, p2].map((p, idx) => `
      <div class="kpi-card" style="--kpi-color:${idx === 0 ? '#22c55e' : '#38bdf8'}">
        <div class="kpi-label"><span>🤝 ${esc(p.name)} (${p.share}%)</span><span>${p.remaining >= 0 ? '💚' : '⚠️'}</span></div>
        <div class="kpi-value ${p.remaining >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(p.remaining)}</div>
        <div class="kpi-sub">المستحق: ${fmtMoney(p.entitled)} • المسحوب: ${fmtMoney(p.withdrawn)}</div>
      </div>
    `).join('');
  }

  document.getElementById('wilayaBody').innerHTML = wilayaStats.length === 0
    ? '<tr><td colspan="7" class="empty">لا توجد بيانات ولايات بعد.</td></tr>'
    : wilayaStats.map((w) => `<tr>
      <td><b>${esc(w.wilaya)}</b></td>
      <td>${w.total}</td>
      <td class="text-green">${w.delivered}</td>
      <td class="text-info">${w.inTransit}</td>
      <td class="text-red">${w.returned}</td>
      <td><span class="badge ${w.successRate >= 70 ? 'badge-green' : (w.successRate >= 40 ? 'badge-amber' : 'badge-red')}">${w.successRate}%</span></td>
      <td><b>${fmtMoney(w.revenue)}</b></td>
    </tr>`).join('');

  const prodBody = document.getElementById('productAnalyticsBody');
  if (prodBody) {
    const pStats = s.productStats || [];
    prodBody.innerHTML = pStats.length === 0
      ? '<tr><td colspan="6" class="empty">لا توجد بيانات منتجات كافية بعد.</td></tr>'
      : pStats.map((p) => {
        const closed = (p.sold || 0) + (p.returned || 0);
        const rate = closed > 0 ? Math.round((p.sold / closed) * 100) : 0;
        return `<tr>
          <td><b>${esc(p.name)}</b></td>
          <td class="text-green">${p.sold || 0}</td>
          <td class="text-info">${p.inDelivery || 0}</td>
          <td class="text-red">${p.returned || 0}</td>
          <td><span class="badge ${rate >= 70 ? 'badge-green' : (rate >= 40 ? 'badge-amber' : 'badge-red')}">${rate}%</span></td>
          <td><b>${fmtMoney(p.revenue || 0)}</b></td>
        </tr>`;
      }).join('');
  }

  // ===== تسوية أموال DHD =====
  const stl = s.dhdSettlement || { grossDue: 0, deliveryFeesOnUnpaid: 0, returnFeesTotal: 0, netExpected: 0, totalSettled: 0, remainingGross: 0, remainingNet: 0, unpaidOrders: [] };
  document.getElementById('dhdSettlementKpis').innerHTML = `
    <div class="kpi-card" style="--kpi-color:#f59e0b"><div class="kpi-label"><span>إجمالي غير محصّل (خام)</span><span>📦</span></div><div class="kpi-value">${fmtMoney(stl.grossDue)}</div><div class="kpi-sub">رسوم التوصيل والروتور: ${fmtMoney(stl.deliveryFeesOnUnpaid + stl.returnFeesTotal)}</div></div>
    <div class="kpi-card" style="--kpi-color:#38bdf8"><div class="kpi-label"><span>الصافي المتوقع من DHD</span><span>🧾</span></div><div class="kpi-value text-info">${fmtMoney(stl.netExpected)}</div><div class="kpi-sub">بعد خصم التوصيل والروتور</div></div>
    <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>الدفعات المقبوضة من DHD</span><span>✅</span></div><div class="kpi-value text-green">${fmtMoney(stl.totalSettled)}</div></div>
    <div class="kpi-card" style="--kpi-color:${stl.remainingNet > 0 ? '#ef4444' : '#22c55e'}"><div class="kpi-label"><span>المتبقي بذمة DHD (صافي)</span><span>⚖️</span></div><div class="kpi-value ${stl.remainingNet > 0 ? 'text-warn' : 'text-green'}">${fmtMoney(stl.remainingNet)}</div><div class="kpi-sub">متبقي خام: ${fmtMoney(stl.remainingGross)}</div></div>
  `;

  document.getElementById('unpaidDhdBody').innerHTML = (stl.unpaidOrders || []).length === 0
    ? '<tr><td colspan="6" class="empty">✅ لا توجد طلبيات مسلّمة غير محصّلة عند DHD.</td></tr>'
    : stl.unpaidOrders.map((u) => `<tr>
      <td><b>${esc(u.tracking)}</b></td>
      <td>${esc(u.name)}</td>
      <td>${esc(u.wilaya)}</td>
      <td>${fmtMoney(u.amount)}</td>
      <td class="text-red">− ${fmtMoney(u.deliveryFee)}</td>
      <td class="text-green"><b>${fmtMoney(u.netAmount)}</b></td>
    </tr>`).join('');

  const stlList = (state.dashboard.dhdSettlements || []).slice().sort((a, b) => new Date(b.date) - new Date(a.date));
  document.getElementById('settlementsBody').innerHTML = stlList.length === 0
    ? '<tr><td colspan="4" class="empty">لم تُسجّل دفعات مستلمة من DHD بعد.</td></tr>'
    : stlList.map((x) => `<tr>
      <td class="text-muted">${esc(String(x.date || '').slice(0, 10))}</td>
      <td><b>${esc(x.reference || '-')}</b><div class="text-muted" style="font-size:11px">${esc(x.note || '')}</div></td>
      <td class="text-green"><b>${fmtMoney(x.amount)}</b></td>
      <td><button class="btn btn-sm btn-danger" onclick="deleteSettlement('${esc(x._id)}')">✕</button></td>
    </tr>`).join('');

  // ===== حاسبة الإعلانات (CPA & ROAS الحقيقي) =====
  const ads = s.ads || { totalSpend: 0, overallRealCpa: 0, overallRoas: 0, campaigns: [] };
  document.getElementById('adsKpis').innerHTML = `
    <div class="kpi-card" style="--kpi-color:#f59e0b"><div class="kpi-label"><span>إجمالي مصروف الإعلانات</span><span>📣</span></div><div class="kpi-value text-warn">${fmtMoney(ads.totalSpend)}</div></div>
    <div class="kpi-card" style="--kpi-color:#38bdf8"><div class="kpi-label"><span>تكلفة المسلّمة الحقيقية (Real CPA)</span><span>🎯</span></div><div class="kpi-value">${fmtMoney(ads.overallRealCpa)}</div><div class="kpi-sub">متوسط تكلفة الإعلان لكل طرد مسلّم</div></div>
    <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>العائد الإجمالي (ROAS)</span><span>📈</span></div><div class="kpi-value text-green">${ads.overallRoas}x</div><div class="kpi-sub">كل 1 دج إعلان يجيب ${ads.overallRoas} دج مبيعات</div></div>
  `;

  const verdictMap = {
    profitable: ['badge-green', '✅ رابحة'],
    loss: ['badge-red', '❌ خاسرة'],
    pending: ['badge-amber', '⏳ قيد التوصيل'],
    no_orders: ['badge-slate', 'لا توجد طلبيات']
  };
  document.getElementById('adsBody').innerHTML = (ads.campaigns || []).length === 0
    ? '<tr><td colspan="12" class="empty">اربط حساب Meta Ads من الإعدادات ثم اضغط "سحب من Meta Ads"، أو أضف حملة يدوياً.</td></tr>'
    : ads.campaigns.map((c) => {
      const [vCls, vLbl] = verdictMap[c.verdict] || ['badge-slate', c.verdict];
      const spendNote = c.rawSpend !== null && c.currency && c.currency !== 'DZD'
        ? `<div class="text-muted" style="font-size:11px">${c.rawSpend} ${esc(c.currency)}</div>`
        : '';
      return `<tr>
        <td><b>${esc(c.name)}</b><div class="text-muted" style="font-size:11px">${esc(c.platform)}${c.status ? ` • ${esc(c.status)}` : ''} • ${esc(String(c.date || '').slice(0, 10))}</div></td>
        <td>${esc(c.productName)}</td>
        <td class="text-warn"><b>${fmtMoney(c.spend)}</b>${spendNote}</td>
        <td><b>${c.orders}</b><div class="text-muted" style="font-size:11px">CPA: ${fmtMoney(c.cpaOrder)}</div></td>
        <td><span class="text-green">${c.confirmedOrders ?? c.orders}</span> / <span class="text-warn">${c.unconfirmedOrders ?? 0}</span></td>
        <td><b>${c.sentToDhd ?? c.orders}</b></td>
        <td><span class="text-green">${c.delivered}</span> / <span class="text-red">${c.returned}</span></td>
        <td><b>${fmtMoney(c.realCpa)}</b></td>
        <td><b>${c.roas}x</b></td>
        <td class="${c.netProfit >= 0 ? 'text-green' : 'text-red'}"><b>${fmtMoney(c.netProfit)}</b></td>
        <td><span class="badge ${vCls}">${vLbl}</span></td>
        <td><button class="btn btn-sm btn-danger" onclick="deleteAdCampaign('${esc(c._id)}')">✕</button></td>
      </tr>`;
    }).join('');
}

function renderSettingsAndBlacklist() {
  const st = state.dashboard.settings || {};
  document.getElementById('setStoreName').value = st.storeName || 'BZ STORE';
  document.getElementById('setStoreUrl').value = st.storeUrl || '';
  document.getElementById('setAdminPhones').value = (st.adminPhones || []).join(', ');
  document.getElementById('setLowStock').value = st.lowStockThreshold ?? 5;
  document.getElementById('setDefaultFee').value = st.defaultWilayaFee ?? 600;
  document.getElementById('setAutoConfirm').checked = Boolean(st.autoConfirmMessage);
  document.getElementById('setAutoDhd').checked = Boolean(st.autoSendToDhdOnConfirm);
  document.getElementById('setAutoFollowUp').checked = st.autoFollowUp !== false;
  document.getElementById('setFollowUpDelay').value = st.followUpDelayMinutes ?? 120;
  document.getElementById('setPartner1Name').value = st.partner1Name || 'زينو بوزكري';
  document.getElementById('setPartner1Share').value = st.partner1Share ?? 50;
  document.getElementById('setPartner2Name').value = st.partner2Name || 'مصطفى إبراهيمي';
  document.getElementById('setPartner2Share').value = st.partner2Share ?? 50;

  const opSel = document.getElementById('activeOperatorSelect');
  const loginOpSel = document.getElementById('loginActorName');
  const p1 = st.partner1Name || 'زينو بوزكري';
  const p2 = st.partner2Name || 'مصطفى إبراهيمي';
  const p1Phone = (st.adminPhones || [])[0] || '0772744137';
  const p2Phone = (st.adminPhones || [])[1] || '0666473014';
  [opSel, loginOpSel].forEach((sel) => {
    if (!sel) return;
    const saved = localStorage.getItem('bz_actor_name') || p1;
    sel.options[0].value = p1;
    sel.options[0].textContent = `${p1} (${p1Phone})`;
    sel.options[1].value = p2;
    sel.options[1].textContent = `${p2} (${p2Phone})`;
    if (state.dashboard?.userRole === 'confirm_only' && state.dashboard?.userName) {
      sel.value = state.dashboard.userName;
    } else {
      sel.value = [p1, p2].includes(saved) ? saved : p1;
    }
  });
  document.getElementById('setMetaAccountId').value = st.metaAdAccountId || '';
  document.getElementById('setMetaRate').value = st.metaCurrencyRate ?? 245;
  if (document.getElementById('setMetaAutoReply')) {
    document.getElementById('setMetaAutoReply').checked = st.metaAutoReply !== false;
    document.getElementById('setMetaAutoCommentReply').checked = st.metaAutoCommentReply !== false;
  }
  if (document.getElementById('setFacebookPageId')) {
    document.getElementById('setFacebookPageId').value = st.facebookPageId || '';
    document.getElementById('setInstagramBusinessId').value = st.instagramBusinessId || '';
    document.getElementById('setSocialPublishTime').value = st.socialPublishTime || '18:00';
    document.getElementById('setAutoSocialPublish').checked = Boolean(st.autoSocialPublish);
  }
  if (document.getElementById('setGoogleSheetUrl')) {
    document.getElementById('setGoogleSheetUrl').value = st.googleSheetWebhookUrl || '';
    document.getElementById('setGoogleSheetAutoSync').checked = Boolean(st.googleSheetAutoSync);
  }
  if (document.getElementById('setShopifyDomain')) {
    document.getElementById('setShopifyDomain').value = st.shopifyStoreDomain || 'bz-store-8167.myshopify.com';
    document.getElementById('setAutoRecoverDrafts').checked = st.autoRecoverDrafts !== false;
  }
  if (document.getElementById('setElevenVoiceId')) {
    document.getElementById('setElevenVoiceId').value = st.elevenlabsVoiceId || 'pNInz6obpgDQGcFmaJgB';
    document.getElementById('setAutoVoiceTracking').checked = st.autoVoiceTracking !== false;
  }
  if (document.getElementById('setSyncTgFinance')) {
    document.getElementById('setSyncTgFinance').checked = st.syncTelegramToFinance !== false;
  }
  if (document.getElementById('setTgNightlyHour')) {
    document.getElementById('setTgNightlyHour').value = st.telegramNightlyHour || '23:00';
  }
  if (document.getElementById('setMonthlyGoal')) {
    document.getElementById('setMonthlyGoal').value = st.monthlyProfitGoal ?? 100000;
  }
  if (document.getElementById('setMaxCpaAlert')) {
    document.getElementById('setMaxCpaAlert').value = st.maxCampaignCpaAlert ?? 1200;
  }
  if (document.getElementById('setMaxReturnAlert')) {
    document.getElementById('setMaxReturnAlert').value = st.maxReturnRateAlert ?? 30;
  }
  if (document.getElementById('setWorkAlarmEnabled')) {
    document.getElementById('setWorkAlarmEnabled').checked = st.workAlarmEnabled !== false;
    document.getElementById('setAdminAlarmTime').value = st.adminWorkAlarmTime || '09:00';
    document.getElementById('setStaffAlarmTime').value = st.staffWorkAlarmTime || '10:00';
  }
  if (document.getElementById('setSmtpUser')) {
    document.getElementById('setSmtpUser').value = st.smtpUser || '';
  }
  if (document.getElementById('setCommissionPerDelivered')) {
    document.getElementById('setCommissionPerDelivered').value = st.commissionPerDelivered ?? 100;
    document.getElementById('setVapiAssistantId').value = st.vapiAssistantId || '';
    document.getElementById('setVapiPhoneNumberId').value = st.vapiPhoneNumberId || '';
  }
  state.appsScriptTemplate = st.googleAppsScriptTemplate || '';

  const staffBody = document.getElementById('staffUsersBody');
  if (staffBody) {
    const sList = st.staffUsers || [];
    const roleMap = {
      admin: ['badge-green', 'أدمن كامل'],
      confirm_only: ['badge-blue', 'تأكيد الطلبيات فقط'],
      tracking_only: ['badge-amber', 'تتبع الطلبيات فقط']
    };
    staffBody.innerHTML = sList.length === 0
      ? '<tr><td colspan="5" class="empty">لا يوجد موظفون مضافون بعد.</td></tr>'
      : sList.map((u) => {
        const [rCls, rLbl] = roleMap[u.role] || ['badge-blue', 'تأكيد الطلبيات فقط'];
        return `<tr>
          <td><b>${esc(u.username)}</b></td>
          <td dir="ltr" style="text-align:right">${esc(u.email || '-')}</td>
          <td><span class="badge ${rCls}">${rLbl}</span> ${u.emailVerified ? '<span class="badge badge-green" style="font-size:10px">✅ مؤكد</span>' : '<span class="badge badge-amber" style="font-size:10px">⏳ بانتظار التأكيد</span>'}</td>
          <td class="text-muted">${fmtDate(u.createdAt)}</td>
          <td><button class="btn btn-sm btn-danger" onclick="deleteStaffUser('${esc(u._id)}')">حذف</button></td>
        </tr>`;
      }).join('');
  }

  const capPartnerSel = document.getElementById('capPartner');
  if (capPartnerSel) {
    capPartnerSel.options[0].textContent = st.partner1Name || 'الشريك 1';
    capPartnerSel.options[1].textContent = st.partner2Name || 'الشريك 2';
  }

  const bl = state.dashboard.blacklist || [];
  document.getElementById('blacklistBody').innerHTML = bl.length === 0
    ? '<tr><td colspan="5" class="empty">القائمة نظيفة — لم يُسجّل أي روتور متكرر بعد.</td></tr>'
    : bl.map((b) => `<tr>
      <td dir="ltr" style="text-align:right"><b>${esc(b.phone)}</b></td>
      <td><span class="badge badge-red">${b.returnCount}</span></td>
      <td><code>${esc(b.lastTracking || '-')}</code></td>
      <td>${esc(b.lastReason || '-')}</td>
      <td><button class="btn btn-sm" onclick="removeBlacklist('${esc(b.phone)}')">إزالة</button></td>
    </tr>`).join('');
}

function applyRolePermissions() {
  const role = state.dashboard?.userRole || 'admin';
  const isStaffOnly = role === 'confirm_only' || role === 'tracking_only';
  ['overview', 'stats', 'inventory', 'finance', 'partners', 'research', 'social', 'workers', 'agents', 'settings'].forEach((v) => {
    document.querySelectorAll(`[data-view="${v}"]`).forEach((btn) => {
      if (v === 'overview' || v === 'agents') {
        btn.style.display = isStaffOnly ? 'none' : '';
      } else {
        btn.style.display = isStaffOnly ? 'none' : '';
      }
    });
  });

  const btnPend = document.querySelector('[data-orders-tab="pending"]');
  const btnConf = document.querySelector('[data-orders-tab="confirmed"]');
  const btnTrack = document.querySelector('[data-orders-tab="tracking"]');

  if (role === 'tracking_only') {
    if (btnPend) btnPend.style.display = 'none';
    if (btnConf) btnConf.style.display = 'none';
    if (btnTrack) btnTrack.style.display = '';
    switchView('orders');
    switchOrdersTab('tracking');
  } else if (role === 'confirm_only') {
    if (btnPend) btnPend.style.display = '';
    if (btnConf) btnConf.style.display = '';
    if (btnTrack) btnTrack.style.display = 'none';
    if (window.location.hash.replace('#', '') !== 'orders') switchView('orders');
  } else {
    if (btnPend) btnPend.style.display = '';
    if (btnConf) btnConf.style.display = '';
    if (btnTrack) btnTrack.style.display = '';
  }
}

function renderPartnerLedger() {
  const list = state.dashboard?.partnerLedger || [];
  const sum = state.dashboard?.partnerLedgerSummary;
  const kpiBox = document.getElementById('partnerLedgerKpis');
  const tbody = document.getElementById('partnerLedgerBody');
  const cnt = document.getElementById('partnerLedgerCount');
  if (!kpiBox || !tbody) return;
  if (cnt) cnt.textContent = list.length;

  if (sum) {
    kpiBox.innerHTML = `
      <div class="kpi-card" style="--kpi-color:#22c55e">
        <div class="kpi-label"><span>${esc(sum.partner1.name)} (صافي المساهمة)</span><span>👤</span></div>
        <div class="kpi-value">${fmtMoney(sum.p1Net)}</div>
        <div class="kpi-sub">رأس مال: ${fmtMoney(sum.partner1.capitalIn)} • مصاريف/دولار: ${fmtMoney(sum.partner1.expensesPaid)}</div>
      </div>
      <div class="kpi-card" style="--kpi-color:#38bdf8">
        <div class="kpi-label"><span>${esc(sum.partner2.name)} (صافي المساهمة)</span><span>👤</span></div>
        <div class="kpi-value">${fmtMoney(sum.p2Net)}</div>
        <div class="kpi-sub">رأس مال: ${fmtMoney(sum.partner2.capitalIn)} • مصاريف/دولار: ${fmtMoney(sum.partner2.expensesPaid)}</div>
      </div>
      <div class="kpi-card" style="--kpi-color:#f59e0b">
        <div class="kpi-label"><span>⚖️ تصفية الحساب بين الشريكين</span><span>🤝</span></div>
        <div class="kpi-value" style="font-size:17px;line-height:1.4">${esc(sum.balanceSummary)}</div>
        <div class="kpi-sub">مؤكدة: ${sum.confirmedCount} • بانتظار الموافقة: ${sum.pendingCount}</div>
      </div>
      <div class="kpi-card" style="--kpi-color:#a78bfa">
        <div class="kpi-label"><span>💵 رصيد الدولار (المشترى / المصروف)</span><span>📊</span></div>
        <div class="kpi-value">${sum.usdRemaining ?? sum.totalUsdVolume} $</div>
        <div class="kpi-sub">مشترى: ${sum.totalUsdBought ?? sum.totalUsdVolume} $ • مصروف: ${sum.totalUsdSpent ?? 0} $ • دج: ${fmtMoney(sum.totalExpensesDzd)}</div>
      </div>
    `;
  }

  const typeLabels = {
    transfer: '🤝 تسليم مال',
    usd_purchase: '💵 شراء دولار',
    usd_spend: '💸 صرف دولار',
    expense: '💸 مصاريف',
    capital_in: '🏦 إيداع رأس مال',
    withdrawal: '📤 سحب شريك',
    settlement: '📥 دخول أموال'
  };

  tbody.innerHTML = list.length === 0
    ? '<tr><td colspan="9" class="empty">لا توجد عمليات مسجلة بعد — أضف البوت في قروب تيليجرام "شراكة عمل" واكتب /start!</td></tr>'
    : list.map((e) => {
      const photoCell = e.photoFileId
        ? `<a href="/api/telegram/file/${encodeURIComponent(e.photoFileId)}" target="_blank" class="btn btn-sm btn-info">🖼️ عرض الدليل</a>`
        : '<span class="text-muted">—</span>';
      const statusCell = e.status === 'confirmed'
        ? `<span class="badge badge-green">✅ مؤكد (${esc(e.confirmedBy || 'الطرفين')})</span>`
        : `<span class="badge badge-amber">⏳ بانتظار موافقة الشريك</span>`;
      const actions = [];
      if (e.status !== 'confirmed') {
        actions.push(`<button class="btn btn-sm btn-primary" onclick="confirmPartnerLedger('${esc(e._id)}')">✅ موافق</button>`);
      }
      actions.push(`<button class="btn btn-sm btn-danger" onclick="deletePartnerLedger('${esc(e._id)}')">🗑️</button>`);
      return `<tr>
        <td class="text-muted">${fmtDate(e.createdAt)}</td>
        <td><b>${esc(e.partnerName)}</b></td>
        <td><span class="badge badge-blue">${typeLabels[e.type] || esc(e.type)}</span></td>
        <td><b>${fmtMoney(e.amountDzd)}</b></td>
        <td>${e.amountUsd > 0 ? `<b>${e.amountUsd} $</b>` : '-'}</td>
        <td>${esc(e.description)}</td>
        <td>${photoCell}</td>
        <td>${statusCell}</td>
        <td><div class="actions-cell">${actions.join('')}</div></td>
      </tr>`;
    }).join('');
}

function renderAll() {
  if (!state.dashboard) return;
  applyRolePermissions();
  renderStatus();
  renderOverview();
  renderStatsView();
  renderOrders();
  renderInventory();
  renderFinance();
  renderPartnerLedger();
  renderProductResearchSaved();
  renderSocialPublisher();
  renderWorkers();
  renderSettingsAndBlacklist();
}

function checkLiveChanges(prevDash, nextDash) {
  if (!prevDash || !nextDash) return;
  const prevMap = new Map((prevDash.shopifyOrders || []).map((o) => [String(o._id || o.id || o.shopifyOrderId || o.reference), o]));
  for (const o of (nextDash.shopifyOrders || [])) {
    const key = String(o._id || o.id || o.shopifyOrderId || o.reference);
    const old = prevMap.get(key);
    if (!old) {
      if (o.duplicateWarning) {
        sendLiveNotification(
          '🚨 تنبيه طلبية مكررة!',
          `${o.customerName || 'زبون'} عاود نفس الطلبية (${o.duplicateOf || o.phone})`,
          '/#orders',
          'order'
        );
      } else {
        sendLiveNotification(
          '🛒 طلبية جديدة!',
          `${o.customerName || 'زبون'} • ${(o.items || []).map((i) => i.name).join('، ') || ''} (${fmtMoney(o.totalAmount || o.total)})`,
          '/#orders',
          'order'
        );
      }
    } else {
      if (!old.duplicateWarning && o.duplicateWarning) {
        sendLiveNotification(
          '🚨 تنبيه طلبية مكررة!',
          `${o.customerName || 'زبون'} عاود نفس الطلبية (${o.duplicateOf || o.phone})`,
          '/#orders',
          'order'
        );
      }
      if (old.confirmationStatus !== o.confirmationStatus && (o.confirmationStatus === 'confirmed' || o.confirmationStatus === 'sent_to_dhd')) {
        sendLiveNotification(
          '✅ تم تأكيد طلبية!',
          `${o.customerName || 'زبون'} أكّد طلبيته (${o.shopifyOrderName || o.reference || ''})`,
          '/#orders',
          'confirm'
        );
      }
    }
  }
}

async function loadDashboard() {
  try {
    const prevDash = state.dashboard;
    state.dashboard = await api('/api/dashboard');
    renderAll();
    checkLiveChanges(prevDash, state.dashboard);
  } catch (e) {
    if (e.message !== 'مطلوب تسجيل الدخول') toast(e.message, true);
  }
}

async function loadWilayas() {
  try {
    const data = await api('/api/dhd/meta');
    state.wilayas = data.wilayas || [];
    const items = state.wilayas.length > 0
      ? state.wilayas.map((w) => `<option value="${w.wilaya_id}">${w.wilaya_id} - ${esc(w.wilaya_name)}</option>`)
      : ['<option value="16">16 - Alger</option>', '<option value="31">31 - Oran</option>', '<option value="25">25 - Constantine</option>', '<option value="19">19 - Sétif</option>', '<option value="17">17 - Djelfa</option>'];
    ['ordWilaya', 'editOrdWilaya'].forEach((id) => {
      const sel = document.getElementById(id);
      if (sel) {
        sel.innerHTML = items.join('');
        sel.value = '16';
      }
    });
  } catch (e) {}
}

async function handleInlineConfirmChoice(id, val, selEl) {
  if (!val) return;
  await shopifyAction(id, val);
  if (selEl) selEl.value = '';
}

async function updateOrderField(id, patch) {
  try {
    const res = await api(`/api/shopify-orders/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch)
    });
    toast(res.message || '✅ تم التحديث');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  }
}

function setScheduleTag(val) {
  const el = document.getElementById('editOrdSchedule');
  if (el) el.value = val;
}

function openEditOrderModal(id, focusField = '') {
  const o = (state.dashboard?.shopifyOrders || []).find((x) => String(x._id) === String(id));
  if (!o) return;
  document.getElementById('editOrdId').value = o._id;
  document.getElementById('editOrdTitle').textContent = o.shopifyOrderName || o.reference || '';
  document.getElementById('editOrdName').value = o.customerName || '';
  document.getElementById('editOrdPhone').value = o.phone || '';
  const wSel = document.getElementById('editOrdWilaya');
  if (wSel && o.wilayaId) wSel.value = String(o.wilayaId);
  document.getElementById('editOrdCommune').value = o.commune || '';
  document.getElementById('editOrdAddress').value = o.adresse || '';
  document.getElementById('editOrdStopDesk').value = o.stopDesk ? '1' : '0';
  document.getElementById('editOrdProduct').value = o.items?.[0]?.name || '';
  document.getElementById('editOrdQty').value = o.items?.[0]?.qty || 1;
  document.getElementById('editOrdTotal').value = o.totalAmount || 0;
  document.getElementById('editOrdTracking').value = o.dhdTracking || '';
  document.getElementById('editOrdConfirmStatus').value = o.confirmationStatus || 'pending_confirmation';
  document.getElementById('editOrdTrackStatus').value = o.trackingStatus || (o.confirmationStatus === 'sent_to_dhd' ? 'in_transit' : 'none');
  document.getElementById('editOrdSchedule').value = o.deliverySchedule || o.customStatusNote || '';
  openModal('editOrderModal');
  if (focusField) {
    setTimeout(() => document.getElementById(focusField)?.focus(), 60);
  }
}

function toggleAllOrdersSelection(checked) {
  document.querySelectorAll('.ord-select-cb').forEach((cb) => { cb.checked = checked; });
  updateBulkSelectionBar();
}

function updateBulkSelectionBar() {
  const checked = Array.from(document.querySelectorAll('.ord-select-cb:checked')).map((cb) => cb.value);
  const bar = document.getElementById('bulkOrdersBar');
  const cnt = document.getElementById('bulkSelectedCount');
  if (bar) bar.style.display = checked.length > 0 ? 'flex' : 'none';
  if (cnt) cnt.textContent = checked.length;
}

async function bulkShopifyAction(action, btn) {
  const ids = Array.from(document.querySelectorAll('.ord-select-cb:checked')).map((cb) => cb.value);
  if (ids.length === 0) return;
  if (action === 'bulk-cancel' && !confirm(`هل أنت متأكد من إلغاء ${ids.length} طلبية؟`)) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/shopify-orders/${action}`, {
      method: 'POST',
      body: JSON.stringify({ ids })
    });
    toast(res.message || '✅ تم التنفيذ');
    const allCb = document.getElementById('selectAllOrders');
    if (allCb) allCb.checked = false;
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openPartnerWithdrawalModal() {
  document.getElementById('capitalForm').reset();
  document.getElementById('capType').value = 'partner_withdrawal';
  document.getElementById('capPartnerField').style.display = 'block';
  openModal('capitalModal');
}

let currentWaChatOrder = null;
function openWaChatModal(id) {
  const o = (state.dashboard?.shopifyOrders || []).find((x) => String(x._id) === String(id));
  if (!o) return;
  currentWaChatOrder = o;
  document.getElementById('waChatOrderId').value = o._id;
  document.getElementById('waChatPhone').value = o.phone;
  document.getElementById('waChatTitle').textContent = `${o.customerName} (${o.phone})`;
  document.getElementById('waChatMsg').value = '';
  openModal('waChatModal');
}

function fillWaTemplate(kind) {
  const o = currentWaChatOrder;
  if (!o) return;
  const num = o.shopifyOrderName || o.reference || '';
  const tr = o.dhdTracking || 'قيد الإنشاء';
  const templates = {
    confirm: `مرحباً ${o.customerName} 👋\nتذكير بتأكيد طلبيتك رقم *${num}* من متجر BZ STORE.\nأرسل رقم *1* أو كلمة *نعم* لتأكيد الإرسال مع DHD Express! 💚`,
    tracking: `مرحباً ${o.customerName} 👋\nتم إرسال طلبيتك رقم *${num}* عبر شركة *DHD Express*.\n📦 رقم التتبع الخاص بك: *${tr}*\nشكراً لثقتك بنا! 💚`,
    desk: `مرحباً ${o.customerName} 👋\nطلبيتك رقم *${tr}* متوفرة حالياً في مكتب DHD Express بولاية *${o.wilaya}*.\nيرجى التوجه لاستلامها وشكراً! 💚`,
    address: `مرحباً ${o.customerName} 👋\nبخصوص طلبيتك رقم *${num}* (${o.wilaya} - ${o.commune})، يرجى تأكيد العنوان الدقيق لتسريع التوصيل مع الموزع! 💚`
  };
  document.getElementById('waChatMsg').value = templates[kind] || '';
}

let prImageData = { base64: '', mime: 'image/jpeg' };
let lastPrResult = null;

function previewPrImage(input) {
  const file = input.files?.[0];
  if (!file) return clearPrImage();
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 900;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const scale = Math.min(maxDim / width, maxDim / height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      prImageData = { base64: dataUrl, mime: 'image/jpeg' };
      const prev = document.getElementById('prImagePreview');
      const clr = document.getElementById('prClearImgBtn');
      if (prev) { prev.src = dataUrl; prev.style.display = 'inline-block'; }
      if (clr) clr.style.display = 'inline-block';
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
}

function clearPrImage() {
  prImageData = { base64: '', mime: 'image/jpeg' };
  const inp = document.getElementById('prImageInput');
  const prev = document.getElementById('prImagePreview');
  const clr = document.getElementById('prClearImgBtn');
  if (inp) inp.value = '';
  if (prev) { prev.src = ''; prev.style.display = 'none'; }
  if (clr) clr.style.display = 'none';
}

function renderProductResearchSaved() {
  const list = state.dashboard?.productResearch || [];
  const cnt = document.getElementById('prSavedCount');
  const tbody = document.getElementById('prSavedBody');
  if (cnt) cnt.textContent = list.length;
  if (!tbody) return;
  tbody.innerHTML = list.length === 0
    ? '<tr><td colspan="7" class="empty">لا توجد منتجات محفوظة بعد — ابحث عن أي منتج واضغط "حفظ في المنتجات الرابحة".</td></tr>'
    : list.map((p) => {
      const kw = encodeURIComponent((p.keywords && p.keywords[0]) || p.nameFr || p.nameAr || '');
      const adLibUrl = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=DZ&q=${kw}`;
      const st = p.status || 'studying';
      const pid = esc(p._id);
      return `<tr>
        <td><b>${esc(p.nameAr)}</b>${p.nameFr ? `<div class="text-muted" style="font-size:12px">${esc(p.nameFr)}</div>` : ''}</td>
        <td>
          <span class="badge badge-blue">${esc(p.category || 'عام')}</span>
          ${p.winScore ? `<div style="margin-top:4px"><span class="badge ${p.winScore >= 75 ? 'badge-green' : 'badge-amber'}">⭐ ${p.winScore}/100</span></div>` : ''}
        </td>
        <td><b class="text-green">${fmtMoney(p.recommendedPriceDzd)}</b><div class="text-warn" style="font-size:12px">تكلفة: ${fmtMoney(p.estimatedCostDzd)}</div></td>
        <td>
          <select class="input" style="padding:4px 6px;font-size:12px;min-width:130px" onchange="updatePrStatus('${pid}', this.value)">
            <option value="studying" ${st === 'studying' ? 'selected' : ''}>🔍 قيد الدراسة</option>
            <option value="testing" ${st === 'testing' ? 'selected' : ''}>🧪 قيد التجربة (Test)</option>
            <option value="winner" ${st === 'winner' ? 'selected' : ''}>🔥 منتج رابح (Winner)</option>
            <option value="rejected" ${st === 'rejected' ? 'selected' : ''}>❌ مرفوض</option>
          </select>
        </td>
        <td><a href="${adLibUrl}" target="_blank" class="btn btn-sm btn-info">🔎 Ad Library DZ</a></td>
        <td class="text-muted">${esc(p.savedBy || '-')}</td>
        <td><button class="btn btn-sm btn-danger" onclick="deletePrSaved('${pid}')">🗑️</button></td>
      </tr>`;
    }).join('');
}

function recalcPrProfitSim() {
  const cost = Number(document.getElementById('simCost')?.value) || 0;
  const price = Number(document.getElementById('simPrice')?.value) || 0;
  const deliv = Number(document.getElementById('simDelivery')?.value) || 0;
  const cpa = Number(document.getElementById('simCpa')?.value) || 0;
  const retPct = Math.min(95, Math.max(0, Number(document.getElementById('simRetour')?.value) || 0));
  const retFee = Number(document.getElementById('simRetourFee')?.value) || 0;
  const box = document.getElementById('prSimKpis');
  if (!box) return;

  const delivRate = (100 - retPct) / 100;
  const deliveredOrders100 = Math.round(100 * delivRate);
  const returnedOrders100 = 100 - deliveredOrders100;

  const revenue100 = deliveredOrders100 * price;
  const cogs100 = deliveredOrders100 * cost;
  const deliv100 = deliveredOrders100 * deliv;
  const ads100 = 100 * cpa;
  const ret100 = returnedOrders100 * retFee;
  const net100 = revenue100 - cogs100 - deliv100 - ads100 - ret100;
  const netPerDelivered = deliveredOrders100 > 0 ? Math.round(net100 / deliveredOrders100) : 0;
  const grossMarginPerUnit = price - cost - deliv;
  const maxCpa = Math.max(0, Math.round((grossMarginPerUnit * delivRate) - ((1 - delivRate) * retFee)));

  box.innerHTML = `
    <div class="kpi-card" style="--kpi-color:${net100 >= 0 ? '#22c55e' : '#ef4444'}">
      <div class="kpi-label"><span>صافي ربح 100 طلبية</span><span>🏆</span></div>
      <div class="kpi-value ${net100 >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(net100)}</div>
      <div class="kpi-sub">${deliveredOrders100} مسلّمة • ${returnedOrders100} روتور</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#38bdf8">
      <div class="kpi-label"><span>صافي الربح لكل طلبية مسلّمة</span><span>💵</span></div>
      <div class="kpi-value">${fmtMoney(netPerDelivered)}</div>
      <div class="kpi-sub">بعد الإعلان والتوصيل والروتور</div>
    </div>
    <div class="kpi-card" style="--kpi-color:#f59e0b">
      <div class="kpi-label"><span>أقصى CPA مسموح (نقطة التعادل)</span><span>🎯</span></div>
      <div class="kpi-value text-warn">${fmtMoney(maxCpa)}</div>
      <div class="kpi-sub">لا تتجاوز هذا السعر للإعلان للطلبية</div>
    </div>
  `;
}

function copyRawText(txt) {
  navigator.clipboard?.writeText(txt)
    .then(() => toast('✅ تم نسخ النص!'))
    .catch(() => toast('❌ تعذر النسخ', true));
}

async function addCurrentPrToInventory() {
  const a = lastPrResult?.analysis;
  if (!a) return;
  try {
    await api('/api/inventory', {
      method: 'POST',
      body: JSON.stringify({
        name: a.productNameAr || a.productNameFr || 'منتج جديد',
        shopifyMatch: [a.productNameAr, a.productNameFr, ...(a.keywords || []).slice(0, 2)].filter(Boolean).join(', '),
        costPrice: Number(document.getElementById('simCost')?.value || a.estimatedCostDzd) || 0,
        sellPrice: Number(document.getElementById('simPrice')?.value || a.recommendedPriceDzd) || 0,
        quantity: 0,
        lowStockThreshold: 5
      })
    });
    toast('🚀 تمت إضافة المنتج إلى مخزون المحل بنجاح!');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function updatePrStatus(id, status) {
  try {
    await api(`/api/product-research/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ status })
    });
    toast('✅ تم تحديث مرحلة المنتج');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function saveCurrentPrResult() {
  if (!lastPrResult?.analysis) return;
  const a = lastPrResult.analysis;
  try {
    await api('/api/product-research/save', {
      method: 'POST',
      body: JSON.stringify({
        nameAr: a.productNameAr,
        nameFr: a.productNameFr,
        category: a.category,
        winScore: a.winScore || 75,
        status: 'studying',
        recommendedPriceDzd: Number(document.getElementById('simPrice')?.value || a.recommendedPriceDzd) || 0,
        estimatedCostDzd: Number(document.getElementById('simCost')?.value || a.estimatedCostDzd) || 0,
        keywords: a.keywords,
        note: a.saturationNote
      })
    });
    toast('⭐ تم حفظ المنتج في خط الأنابيب');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function deletePrSaved(id) {
  try {
    await api(`/api/product-research/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم الحذف');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function testElevenVoice(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/voice/test', { method: 'POST', body: JSON.stringify({}) });
    toast(res.message || '🎙️ تم إرسال الفوكال التجريبي!');
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function confirmPartnerLedger(id) {
  try {
    await api(`/api/partner-ledger/${encodeURIComponent(id)}/confirm`, { method: 'POST' });
    toast('✅ تم تأكيد وتوثيق العملية');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function deletePartnerLedger(id) {
  if (!confirm('حذف هذه العملية من دفتر الشركاء؟')) return;
  try {
    await api(`/api/partner-ledger/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم الحذف');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function syncShopifyDraftsNow(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/shopify/draft-orders/sync', { method: 'POST' });
    toast(res.message || '📝 تم فحص طلبات Draft');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function syncGoogleSheetNow(btn) {
  const webhookUrl = document.getElementById('setGoogleSheetUrl')?.value.trim();
  const autoSync = Boolean(document.getElementById('setGoogleSheetAutoSync')?.checked);
  if (!webhookUrl) return toast('⚠️ أدخل رابط Google Apps Script Web App أولاً', true);
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/google-sheets/sync', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl, autoSync })
    });
    toast(`✅ تمت مزامنة ${res.ordersSynced || 0} طلبية و${res.inventorySynced || 0} منتج مع Google Sheet!`);
    await loadDashboard();
  } catch (e) {
    toast(`❌ تعذرت المزامنة: ${e.message}`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function copyAppsScriptCode() {
  const code = state.appsScriptTemplate || state.dashboard?.settings?.googleAppsScriptTemplate || '';
  if (!code) return toast('⚠️ انتظر تحميل الإعدادات', true);
  navigator.clipboard?.writeText(code)
    .then(() => toast('✅ تم نسخ كود Google Apps Script المتطور! الصقه في Google Sheet -> Extensions -> Apps Script'))
    .catch(() => toast('❌ تعذر النسخ التلقائي', true));
}

async function deleteStaffUser(id) {
  if (!confirm('حذف حساب هذا الموظف؟')) return;
  try {
    await api(`/api/staff/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم حذف الموظف');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

function openOrderHistoryModal(id) {
  const o = (state.dashboard?.shopifyOrders || []).find((x) => String(x._id) === String(id));
  if (!o) return;
  document.getElementById('histOrdTitle').textContent = `${o.shopifyOrderName || o.reference} — ${o.customerName}`;
  const hist = (o.history || []).slice().reverse();
  document.getElementById('histOrdBody').innerHTML = hist.length === 0
    ? '<div class="empty">لا يوجد سجل تغييرات لهذه الطلبية بعد.</div>'
    : hist.map((h) => `<div class="ledger-row"><span>${esc(h.event)}</span><span class="text-muted" style="font-size:12px">${fmtDate(h.at)}</span></div>`).join('');
  openModal('orderHistoryModal');
}

async function syncDhdNow(btn) {
  if (btn) btn.disabled = true;
  try {
    await api('/api/sync', { method: 'POST' });
    await loadDashboard();
    toast('✅ تم تحديث بيانات DHD Express');
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openNewOrderModal() {
  document.getElementById('orderForm').reset();
  if (document.getElementById('ordWilaya').options.length > 0) {
    document.getElementById('ordWilaya').value = '16';
  }
  document.getElementById('ordSendWa').checked = true;
  openModal('orderModal');
}

async function shopifyAction(id, action) {
  if (action === 'delete' && !confirm('هل أنت متأكد من حذف هذه الطلبية؟')) return;
  try {
    const res = await api(`/api/shopify-orders/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    toast(res.message || '✅ تم التنفيذ');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  }
}

function handleProdImageFile(input) {
  const file = input?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const max = 260;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const urlInp = document.getElementById('prodImageUrl');
      if (urlInp) urlInp.value = c.toDataURL('image/jpeg', 0.78);
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function openProductModal() {
  document.getElementById('productForm').reset();
  document.getElementById('prodId').value = '';
  const imgInp = document.getElementById('prodImageUrl');
  if (imgInp) imgInp.value = '';
  document.getElementById('productModalTitle').textContent = '+ إضافة منتج للمحل';
  openModal('productModal');
}

function editProduct(id) {
  const p = (state.dashboard?.inventory || []).find((x) => x._id === id);
  if (!p) return;
  document.getElementById('prodId').value = p._id;
  document.getElementById('prodName').value = p.name || '';
  document.getElementById('prodSku').value = p.sku || '';
  document.getElementById('prodMatch').value = p.shopifyMatch || '';
  const imgInp = document.getElementById('prodImageUrl');
  if (imgInp) imgInp.value = p.imageUrl || '';
  document.getElementById('prodCost').value = p.costPrice ?? 0;
  document.getElementById('prodSell').value = p.sellPrice ?? 0;
  document.getElementById('prodQty').value = p.quantity ?? 0;
  document.getElementById('prodThreshold').value = p.lowStockThreshold ?? 5;
  document.getElementById('productModalTitle').textContent = 'تعديل المنتج';
  openModal('productModal');
}

async function deleteProduct(id) {
  if (!confirm('حذف هذا المنتج من المخزون؟')) return;
  try {
    await api(`/api/inventory/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم حذف المنتج');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

function openMovementModal(id, name) {
  document.getElementById('movementForm').reset();
  document.getElementById('movProdId').value = id;
  document.getElementById('movProdName').textContent = name;
  openModal('movementModal');
}

function openExpenseModal() {
  document.getElementById('expenseForm').reset();
  document.getElementById('expDate').value = new Date().toISOString().slice(0, 10);
  openModal('expenseModal');
}

async function deleteExpense(id) {
  try {
    await api(`/api/expenses/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('تم حذف المصروف');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

function openCapitalModal() {
  document.getElementById('capitalForm').reset();
  openModal('capitalModal');
}

async function deleteCapital(id) {
  try {
    await api(`/api/capital/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('تم حذف الحركة');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

function openSettlementModal() {
  document.getElementById('settlementForm').reset();
  document.getElementById('stlDate').value = new Date().toISOString().slice(0, 10);
  openModal('settlementModal');
}

async function deleteSettlement(id) {
  try {
    await api(`/api/dhd-settlements/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('تم حذف الدفعة');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

function openAdModal() {
  document.getElementById('adCampaignForm').reset();
  document.getElementById('adDate').value = new Date().toISOString().slice(0, 10);
  openModal('adCampaignModal');
}

async function deleteAdCampaign(id) {
  try {
    await api(`/api/ad-campaigns/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('تم حذف الحملة');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function fetchMetaAdAccounts() {
  try {
    const res = await api('/api/meta-ads/accounts');
    const sel = document.getElementById('metaAccountsSelect');
    const accs = res.accounts || [];
    if (accs.length === 0) {
      toast('لم يتم العثور على حسابات إعلانية لهذا التوكن', true);
      return;
    }
    sel.innerHTML = accs.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.id)} - ${esc(a.currency)})</option>`).join('');
    sel.style.display = 'block';
    document.getElementById('setMetaAccountId').value = accs[0].id;
    toast(`✅ تم جلب ${accs.length} حساب إعلانات`);
  } catch (e) {
    toast(e.message, true);
  }
}

async function syncMetaAdsNow(btn) {
  if (btn) btn.disabled = true;
  try {
    const datePreset = document.getElementById('metaDatePreset')?.value || 'last_30d';
    const res = await api('/api/meta-ads/sync', {
      method: 'POST',
      body: JSON.stringify({ datePreset })
    });
    toast(`✅ تم سحب ${res.syncedCount} حملة من Meta Ads (${res.currency})`);
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function removeBlacklist(phone) {
  try {
    await api(`/api/blacklist/${encodeURIComponent(phone)}`, { method: 'DELETE' });
    toast('✅ تمت الإزالة من القائمة');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function sendAgentMsg(agent, presetText) {
  const input = document.getElementById(agent === 'accounting' ? 'accountingInput' : 'trackingInput');
  const chat = document.getElementById(agent === 'accounting' ? 'accountingChat' : 'trackingChat');
  const question = (presetText || input.value || '').trim();
  if (!question) return;
  if (!presetText) input.value = '';

  const uDiv = document.createElement('div');
  uDiv.className = 'msg user';
  uDiv.textContent = question;
  chat.appendChild(uDiv);

  const bDiv = document.createElement('div');
  bDiv.className = 'msg bot';
  bDiv.textContent = '⏳ جاري تحليل البيانات الحقيقية...';
  chat.appendChild(bDiv);
  chat.scrollTop = chat.scrollHeight;

  try {
    const res = await api(`/api/agents/${agent}`, {
      method: 'POST',
      body: JSON.stringify({ question, history: state.agentHistory[agent] })
    });
    bDiv.textContent = res.reply || 'لم يصل رد.';
    state.agentHistory[agent].push(
      { role: 'user', parts: [{ text: question }] },
      { role: 'model', parts: [{ text: res.reply || '' }] }
    );
    if (state.agentHistory[agent].length > 8) {
      state.agentHistory[agent].splice(0, state.agentHistory[agent].length - 8);
    }
  } catch (e) {
    bDiv.textContent = `❌ تعذر الرد: ${e.message}`;
  }
  chat.scrollTop = chat.scrollHeight;
}

// ===== Event Bindings =====
document.addEventListener('DOMContentLoaded', async () => {
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  const hash = window.location.hash.replace('#', '');
  if (hash && document.getElementById(`view-${hash}`)) switchView(hash);

  document.querySelectorAll('#shopifyFilterChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#shopifyFilterChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.shFilter = chip.dataset.shFilter;
      renderOrders();
    });
  });

  document.querySelectorAll('#postTrackFilterChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#postTrackFilterChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.ptFilter = chip.dataset.ptFilter;
      renderOrders();
    });
  });

  document.getElementById('shSearch')?.addEventListener('input', (e) => {
    state.shSearch = e.target.value;
    renderOrders();
  });

  document.getElementById('confSearch')?.addEventListener('input', (e) => {
    state.confSearch = e.target.value;
    renderOrders();
  });

  document.getElementById('editOrderForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editOrdId').value;
    const wSel = document.getElementById('editOrdWilaya');
    const wOpt = wSel?.options[wSel.selectedIndex];
    const wilayaName = wOpt ? wOpt.text.replace(/^\d+\s*-\s*/, '') : '';
    const patch = {
      customerName: document.getElementById('editOrdName').value.trim(),
      phone: document.getElementById('editOrdPhone').value.trim(),
      wilayaId: Number(wSel?.value) || 16,
      wilaya: wilayaName,
      commune: document.getElementById('editOrdCommune').value.trim(),
      adresse: document.getElementById('editOrdAddress').value.trim(),
      stopDesk: document.getElementById('editOrdStopDesk').value === '1',
      productName: document.getElementById('editOrdProduct').value.trim(),
      qty: Number(document.getElementById('editOrdQty').value) || 1,
      totalAmount: Number(document.getElementById('editOrdTotal').value) || 0,
      dhdTracking: document.getElementById('editOrdTracking').value.trim(),
      confirmationStatus: document.getElementById('editOrdConfirmStatus').value,
      trackingStatus: document.getElementById('editOrdTrackStatus').value,
      deliverySchedule: document.getElementById('editOrdSchedule').value.trim()
    };
    try {
      const res = await api(`/api/shopify-orders/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(patch)
      });
      closeModal('editOrderModal');
      toast(res.message || '✅ تم حفظ تعديلات الطلبية');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.querySelectorAll('#dhdFilterChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#dhdFilterChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.dhdFilter = chip.dataset.dhdFilter;
      renderOrders();
    });
  });

  document.getElementById('dhdSearch').addEventListener('input', (e) => {
    state.dhdSearch = e.target.value;
    renderOrders();
  });

  document.getElementById('invSearch').addEventListener('input', (e) => {
    state.invSearch = e.target.value;
    renderInventory();
  });

  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('loginError');
    errEl.textContent = '';
    const selActor = document.getElementById('loginActorName')?.value || 'زينو بوزكري';
    const emailOrUser = document.getElementById('loginEmailOrUser')?.value.trim() || '';
    const isStaffMode = selActor.startsWith('__staff');
    const chosenActor = isStaffMode ? (emailOrUser || 'موظف') : selActor;
    localStorage.setItem('bz_actor_name', chosenActor);
    try {
      const loginRes = await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({
          password: document.getElementById('loginPassword').value,
          username: isStaffMode ? emailOrUser : '',
          actorName: chosenActor
        })
      });
      if ((loginRes.role === 'confirm_only' || loginRes.role === 'tracking_only') && loginRes.name) {
        localStorage.setItem('bz_actor_name', loginRes.name);
      }
      sessionStorage.setItem('bz_entered', '1');
      document.getElementById('loginScreen').style.display = 'none';
      await loadWilayas();
      await loadDashboard();
      if (isStaffMode || new URLSearchParams(window.location.search).get('invite') === '1') {
        const desc = document.getElementById('staffWelcomeDesc');
        if (desc && loginRes.name) {
          desc.textContent = `مرحباً ${loginRes.name}! تم تسجيل دخولك بنجاح في BZ STORE. اضغط الزر أدناه لتحميل التطبيق على هاتفك.`;
        }
        openModal('staffAppDownloadModal');
      }
    } catch (err) {
      errEl.textContent = err.message;
    }
  });

  document.getElementById('orderForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const sel = document.getElementById('ordWilaya');
    const body = {
      customerName: document.getElementById('ordName').value,
      phone: document.getElementById('ordPhone').value,
      wilayaId: Number(sel.value),
      wilaya: sel.options[sel.selectedIndex]?.text || '',
      commune: document.getElementById('ordCommune').value,
      adresse: document.getElementById('ordAddress').value,
      productName: document.getElementById('ordProduct').value,
      qty: Number(document.getElementById('ordQty').value) || 1,
      totalAmount: Number(document.getElementById('ordTotal').value) || 0,
      stopDesk: document.getElementById('ordStopDesk').value === '1',
      note: document.getElementById('ordNote').value,
      sendWhatsApp: document.getElementById('ordSendWa').checked
    };
    try {
      const res = await api('/api/shopify-orders/manual', { method: 'POST', body: JSON.stringify(body) });
      closeModal('orderModal');
      toast(res.message || '✅ تم تسجيل الطلبية');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('productForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('prodId').value;
    const body = {
      name: document.getElementById('prodName').value,
      sku: document.getElementById('prodSku').value,
      shopifyMatch: document.getElementById('prodMatch').value,
      imageUrl: document.getElementById('prodImageUrl')?.value.trim() || '',
      costPrice: Number(document.getElementById('prodCost').value) || 0,
      sellPrice: Number(document.getElementById('prodSell').value) || 0,
      quantity: Number(document.getElementById('prodQty').value) || 0,
      lowStockThreshold: Number(document.getElementById('prodThreshold').value) || 5
    };
    try {
      if (id) await api(`/api/inventory/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/inventory', { method: 'POST', body: JSON.stringify(body) });
      closeModal('productModal');
      toast('✅ تم حفظ المنتج');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('movementForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('movProdId').value;
    try {
      await api(`/api/inventory/${encodeURIComponent(id)}/movement`, {
        method: 'POST',
        body: JSON.stringify({
          type: document.getElementById('movType').value,
          qty: Number(document.getElementById('movQty').value) || 0,
          note: document.getElementById('movNote').value
        })
      });
      closeModal('movementModal');
      toast('✅ تم تحديث الكمية');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('expenseForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/expenses', {
        method: 'POST',
        body: JSON.stringify({
          title: document.getElementById('expTitle').value,
          category: document.getElementById('expCategory').value,
          amount: Number(document.getElementById('expAmount').value) || 0,
          date: document.getElementById('expDate').value
        })
      });
      closeModal('expenseModal');
      toast('✅ تم تسجيل المصروف');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('capitalForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const capType = document.getElementById('capType').value;
      await api('/api/capital', {
        method: 'POST',
        body: JSON.stringify({
          type: capType,
          partner: capType === 'partner_withdrawal' ? document.getElementById('capPartner').value : '',
          amount: Number(document.getElementById('capAmount').value) || 0,
          note: document.getElementById('capNote').value
        })
      });
      closeModal('capitalModal');
      toast('✅ تم حفظ حركة الصندوق');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('waChatForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/whatsapp/send', {
        method: 'POST',
        body: JSON.stringify({
          orderId: document.getElementById('waChatOrderId').value,
          phone: document.getElementById('waChatPhone').value,
          message: document.getElementById('waChatMsg').value.trim()
        })
      });
      closeModal('waChatModal');
      toast('✅ تم إرسال رسالة الواتساب للزبون');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('settlementForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/dhd-settlements', {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(document.getElementById('stlAmount').value) || 0,
          date: document.getElementById('stlDate').value,
          reference: document.getElementById('stlRef').value,
          note: document.getElementById('stlNote').value
        })
      });
      closeModal('settlementModal');
      toast('✅ تم تسجيل دفعة DHD بنجاح');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('adCampaignForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/ad-campaigns', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('adName').value,
          platform: document.getElementById('adPlatform').value,
          productName: document.getElementById('adProduct').value || 'كل المتجر',
          spend: Number(document.getElementById('adSpend').value) || 0,
          date: document.getElementById('adDate').value
        })
      });
      closeModal('adCampaignModal');
      toast('✅ تم حفظ الحملة وحساب العائد');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const phones = document.getElementById('setAdminPhones').value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const body = {
      storeName: document.getElementById('setStoreName').value.trim(),
      storeUrl: document.getElementById('setStoreUrl').value.trim(),
      adminPhones: phones,
      lowStockThreshold: Number(document.getElementById('setLowStock').value) || 5,
      defaultWilayaFee: Number(document.getElementById('setDefaultFee').value) || 600,
      autoConfirmMessage: document.getElementById('setAutoConfirm').checked,
      autoSendToDhdOnConfirm: document.getElementById('setAutoDhd').checked,
      autoFollowUp: document.getElementById('setAutoFollowUp').checked,
      followUpDelayMinutes: Number(document.getElementById('setFollowUpDelay').value) || 120,
      partner1Name: document.getElementById('setPartner1Name').value.trim() || 'الشريك 1',
      partner1Share: Number(document.getElementById('setPartner1Share').value) || 50,
      partner2Name: document.getElementById('setPartner2Name').value.trim() || 'الشريك 2',
      partner2Share: Number(document.getElementById('setPartner2Share').value) || 50,
      googleSheetWebhookUrl: document.getElementById('setGoogleSheetUrl')?.value.trim() || '',
      googleSheetAutoSync: Boolean(document.getElementById('setGoogleSheetAutoSync')?.checked),
      shopifyStoreDomain: document.getElementById('setShopifyDomain')?.value.trim() || '',
      autoRecoverDrafts: Boolean(document.getElementById('setAutoRecoverDrafts')?.checked),
      elevenlabsVoiceId: document.getElementById('setElevenVoiceId')?.value.trim() || 'pNInz6obpgDQGcFmaJgB',
      autoVoiceTracking: Boolean(document.getElementById('setAutoVoiceTracking')?.checked),
      syncTelegramToFinance: document.getElementById('setSyncTgFinance') ? document.getElementById('setSyncTgFinance').checked : true,
      telegramNightlyHour: document.getElementById('setTgNightlyHour')?.value.trim() || '23:00',
      monthlyProfitGoal: Number(document.getElementById('setMonthlyGoal')?.value) || 100000,
      maxCampaignCpaAlert: Number(document.getElementById('setMaxCpaAlert')?.value) || 1200,
      maxReturnRateAlert: Number(document.getElementById('setMaxReturnAlert')?.value) || 30,
      workAlarmEnabled: document.getElementById('setWorkAlarmEnabled') ? document.getElementById('setWorkAlarmEnabled').checked : true,
      adminWorkAlarmTime: document.getElementById('setAdminAlarmTime')?.value.trim() || '09:00',
      staffWorkAlarmTime: document.getElementById('setStaffAlarmTime')?.value.trim() || '10:00',
      smtpUser: document.getElementById('setSmtpUser')?.value.trim() || '',
      commissionPerDelivered: Number(document.getElementById('setCommissionPerDelivered')?.value) || 0,
      vapiAssistantId: document.getElementById('setVapiAssistantId')?.value.trim() || '',
      vapiPhoneNumberId: document.getElementById('setVapiPhoneNumberId')?.value.trim() || ''
    };
    const vapiKey = document.getElementById('setVapiApiKey')?.value.trim();
    if (vapiKey) body.vapiApiKey = vapiKey;
    const smtpPass = document.getElementById('setSmtpPass')?.value.trim();
    if (smtpPass) body.smtpPass = smtpPass;
    const shAdm = document.getElementById('setShopifyAdminToken')?.value.trim();
    if (shAdm) body.shopifyAdminToken = shAdm;
    const tgTok = document.getElementById('setTelegramBotToken')?.value.trim();
    if (tgTok) body.telegramBotToken = tgTok;
    const elKey = document.getElementById('setElevenApiKey')?.value.trim();
    if (elKey) body.elevenlabsApiKey = elKey;
    const pin = document.getElementById('setPin').value.trim();
    if (pin) body.dashboardPin = pin;
    const metaTok = document.getElementById('setMetaAdsToken').value.trim();
    if (metaTok) body.metaAdsToken = metaTok;
    const metaPageTok = document.getElementById('setMetaPageToken')?.value.trim();
    if (metaPageTok) body.metaPageToken = metaPageTok;
    body.metaAutoReply = Boolean(document.getElementById('setMetaAutoReply')?.checked ?? true);
    body.metaAutoCommentReply = Boolean(document.getElementById('setMetaAutoCommentReply')?.checked ?? true);
    body.facebookPageId = document.getElementById('setFacebookPageId')?.value.trim() || '';
    body.instagramBusinessId = document.getElementById('setInstagramBusinessId')?.value.trim() || '';
    body.socialPublishTime = document.getElementById('setSocialPublishTime')?.value.trim() || '18:00';
    body.autoSocialPublish = Boolean(document.getElementById('setAutoSocialPublish')?.checked);
    body.metaAdAccountId = document.getElementById('setMetaAccountId').value.trim();
    body.metaCurrencyRate = Number(document.getElementById('setMetaRate').value) || 245;
    try {
      await api('/api/settings', { method: 'POST', body: JSON.stringify(body) });
      document.getElementById('setPin').value = '';
      document.getElementById('setMetaAdsToken').value = '';
      if (document.getElementById('setTelegramBotToken')) document.getElementById('setTelegramBotToken').value = '';
      if (document.getElementById('setElevenApiKey')) document.getElementById('setElevenApiKey').value = '';
      toast('✅ تم حفظ الإعدادات');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('productResearchForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = document.getElementById('prQueryInput').value.trim();
    const platform = document.getElementById('prPlatformSelect').value;
    if (!query && !prImageData.base64) {
      return toast('⚠️ اكتب اسم المنتج أو ارفع صورة له', true);
    }
    const btn = document.getElementById('prSearchBtn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ جاري التحليل والبحث في الجزائر...'; }
    try {
      const res = await api('/api/product-research/search', {
        method: 'POST',
        body: JSON.stringify({ query, imageBase64: prImageData.base64, imageMime: prImageData.mime, platform })
      });
      lastPrResult = res;
      document.getElementById('prResultsBox').style.display = 'block';

      const a = res.analysis || {};
      const score = Number(a.winScore) || 75;
      const scoreCls = score >= 80 ? 'text-green' : (score >= 60 ? 'text-warn' : 'text-red');
      document.getElementById('prAnalysisContent').innerHTML = `
        <div class="kpi-grid">
          <div class="kpi-card" style="--kpi-color:#38bdf8">
            <div class="kpi-label"><span>المنتج المكتشف</span><span>📦</span></div>
            <div class="kpi-value" style="font-size:18px">${esc(a.productNameAr || '-')}</div>
            <div class="kpi-sub">${esc(a.productNameFr || '')} • ${esc(a.category || '')}</div>
          </div>
          <div class="kpi-card" style="--kpi-color:#22c55e">
            <div class="kpi-label"><span>مؤشر نجاح المنتج في الجزائر</span><span>⭐</span></div>
            <div class="kpi-value ${scoreCls}">${score}/100</div>
            <div class="kpi-sub">الطلب: ${esc(a.demandLevel || '-')} • المنافسة: ${esc(a.competitionLevel || '-')}</div>
          </div>
          <div class="kpi-card" style="--kpi-color:#f59e0b">
            <div class="kpi-label"><span>تقييم السوق والروتور</span><span>🇩🇿</span></div>
            <div class="kpi-sub" style="font-size:13px;color:var(--text);line-height:1.5">${esc(a.saturationNote || '')}</div>
          </div>
        </div>
        <div style="margin-top:10px">
          <b>🎯 زوايا إعلانية مقترحة (Hooks بالدارجة):</b>
          <ul style="margin:6px 0 0;padding-right:20px;line-height:1.8">${(a.adAngles || []).map((ang) => `<li>${esc(ang)}</li>`).join('')}</ul>
        </div>
      `;

      // تحديث محاكي الربحية تلقائياً
      if (document.getElementById('simCost')) document.getElementById('simCost').value = Number(a.estimatedCostDzd) || 1500;
      if (document.getElementById('simPrice')) document.getElementById('simPrice').value = Number(a.recommendedPriceDzd) || 3500;
      recalcPrProfitSim();

      // حقيبة الإطلاق (نصوص إعلانية + استهداف + وصف شوبيفاي)
      const copies = Array.isArray(a.adCopies) ? a.adCopies : [];
      const tgt = a.targeting || {};
      const kitBox = document.getElementById('prCreativeKitBox');
      if (kitBox) {
        kitBox.innerHTML = `
          <div class="grid-2" style="margin-bottom:12px">
            ${copies.map((c, idx) => `
              <div class="panel" style="margin:0;background:rgba(15,23,42,0.5)">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                  <b>${esc(c.title || `نسخة ${idx + 1}`)}</b>
                  <button type="button" class="btn btn-sm btn-info" onclick="copyRawText(this.dataset.copy)" data-copy="${esc(c.text || '')}">📋 نسخ</button>
                </div>
                <div style="font-size:13px;line-height:1.65;white-space:pre-line">${esc(c.text || '')}</div>
              </div>
            `).join('')}
          </div>
          <div class="grid-2">
            <div class="panel" style="margin:0;background:rgba(15,23,42,0.5)">
              <b>🎯 الاستهداف المقترح (Meta Ads DZ):</b>
              <div style="margin-top:8px;font-size:13px;line-height:1.8">
                <div>👥 <b>العمر:</b> ${esc(tgt.age || '22 - 50')} | <b>الجنس:</b> ${esc(tgt.gender || 'الكل')}</div>
                <div>🏷️ <b>الاهتمامات:</b> ${(tgt.interests || []).map((it) => `<span class="badge badge-blue" style="margin:2px">${esc(it)}</span>`).join(' ')}</div>
              </div>
            </div>
            <div class="panel" style="margin:0;background:rgba(15,23,42,0.5)">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                <b>🛍️ وصف جاهز لصفحة Shopify:</b>
                <button type="button" class="btn btn-sm btn-info" onclick="copyRawText(this.dataset.copy)" data-copy="${esc(a.shopifyDescriptionAr || '')}">📋 نسخ</button>
              </div>
              <div style="font-size:13px;line-height:1.65">${esc(a.shopifyDescriptionAr || '')}</div>
            </div>
          </div>
        `;
      }

      const links = res.links || [];
      document.getElementById('prLinksGrid').innerHTML = `
        <table>
          <thead><tr><th>كلمة البحث</th><th>Ad Library (الكل)</th><th>إعلانات فيديو 🎥</th><th>FB Ads DZ</th><th>IG Ads DZ</th><th>Ouedkniss DZ</th><th>AliExpress / 1688</th></tr></thead>
          <tbody>
            ${links.map((l) => `<tr>
              <td><b>${esc(l.keyword)}</b></td>
              <td><a href="${esc(l.adLibraryAll)}" target="_blank" class="btn btn-sm btn-primary">📣 الكل</a></td>
              <td><a href="${esc(l.adLibraryVideo)}" target="_blank" class="btn btn-sm btn-warn">🎥 فيديو</a></td>
              <td><a href="${esc(l.adLibraryFb)}" target="_blank" class="btn btn-sm btn-info">📘 FB</a></td>
              <td><a href="${esc(l.adLibraryIg)}" target="_blank" class="btn btn-sm">📸 IG</a></td>
              <td><a href="${esc(l.ouedknissSearch)}" target="_blank" class="btn btn-sm">🇩🇿 واد كنيس</a></td>
              <td>
                <a href="${esc(l.aliexpressSearch)}" target="_blank" class="btn btn-sm">🛒 AliExpress</a>
                <a href="${esc(l.alibabaSearch)}" target="_blank" class="btn btn-sm">🏭 Alibaba</a>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      `;

      const lib = res.adLibrary || {};
      const libBox = document.getElementById('prAdLibraryBox');
      if (lib.available && Array.isArray(lib.ads) && lib.ads.length > 0) {
        libBox.innerHTML = `<div class="grid-2">${lib.ads.map((ad) => `
          <div class="panel" style="margin:0;background:rgba(15,23,42,0.55)">
            <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:6px;flex-wrap:wrap">
              <b>${esc(ad.pageName)}</b>
              <div style="display:flex;gap:4px">
                ${ad.isWinnerSignal ? `<span class="badge badge-green">🔥 شغال ${ad.runningDays} يوم</span>` : (ad.runningDays ? `<span class="badge badge-amber">${ad.runningDays} يوم</span>` : '')}
                <span class="badge badge-blue">${esc((ad.platforms || []).join(' + ') || 'Meta')}</span>
              </div>
            </div>
            <div class="text-muted" style="font-size:12px;margin-bottom:8px">الكلمة: ${esc(ad.matchedKeyword || '')} • بدأ: ${esc(String(ad.startedAt || '').slice(0, 10))}</div>
            <div style="font-size:13px;line-height:1.6;margin-bottom:10px">${esc((ad.body || ad.title || '').slice(0, 240))}</div>
            ${ad.snapshotUrl ? `<a href="${esc(ad.snapshotUrl)}" target="_blank" class="btn btn-sm btn-info">👁️ معاينة الإعلان الأصلي</a>` : ''}
          </div>
        `).join('')}</div>`;
      } else if (lib.available) {
        libBox.innerHTML = '<div class="empty">لم يُعثر على إعلانات مطابقة عبر API بهذه الكلمة — جرب روابط الكلمات البديلة بالأعلى.</div>';
      } else {
        libBox.innerHTML = `<div class="empty">${esc(lib.reason || 'استخدم روابط Ad Library المباشرة بالأعلى لعرض كل الإعلانات النشطة في الجزائر.')}</div>`;
      }
      toast('✅ تم التحليل وتجهيز روابط البحث في الجزائر!');
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🔎 تحليل وبحث في Ad Library و IG و FB (الجزائر)'; }
    }
  });

  document.getElementById('partnerLedgerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/partner-ledger', {
        method: 'POST',
        body: JSON.stringify({
          partnerKey: document.getElementById('plPartnerKey').value,
          type: document.getElementById('plType').value,
          amountDzd: Number(document.getElementById('plDzd').value) || 0,
          amountUsd: Number(document.getElementById('plUsd').value) || 0,
          description: document.getElementById('plDesc').value.trim()
        })
      });
      document.getElementById('partnerLedgerForm').reset();
      closeModal('partnerLedgerModal');
      toast('✅ تم توثيق العملية في دفتر الشركاء');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('staffForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/staff', {
        method: 'POST',
        body: JSON.stringify({
          username: document.getElementById('staffUsername').value.trim(),
          email: document.getElementById('staffEmail')?.value.trim() || '',
          phone: document.getElementById('staffPhone')?.value.trim() || '',
          password: document.getElementById('staffPassword').value.trim(),
          role: document.getElementById('staffRole').value
        })
      });
      document.getElementById('staffForm').reset();
      const box = document.getElementById('staffInviteResultBox');
      if (box && res.inviteUrl) {
        box.style.display = 'block';
        box.innerHTML = `
          <div><b>${res.emailSent ? '✅ تم إضافة الموظف وإرسال الإيميل تلقائياً!' : (res.waSent || res.smsSent ? '✅ تم إضافة الموظف وإرسال الدعوة له عبر الواتساب/SMS مباشرة!' : '✅ تم إضافة الموظف وتجهيز رابط الدعوة!')}</b></div>
          ${(res.waSent || res.smsSent) ? `<div class="text-green" style="font-size:12px;margin-top:4px">📲 تم الإرسال للموظف (${res.waSent ? 'واتساب ✅' : ''}${res.waSent && res.smsSent ? ' + ' : ''}${res.smsSent ? 'SMS ✅' : ''})</div>` : ''}
          ${!res.emailSent && res.emailError ? `<div class="text-red" style="font-size:12px;margin-top:4px">⚠️ ${esc(res.emailError)}</div>` : ''}
          <div style="font-size:12.5px;margin:6px 0">🔗 رابط الموظف (الدخول + تحميل التطبيق): <code dir="ltr">${esc(res.inviteUrl)}</code> • 🔑 الكود: <code dir="ltr">${esc(res.inviteCode)}</code></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm btn-primary" onclick="navigator.clipboard.writeText('${esc(res.inviteUrl)}\\nالإيميل: ${esc(res.user?.email || '')}\\nالكود: ${esc(res.inviteCode)}');toast('✅ تم نسخ الرابط والكود')">📋 نسخ الرابط والكود</button>
            ${res.mailtoUrl ? `<a href="${esc(res.mailtoUrl)}" class="btn btn-sm btn-info">📧 إرسال عبر تطبيق الإيميل</a>` : ''}
          </div>
        `;
      }
      toast(res.emailSent ? '✅ تم إضافة الموظف وإرسال الإيميل بنجاح' : '✅ تم إضافة حساب الموظف');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('workerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/workers', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('wrkName').value.trim(),
          phone: document.getElementById('wrkPhone').value.trim(),
          roleTitle: document.getElementById('wrkRole').value.trim(),
          dailyRate: Number(document.getElementById('wrkRate').value) || 0
        })
      });
      document.getElementById('workerForm').reset();
      toast('✅ تم تسجيل العامل بنجاح');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('workerLogForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/worker-logs', {
        method: 'POST',
        body: JSON.stringify({
          workerId: document.getElementById('wlogWorkerId').value,
          date: document.getElementById('wlogDate').value || new Date().toISOString().slice(0, 10),
          duration: document.getElementById('wlogDuration').value.trim(),
          amount: Number(document.getElementById('wlogAmount').value) || 0,
          paid: document.getElementById('wlogPaid').checked,
          note: document.getElementById('wlogNote').value.trim()
        })
      });
      document.getElementById('workerLogForm').reset();
      toast('✅ تم تسجيل اليومية والأجرة');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('workerMsgForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('wrkMsgBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/workers/message', {
        method: 'POST',
        body: JSON.stringify({
          workerId: document.getElementById('wrkMsgTarget').value,
          message: document.getElementById('wrkMsgText').value.trim()
        })
      });
      document.getElementById('wrkMsgText').value = '';
      toast(res.message || '✅ تم إرسال الرسالة للعمال');
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('supplierForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/suppliers', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('supName').value.trim(),
          productName: document.getElementById('supProduct').value.trim(),
          productId: document.getElementById('supProductId')?.value || '',
          qty: Number(document.getElementById('supQty')?.value) || 0,
          totalAmount: Number(document.getElementById('supTotal').value) || 0,
          paidAmount: Number(document.getElementById('supPaid').value) || 0,
          note: document.getElementById('supNote').value.trim()
        })
      });
      document.getElementById('supplierForm').reset();
      closeModal('supplierModal');
      toast(res.stockUpdated ? '✅ تم تسجيل الفاتورة وزيادة الكمية في المخزون تلقائياً!' : '✅ تم تسجيل فاتورة المورد');
      await loadDashboard();
    } catch (err) { toast(err.message, true); }
  });

  updateAlertBtnUI();
  const urlParams = new URLSearchParams(window.location.search);
  const invEmail = urlParams.get('email');
  if (urlParams.get('invite') === '1' || invEmail) {
    const sel = document.getElementById('loginActorName');
    if (sel) {
      sel.value = '__staff__';
      toggleStaffEmailField('__staff__');
    }
    const emailInp = document.getElementById('loginEmailOrUser');
    if (emailInp && invEmail) emailInp.value = invEmail;
    sessionStorage.removeItem('bz_entered');
    const ls = document.getElementById('loginScreen');
    if (ls) ls.style.display = 'grid';
  } else if (sessionStorage.getItem('bz_entered') === '1') {
    const ls = document.getElementById('loginScreen');
    if (ls) ls.style.display = 'none';
  }
  await loadWilayas();
  await loadDashboard();
  setInterval(() => {
    if (document.visibilityState === 'visible') loadDashboard();
  }, 20000);
  setInterval(checkDailyWorkAlarms, 15000);
  checkDailyWorkAlarms();
});

async function dispatchSmartAlertsNow(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/smart-alerts/dispatch', { method: 'POST', body: JSON.stringify({ force: true }) });
    toast(res.sent > 0 ? `✅ تم إرسال ${res.sent} تنبيه ذكي للواتساب` : (res.message || '✅ لا توجد تنبيهات ذكية جديدة'));
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function syncShopifyOrdersNow(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/shopify/orders/sync', { method: 'POST', body: JSON.stringify({}) });
    toast(res.message || '✅ تمت مزامنة طلبيات Shopify');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function cleanupTestOrdersNow(btn) {
  if (!confirm('هل تريد حذف جميع الطلبيات التجريبية (#BZ- أو test)؟')) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/shopify-orders/cleanup-test', { method: 'POST', body: JSON.stringify({}) });
    toast(res.message || `✅ تم حذف ${res.removed || 0} طلبية تجريبية`);
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function printSelectedOrders() {
  const ids = Array.from(document.querySelectorAll('.ord-select-cb:checked')).map((cb) => cb.value);
  const url = ids.length > 0 ? `/api/print/orders?ids=${encodeURIComponent(ids.join(','))}` : '/api/print/orders';
  window.open(url, '_blank');
}

function openSupplierModal() {
  const sel = document.getElementById('supProductId');
  if (sel) {
    const inv = state.dashboard?.inventory || [];
    sel.innerHTML = '<option value="">-- بدون ربط بالمخزون --</option>' +
      inv.map((p) => `<option value="${esc(p._id)}">${esc(p.name)} (الحالي: ${p.quantity})</option>`).join('');
  }
  openModal('supplierModal');
}

async function paySupplier(id, remaining) {
  const val = prompt(`كم دفعت للمورد؟ (المتبقي: ${remaining} دج)`, String(remaining));
  if (val === null) return;
  const amount = Number(val);
  if (!Number.isFinite(amount) || amount <= 0) return toast('⚠️ أدخل مبلغاً صحيحاً', true);
  try {
    await api(`/api/suppliers/${encodeURIComponent(id)}/pay`, {
      method: 'POST',
      body: JSON.stringify({ amount })
    });
    toast('✅ تم تسجيل الدفعة للمورد');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  }
}

async function deleteSupplier(id) {
  if (!confirm('حذف فاتورة هذا المورد؟')) return;
  try {
    await api(`/api/suppliers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('✅ تم حذف الفاتورة');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderWorkers() {
  const workers = state.dashboard?.workers || [];
  const logs = state.dashboard?.workerLogs || [];

  const kpis = document.getElementById('workersKpis');
  if (kpis) {
    const st = state.dashboard?.settings || {};
    const p1Name = st.partner1Name || 'زينو بوزكري';
    const p2Name = st.partner2Name || 'مصطفى إبراهيمي';
    const totalDue = logs.reduce((s, l) => s + (Number(l.amount) || 0), 0);
    const totalPaid = logs.filter((l) => l.paid).reduce((s, l) => s + (Number(l.amount) || 0), 0);
    const totalRem = Math.max(0, totalDue - totalPaid);
    const p1Paid = logs.filter((l) => l.paid && (l.paidByKey === 'partner1' || l.paidBy === p1Name)).reduce((s, l) => s + (Number(l.amount) || 0), 0);
    const p2Paid = logs.filter((l) => l.paid && (l.paidByKey === 'partner2' || l.paidBy === p2Name)).reduce((s, l) => s + (Number(l.amount) || 0), 0);
    kpis.innerHTML = `
      <div class="kpi-card" style="--kpi-color:#38bdf8"><div class="kpi-label"><span>عدد العمال</span><span>👷</span></div><div class="kpi-value">${workers.length}</div></div>
      <div class="kpi-card" style="--kpi-color:#a78bfa"><div class="kpi-label"><span>إجمالي الأجور المسجلة</span><span>📋</span></div><div class="kpi-value">${fmtMoney(totalDue)}</div></div>
      <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>الأجور المدفوعة للعمال</span><span>✅</span></div><div class="kpi-value text-green">${fmtMoney(totalPaid)}</div><div class="kpi-sub">${esc(p1Name)}: ${fmtMoney(p1Paid)} • ${esc(p2Name)}: ${fmtMoney(p2Paid)}</div></div>
      <div class="kpi-card" style="--kpi-color:#f59e0b"><div class="kpi-label"><span>مستحقات متبقية</span><span>⏳</span></div><div class="kpi-value text-warn">${fmtMoney(totalRem)}</div></div>
    `;
  }

  const wSel = document.getElementById('wlogWorkerId');
  const mSel = document.getElementById('wrkMsgTarget');
  if (wSel) {
    const prev = wSel.value;
    wSel.innerHTML = workers.length === 0
      ? '<option value="">أضف عاملاً أولاً</option>'
      : workers.map((w) => `<option value="${esc(w._id)}">${esc(w.name)} (${esc(w.phone)})</option>`).join('');
    if (prev && workers.some((w) => w._id === prev)) wSel.value = prev;
  }
  if (mSel) {
    const prevM = mSel.value || 'all';
    mSel.innerHTML = `<option value="all">📢 جميع العمال (${workers.length})</option>` + workers.map((w) => `<option value="${esc(w._id)}">👤 ${esc(w.name)} (${esc(w.phone)})</option>`).join('');
    mSel.value = prevM;
  }
  const dInp = document.getElementById('wlogDate');
  if (dInp && !dInp.value) dInp.value = new Date().toISOString().slice(0, 10);

  const wBody = document.getElementById('workersBody');
  if (wBody) {
    wBody.innerHTML = workers.length === 0
      ? '<tr><td colspan="5" class="empty">لا يوجد عمال مسجلون بعد.</td></tr>'
      : workers.map((w) => `<tr>
        <td><b>${esc(w.name)}</b></td>
        <td dir="ltr" style="text-align:right">${esc(w.phone)}</td>
        <td>${esc(w.roleTitle || 'عامل')}</td>
        <td>${fmtMoney(w.dailyRate || 0)}</td>
        <td><button class="btn btn-sm btn-danger" onclick="deleteWorker('${esc(w._id)}')">🗑️</button></td>
      </tr>`).join('');
  }

  const lBody = document.getElementById('workerLogsBody');
  if (lBody) {
    lBody.innerHTML = logs.length === 0
      ? '<tr><td colspan="7" class="empty">لا توجد يوميات مسجلة بعد.</td></tr>'
      : logs.map((l) => `<tr>
        <td class="text-muted">${esc(l.date || '')}</td>
        <td><b>${esc(l.workerName)}</b></td>
        <td>${esc(l.duration)}</td>
        <td><b>${fmtMoney(l.amount)}</b></td>
        <td>${l.paid ? `<span class="badge badge-green">✅ مدفوع</span>${l.paidBy ? `<div class="text-muted" style="font-size:11px;margin-top:3px">👤 خلّصها: <b>${esc(l.paidBy)}</b></div>` : ''}` : '<span class="badge badge-amber">⏳ غير مدفوع</span>'}</td>
        <td>${esc(l.note || '-')}</td>
        <td><div class="actions-cell">
          <button class="btn btn-sm ${l.paid ? '' : 'btn-primary'}" onclick="toggleWorkerLogPaid('${esc(l._id)}')">${l.paid ? 'إلغاء الدفع' : '💵 دفع'}</button>
          <button class="btn btn-sm btn-danger" onclick="deleteWorkerLog('${esc(l._id)}')">🗑️</button>
        </div></td>
      </tr>`).join('');
  }

  const kpiBody = document.getElementById('staffKpisBody');
  if (kpiBody) {
    const kList = state.dashboard?.summary?.staffKpis || [];
    kpiBody.innerHTML = kList.length === 0
      ? '<tr><td colspan="6" class="empty">لا توجد طلبيات مؤكدة لحساب العمولات بعد.</td></tr>'
      : kList.map((k) => `<tr>
        <td><b>${esc(k.name)}</b></td>
        <td>${k.confirmed}</td>
        <td class="text-green"><b>${k.delivered}</b></td>
        <td class="text-red">${k.returned}</td>
        <td><span class="badge ${k.deliveryRate >= 70 ? 'badge-green' : 'badge-amber'}">${k.deliveryRate}%</span></td>
        <td><b class="text-green">${fmtMoney(k.commissionDzd)}</b></td>
      </tr>`).join('');
  }
}

async function toggleWorkerLogPaid(id) {
  try {
    await api(`/api/worker-logs/${encodeURIComponent(id)}/toggle-paid`, { method: 'POST' });
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function deleteWorker(id) {
  if (!confirm('حذف هذا العامل؟')) return;
  try {
    await api(`/api/workers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم حذف العامل');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function deleteWorkerLog(id) {
  if (!confirm('حذف هذه اليومية؟')) return;
  try {
    await api(`/api/worker-logs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم حذف السجل');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function notifyReturnResell(returnTracking, candidateId, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/return-resell/notify', {
      method: 'POST',
      body: JSON.stringify({ returnTracking, candidateId })
    });
    toast(res.message || '✅ تم إرسال إشعار التوجيه السريع');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function toggleStaffEmailField(val) {
  const wrap = document.getElementById('loginEmailWrap');
  if (wrap) wrap.style.display = String(val || '').startsWith('__staff') ? 'flex' : 'none';
}

function generateRandomStaffCode() {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const inp = document.getElementById('staffPassword');
  if (inp) inp.value = code;
  toast(`🎲 تم توليد كود الدخول: ${code}`);
}

function recalcDhdProfitSplit() {
  const box = document.getElementById('calcProfitSplitPreview');
  if (!box) return;
  const st = state.dashboard?.settings || {};
  const p1Name = st.partner1Name || 'زينو بوزكري';
  const p2Name = st.partner2Name || 'مصطفى إبراهيمي';
  const p1Share = Number(st.partner1Share ?? 50);
  const p2Share = Number(st.partner2Share ?? 50);

  const dhdFee = Number(document.getElementById('calcDhdFee')?.value) || 0;
  const prodCost = Number(document.getElementById('calcProdCost')?.value) || 0;
  const totalSales = Number(document.getElementById('calcTotalSales')?.value) || 0;
  const totalCost = dhdFee + prodCost;
  const profit = totalSales - totalCost;
  const p1Amount = Math.round(profit * (p1Share / 100));
  const p2Amount = Math.round(profit * (p2Share / 100));

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px">
      <span>📦 مجموع التكلفة (DHD + المنتج): <b>${totalCost.toLocaleString()}</b></span>
      <span>🏆 الفائدة الصافية: <b class="${profit >= 0 ? 'text-green' : 'text-red'}" style="font-size:16px">${profit.toLocaleString()}</b></span>
    </div>
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;border-top:1px dashed var(--border);padding-top:8px">
      <span>👤 حصة <b>${esc(p1Name)}</b> (${p1Share}%): <b class="text-green">${p1Amount.toLocaleString()}</b></span>
      <span>👤 حصة <b>${esc(p2Name)}</b> (${p2Share}%): <b class="text-green">${p2Amount.toLocaleString()}</b></span>
    </div>
  `;
}

async function addProfitSplitToFinance(btn) {
  const dhdFee = Number(document.getElementById('calcDhdFee')?.value) || 0;
  const prodCost = Number(document.getElementById('calcProdCost')?.value) || 0;
  const totalSales = Number(document.getElementById('calcTotalSales')?.value) || 0;
  const profit = totalSales - (dhdFee + prodCost);
  if (profit <= 0) return toast('⚠️ الفائدة يجب أن تكون أكبر من 0', true);
  const note = document.getElementById('calcProfitNote')?.value.trim() || 'فائدة صافية';
  if (btn) btn.disabled = true;
  try {
    await api('/api/capital', {
      method: 'POST',
      body: JSON.stringify({
        type: 'cod_collected',
        amount: profit,
        note: `${note} (المبيعات ${totalSales.toLocaleString()} − DHD ${dhdFee.toLocaleString()} − المنتج ${prodCost.toLocaleString()})`
      })
    });
    toast(`✅ تم إدخال الفائدة (${profit.toLocaleString()}) وتقسيمها تلقائياً بين الشريكين!`);
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function toggleLoginPassword() {
  const inp = document.getElementById('loginPassword');
  if (!inp) return;
  inp.type = inp.type === 'password' ? 'text' : 'password';
}

async function lockDashboardScreen() {
  sessionStorage.removeItem('bz_entered');
  try { await fetch('/api/logout', { method: 'POST' }); } catch (e) {}
  const pw = document.getElementById('loginPassword');
  if (pw) pw.value = '';
  const ls = document.getElementById('loginScreen');
  if (ls) ls.style.display = 'grid';
}

function renderSocialPublisher() {
  const st = state.dashboard?.settings || {};
  const inv = state.dashboard?.inventory || [];
  const posts = state.dashboard?.socialPosts || [];

  const bar = document.getElementById('socialStatusBar');
  if (bar) {
    const hasToken = state.dashboard?.status?.metaConfigured;
    bar.className = `alert-banner ${hasToken && st.facebookPageId ? 'success' : ''}`;
    bar.innerHTML = `
      <span>📘 فيسبوك: <b>${esc(st.facebookPageId || 'غير مربوط')}</b> • 📸 إنستغرام: <b>${esc(st.instagramBusinessId || 'غير مربوط')}</b> • ⏰ النشر اليومي: <b>${st.autoSocialPublish ? `مفعّل (${esc(st.socialPublishTime || '18:00')})` : 'متوقف (فعّله من الإعدادات)'}</b></span>
    `;
  }

  const sel = document.getElementById('socProdSelect');
  if (sel) {
    const prev = sel.value;
    sel.innerHTML = '<option value="">-- اختر منتجاً من المخزون --</option>' +
      inv.map((p) => `<option value="${esc(p._id)}">${esc(p.name)} (${fmtMoney(p.sellPrice || 0)})</option>`).join('');
    if (prev) sel.value = prev;
  }

  const cnt = document.getElementById('socialPostsCount');
  if (cnt) cnt.textContent = posts.length;

  const tbody = document.getElementById('socialPostsBody');
  if (tbody) {
    tbody.innerHTML = posts.length === 0
      ? '<tr><td colspan="4" class="empty">لا توجد منشورات بعد — أنشئ منشوراً جديداً للنشر الآن أو يومياً.</td></tr>'
      : posts.map((p) => {
        const stBadge = p.status === 'published'
          ? '<span class="badge badge-green">✅ منشور</span>'
          : (p.status === 'failed' ? '<span class="badge badge-red">❌ تعذر</span>' : '<span class="badge badge-amber">📅 مجدول يومياً</span>');
        const plats = `${p.publishFacebook ? '📘 FB ' : ''}${p.publishInstagram ? '📸 IG' : ''}`;
        return `<tr>
          <td><b>${esc(p.productName)}</b><div class="text-muted" style="font-size:11.5px">${esc(String(p.caption || '').slice(0, 60))}...</div>${p.error ? `<div class="text-red" style="font-size:11px">${esc(p.error)}</div>` : ''}</td>
          <td>${plats}</td>
          <td>${stBadge}${p.publishedAt ? `<div class="text-muted" style="font-size:11px">${fmtDate(p.publishedAt)}</div>` : ''}</td>
          <td><div class="actions-cell">
            <button class="btn btn-sm btn-primary" onclick="publishQueuedSocialPost('${esc(p._id)}', this)">🚀 نشر</button>
            <button class="btn btn-sm btn-danger" onclick="deleteSocialPost('${esc(p._id)}')">🗑️</button>
          </div></td>
        </tr>`;
      }).join('');
  }

  const revs = state.dashboard?.customerReviews || [];
  const revCnt = document.getElementById('reviewsCount');
  if (revCnt) revCnt.textContent = revs.length;
  const revGrid = document.getElementById('reviewsGrid');
  if (revGrid) {
    revGrid.innerHTML = revs.length === 0
      ? '<div class="empty" style="grid-column:1/-1">ستظهر هنا آراء وصور الزبائن الـ 5 نجوم بمجرد ردهم على رسالة التقييم بعد التسليم.</div>'
      : revs.map((r) => `
        <div class="panel" style="margin:0;background:rgba(15,23,42,0.55)">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
            <b>⭐ ${esc(r.customerName)}</b>
            <button class="btn btn-sm btn-danger" onclick="deleteReview('${esc(r._id)}')">🗑️</button>
          </div>
          <div class="text-muted" style="font-size:11.5px;margin-bottom:6px">${esc(r.tracking || '')} • ${fmtDate(r.createdAt)}</div>
          <div style="font-size:13px;line-height:1.6;margin-bottom:8px">"${esc(r.comment)}"</div>
          ${r.imageDataUrl ? `<img src="${esc(r.imageDataUrl)}" style="max-width:100%;max-height:160px;border-radius:8px;margin-bottom:8px">` : ''}
          <button type="button" class="btn btn-sm btn-info" onclick="useReviewInSocialPost('${esc(r.customerName)}', this.dataset.txt)" data-txt="${esc(r.comment)}">📲 استخدام في منشور FB/IG</button>
        </div>
      `).join('');
  }
}

function useReviewInSocialPost(name, txt) {
  document.getElementById('socCaption').value = `⭐ رأي زبوننا الكريم (${name}):\n"${txt}"\n\nشكراً على ثقتكم في BZ STORE! 💚\nللطلب تواصلوا معنا في الخاص 📩`;
  toast('✨ تم نسخ رأي الزبون في محرر المنشور');
}

async function deleteReview(id) {
  try {
    await api(`/api/reviews/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

async function closeCurrentMonthNow(btn) {
  const m = new Date().toISOString().slice(0, 7);
  if (!confirm(`اعتماد وإقفال حسابات شهر ${m} بين الشريكين؟`)) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/finance/monthly-closing', { method: 'POST', body: JSON.stringify({ month: m }) });
    toast(res.message || '✅ تم إقفال الشهر');
    if (res.closing?._id) window.open(`/api/print/monthly-closing?id=${encodeURIComponent(res.closing._id)}`, '_blank');
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function requestOrderGps(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/shopify-orders/${encodeURIComponent(id)}/request-gps`, { method: 'POST' });
    toast(res.message || '📍 تم إرسال رابط GPS للزبون');
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function triggerAiVoiceCall(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/shopify-orders/${encodeURIComponent(id)}/ai-call`, { method: 'POST' });
    toast(res.message || '📞 تم إطلاق المكالمة الصوتية');
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function fillSocialFromInventory(id) {
  const p = (state.dashboard?.inventory || []).find((x) => x._id === id);
  if (!p) return;
  document.getElementById('socProdName').value = p.name || '';
  document.getElementById('socProdPrice').value = p.sellPrice || 0;
  if (p.imageUrl) document.getElementById('socImageUrl').value = p.imageUrl;
}

async function detectSocialPagesNow(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/social/detect-pages', { method: 'POST', body: JSON.stringify({}) });
    toast(`✅ تم الربط: ${res.facebookPageName || res.facebookPageId}${res.instagramUsername ? ` + IG: @${res.instagramUsername}` : ''}`);
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function uploadSocialImage(input) {
  const file = input?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const res = await api('/api/social/upload-image', {
        method: 'POST',
        body: JSON.stringify({ dataUrl: reader.result })
      });
      document.getElementById('socImageUrl').value = res.imageUrl;
      toast('✅ تم رفع صورة المنتج بنجاح');
    } catch (e) {
      toast(e.message, true);
    }
  };
  reader.readAsDataURL(file);
}

async function generateSocialCaptionNow(btn) {
  const productName = document.getElementById('socProdName').value.trim();
  const priceDzd = Number(document.getElementById('socProdPrice').value) || 0;
  if (!productName) return toast('⚠️ اكتب اسم المنتج أولاً', true);
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/social/generate-caption', {
      method: 'POST',
      body: JSON.stringify({ productName, priceDzd })
    });
    document.getElementById('socCaption').value = res.caption || '';
    toast('✨ تم توليد الوصف التسويقي بالدارجة');
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function submitSocialPost(publishNow, btn) {
  const productName = document.getElementById('socProdName').value.trim();
  const priceDzd = Number(document.getElementById('socProdPrice').value) || 0;
  const imageUrl = document.getElementById('socImageUrl').value.trim();
  const caption = document.getElementById('socCaption').value.trim();
  const publishFacebook = document.getElementById('socPubFb').checked;
  const publishInstagram = document.getElementById('socPubIg').checked;
  if (!productName || !caption) return toast('⚠️ اكتب اسم المنتج ونص المنشور', true);
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/social/posts', {
      method: 'POST',
      body: JSON.stringify({ productName, priceDzd, imageUrl, caption, publishFacebook, publishInstagram, publishNow })
    });
    toast(res.message || '✅ تم بنجاح', !res.ok);
    if (res.ok) document.getElementById('socialPostForm').reset();
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function publishQueuedSocialPost(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/social/posts/${encodeURIComponent(id)}/publish`, { method: 'POST', body: JSON.stringify({}) });
    toast(res.message || '✅ تم النشر', !res.ok);
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteSocialPost(id) {
  if (!confirm('حذف هذا المنشور؟')) return;
  try {
    await api(`/api/social/posts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('🗑️ تم الحذف');
    await loadDashboard();
  } catch (e) { toast(e.message, true); }
}

let workAlarmInterval = null;

function playAlarmChime() {
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const seq = [880, 1174.66, 880, 1318.51];
    const now = ctx.currentTime;
    seq.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + i * 0.14);
      gain.gain.setValueAtTime(0.001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.32, now + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.28);
    });
  } catch (e) {}
}

function triggerWorkAlarm(title, body, timeLabel) {
  const titleEl = document.getElementById('workAlarmTitle');
  const bodyEl = document.getElementById('workAlarmBody');
  const badgeEl = document.getElementById('workAlarmTimeBadge');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.textContent = body;
  if (badgeEl) badgeEl.textContent = timeLabel;

  openModal('workAlarmModal');
  playAlarmChime();
  if (workAlarmInterval) clearInterval(workAlarmInterval);
  let rings = 0;
  workAlarmInterval = setInterval(() => {
    rings++;
    if (rings >= 25) {
      stopWorkAlarm();
      return;
    }
    playAlarmChime();
  }, 2200);

  try { if (navigator.vibrate) navigator.vibrate([300, 120, 300, 120, 300]); } catch (e) {}
  sendLiveNotification(title, body, '/#orders', 'confirm');
}

function stopWorkAlarm() {
  if (workAlarmInterval) {
    clearInterval(workAlarmInterval);
    workAlarmInterval = null;
  }
  closeModal('workAlarmModal');
}

function testWorkAlarmNow() {
  const st = state.dashboard?.settings || {};
  const role = state.dashboard?.userRole || 'admin';
  if (role === 'admin') {
    triggerWorkAlarm('⏰ منبه الأدمن والشريك — BZ STORE', 'تجربة المنبه! يتم تنبيه الأدمن والشريك يومياً على 09:00 صباحاً، وبدء العمل للعمال والموظفين على 10:00 صباحاً.', `${st.adminWorkAlarmTime || '09:00'} / ${st.staffWorkAlarmTime || '10:00'}`);
  } else {
    triggerWorkAlarm('🔔 منبه بدء العمل — BZ STORE', 'تم بدء العمل حالاً! بالتوفيق في تأكيد ومتابعة الطلبيات.', `${st.staffWorkAlarmTime || '10:00'} صباحاً`);
  }
}

function renderDailyStatsBox(stats, customLabel = '') {
  const box = document.getElementById('dailyStatsBox');
  if (!box) return;
  if (!stats) {
    box.innerHTML = '<div class="empty">جاري تحميل إحصائيات اليوم...</div>';
    return;
  }
  const ordersHtml = (stats.orders || []).length === 0
    ? '<div class="text-muted" style="font-size:12.5px;margin-top:8px">لا توجد طلبيات مسجلة في هذا التاريخ (العداد يتصفر تلقائياً على 12:00 ليلاً).</div>'
    : `<div class="table-wrap" style="margin-top:10px;max-height:220px;overflow:auto"><table><thead><tr><th>التتبع</th><th>الزبون</th><th>الولاية</th><th>المبلغ</th><th>الحالة</th></tr></thead><tbody>${stats.orders.map((o) => `<tr><td><code>${esc(o.tracking)}</code></td><td>${esc(o.client)}</td><td>${esc(o.wilaya)}</td><td>${fmtMoney(o.amount)}</td><td><span class="badge badge-${esc(o.color || 'blue')}">${esc(o.status)}</span></td></tr>`).join('')}</tbody></table></div>`;

  box.innerHTML = `
    <div style="font-size:12.5px;color:var(--muted);margin-bottom:8px">📅 التاريخ المعروض: <b style="color:#fff">${esc(customLabel || stats.date)}</b></div>
    <div class="kpi-grid">
      <div class="kpi-card" style="--kpi-color:#38bdf8"><div class="kpi-label"><span>شحال بعثنا (شحن DHD)</span><span>🚚</span></div><div class="kpi-value">${stats.shippedCount || 0}</div></div>
      <div class="kpi-card" style="--kpi-color:#a78bfa"><div class="kpi-label"><span>التوصيلات الجارية</span><span>🚗</span></div><div class="kpi-value">${stats.inDeliveryCount || 0}</div></div>
      <div class="kpi-card" style="--kpi-color:#22c55e"><div class="kpi-label"><span>شحال ليفرينا (تم التسليم)</span><span>✅</span></div><div class="kpi-value text-green">${stats.deliveredCount || 0}</div><div class="kpi-sub">${fmtMoney(stats.deliveredRevenue || 0)}</div></div>
      <div class="kpi-card" style="--kpi-color:#ef4444"><div class="kpi-label"><span>شحال روتور / ملغاة</span><span>🚨</span></div><div class="kpi-value text-red">${stats.returnedCount || 0}</div></div>
    </div>
    ${ordersHtml}
  `;
}

async function loadStatsForDate(dateStr) {
  if (!dateStr) return;
  const picker = document.getElementById('historyDatePicker');
  if (picker) picker.value = dateStr;
  try {
    const res = await api(`/api/stats/by-date?date=${encodeURIComponent(dateStr)}`);
    if (res.stats) renderDailyStatsBox(res.stats, dateStr === '2026-05-16' ? '16 ماي (2026-05-16)' : dateStr);
  } catch (e) {
    toast(e.message, true);
  }
}

function checkDailyWorkAlarms() {
  const st = state.dashboard?.settings;
  if (!st || st.workAlarmEnabled === false) return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const today = now.toISOString().slice(0, 10);
  const role = state.dashboard?.userRole || 'admin';
  const adminTime = st.adminWorkAlarmTime || '09:00';
  const staffTime = st.staffWorkAlarmTime || '10:00';

  if (role === 'admin' && hhmm === adminTime) {
    const k = `bz_alarm_${today}_admin_${adminTime}`;
    if (!localStorage.getItem(k)) {
      localStorage.setItem(k, '1');
      triggerWorkAlarm(
        '⏰ منبه العمل اليومي (الأدمن والشريك)',
        `صباح الخير ${st.partner1Name || 'زينو'} و${st.partner2Name || 'مصطفى'}! حان وقت التحضير ومتابعة العمل في BZ STORE.`,
        `${adminTime} صباحاً`
      );
    }
  }

  if (hhmm === staffTime) {
    const k = `bz_alarm_${today}_staff_${staffTime}`;
    if (!localStorage.getItem(k)) {
      localStorage.setItem(k, '1');
      triggerWorkAlarm(
        '🔔 تم بدء العمل حالاً!',
        'الساعة الآن 10:00 صباحاً — حان وقت بدء العمل لجميع العمال وموظفي تأكيد وتتبع الطلبيات في BZ STORE. بالتوفيق للجميع! 💪',
        `${staffTime} صباحاً`
      );
    }
  }
}

async function markReturnResellDone(returnTracking, candidateId, btn) {
  if (!confirm(`تأكيد تحويل طرد الروتور ${returnTracking} لهذا الزبون؟`)) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/return-resell/mark-done', {
      method: 'POST',
      body: JSON.stringify({ returnTracking, candidateId })
    });
    toast(res.message || '✅ تم تحويل الطرد بنجاح');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function sendSaturdayApologyNow(btn) {
  if (!confirm('إرسال رسالة اعتذار عن التأخر في استلام الطلبيات (والاستلام يوم السبت إن شاء الله) لأول 10 طلبيات DHD؟')) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/dhd/saturday-apology', {
      method: 'POST',
      body: JSON.stringify({ limit: 10 })
    });
    toast(res.message || '✅ تم الإرسال بنجاح');
    await loadDashboard();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function setStatsPeriod(period, btn) {
  state.statsPeriod = period;
  if (period !== 'custom') {
    state.statsCustomDate = '';
    const pk = document.getElementById('statsDatePicker');
    if (pk) pk.value = '';
  }
  document.querySelectorAll('#statsPeriodChips .chip').forEach((c) => c.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderStatsView();
}

function setStatsCustomDate(val) {
  if (!val) return setStatsPeriod('month', document.querySelector('#statsPeriodChips [data-stats-period="month"]'));
  state.statsPeriod = 'custom';
  state.statsCustomDate = val;
  document.querySelectorAll('#statsPeriodChips .chip').forEach((c) => c.classList.remove('active'));
  renderStatsView();
}

function inStatsPeriod(dtStr, period) {
  if (period === 'all') return true;
  const ymd = getAlgiersYmd(dtStr || new Date());
  if (!ymd) return false;
  const today = getAlgiersYmd(new Date());
  if (period === 'custom' && state.statsCustomDate) return ymd === state.statsCustomDate;
  if (period === 'today') return ymd === today;
  if (period === 'month') return ymd.slice(0, 7) === today.slice(0, 7);
  if (period === 'year') return ymd.slice(0, 4) === today.slice(0, 4);
  return true;
}

function renderStatsView() {
  const dash = state.dashboard;
  const kpiGrid = document.getElementById('statsKpiGrid');
  if (!dash || !kpiGrid) return;

  const period = state.statsPeriod || 'month';
  const dhdOrders = (dash.dhdOrders || []).filter((o) => inStatsPeriod(o.norm?.updatedAt || o.created_at || o.updated_at, period));
  const shOrders = (dash.shopifyOrders || []).filter((o) => inStatsPeriod(o.createdAt || o.updatedAt, period));

  let delivered = 0;
  let returned = 0;
  let inTransit = 0;
  const wilayaMap = new Map();

  for (const o of dhdOrders) {
    const n = o.norm || {};
    const wName = n.wilayaName || 'غير محددة';
    if (!wilayaMap.has(wName)) wilayaMap.set(wName, { name: wName, total: 0, del: 0, ret: 0 });
    const w = wilayaMap.get(wName);
    w.total += 1;
    if (n.isDelivered) {
      delivered += 1;
      w.del += 1;
    } else if (n.isReturn || n.isCancelled) {
      returned += 1;
      w.ret += 1;
    } else {
      inTransit += 1;
    }
  }

  const totalDhd = dhdOrders.length;
  const doneTotal = delivered + returned;
  const delPct = doneTotal > 0 ? Math.round((delivered / doneTotal) * 100) : 0;
  const retPct = doneTotal > 0 ? Math.round((returned / doneTotal) * 100) : 0;

  let totalPieces = 0;
  for (const o of shOrders) {
    if (o.confirmationStatus === 'sent_to_dhd' || o.confirmationStatus === 'confirmed') {
      const q = (o.items || []).reduce((s, i) => s + (Number(i.qty) || 1), 0);
      totalPieces += q || 1;
    }
  }
  if (totalPieces < totalDhd) totalPieces = totalDhd;

  const stockInDzd = (dash.stockMovements || [])
    .filter((m) => (m.type === 'in' || m.type === 'purchase') && inStatsPeriod(m.createdAt || m.date, period))
    .reduce((s, m) => s + (Number(m.totalCost) || (Number(m.qty) || 0) * (Number(m.unitCost) || 0)), 0);

  const adsFiltered = (dash.adCampaigns || []).filter((a) => inStatsPeriod(a.createdAt || a.date, period));
  const adsUsd = adsFiltered.reduce((s, a) => s + (Number(a.spendUsd) || Number(a.amountUsd) || 0), 0);
  const adsDzd = adsFiltered.reduce((s, a) => s + (Number(a.spendDzd) || Number(a.amountDzd) || 0), 0);

  const wagesDzd = (dash.workerLogs || [])
    .filter((l) => inStatsPeriod(l.date || l.createdAt, period))
    .reduce((s, l) => s + (Number(l.amountPaid ?? l.amount) || 0), 0);

  const isConfOrd = (o) => o.confirmationStatus === 'confirmed' || o.confirmationStatus === 'sent_to_dhd';
  const periodConfCount = shOrders.filter(isConfOrd).length;
  const periodConfRate = shOrders.length > 0 ? Math.round((periodConfCount / shOrders.length) * 100) : 0;

  const todayYmdAll = getAlgiersYmd(new Date());
  const allShOrders = dash.shopifyOrders || [];
  const todaySh = allShOrders.filter((o) => getAlgiersYmd(o.createdAt || o.updatedAt) === todayYmdAll);
  const todayConfRate = todaySh.length > 0 ? Math.round((todaySh.filter(isConfOrd).length / todaySh.length) * 100) : 0;
  const monthSh = allShOrders.filter((o) => getAlgiersYmd(o.createdAt || o.updatedAt).slice(0, 7) === todayYmdAll.slice(0, 7));
  const monthConfRate = monthSh.length > 0 ? Math.round((monthSh.filter(isConfOrd).length / monthSh.length) * 100) : 0;

  kpiGrid.innerHTML = `
    <div class="kpi"><div class="kpi-label">🎯 نسبة تأكيد الطلبيات</div><div class="kpi-val text-green">${periodConfRate}%</div><div class="kpi-sub">${periodConfCount} من ${shOrders.length} • اليوم: ${todayConfRate}% • الشهر: ${monthConfRate}%</div></div>
    <div class="kpi"><div class="kpi-label">📦 إجمالي الحبات المرسلة</div><div class="kpi-val text-blue">${totalPieces.toLocaleString()} حبة</div><div class="kpi-sub">من أصل ${totalDhd} طرد في DHD</div></div>
    <div class="kpi"><div class="kpi-label">✅ نسبة التوصيلات التامة</div><div class="kpi-val text-green">${delPct}%</div><div class="kpi-sub">${delivered} طرد مُسلّم</div></div>
    <div class="kpi"><div class="kpi-label">🚨 نسبة الطرود المرجعة</div><div class="kpi-val text-red">${retPct}%</div><div class="kpi-sub">${returned} طرد روتور</div></div>
    <div class="kpi"><div class="kpi-label">🏭 مشتريات السلعة</div><div class="kpi-val">${fmtMoney(stockInDzd)}</div><div class="kpi-sub">حركات دخول المخزون للفترة</div></div>
    <div class="kpi"><div class="kpi-label">💵 مصاريف الإعلانات (دولار)</div><div class="kpi-val text-amber">$${adsUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}</div><div class="kpi-sub">${fmtMoney(adsDzd)}</div></div>
    <div class="kpi"><div class="kpi-label">👷 أجور العمال المدفوعة</div><div class="kpi-val">${fmtMoney(wagesDzd)}</div><div class="kpi-sub">حسب سجل العمال والأجور</div></div>
  `;

  // Donut Chart
  const dCanvas = document.getElementById('statsDonutCanvas');
  if (dCanvas && dCanvas.getContext) {
    const ctx = dCanvas.getContext('2d');
    const W = dCanvas.width, H = dCanvas.height;
    ctx.clearRect(0, 0, W, H);
    const cx = W / 2, cy = H / 2, r = 104, inner = 54;
    const slices = [
      { label: 'التوصيلات التامة', val: delivered, color: '#2dd4bf' },
      { label: 'الطرود المرجعة', val: returned, color: '#fb7185' },
      { label: 'الطرود الجارية', val: inTransit, color: '#3b82f6' }
    ];
    const sumAll = slices.reduce((s, x) => s + x.val, 0);
    if (sumAll === 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = r - inner;
      ctx.stroke();
    } else {
      let ang = -Math.PI / 2;
      slices.forEach((s) => {
        if (s.val <= 0) return;
        const sweep = (s.val / sumAll) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, r, ang, ang + sweep);
        ctx.closePath();
        ctx.fillStyle = s.color;
        ctx.fill();
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 3;
        ctx.stroke();
        ang += sweep;
      });
      ctx.beginPath();
      ctx.arc(cx, cy, inner, 0, Math.PI * 2);
      ctx.fillStyle = '#0f172a';
      ctx.fill();
    }
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 24px Tahoma, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${delPct}%`, cx, cy - 8);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px Tahoma, sans-serif';
    ctx.fillText('نسبة التسليم', cx, cy + 16);

    const legEl = document.getElementById('statsDonutLegend');
    if (legEl) {
      legEl.innerHTML = slices.map((s) => {
        const pct = sumAll > 0 ? Math.round((s.val / sumAll) * 100) : 0;
        return `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 12px;border-radius:10px;background:rgba(15,23,42,0.55);border:1px solid var(--border)">
          <span><i style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${s.color};margin-left:6px"></i>${s.label}</span>
          <b>${s.val} (${pct}%)</b>
        </div>`;
      }).join('');
    }
  }

  // Top 5 Wilayas Bar Chart
  const wCanvas = document.getElementById('statsWilayaCanvas');
  if (wCanvas && wCanvas.getContext) {
    const ctx = wCanvas.getContext('2d');
    const W = wCanvas.width, H = wCanvas.height;
    ctx.clearRect(0, 0, W, H);
    const top5 = Array.from(wilayaMap.values()).sort((a, b) => b.total - a.total).slice(0, 5);
    if (top5.length === 0) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '15px Tahoma, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('لا توجد بيانات ولايات في هذه الفترة', W / 2, H / 2);
      return;
    }
    const padL = 44, padR = 16, padT = 20, padB = 46;
    const chartW = W - padL - padR;
    const chartH = H - padT - padB;
    const maxVal = Math.max(5, ...top5.map((x) => x.total));

    ctx.strokeStyle = 'rgba(148,163,184,0.2)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = padT + (chartH / 4) * i;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      const val = Math.round(maxVal * (1 - i / 4));
      ctx.fillStyle = '#94a3b8';
      ctx.font = '11px Tahoma, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(String(val), padL - 6, y + 4);
    }

    const groupW = chartW / top5.length;
    const barW = Math.min(22, (groupW - 18) / 3);
    top5.forEach((w, idx) => {
      const gx = padL + idx * groupW + (groupW - barW * 3 - 8) / 2;
      const bars = [
        { v: w.total, c: '#3b82f6' },
        { v: w.del, c: '#2dd4bf' },
        { v: w.ret, c: '#fb7185' }
      ];
      bars.forEach((b, bi) => {
        const bh = (b.v / maxVal) * chartH;
        const bx = gx + bi * (barW + 4);
        const by = padT + chartH - bh;
        ctx.fillStyle = b.c;
        ctx.fillRect(bx, by, barW, bh);
      });
      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 12px Tahoma, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(w.name.slice(0, 12), padL + idx * groupW + groupW / 2, H - 18);
    });
  }
}

// ===== الوضع الليلي/النهاري + تبديل اللغة (عربي / إنجليزي فقط) =====
function applyThemeMode(mode) {
  const m = mode === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', m);
  localStorage.setItem('bz_theme', m);
  const btn = document.getElementById('themeToggleBtn');
  if (btn) btn.textContent = m === 'light' ? '🌙 ليل' : '☀️ نهار';
}

function toggleThemeMode() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  applyThemeMode(cur === 'light' ? 'dark' : 'light');
}

const I18N_MAP = {
  ar: {
    overview: '📊 نظرة عامة',
    orders: '📦 الطلبيات والتأكيد',
    stats: '📈 الإحصائيات',
    inventory: '🏪 المخزون في المحل',
    finance: '💰 الحساب المالي',
    partners: '🤝 شراكة عمل (تيليجرام)',
    research: '🔎 Product Research',
    social: '📱 النشر التلقائي (FB & IG)',
    workers: '👷 العمال والأجور',
    agents: '🤖 الموظفين الذكيين',
    settings: '⚙️ الربط والإعدادات'
  },
  en: {
    overview: '📊 Overview',
    orders: '📦 Orders & Confirmation',
    stats: '📈 Statistics',
    inventory: '🏪 Store Inventory',
    finance: '💰 Finance & Profit',
    partners: '🤝 Partners (Telegram)',
    research: '🔎 Product Research',
    social: '📱 Auto Publish (FB & IG)',
    workers: '👷 Workers & Wages',
    agents: '🤖 AI Agents',
    settings: '⚙️ Settings & Integrations'
  }
};

function applyLanguageMode(lang) {
  const l = lang === 'en' ? 'en' : 'ar';
  document.documentElement.lang = l;
  document.documentElement.dir = l === 'en' ? 'ltr' : 'rtl';
  localStorage.setItem('bz_lang', l);
  const btn = document.getElementById('langToggleBtn');
  if (btn) btn.textContent = l === 'en' ? '🇸🇦 عربي' : '🇬🇧 EN';
  const dict = I18N_MAP[l];
  Object.keys(dict).forEach((viewKey) => {
    document.querySelectorAll(`.nav-btn[data-view="${viewKey}"]`).forEach((b) => {
      const badge = b.querySelector('.nav-badge');
      if (badge) {
        b.childNodes.forEach((n) => {
          if (n.nodeType === 3 && n.textContent.trim()) n.textContent = ` ${dict[viewKey].replace(/^\S+\s*/, '')} `;
        });
      } else {
        b.textContent = dict[viewKey];
      }
    });
  });
}

function toggleLanguageMode() {
  const cur = localStorage.getItem('bz_lang') || 'ar';
  applyLanguageMode(cur === 'en' ? 'ar' : 'en');
}

applyThemeMode(localStorage.getItem('bz_theme') || 'dark');
applyLanguageMode(localStorage.getItem('bz_lang') || 'ar');

let waveAnimPhase = 0;
let waveRafId = null;

function renderOverviewWaveChart() {
  const canvas = document.getElementById('overviewWaveCanvas');
  if (!canvas || !canvas.getContext || !state.dashboard) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const shOrders = state.dashboard.shopifyOrders || [];

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const ymd = getAlgiersYmd(new Date(Date.now() - i * 86400000));
    const count = shOrders.filter((o) => getAlgiersYmd(o.createdAt || o.updatedAt) === ymd).length;
    days.push({ label: ymd.slice(5), count });
  }
  const maxV = Math.max(4, ...days.map((d) => d.count));

  const draw = () => {
    waveAnimPhase += 0.035;
    ctx.clearRect(0, 0, W, H);
    const padL = 42, padR = 24, padT = 22, padB = 34;
    const cw = W - padL - padR;
    const ch = H - padT - padB;

    ctx.strokeStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.lineWidth = 1;
    for (let g = 0; g <= 3; g++) {
      const gy = padT + (ch / 3) * g;
      ctx.beginPath();
      ctx.moveTo(padL, gy);
      ctx.lineTo(W - padR, gy);
      ctx.stroke();
    }

    const pts = days.map((d, idx) => {
      const x = padL + (idx / (days.length - 1)) * cw;
      const waveOffset = Math.sin(waveAnimPhase + idx * 0.9) * 3;
      const y = padT + ch - (d.count / maxV) * (ch * 0.85) + waveOffset;
      return { x, y, ...d };
    });

    const grad = ctx.createLinearGradient(0, padT, 0, padT + ch);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.48)');
    grad.addColorStop(1, 'rgba(14, 165, 233, 0.02)');

    ctx.beginPath();
    ctx.moveTo(pts[0].x, padT + ch);
    pts.forEach((p, idx) => {
      if (idx === 0) ctx.lineTo(p.x, p.y);
      else {
        const prev = pts[idx - 1];
        const cx = (prev.x + p.x) / 2;
        ctx.bezierCurveTo(cx, prev.y, cx, p.y, p.x, p.y);
      }
    });
    ctx.lineTo(pts[pts.length - 1].x, padT + ch);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    pts.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(p.x, p.y);
      else {
        const prev = pts[idx - 1];
        const cx = (prev.x + p.x) / 2;
        ctx.bezierCurveTo(cx, prev.y, cx, p.y, p.x, p.y);
      }
    });
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 3;
    ctx.shadowColor = '#38bdf8';
    ctx.shadowBlur = 12;
    ctx.stroke();
    ctx.shadowBlur = 0;

    pts.forEach((p) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#e0f2fe';
      ctx.fill();
      ctx.strokeStyle = '#0ea5e9';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#bae6fd';
      ctx.font = 'bold 11px Tahoma, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(String(p.count), p.x, p.y - 10);
      ctx.fillStyle = '#93c5fd';
      ctx.fillText(p.label, p.x, H - 12);
    });

    if (document.getElementById('view-overview')?.classList.contains('active')) {
      waveRafId = requestAnimationFrame(draw);
    } else {
      waveRafId = null;
    }
  };

  if (waveRafId) cancelAnimationFrame(waveRafId);
  draw();
}

function renderAuroraProgressRings() {
  const box = document.getElementById('auroraRingsGrid');
  if (!box || !state.dashboard) return;
  const shOrders = state.dashboard.shopifyOrders || [];
  const isConf = (o) => o.confirmationStatus === 'confirmed' || o.confirmationStatus === 'sent_to_dhd';
  const confRate = shOrders.length > 0 ? Math.round((shOrders.filter(isConf).length / shOrders.length) * 100) : 0;
  const delRate = Math.round(Number(state.dashboard.summary?.orders?.deliveryRate) || 0);
  const retRate = Math.round(Number(state.dashboard.summary?.orders?.returnRate) || 0);

  const C = 2 * Math.PI * 28; // r = 28
  const makeRing = (label, pct, strokeColor, sub) => {
    const offset = C - (Math.min(100, Math.max(0, pct)) / 100) * C;
    return `<div class="ring-card">
      <svg class="ring-svg" viewBox="0 0 72 72">
        <circle class="ring-bg" cx="36" cy="36" r="28"></circle>
        <circle class="ring-fg" cx="36" cy="36" r="28" stroke="${strokeColor}" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${C.toFixed(1)}" data-target-offset="${offset.toFixed(1)}"></circle>
      </svg>
      <div>
        <div style="font-size:12px;color:var(--muted)">${label}</div>
        <div style="font-size:24px;font-weight:800;color:#e0f2fe">${pct}%</div>
        <div style="font-size:11px;color:var(--muted)">${sub}</div>
      </div>
    </div>`;
  };

  box.innerHTML = [
    makeRing('✅ نسبة تأكيد الطلبيات', confRate, '#38bdf8', `${shOrders.filter(isConf).length} من ${shOrders.length} طلبية`),
    makeRing('🚚 نسبة التسليم الناجح', delRate, '#2dd4bf', `${state.dashboard.summary?.orders?.delivered || 0} طرد مسلّم`),
    makeRing('🚨 نسبة الروتور', retRate, '#fb7185', `${state.dashboard.summary?.orders?.returned || 0} طرد مرجع`)
  ].join('');

  requestAnimationFrame(() => {
    box.querySelectorAll('.ring-fg[data-target-offset]').forEach((el) => {
      el.style.strokeDashoffset = el.getAttribute('data-target-offset');
    });
  });
}

function renderDhdJourneyCards(dhdList) {
  const box = document.getElementById('dhdJourneyCards');
  if (!box) return;
  const active = (dhdList || [])
    .filter((o) => !o.norm?.isDelivered && !o.norm?.isReturn && !o.norm?.isCancelled)
    .sort((a, b) => (b.norm?.isInDelivery ? 1 : 0) - (a.norm?.isInDelivery ? 1 : 0))
    .slice(0, 6);

  if (active.length === 0) {
    box.innerHTML = '<div class="empty">لا توجد طرود نشطة في الطريق حالياً.</div>';
    return;
  }

  box.innerHTML = active.map((o) => {
    const n = o.norm || {};
    const stepIdx = n.isInDelivery ? 3 : (n.isAtHub ? 2 : (n.isToWilaya ? 1 : 0));
    const steps = ['تحضير', 'للوِلاية', 'بالمكتب', 'مع الليفرور', 'تسليم'];
    const stepsHtml = steps.map((lbl, idx) => {
      const cls = idx < stepIdx ? 'done' : (idx === stepIdx ? 'active' : '');
      return `<div class="dhd-step ${cls}">${lbl}</div>`;
    }).join('');
    const drvBadge = o.driverPhone
      ? `<a href="tel:${esc(o.driverPhone)}" class="driver-pill">📞 رقم الليفرور: <span dir="ltr">${esc(o.driverPhone)}</span>${o.driverName ? ` (${esc(o.driverName)})` : ''}</a>`
      : (o.officePhone
        ? `<a href="tel:${esc(o.officePhone)}" class="driver-pill">🏢 المكتب: <span dir="ltr">${esc(o.officePhone)}</span></a>`
        : `<span class="driver-pill" style="opacity:0.75">🚗 الليفرور: قيد التعيين في DHD</span>`);

    return `<div class="dhd-journey-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <b><span class="sky-pulse-dot"></span>${esc(n.name || 'زبون')}</b>
        <code style="font-size:11px">${esc(n.tracking)}</code>
      </div>
      <div style="font-size:12px;color:var(--muted)">📍 ${esc(n.wilayaName)} • 💰 <b>${fmtMoney(n.amount)}</b></div>
      <div class="dhd-steps">${stepsHtml}</div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
        ${drvBadge}
        <a href="tel:${esc(n.phone)}" class="btn btn-sm btn-info">📞 الزبون</a>
      </div>
    </div>`;
  }).join('');
}

async function reconnectWhatsAppNow(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/whatsapp/reconnect', { method: 'POST' });
    toast(res.message || '🔄 جاري إعادة الاتصال بالواتساب...');
    setTimeout(() => loadDashboard().catch(() => {}), 4500);
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

const net = require('net');
const tls = require('tls');
const axios = require('axios');

function sendSmtpEmail({ host, port = 465, user, pass, to, subject, html, text }) {
    return new Promise((resolve) => {
        if (!host || !user || !pass || !to) {
            return resolve({ ok: false, error: 'إعدادات SMTP غير مكتملة' });
        }
        const secure = Number(port) === 465;
        let step = 0;
        let buffer = '';
        let finished = false;

        const done = (res) => {
            if (finished) return;
            finished = true;
            try { sock.destroy(); } catch (e) {}
            resolve(res);
        };

        const sendLine = (line) => {
            try { sock.write(`${line}\r\n`); } catch (e) {}
        };

        const b64 = (s) => Buffer.from(String(s || ''), 'utf8').toString('base64');
        const msgBody = [
            `From: "BZ STORE" <${user}>`,
            `To: <${to}>`,
            `Subject: =?UTF-8?B?${b64(subject)}?=`,
            'MIME-Version: 1.0',
            'Content-Type: text/html; charset=UTF-8',
            'Content-Transfer-Encoding: base64',
            '',
            b64(html || text || '')
        ].join('\r\n');

        const onData = (chunk) => {
            buffer += chunk.toString('utf8');
            if (!buffer.endsWith('\n')) return;
            const lines = buffer.trim().split(/\r?\n/);
            const last = lines[lines.length - 1] || '';
            if (/^\d{3}-/.test(last)) return; // multi-line response
            const code = parseInt(last.slice(0, 3), 10);
            buffer = '';

            if (code >= 400) {
                return done({ ok: false, error: `SMTP ${code}: ${last}` });
            }

            if (step === 0 && code === 220) {
                step = 1;
                sendLine('EHLO bzstore.dz');
            } else if (step === 1 && code === 250) {
                step = 2;
                sendLine('AUTH LOGIN');
            } else if (step === 2 && code === 334) {
                step = 3;
                sendLine(b64(user));
            } else if (step === 3 && code === 334) {
                step = 4;
                sendLine(b64(pass));
            } else if (step === 4 && code === 235) {
                step = 5;
                sendLine(`MAIL FROM:<${user}>`);
            } else if (step === 5 && code === 250) {
                step = 6;
                sendLine(`RCPT TO:<${to}>`);
            } else if (step === 6 && (code === 250 || code === 251)) {
                step = 7;
                sendLine('DATA');
            } else if (step === 7 && code === 354) {
                step = 8;
                sendLine(`${msgBody}\r\n.`);
            } else if (step === 8 && code === 250) {
                step = 9;
                sendLine('QUIT');
                done({ ok: true });
            }
        };

        const sock = secure
            ? tls.connect({ host, port: Number(port) || 465, rejectUnauthorized: false }, () => {})
            : net.connect({ host, port: Number(port) || 587 }, () => {});

        sock.setTimeout(12000, () => done({ ok: false, error: 'انتهت مهلة اتصال SMTP' }));
        sock.on('error', (err) => done({ ok: false, error: err.message }));
        sock.on('data', onData);
    });
}

async function sendStaffInviteEmail({ toEmail, staffName, roleLabel, inviteCode, inviteUrl, storeName = 'BZ STORE', settings = {} }) {
    const cleanEmail = String(toEmail || '').trim();
    if (!cleanEmail) return { ok: false, error: 'لا يوجد إيميل للموظف' };

    const subject = `دعوة عمل في ${storeName} — رابط الدخول والتطبيق (${roleLabel})`;
    const html = `
      <div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;background:#f8fafc;padding:20px;color:#0f172a">
        <div style="max-width:520px;margin:auto;background:#fff;border:1px solid #cbd5e1;border-radius:14px;padding:24px">
          <h2 style="margin-top:0;color:#16a34a">مرحباً ${staffName} 👋</h2>
          <p>تمت إضافتك في نظام <b>${storeName}</b> بصلاحية: <b>${roleLabel}</b>.</p>
          <div style="background:#f1f5f9;border-radius:10px;padding:14px;margin:14px 0">
            <div>📧 <b>الإيميل:</b> ${cleanEmail}</div>
            <div style="margin-top:6px">🔑 <b>كود الدخول:</b> <code style="font-size:16px;font-weight:bold">${inviteCode}</code></div>
          </div>
          <p>اضغط على الزر التالي لتأكيد الإيميل الخاص بك وتحميل تطبيق ${storeName} على هاتفك، ثم ادخل بالإيميل والكود أعلاه:</p>
          <a href="${inviteUrl}" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:bold">✅ تأكيد الإيميل وتحميل التطبيق</a>
          <p style="font-size:12px;color:#64748b;margin-top:16px">الرابط المباشر: ${inviteUrl}</p>
        </div>
      </div>
    `;

    const resendKey = process.env.RESEND_API_KEY || settings.resendApiKey || '';
    if (resendKey) {
        try {
            await axios.post('https://api.resend.com/emails', {
                from: process.env.RESEND_FROM || `${storeName} <onboarding@resend.dev>`,
                to: [cleanEmail],
                subject,
                html
            }, {
                headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
                timeout: 12000
            });
            return { ok: true, via: 'resend' };
        } catch (e) {
            return { ok: false, error: e.response?.data?.message || e.message };
        }
    }

    const smtpHost = process.env.SMTP_HOST || settings.smtpHost || (settings.smtpUser?.includes('@gmail.') ? 'smtp.gmail.com' : '');
    const smtpUser = process.env.SMTP_USER || settings.smtpUser || '';
    const smtpPass = process.env.SMTP_PASS || settings.smtpPass || '';
    const smtpPort = Number(process.env.SMTP_PORT || settings.smtpPort || 465);

    if (smtpHost && smtpUser && smtpPass) {
        return await sendSmtpEmail({
            host: smtpHost,
            port: smtpPort,
            user: smtpUser,
            pass: smtpPass,
            to: cleanEmail,
            subject,
            html
        });
    }

    return { ok: false, notConfigured: true, error: 'لم يتم ضبط SMTP أو Resend — استخدم زر الإرسال بالإيميل أو نسخ الرابط' };
}

module.exports = {
    sendStaffInviteEmail
};

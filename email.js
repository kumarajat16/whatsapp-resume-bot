// Email via Resend (https://resend.com). Optional: when RESEND_API_KEY and
// EMAIL_FROM are not set, every function is a no-op that returns false.
// Replaces WhatsApp for follow-ups and for sending a copy of the resume.

const axios = require('axios');

function isEnabled() {
  return !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Chat text uses *bold*; turn it into simple HTML paragraphs
function chatTextToHtml(text) {
  return escapeHtml(text)
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .split(/\n\n+/)
    .map(p => '<p style="margin:0 0 14px">' + p.replace(/\n/g, '<br>') + '</p>')
    .join('');
}

function wrap(innerHtml) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#222;font-size:15px;line-height:1.55">' +
    '<div style="font-size:20px;font-weight:bold;color:#1F3864;margin-bottom:18px">ResumeWala</div>' +
    innerHtml +
    '<p style="color:#999;font-size:12px;margin-top:28px">You are getting this because you used ResumeWala. To stop these emails and delete your data, open the chat menu and choose “Delete my data”.</p>' +
    '</div>';
}

function button(href, label) {
  return '<p style="margin:22px 0"><a href="' + escapeHtml(href) + '" style="background:#1F3864;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;display:inline-block">' + escapeHtml(label) + '</a></p>';
}

async function sendEmail({ to, subject, text, html }) {
  if (!isEnabled() || !to) return false;
  try {
    await axios.post('https://api.resend.com/emails', {
      from: process.env.EMAIL_FROM,
      to: [to],
      subject,
      text,
      html,
    }, {
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
      timeout: 15000,
    });
    console.log('[EMAIL] Sent "' + subject + '" to', to.replace(/(.{2}).*(@.*)/, '$1***$2'));
    return true;
  } catch (err) {
    console.error('[EMAIL] Send error:', err.response?.data || err.message);
    return false;
  }
}

async function sendFollowupEmail(to, subject, chatText, continueUrl) {
  const plain = chatText.replace(/\*/g, '') + '\n\nContinue here: ' + continueUrl;
  const html = wrap(chatTextToHtml(chatText) + button(continueUrl, 'Continue my resume'));
  return sendEmail({ to, subject, text: plain, html });
}

async function sendResumeEmail(to, name, pdfUrl, docxUrl) {
  const hi = name ? 'Hi ' + name.split(' ')[0] + ',' : 'Hi,';
  const text = hi + '\n\nYour resume is ready. Download it here (links work for 24 hours):\n\nPDF: ' + pdfUrl +
    '\nWord: ' + docxUrl + '\n\nAll the best with your applications!\nResumeWala';
  const html = wrap(
    '<p style="margin:0 0 14px">' + escapeHtml(hi) + '</p>' +
    '<p style="margin:0 0 14px">Your resume is ready 🎉 Download it below. The links work for 24 hours.</p>' +
    button(pdfUrl, 'Download PDF') + button(docxUrl, 'Download Word') +
    '<p style="margin:0 0 14px">All the best with your applications!</p>'
  );
  return sendEmail({ to, subject: 'Your ResumeWala resume is ready', text, html });
}

module.exports = { isEnabled, sendEmail, sendFollowupEmail, sendResumeEmail };

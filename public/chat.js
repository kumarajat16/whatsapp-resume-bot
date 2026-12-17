/* ResumeWala web chat. Plain JS, no build step. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var feed = $('feed'), list = $('messages'), typing = $('typing'), quick = $('quick');
  var input = $('input'), sendBtn = $('sendBtn'), micBtn = $('micBtn');
  var composeRow = $('composeRow'), recordRow = $('recordRow');

  var state = {
    lastId: 0,
    seen: {},           // message id -> true
    status: 'new',
    busy: false,
    paymentsEnabled: true,
    lastActivity: Date.now(),
    pollTimer: null,
    paying: false,
    started: false,
  };

  var MAX_UPLOAD = 10 * 1024 * 1024;
  var MAX_RECORD_SECONDS = 180;
  var isTouch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  var inAppBrowser = /FBAN|FBAV|FB_IAB|Instagram|Line\/|Snapchat/i.test(navigator.userAgent || '');

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function track(event, params, opts) {
    try { if (window.fbq) window.fbq('track', event, params || {}, opts || {}); } catch (e) { /* ignore */ }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Chat formatting: *bold*, _italic_, ~strike~, links, line breaks
  function formatText(text) {
    var html = escapeHtml(text);
    html = html.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, function (url) {
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
    });
    html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,!?:;)])/g, '$1<strong>$2</strong>');
    html = html.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s.,!?:;)])/g, '$1<em>$2</em>');
    html = html.replace(/(^|[\s(])~([^~\n]+)~(?=$|[\s.,!?:;)])/g, '$1<s>$2</s>');
    return html.replace(/\n/g, '<br>');
  }

  function timeLabel(iso) {
    var d = iso ? new Date(iso) : new Date();
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function dayLabel(iso) {
    var d = iso ? new Date(iso) : new Date();
    var today = new Date();
    var y = new Date(); y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  }

  var lastDay = null;
  function maybeDayDivider(iso) {
    var label = dayLabel(iso);
    if (label === lastDay) return;
    lastDay = label;
    var el = document.createElement('div');
    el.className = 'day';
    el.innerHTML = '<span>' + escapeHtml(label) + '</span>';
    list.appendChild(el);
  }

  function nearBottom() {
    return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160;
  }
  function scrollDown(force) {
    if (force || nearBottom()) {
      requestAnimationFrame(function () { feed.scrollTop = feed.scrollHeight; });
    }
  }

  var toastTimer = null;
  function toast(msg, ms) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 3500);
  }

  function confirmDialog(title, text, okLabel, danger) {
    return new Promise(function (resolve) {
      var d = $('dialog');
      $('dialogTitle').textContent = title;
      $('dialogText').textContent = text;
      var ok = $('dialogOk');
      ok.textContent = okLabel || 'OK';
      ok.className = 'btn' + (danger ? ' danger' : '');
      d.hidden = false;
      function done(v) {
        d.hidden = true;
        ok.onclick = null; $('dialogCancel').onclick = null;
        resolve(v);
      }
      ok.onclick = function () { done(true); };
      $('dialogCancel').onclick = function () { done(false); };
    });
  }

  function api(method, url, body, headers) {
    var opts = { method: method, credentials: 'same-origin', headers: headers || {} };
    if (body !== undefined) {
      if (body instanceof Blob || body instanceof ArrayBuffer) {
        opts.body = body;
      } else {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
    }
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          var err = new Error(data.error || 'Something went wrong. Please try again.');
          err.status = r.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function getCookie(name) {
    var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  // ─── Rendering ────────────────────────────────────────────────────────────

  function row(side) {
    var r = document.createElement('div');
    r.className = 'msg ' + side;
    return r;
  }

  function renderMessage(m) {
    var id = m.id ? Number(m.id) : 0;
    if (id && state.seen[id]) return null;
    if (id) {
      state.seen[id] = true;
      if (id > state.lastId) state.lastId = id;
    }
    maybeDayDivider(m.created_at);
    var el;
    if (m.sender === 'user') el = renderUser(m);
    else if (m.kind === 'payment') el = renderPaymentCard(m);
    else if (m.kind === 'resume') el = renderResumeCard(m);
    else if (m.kind === 'delete_confirm') el = renderDeleteCard(m);
    else el = renderBotText(m);
    list.appendChild(el);
    if (m.sender === 'user') removeVoicePlaceholder(m);
    return el;
  }

  function renderBotText(m) {
    var r = row('bot');
    var b = document.createElement('div');
    b.className = 'bubble' + (m.kind === 'filler' ? ' filler' : '');
    b.innerHTML = formatText(m.body) + '<span class="time">' + timeLabel(m.created_at) + '</span>';
    r.appendChild(b);
    return r;
  }

  function renderUser(m, extraClass) {
    var r = row('me');
    var b = document.createElement('div');
    b.className = 'bubble' + (extraClass ? ' ' + extraClass : '');
    var content;
    if (m.kind === 'voice') content = '<span class="label">🎤 Voice note</span>' + formatText(m.body);
    else if (m.kind === 'file') content = '📎 ' + escapeHtml(m.body);
    else content = formatText(m.body);
    b.innerHTML = content + '<span class="time">' + (extraClass === 'pending' ? 'Sending…' : timeLabel(m.created_at)) + '</span>';
    r.appendChild(b);
    return r;
  }

  function renderPaymentCard(m) {
    var d = m.data || {};
    var r = row('bot');
    var c = document.createElement('div');
    c.className = 'card pay-card';
    c.setAttribute('data-request', d.resume_request_id || '');
    c.innerHTML =
      '<h3>Your full resume package</h3>' +
      '<p>Professional, ATS-friendly resume in PDF and Word.</p>' +
      '<div class="price"><span class="now">₹' + escapeHtml(d.amount || 49) + '</span>' +
      '<span class="was">₹' + escapeHtml(d.mrp || 99) + '</span><span class="off">50% OFF</span></div>' +
      '<button class="btn pay-btn">Pay ₹' + escapeHtml(d.amount || 49) + ' securely</button>' +
      '<div class="small">UPI, cards, net banking · secured by Razorpay</div>' +
      '<div class="done" hidden>Paid ✓</div>';
    c.querySelector('.pay-btn').addEventListener('click', function () { startPayment(d.resume_request_id, c); });
    r.appendChild(c);
    return r;
  }

  // Only the newest payment card is live, and only while payment is pending
  function refreshPaymentCards() {
    var cards = list.querySelectorAll('.pay-card');
    var paidStatuses = ['payment_completed', 'generating', 'resume_generated', 'completed', 'paid'];
    var paid = paidStatuses.indexOf(state.status) !== -1;
    for (var i = 0; i < cards.length; i++) {
      var btn = cards[i].querySelector('.pay-btn');
      var done = cards[i].querySelector('.done');
      var isLast = i === cards.length - 1;
      if (isLast && state.status === 'payment_pending' && state.paymentsEnabled) {
        btn.hidden = false;
        btn.disabled = state.paying;
        done.hidden = true;
      } else {
        btn.hidden = true;
        done.hidden = false;
        done.textContent = (isLast && paid) ? 'Paid ✓' : 'This payment step has closed.';
        done.style.color = (isLast && paid) ? '' : '#6b7385';
      }
    }
  }

  function renderResumeCard(m) {
    var d = m.data || {};
    var r = row('bot');
    var c = document.createElement('div');
    c.className = 'card';
    var expired = d.expires_at && new Date(d.expires_at).getTime() < Date.now();
    var html = (m.body ? '<p style="color:inherit">' + formatText(m.body) + '</p>' : '');
    if (expired) {
      html += '<p class="small">These download links have expired (they last 24 hours). Type <strong>hi</strong> to start a new resume.</p>';
    } else {
      html += '<a class="btn" href="' + escapeHtml(d.pdf_url) + '" target="_blank" rel="noopener">⬇️ Download PDF</a>' +
        '<a class="btn ghost" href="' + escapeHtml(d.docx_url) + '" target="_blank" rel="noopener">⬇️ Download Word (.docx)</a>' +
        '<div class="small">Links work for 24 hours — save the files to your phone.</div>';
    }
    c.innerHTML = html;
    r.appendChild(c);
    return r;
  }

  function renderDeleteCard(m) {
    var r = row('bot');
    var c = document.createElement('div');
    c.className = 'card';
    c.innerHTML = '<p style="color:inherit">' + formatText(m.body) + '</p>' +
      '<button class="btn danger del-yes">Delete my data</button>' +
      '<button class="btn ghost del-no">Keep it</button>';
    c.querySelector('.del-yes').addEventListener('click', deleteMyData);
    c.querySelector('.del-no').addEventListener('click', function () { c.querySelector('.del-yes').disabled = true; this.disabled = true; });
    r.appendChild(c);
    return r;
  }

  function setBusy(busy) {
    state.busy = busy;
    typing.hidden = !busy;
    $('subline').textContent = busy ? 'typing…' : 'AI resume builder';
    if (busy) scrollDown();
  }

  function setStatus(status) {
    if (!status || status === state.status) { refreshPaymentCards(); return; }
    state.status = status;
    refreshPaymentCards();
  }

  function showQuickReplies(options) {
    quick.innerHTML = '';
    if (!options || !options.length) { quick.hidden = true; return; }
    options.forEach(function (label) {
      var b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', function () { quick.hidden = true; sendText(label); });
      quick.appendChild(b);
    });
    quick.hidden = false;
  }

  function addMessages(messages) {
    var added = false;
    (messages || []).forEach(function (m) {
      if (renderMessage(m)) added = true;
    });
    if (added) {
      refreshPaymentCards();
      scrollDown();
    }
  }

  // ─── Polling ──────────────────────────────────────────────────────────────

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (document.hidden) return;
    var recent = Date.now() - state.lastActivity < 90 * 1000;
    var delay = (state.busy || recent || state.paying) ? 1200 : 6000;
    state.pollTimer = setTimeout(poll, delay);
  }

  function poll() {
    api('GET', '/api/chat/messages?after=' + state.lastId).then(function (data) {
      var before = state.lastId;
      addMessages(data.messages);
      if (state.lastId !== before) state.lastActivity = Date.now();
      setBusy(!!data.busy);
      setStatus(data.status);
      if (!data.busy) clearVoicePlaceholder();
    }).catch(function (err) {
      if (err.status === 401) { location.reload(); return; }
    }).then(schedulePoll);
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.started) { state.lastActivity = Date.now(); poll(); }
  });

  // ─── Start ────────────────────────────────────────────────────────────────

  function start() {
    api('GET', '/api/chat/session').then(function (data) {
      state.started = true;
      state.paymentsEnabled = data.payments_enabled !== false;
      state.status = data.status;
      addMessages(data.messages);
      setBusy(!!data.busy);
      refreshPaymentCards();
      var userMsgs = (data.messages || []).filter(function (m) { return m.sender === 'user'; });
      if (userMsgs.length === 0) {
        showQuickReplies(['Improve my current resume', 'Create a new one from scratch']);
      }
      scrollDown(true);
      schedulePoll();
    }).catch(function (err) {
      var r = row('bot');
      r.innerHTML = '<div class="bubble">' + escapeHtml(err.message || 'Could not start the chat.') + '<br><br><a href="" onclick="location.reload();return false;">Try again</a></div>';
      list.appendChild(r);
    });
  }

  // ─── Sending text ─────────────────────────────────────────────────────────

  function markLead() {
    try {
      if (!localStorage.getItem('rw_lead')) {
        track('Lead', { content_name: 'Started resume chat' });
        localStorage.setItem('rw_lead', '1');
      }
    } catch (e) { /* storage off */ }
  }

  function sendText(text) {
    text = String(text || '').trim();
    if (!text) return;
    if (state.busy) { toast('One moment — I\'m still replying.'); return; }
    quick.hidden = true;
    markLead();
    var pending = renderUser({ kind: 'text', body: text }, 'pending');
    list.appendChild(pending);
    scrollDown(true);
    state.lastActivity = Date.now();
    setBusy(true);
    api('POST', '/api/chat/message', { text: text }).then(function (data) {
      pending.remove();
      if (data.message) renderMessage(data.message);
      scrollDown(true);
      poll();
    }).catch(function (err) {
      pending.querySelector('.bubble').className = 'bubble failed';
      pending.querySelector('.time').textContent = 'Not sent';
      setBusy(false);
      toast(err.message);
      if (!input.value) { input.value = text; autoGrow(); updateButtons(); }
      if (err.status === 401) setTimeout(function () { location.reload(); }, 1500);
    });
  }

  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }

  function updateButtons() {
    var has = input.value.trim().length > 0;
    sendBtn.hidden = !has;
    micBtn.hidden = has;
  }

  input.addEventListener('input', function () { autoGrow(); updateButtons(); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !isTouch && !e.isComposing) {
      e.preventDefault();
      submitInput();
    }
  });
  sendBtn.addEventListener('click', submitInput);

  function submitInput() {
    var text = input.value;
    if (!text.trim()) return;
    if (state.busy) { toast('One moment — I\'m still replying.'); return; }
    input.value = '';
    autoGrow();
    updateButtons();
    sendText(text);
    input.focus();
  }

  // ─── File upload ──────────────────────────────────────────────────────────

  $('attachBtn').addEventListener('click', function () {
    if (state.busy) { toast('One moment — I\'m still replying.'); return; }
    $('fileInput').click();
  });

  $('fileInput').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    if (file.size > MAX_UPLOAD) { toast('That file is too big. Please keep it under 10 MB.'); return; }
    quick.hidden = true;
    markLead();
    var pending = renderUser({ kind: 'file', body: file.name }, 'pending');
    list.appendChild(pending);
    scrollDown(true);
    state.lastActivity = Date.now();
    setBusy(true);
    api('POST', '/api/chat/upload', file, {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    }).then(function (data) {
      pending.remove();
      if (data.message) renderMessage(data.message);
      poll();
    }).catch(function (err) {
      pending.querySelector('.bubble').className = 'bubble failed';
      pending.querySelector('.time').textContent = 'Not sent';
      setBusy(false);
      toast(err.message);
    });
  });

  // ─── Voice notes ──────────────────────────────────────────────────────────

  var rec = { recorder: null, stream: null, chunks: [], timer: null, seconds: 0, cancelled: false };
  var voicePlaceholder = null;

  function pickMime() {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    var types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
    for (var i = 0; i < types.length; i++) if (MediaRecorder.isTypeSupported(types[i])) return types[i];
    return '';
  }

  function voiceUnsupported(reason) {
    var msg = inAppBrowser
      ? 'Voice recording doesn\'t work inside the Instagram/Facebook browser. Tap ⋯ and choose "Open in browser", or pick an audio file instead.'
      : (reason || 'Voice recording isn\'t available here. You can pick an audio file instead, or type your message.');
    toast(msg, 6000);
    setTimeout(function () { $('audioInput').click(); }, 400);
  }

  micBtn.addEventListener('click', function () {
    if (state.busy) { toast('One moment — I\'m still replying.'); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      voiceUnsupported();
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      rec.stream = stream;
      rec.chunks = [];
      rec.cancelled = false;
      var mime = pickMime();
      try {
        rec.recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (e) {
        stopStream();
        voiceUnsupported();
        return;
      }
      rec.recorder.ondataavailable = function (e) { if (e.data && e.data.size) rec.chunks.push(e.data); };
      rec.recorder.onstop = onRecordingStop;
      rec.recorder.start(1000);
      rec.seconds = 0;
      $('recTime').textContent = '0:00';
      composeRow.hidden = true;
      recordRow.hidden = false;
      rec.timer = setInterval(function () {
        rec.seconds += 1;
        var s = rec.seconds;
        $('recTime').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        if (s >= MAX_RECORD_SECONDS) { toast('Voice notes can be up to 3 minutes. Sending now.'); finishRecording(false); }
      }, 1000);
    }).catch(function (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
        voiceUnsupported(inAppBrowser ? null : 'Microphone permission was blocked. Allow the microphone for this site, or pick an audio file instead.');
      } else {
        voiceUnsupported();
      }
    });
  });

  function stopStream() {
    if (rec.stream) rec.stream.getTracks().forEach(function (t) { t.stop(); });
    rec.stream = null;
  }

  function finishRecording(cancel) {
    clearInterval(rec.timer);
    rec.cancelled = cancel;
    composeRow.hidden = false;
    recordRow.hidden = true;
    if (rec.recorder && rec.recorder.state !== 'inactive') rec.recorder.stop();
    else stopStream();
  }

  $('recCancel').addEventListener('click', function () { finishRecording(true); });
  $('recSend').addEventListener('click', function () { finishRecording(false); });

  function onRecordingStop() {
    stopStream();
    if (rec.cancelled) return;
    if (rec.seconds < 1 || !rec.chunks.length) { toast('That recording was too short.'); return; }
    var type = (rec.recorder && rec.recorder.mimeType) || rec.chunks[0].type || 'audio/webm';
    var blob = new Blob(rec.chunks, { type: type });
    uploadVoice(blob, type);
  }

  $('audioInput').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    if (file.size > MAX_UPLOAD) { toast('That audio file is too big. Please keep it under 10 MB.'); return; }
    uploadVoice(file, file.type || 'audio/mpeg');
  });

  function uploadVoice(blob, type) {
    quick.hidden = true;
    markLead();
    clearVoicePlaceholder();
    voicePlaceholder = renderUser({ kind: 'text', body: '🎤 Voice note' }, 'pending');
    list.appendChild(voicePlaceholder);
    scrollDown(true);
    state.lastActivity = Date.now();
    setBusy(true);
    api('POST', '/api/chat/voice', blob, { 'Content-Type': type }).then(function () {
      if (voicePlaceholder) voicePlaceholder.querySelector('.time').textContent = 'Sent';
      poll();
    }).catch(function (err) {
      if (voicePlaceholder) {
        voicePlaceholder.querySelector('.bubble').className = 'bubble failed';
        voicePlaceholder.querySelector('.time').textContent = 'Not sent';
        voicePlaceholder = null;
      }
      setBusy(false);
      toast(err.message);
    });
  }

  function removeVoicePlaceholder(m) {
    if (m && m.kind === 'voice') clearVoicePlaceholder();
  }
  function clearVoicePlaceholder() {
    if (voicePlaceholder && voicePlaceholder.querySelector('.time').textContent !== 'Not sent') {
      voicePlaceholder.remove();
    }
    voicePlaceholder = null;
  }

  // ─── Payment (Razorpay Checkout) ──────────────────────────────────────────

  function loadRazorpay() {
    return new Promise(function (resolve, reject) {
      if (window.Razorpay) return resolve();
      var s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Could not load the payment window. Check your connection and try again.')); };
      document.head.appendChild(s);
    });
  }

  function fbcValue() {
    var c = getCookie('_fbc');
    if (c) return c;
    var m = location.search.match(/[?&]fbclid=([^&]+)/);
    if (m) return 'fb.1.' + Date.now() + '.' + decodeURIComponent(m[1]);
    try { return sessionStorage.getItem('rw_fbc') || ''; } catch (e) { return ''; }
  }
  // Keep fbclid from the ad landing for later in the session
  (function () {
    var m = location.search.match(/[?&]fbclid=([^&]+)/);
    if (m) { try { sessionStorage.setItem('rw_fbc', 'fb.1.' + Date.now() + '.' + decodeURIComponent(m[1])); } catch (e) { /* ignore */ } }
  })();

  function setPaying(v) {
    state.paying = v;
    refreshPaymentCards();
  }

  function startPayment(resumeRequestId, card) {
    if (state.paying) return;
    setPaying(true);
    var btn = card.querySelector('.pay-btn');
    var original = btn.textContent;
    btn.textContent = 'Opening payment…';
    track('InitiateCheckout', { value: 49, currency: 'INR' });

    var orderData;
    api('POST', '/api/payment/order', {
      resume_request_id: resumeRequestId,
      fbp: getCookie('_fbp'),
      fbc: fbcValue(),
      url: location.href.split('#')[0],
    }).then(function (data) {
      orderData = data;
      return loadRazorpay();
    }).then(function () {
      var rz = new window.Razorpay({
        key: orderData.key_id,
        amount: orderData.amount,
        currency: orderData.currency,
        name: orderData.name,
        description: orderData.description,
        order_id: orderData.order_id,
        prefill: orderData.prefill || {},
        theme: { color: '#1F3864' },
        handler: function (resp) { verifyPayment(resp, btn, original); },
        modal: {
          ondismiss: function () {
            btn.textContent = original;
            setPaying(false);
          },
        },
      });
      rz.on('payment.failed', function (resp) {
        var reason = resp && resp.error && resp.error.description;
        toast(reason ? 'Payment failed: ' + reason : 'Payment failed. Please try again.', 5000);
      });
      rz.open();
    }).catch(function (err) {
      btn.textContent = original;
      setPaying(false);
      toast(err.message, 5000);
      if (err.data && err.data.status) setStatus(err.data.status);
    });
  }

  function verifyPayment(resp, btn, original) {
    btn.textContent = 'Confirming payment…';
    api('POST', '/api/payment/verify', resp).then(function (data) {
      // Browser Purchase event, deduplicated with the server event by payment id
      try {
        var key = 'fbq_purchase_' + data.payment_id;
        if (!localStorage.getItem(key)) {
          track('Purchase', { value: data.value, currency: data.currency }, { eventID: data.payment_id });
          localStorage.setItem(key, '1');
        }
      } catch (e) {
        track('Purchase', { value: data.value, currency: data.currency }, { eventID: data.payment_id });
      }
      setPaying(false);
      setStatus('payment_completed');
      state.lastActivity = Date.now();
      poll();
    }).catch(function (err) {
      btn.textContent = original;
      setPaying(false);
      toast(err.message, 6000);
      state.lastActivity = Date.now();
      poll();
    });
  }

  // ─── Menu ─────────────────────────────────────────────────────────────────

  var menu = $('menu');
  $('menuBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    this.setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', function () { menu.hidden = true; });

  $('menuRestart').addEventListener('click', function () {
    menu.hidden = true;
    confirmDialog('Start over?', 'This starts a new resume conversation. Your earlier messages stay above.', 'Start over').then(function (ok) {
      if (ok) sendText('restart');
    });
  });

  $('menuDelete').addEventListener('click', function () {
    menu.hidden = true;
    deleteMyData();
  });

  function deleteMyData() {
    confirmDialog('Delete your data?', 'This deletes your chat, your details and your resumes from ResumeWala. It can\'t be undone.', 'Delete', true).then(function (ok) {
      if (!ok) return;
      api('POST', '/api/me/delete', {}).then(function () {
        try { localStorage.removeItem('rw_lead'); } catch (e) { /* ignore */ }
        list.innerHTML = '';
        toast('Your data has been deleted.');
        setTimeout(function () { location.href = '/chat'; }, 1500);
      }).catch(function (err) { toast(err.message); });
    });
  }

  start();
})();

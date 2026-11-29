// SwiftGo shared helpers: API calls, money, toasts, bottom-sheet pickers, logo.
(function () {
  const SG = {};
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  SG.esc = esc;

  // Brand mark: two forward chevrons, Swift blue then Go green
  SG.mark = `<svg viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="11" fill="#0D1424"/><path d="M11 12l9 8-9 8" fill="none" stroke="#3D7BFF" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 12l9 8-9 8" fill="none" stroke="#16C784" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  SG.wordmark = (small) => `<span class="brand">${SG.mark}<span><span class="swift">Swift</span><span class="go">Go</span></span>${small ? `<small>${esc(small)}</small>` : ''}</span>`;

  // Money: pesewas → "GH₵ 12.50"
  SG.money = (p) => `GH₵ ${(Number(p || 0) / 100).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  SG.key = () => {
    const a = new Uint8Array(12);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');
  };
  SG.when = (d) => new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  SG.time = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  // Sign-in token storage (one per app: passenger / driver / ops)
  SG.session = (name) => ({
    get: () => {
      try {
        return localStorage.getItem('sg_' + name) || '';
      } catch {
        return '';
      }
    },
    set: (t) => {
      try {
        t ? localStorage.setItem('sg_' + name, t) : localStorage.removeItem('sg_' + name);
      } catch {}
    },
  });

  // API call. Throws Error(message) with .status; on 401 calls onSignedOut.
  SG.api = async (method, path, body, opts = {}) => {
    let r;
    try {
      r = await fetch('/api' + path, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      const e = new Error("You're offline. Check your connection and try again.");
      e.offline = true;
      throw e;
    }
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && opts.onSignedOut) opts.onSignedOut();
    if (!r.ok) {
      const e = new Error(j.error || 'Something went wrong. Please try again.');
      e.status = r.status;
      e.code = j.code;
      e.data = j;
      throw e;
    }
    return j;
  };

  // Toasts
  SG.toast = (msg, kind = '') => {
    let box = document.querySelector('.toasts');
    if (!box) {
      box = document.createElement('div');
      box.className = 'toasts';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.appendChild(box);
    }
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.remove(), 3800);
  };

  // Bottom sheet chooser (replaces system dropdowns). Resolves with the chosen value, or null.
  // Pass search: true to add a filter box (for long lists such as every stop on every route).
  SG.choose = ({ title, options, value, search }) =>
    new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'sheet-back';
      const sheet = document.createElement('div');
      sheet.className = 'sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.setAttribute('aria-label', title);
      sheet.innerHTML = `<div class="grab"></div><h3>${esc(title)}</h3>${search ? `<div class="sheet-search"><input class="input" type="search" placeholder="${esc(typeof search === 'string' ? search : 'Search')}" aria-label="Search" autocomplete="off"></div>` : ''}<div class="opts" role="listbox">${options
        .map(
          (o, i) => `<button type="button" class="opt" role="option" data-i="${i}" aria-selected="${o.value === value}" ${o.disabled ? 'disabled' : ''}>
          ${o.icon || ''}<span class="t"><b>${esc(o.label)}</b>${o.sub ? `<span>${esc(o.sub)}</span>` : ''}</span>${o.value === value ? '<svg class="tick" width="20" height="20" viewBox="0 0 20 20"><path d="M4 10.5l4 4 8-9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>' : ''}</button>`
        )
        .join('')}</div>`;
      const prev = document.activeElement;
      const close = (v) => {
        back.remove();
        sheet.remove();
        removeEventListener('keydown', onKey);
        if (prev && prev.focus) prev.focus();
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') close(null);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const all = [...sheet.querySelectorAll('.opt:not([disabled])')];
          const i = all.indexOf(document.activeElement);
          const n = all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length];
          if (n) {
            e.preventDefault();
            n.focus();
          }
        }
      };
      back.addEventListener('click', () => close(null));
      sheet.addEventListener('click', (e) => {
        const b = e.target.closest('.opt');
        if (b && !b.disabled) close(options[+b.dataset.i].value);
      });
      addEventListener('keydown', onKey);
      document.body.append(back, sheet);
      const box = sheet.querySelector('.sheet-search input');
      if (box) {
        const words = options.map((o) => `${o.label} ${o.sub || ''}`.toLowerCase());
        box.addEventListener('input', () => {
          const q = box.value.trim().toLowerCase();
          sheet.querySelectorAll('.opt').forEach((b) => (b.hidden = !!q && !words[+b.dataset.i].includes(q)));
        });
        box.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            const first = sheet.querySelector('.opt:not([hidden]):not([disabled])');
            if (first) first.click();
          }
        });
        // on phones the keyboard would cover the list; only focus the box on larger screens
        if (matchMedia('(min-width: 700px)').matches) box.focus();
        else (sheet.querySelector('.opt[aria-selected=true]') || sheet).focus();
      } else (sheet.querySelector('.opt[aria-selected=true]') || sheet.querySelector('.opt:not([disabled])') || sheet).focus();
    });

  // Bottom sheet with one text box (replaces the browser's prompt box). Resolves with the text, or null.
  SG.ask = ({ title, label = '', placeholder = '', value = '', button = 'OK', inputmode = 'text', hint = '', type = 'text' }) =>
    new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'sheet-back';
      const sheet = document.createElement('form');
      sheet.className = 'sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.setAttribute('aria-label', title);
      sheet.noValidate = true;
      sheet.innerHTML = `<div class="grab"></div><h3>${esc(title)}</h3><div style="padding:0 1.25rem 1.25rem;display:grid;gap:.8rem">
        <div class="field">${label ? `<label>${esc(label)}</label>` : ''}<input class="input" type="${type === 'password' ? 'password' : 'text'}" inputmode="${esc(inputmode)}" placeholder="${esc(placeholder)}" value="${esc(value)}" autocomplete="off"></div>
        ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}
        <div style="display:flex;gap:.6rem"><button class="btn primary" style="flex:1" type="submit">${esc(button)}</button><button class="btn ghost" type="button" data-x>Cancel</button></div></div>`;
      const close = (v) => {
        back.remove();
        sheet.remove();
        resolve(v);
      };
      back.addEventListener('click', () => close(null));
      sheet.querySelector('[data-x]').addEventListener('click', () => close(null));
      sheet.addEventListener('submit', (e) => {
        e.preventDefault();
        close(sheet.querySelector('input').value);
      });
      sheet.addEventListener('keydown', (e) => e.key === 'Escape' && close(null));
      document.body.append(back, sheet);
      setTimeout(() => sheet.querySelector('input').focus(), 40);
    });

  // A picker button bound to a list of options. Returns { get, set, setOptions }.
  SG.picker = (btn, { title, placeholder = 'Choose…', options = [], onChange }) => {
    let opts = options;
    let value = null;
    const paint = () => {
      const o = opts.find((x) => x.value === value);
      btn.textContent = o ? o.label : placeholder;
      btn.classList.toggle('empty', !o);
    };
    btn.type = 'button';
    btn.classList.add('picker');
    btn.addEventListener('click', async () => {
      const v = await SG.choose({ title, options: opts, value });
      if (v != null && v !== value) {
        value = v;
        paint();
        onChange && onChange(v);
      }
    });
    paint();
    return {
      get: () => value,
      set: (v) => {
        value = v;
        paint();
      },
      setOptions: (o) => {
        opts = o;
        if (!opts.some((x) => x.value === value)) value = null;
        paint();
      },
    };
  };

  SG.busy = (btn, on, label) => {
    if (on) {
      btn.dataset.label = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="spin" aria-hidden="true"></span>${label ? esc(label) : ''}`;
    } else {
      btn.disabled = false;
      if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
    }
  };

  // ---------- Video evidence: record with the camera (or pick a video), then send it in pieces ----------
  const VMAX_S = 120, VMAX_BYTES = 25 * 1024 * 1024;
  const vcss = () => {
    if (document.getElementById('sgv-css')) return;
    const s = document.createElement('style');
    s.id = 'sgv-css';
    s.textContent = `.sgv{position:fixed;inset:0;z-index:90;background:#000;display:flex;flex-direction:column;color:#fff}
.sgv video{flex:1;min-height:0;width:100%;object-fit:contain;background:#000}
.sgv .bar{display:flex;align-items:center;justify-content:space-between;gap:.8rem;padding:1rem 1.2rem calc(1rem + env(safe-area-inset-bottom,0px));background:rgba(7,11,20,.92)}
.sgv .top{position:absolute;top:0;left:0;right:0;display:flex;justify-content:space-between;align-items:center;padding:calc(.8rem + env(safe-area-inset-top,0px)) 1rem .8rem;background:linear-gradient(rgba(0,0,0,.6),transparent)}
.sgv .rec{width:72px;height:72px;border-radius:50%;border:4px solid #fff;background:transparent;display:grid;place-items:center;cursor:pointer;flex:none}
.sgv .rec i{width:52px;height:52px;border-radius:50%;background:#F04F5F;transition:all .2s}
.sgv .rec.on i{width:28px;height:28px;border-radius:7px}
.sgv .t{font:600 1rem/1 var(--ui);font-variant-numeric:tabular-nums;min-width:4.5rem}
.sgv .t.on::before{content:'';display:inline-block;width:9px;height:9px;border-radius:50%;background:#F04F5F;margin-right:.45rem;vertical-align:1px}
.sgv .lnk{background:none;border:0;color:#fff;font:500 .92rem var(--ui);text-decoration:underline;cursor:pointer;padding:.4rem;min-width:4.5rem;text-align:right}
.sgv .x{background:rgba(255,255,255,.14);border:0;color:#fff;border-radius:99px;padding:.55rem 1rem;font:600 .9rem var(--ui);cursor:pointer}
.sgv .msg{flex:1;display:grid;place-items:center;text-align:center;padding:2rem;color:#C9D1E0;line-height:1.6}`;
    document.head.appendChild(s);
  };
  const pickType = () => {
    if (!window.MediaRecorder) return null;
    return ['video/mp4;codecs=avc1,mp4a', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  };
  // Resolves with { blob, type, seconds } or null if they cancel
  SG.recordVideo = ({ title = 'Record what is happening' } = {}) =>
    new Promise((resolve) => {
      vcss();
      const el = document.createElement('div');
      el.className = 'sgv';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', title);
      document.body.appendChild(el);
      let stream = null, rec = null, parts = [], started = 0, tick = null, type = '';
      const stopCam = () => { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; };
      const close = (v) => { clearInterval(tick); try { if (rec && rec.state !== 'inactive') rec.stop(); } catch {} stopCam(); el.remove(); resolve(v); };
      const file = document.createElement('input');
      file.type = 'file';
      file.accept = 'video/*';
      file.setAttribute('capture', 'environment');
      file.addEventListener('change', () => {
        const f = file.files[0];
        if (!f) return;
        if (f.size > VMAX_BYTES) { SG.toast('That video is too big. Keep it under 2 minutes.', 'bad'); return; }
        review(f, f.type || 'video/mp4', 0);
      });
      const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
      function review(blob, t, secs) {
        stopCam();
        const url = URL.createObjectURL(blob);
        el.innerHTML = `<div class="top"><span class="t">${secs ? mmss(secs) : ''}</span><button class="x" data-x>Cancel</button></div><video src="${url}" controls playsinline></video>
          <div class="bar"><button class="lnk" data-again style="text-align:left">Record again</button><button class="btn primary" data-use style="flex:1;max-width:260px">Use this video</button></div>`;
        el.querySelector('[data-x]').onclick = () => { URL.revokeObjectURL(url); close(null); };
        el.querySelector('[data-again]').onclick = () => { URL.revokeObjectURL(url); camera(); };
        el.querySelector('[data-use]').onclick = () => { URL.revokeObjectURL(url); close({ blob, type: t, seconds: secs }); };
      }
      async function camera() {
        type = pickType();
        el.innerHTML = `<div class="top"><span class="t" data-t>${mmss(0)}</span><button class="x" data-x>Cancel</button></div><video muted playsinline autoplay></video>
          <div class="bar"><span class="t" style="opacity:.75;font-size:.8rem">Up to 2 min</span><button class="rec" data-rec aria-label="Start recording"><i></i></button><button class="lnk" data-file>From phone</button></div>`;
        el.querySelector('[data-x]').onclick = () => close(null);
        el.querySelector('[data-file]').onclick = () => file.click();
        if (type == null || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return noCam('This phone can’t record inside the app.');
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } }, audio: true });
        } catch {
          return noCam('Allow the camera and microphone for SwiftGo to record here.');
        }
        const v = el.querySelector('video');
        v.srcObject = stream;
        const btn = el.querySelector('[data-rec]'), tEl = el.querySelector('[data-t]');
        btn.onclick = () => {
          if (rec && rec.state === 'recording') return rec.stop();
          parts = [];
          try { rec = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 700000, audioBitsPerSecond: 64000 }); } catch { rec = new MediaRecorder(stream); }
          rec.ondataavailable = (e) => e.data && e.data.size && parts.push(e.data);
          rec.onstop = () => {
            clearInterval(tick);
            const secs = Math.round((Date.now() - started) / 1000);
            const t = (rec.mimeType || type || 'video/webm');
            const blob = new Blob(parts, { type: t });
            if (blob.size > VMAX_BYTES) { SG.toast('That video is too big. Please record a shorter one.', 'bad'); return camera(); }
            review(blob, t, secs);
          };
          rec.start(1000);
          started = Date.now();
          btn.classList.add('on');
          btn.setAttribute('aria-label', 'Stop recording');
          tEl.classList.add('on');
          tick = setInterval(() => { const s = (Date.now() - started) / 1000; tEl.textContent = mmss(s); if (s >= VMAX_S) rec.stop(); }, 250);
        };
      }
      function noCam(why) {
        stopCam();
        el.innerHTML = `<div class="top"><span></span><button class="x" data-x>Cancel</button></div><div class="msg"><div><p style="margin-bottom:1.2rem">${esc(why)}</p><button class="btn primary" data-file>Record with the phone camera</button></div></div>`;
        el.querySelector('[data-x]').onclick = () => close(null);
        el.querySelector('[data-file]').onclick = () => file.click();
      }
      camera();
    });

  // Send a report (and its video, in pieces). opts: { token, onSignedOut, body, video, onProgress }
  SG.sendReport = async ({ token, onSignedOut, body, video, onProgress = () => {} }) => {
    const call = (m, p, b) => SG.api(m, p, b, { token, onSignedOut });
    const j = await call('POST', '/reports', { ...body, video: video ? { type: video.type, size: video.blob.size, seconds: video.seconds } : undefined });
    const r = j.report;
    if (!video || (r.video && r.video.complete)) return r;
    const size = r.chunkSize, n = Math.ceil(video.blob.size / size);
    for (let i = 0; i < n; i++) {
      let ok = false;
      for (let tries = 0; tries < 3 && !ok; tries++) {
        try {
          const res = await fetch(`/api/reports/${r.id}/video/${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer ' + token }, body: video.blob.slice(i * size, (i + 1) * size) });
          if (res.status === 401 && onSignedOut) onSignedOut();
          if (res.ok) ok = true;
          else if (res.status < 500) { const e = await res.json().catch(() => ({})); throw Object.assign(new Error(e.error || 'The video could not be sent.'), { status: res.status }); }
        } catch (e) {
          if (e.status) throw e;
          if (tries === 2) throw Object.assign(new Error("You're offline. Your report was not sent. Try again when you have a signal."), { offline: true });
          await new Promise((x) => setTimeout(x, 1500));
        }
      }
      onProgress((i + 1) / n);
    }
    return (await call('POST', `/reports/${r.id}/video/done`)).report;
  };

  window.SG = SG;
})();

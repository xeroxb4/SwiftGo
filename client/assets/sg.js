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

  // ---------- Live map (Leaflet + OpenStreetMap, loaded only when a map is shown) ----------
  let leaflet = null;
  const loadLeaflet = () =>
    leaflet ||
    (leaflet = new Promise((ok, no) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(css);
      const js = document.createElement('script');
      js.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      js.onload = () => ok(window.L);
      js.onerror = () => { leaflet = null; no(new Error('The map could not load. Check your connection.')); };
      document.head.appendChild(js);
      const st = document.createElement('style');
      st.textContent = `.sgmap{height:260px;border-radius:16px;overflow:hidden;border:1px solid var(--line2);background:#0D1424;position:relative;z-index:0}
.sgmap .leaflet-control-attribution{font-size:9px;background:rgba(255,255,255,.75)}
.sgmap{background:#E9ECF1}
.sgmap .leaflet-tile-pane{filter:grayscale(1) brightness(1.06) contrast(.86)}
[data-theme=dark] .sgmap{background:#0D1322}
[data-theme=dark] .sgmap .leaflet-tile-pane{filter:invert(1) hue-rotate(190deg) grayscale(.88) brightness(.8) contrast(.9)}
[data-theme=dark] .sgmap .leaflet-control-attribution{background:rgba(13,20,36,.75);color:#8E98AD}
[data-theme=dark] .sgmap .leaflet-control-attribution a{color:#6E9BFF}
.sgmap .leaflet-tooltip{background:var(--s1,#fff);color:var(--text,#0A0F1C);border:1px solid var(--line2,rgba(0,0,0,.15));border-radius:9px;box-shadow:0 4px 14px rgba(0,0,0,.25)}
.sgmap .leaflet-tooltip-top::before{border-top-color:var(--s1,#fff)}
.sg-veh{width:30px;height:56px;transition:transform .25s linear;filter:drop-shadow(0 3px 4px rgba(0,0,0,.4))}
.sg-veh svg{width:100%;height:100%;display:block}
.sg-vehw{position:relative;width:56px;height:56px;display:grid;place-items:center}
.sg-vehw.here::before{content:'';position:absolute;inset:-4px;border-radius:50%;animation:sgpulse2 1.3s ease-out infinite}
@keyframes sgpulse2{0%{box-shadow:0 0 0 0 rgba(22,199,132,.75)}100%{box-shadow:0 0 0 26px rgba(22,199,132,0)}}
.sg-bus{width:34px;height:34px;border-radius:50%;background:#3D7BFF;border:3px solid #fff;box-shadow:0 4px 14px rgba(0,0,0,.5);display:grid;place-items:center;color:#fff}
.sg-bus.me{background:#16C784}
.sg-busw{position:relative;width:34px;height:34px}
.sg-busw .dir{position:absolute;inset:-9px;transition:transform .8s ease}
.sg-busw .dir::before{content:'';position:absolute;left:50%;top:0;transform:translateX(-50%);border:6px solid transparent;border-bottom:9px solid #3D7BFF;border-top:0}
.sg-busw.me .dir::before{border-bottom-color:#16C784}
.sg-busw.here .sg-bus{animation:sgpulse 1.2s ease-out infinite}
@keyframes sgpulse{0%{box-shadow:0 0 0 0 rgba(22,199,132,.7),0 4px 14px rgba(0,0,0,.5)}100%{box-shadow:0 0 0 22px rgba(22,199,132,0),0 4px 14px rgba(0,0,0,.5)}}
.sg-me{width:16px;height:16px;border-radius:50%;background:#3D9BFF;border:3px solid #fff;box-shadow:0 0 0 6px rgba(61,155,255,.25)}
.sg-stop{width:12px;height:12px;border-radius:50%;background:#0D1424;border:3px solid #8E98AD}
.sg-stop.done{border-color:#5E6880;opacity:.7}.sg-stop.cur{border-color:#3D7BFF}.sg-stop.dest{border-color:#16C784;width:16px;height:16px;background:#16C784}
.sgmap .leaflet-tooltip{font:600 11px/1.2 Inter,system-ui,sans-serif;padding:2px 6px}
.sg-pick{position:relative;width:26px;height:26px}
.sg-pick::before{content:'';position:absolute;inset:-8px;border-radius:50%;background:rgba(61,123,255,.28);animation:sgpick 1.8s ease-out infinite}
.sg-pick i{position:absolute;inset:0;border-radius:50%;background:linear-gradient(135deg,#3D7BFF,#16C784);box-shadow:0 3px 10px rgba(0,0,0,.4),0 0 0 3px var(--s1,#fff)}
.sg-pick i::after{content:'';position:absolute;inset:7px;border-radius:50%;background:var(--s1,#fff)}
.sg-drop{width:22px;height:22px;background:#16C784;border-radius:7px 7px 7px 2px;transform:rotate(-45deg);box-shadow:0 3px 10px rgba(0,0,0,.4),0 0 0 3px var(--s1,#fff)}
.sg-drop::after{content:'';display:block;width:8px;height:8px;margin:7px;background:var(--s1,#fff);border-radius:50%}
@keyframes sgpick{0%{transform:scale(.6);opacity:1}100%{transform:scale(1.6);opacity:0}}
.sgmap .leaflet-tooltip.sg-tip{padding:5px 9px;border-radius:10px}
.sgmap .leaflet-tooltip.sg-tip small{display:block;font-weight:700;font-size:9px;letter-spacing:.08em;text-transform:uppercase;background:linear-gradient(90deg,#3D7BFF,#16C784);-webkit-background-clip:text;background-clip:text;color:transparent}`;
      document.head.appendChild(st);
    }));
  // Top view of a minibus pointing up (north), in the route's colour; turned to the bus's heading.
  // Mirrors, wheels, windshield, side windows, roof with air-con, SwiftGo stripe, head and tail lights.
  let vehN = 0;
  const VEH_SVG = (c) => {
    const id = 'v' + ++vehN;
    return `<svg viewBox="0 0 40 74"><defs><linearGradient id="g${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3D7BFF"/><stop offset="1" stop-color="#16C784"/></linearGradient><linearGradient id="s${id}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#000" stop-opacity=".2"/><stop offset=".25" stop-color="#000" stop-opacity="0"/><stop offset=".75" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".2"/></linearGradient></defs>
<rect x="5.6" y="17" width="3" height="8" rx="1.2" fill="#141A28"/><rect x="31.4" y="17" width="3" height="8" rx="1.2" fill="#141A28"/><rect x="5.8" y="53" width="3" height="8" rx="1.2" fill="#141A28"/><rect x="31.2" y="53" width="3" height="8" rx="1.2" fill="#141A28"/>
<rect x="1.5" y="13" width="5" height="3.2" rx="1.4" fill="#141A28"/><rect x="33.5" y="13" width="5" height="3.2" rx="1.4" fill="#141A28"/>
<path d="M8 10 Q8 3 20 3 Q32 3 32 10 L32.5 66 Q32.5 71 27.5 71 L12.5 71 Q7.5 71 7.5 66 Z" fill="${c}"/>
<path d="M8 10 Q8 3 20 3 Q32 3 32 10 L32.5 66 Q32.5 71 27.5 71 L12.5 71 Q7.5 71 7.5 66 Z" fill="url(#s${id})" stroke="#fff" stroke-width="1.6"/>
<path d="M10.5 9.5 Q20 5.5 29.5 9.5 L28 18.5 Q20 16.8 12 18.5 Z" fill="#0F1626"/><path d="M13 10 Q20 7.8 27 10 L26.4 12.2 Q20 10.6 13.6 12.2 Z" fill="#fff" opacity=".3"/>
<rect x="9.2" y="21" width="2.4" height="40" rx="1.2" fill="#0F1626" opacity=".85"/><rect x="28.4" y="21" width="2.4" height="40" rx="1.2" fill="#0F1626" opacity=".85"/>
<rect x="12.6" y="20.5" width="14.8" height="42" rx="3.5" fill="#fff" opacity=".22"/><rect x="18.6" y="20.5" width="2.8" height="42" fill="url(#g${id})"/>
<rect x="14.8" y="35" width="10.4" height="9" rx="2" fill="#fff" opacity=".6"/><rect x="16.4" y="37" width="7.2" height="1.4" rx=".7" fill="${c}" opacity=".6"/><rect x="16.4" y="40.2" width="7.2" height="1.4" rx=".7" fill="${c}" opacity=".6"/>
<rect x="11.5" y="64.5" width="17" height="4" rx="1.6" fill="#0F1626" opacity=".75"/>
<rect x="9.6" y="3.8" width="5" height="2.4" rx="1.2" fill="#FFF2B3"/><rect x="25.4" y="3.8" width="5" height="2.4" rx="1.2" fill="#FFF2B3"/>
<rect x="8.6" y="68.6" width="4.2" height="2" rx="1" fill="#FF4D5E"/><rect x="27.2" y="68.6" width="4.2" height="2" rx="1" fill="#FF4D5E"/></svg>`;
  };
  const BUS_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 17h14M6 17V7a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3v10M6 11h12"/><circle cx="8.5" cy="19.5" r="1.3"/><circle cx="15.5" cy="19.5" r="1.3"/></svg>';
  // SG.map(el) → { stops(list), bus(pos, {label, mine}), buses(list), me(pos), fit(), destroy() }
  //   stops: [{ lat, lng, name, state: 'done'|'cur'|'dest'|'' }] (stops without a location are skipped)
  SG.map = async (el) => {
    const L = await loadLeaflet();
    el.classList.add('sgmap');
    const m = L.map(el, { zoomControl: false, attributionControl: true }).setView([5.6, -0.1], 11); // Greater Accra until we know more
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap', referrerPolicy: 'strict-origin-when-cross-origin' }).addTo(m);
    let stopLayer = L.layerGroup().addTo(m), busLayer = L.layerGroup().addTo(m), meMark = null, fitted = false, touched = 0;
    const marks = new Map(); // bus id → { m: marker, at, raf, bearing }
    let pathLine = null, trackLine = null, roadPts = null, cum = null, trackTo = null, trackKey = null, trackBack = false;
    // ---- distances along the road (metres), so the bus can drive on the line ----
    const segLen = (a, b) => { const x = (b[1] - a[1]) * Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180) * 111320, y = (b[0] - a[0]) * 110540; return Math.hypot(x, y); };
    const prep = () => { cum = [0]; for (let i = 1; i < roadPts.length; i++) cum[i] = cum[i - 1] + segLen(roadPts[i - 1], roadPts[i]); };
    // nearest point on the road to (lat,lng): { d: metres along the road, off: metres away from it }
    const snapTo = (lat, lng) => {
      let best = null;
      const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 110540;
      for (let i = 1; i < roadPts.length; i++) {
        const a = roadPts[i - 1], b = roadPts[i];
        const ax = (a[1] - lng) * kx, ay = (a[0] - lat) * ky, bx = (b[1] - lng) * kx, by = (b[0] - lat) * ky;
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
        const px = ax + t * dx, py = ay + t * dy, off = Math.hypot(px, py);
        if (!best || off < best.off) best = { d: cum[i - 1] + t * (cum[i] - cum[i - 1]), off };
      }
      return best;
    };
    // the point at distance d along the road, and the road's direction there (degrees from north)
    const pointAt = (d) => {
      d = Math.max(0, Math.min(cum[cum.length - 1], d));
      let i = 1;
      while (i < cum.length - 1 && cum[i] < d) i++;
      const a = roadPts[i - 1], b = roadPts[i], L1 = cum[i] - cum[i - 1] || 1, t = (d - cum[i - 1]) / L1;
      return { lat: a[0] + (b[0] - a[0]) * t, lng: a[1] + (b[1] - a[1]) * t, brg: bearing({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] }) };
    };
    // the road between two distances (in travel order)
    const sliceRoad = (d1, d2) => {
      const lo = Math.min(d1, d2), hi = Math.max(d1, d2), p1 = pointAt(lo), p2 = pointAt(hi), mid = [];
      for (let i = 0; i < cum.length; i++) if (cum[i] > lo && cum[i] < hi) mid.push(roadPts[i]);
      const out = [[p1.lat, p1.lng], ...mid, [p2.lat, p2.lng]];
      return d1 <= d2 ? out : out.reverse();
    };
    const ON_ROAD_M = 120; // a GPS fix this close to the road is put on the road
    // every place the road passes within maxOff metres of (lat,lng): [{ d, off }] (one per pass)
    const passesNear = (lat, lng, maxOff) => {
      const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 110540, hits = [];
      for (let i = 1; i < roadPts.length; i++) {
        const a = roadPts[i - 1], b = roadPts[i];
        const ax = (a[1] - lng) * kx, ay = (a[0] - lat) * ky, bx = (b[1] - lng) * kx, by = (b[0] - lat) * ky;
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
        const off = Math.hypot(ax + t * dx, ay + t * dy);
        if (off <= maxOff) {
          const d = cum[i - 1] + t * (cum[i] - cum[i - 1]), last = hits[hits.length - 1];
          if (last && d - last.d < 150) { if (off < last.off) { last.d = d; last.off = off; } } // same pass
          else hits.push({ d, off });
        }
      }
      return hits;
    };
    // where on the road the bus will reach this stop: the first pass ahead of it (or the nearest if none is ahead)
    const stopOnRoad = (stop, fromD, back) => {
      const near = passesNear(stop.lat, stop.lng, 150);
      if (!near.length) { const z = snapTo(stop.lat, stop.lng); return z.off <= 250 ? z : null; }
      if (fromD == null) return near.reduce((x, y) => (y.off < x.off ? y : x));
      const ahead = near.filter((h) => (back ? h.d <= fromD + 30 : h.d >= fromD - 30));
      const pool = ahead.length ? ahead : near;
      return pool.reduce((x, y) => (Math.abs(y.d - fromD) < Math.abs(x.d - fromD) ? y : x));
    };
    let walkLine = null, trackCase = null;
    // which way the line goes here, as you see it on screen: look a little ahead and behind along the road
    // (wider when zoomed out), so a roundabout or a tiny bend doesn't turn the bus sideways
    const headingAt = (d, back) => {
      const mpp = 40075016 * Math.cos(m.getCenter().lat * Math.PI / 180) / Math.pow(2, m.getZoom() + 8);
      const w = Math.max(20, Math.min(4000, mpp * 22));
      const h = bearing(pointAt(d - w), pointAt(d + w));
      return back ? (h + 180) % 360 : h;
    };
    // redraw the bold line from the tracked bus to where you're going (it shrinks as the bus drives)
    const drawTrack = (fromLL, fromD) => {
      if (!trackTo) { trackLine && trackLine.remove(); trackLine = null; trackCase && trackCase.remove(); trackCase = null; walkLine && walkLine.remove(); walkLine = null; return; }
      let pts, walk = null;
      const z = roadPts && fromD != null ? stopOnRoad(trackTo, fromD, trackBack) : null;
      if (z) {
        pts = sliceRoad(fromD, z.d);
        const end = pointAt(z.d);
        if (z.off > 12) walk = [[end.lat, end.lng], [trackTo.lat, trackTo.lng]];
      } else pts = [[fromLL.lat, fromLL.lng], [trackTo.lat, trackTo.lng]];
      if (walk) { if (walkLine) walkLine.setLatLngs(walk); else walkLine = L.polyline(walk, { color: '#3D7BFF', weight: 3, opacity: 0.8, dashArray: '2 7', lineCap: 'round', interactive: false }).addTo(m); }
      else if (walkLine) { walkLine.remove(); walkLine = null; }
      const edge = (getComputedStyle(document.documentElement).getPropertyValue('--s1') || '#fff').trim() || '#fff';
      if (trackCase) { trackCase.setLatLngs(pts); trackCase.setStyle({ color: edge }); }
      else trackCase = L.polyline(pts, { color: edge, weight: 10, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(m);
      if (trackLine) trackLine.setLatLngs(pts);
      else trackLine = L.polyline(pts, { color: '#3D7BFF', weight: 5, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(m);
    };
    m.on('zoomend', () => { if (!roadPts) return; for (const mk of marks.values()) if (mk.d != null) { mk.bearing = headingAt(mk.d, mk.back); const e = mk.m.getElement && mk.m.getElement(), v = e && e.querySelector('.sg-veh'); if (v) v.style.transform = `rotate(${mk.bearing}deg)`; } });
    m.on('dragstart zoomstart', (e) => { if (e && e.hard !== false && !m._flying) touched = Date.now(); });
    const bearing = (a, b) => { const r = Math.PI / 180, y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r), x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r); return (Math.atan2(y, x) / r + 360) % 360; };
    const pts = () => { const a = []; stopLayer.eachLayer((l) => l.getLatLng && a.push(l.getLatLng())); busLayer.eachLayer((l) => a.push(l.getLatLng())); if (meMark) a.push(meMark.getLatLng()); return a; };
    const api = {
      map: m,
      // the road the route follows (lat/lng pairs); drawn faint under everything
      path(coords) {
        pathLine && pathLine.remove();
        roadPts = Array.isArray(coords) && coords.length > 1 ? coords : null;
        if (roadPts) prep(); else cum = null;
        for (const mk of marks.values()) mk.d = null; // re-snap on the next position
        pathLine = roadPts ? L.polyline(roadPts, { color: '#5E6880', weight: 5, opacity: 0.35, interactive: false }).addTo(m) : null;
        if (pathLine) pathLine.bringToBack();
        return api;
      },
      // bold line from the bus to where you are going (along the road if we have it)
      track(from, to) {
        trackTo = to && Number.isFinite(to.lat) ? to : null;
        const mk = trackKey && marks.get(trackKey);
        if (!trackTo || (!mk && !(from && Number.isFinite(from.lat)))) { trackLine && trackLine.remove(); trackLine = null; trackCase && trackCase.remove(); trackCase = null; walkLine && walkLine.remove(); walkLine = null; return api; }
        if (mk) drawTrack(mk.m.getLatLng(), mk.d);
        else drawTrack(from, roadPts ? snapTo(from.lat, from.lng).d : null);
        return api;
      },
      stops(list) {
        stopLayer.clearLayers();
        const ok = (list || []).filter((s) => s && Number.isFinite(s.lat) && Number.isFinite(s.lng));
        if (ok.length > 1 && !roadPts) L.polyline(ok.map((s) => [s.lat, s.lng]), { color: '#3D7BFF', weight: 4, opacity: 0.55 }).addTo(stopLayer);
        ok.forEach((s) => {
          if (s.state === 'pick' || s.state === 'drop') {
            const pick = s.state === 'pick';
            L.marker([s.lat, s.lng], { zIndexOffset: 800, icon: L.divIcon({ className: '', html: pick ? '<div class="sg-pick"><i></i></div>' : '<div class="sg-drop"></div>', iconSize: pick ? [26, 26] : [20, 20], iconAnchor: pick ? [13, 13] : [10, 10] }) })
              .bindTooltip(`<small>${pick ? 'Pick-up' : 'Drop-off'}</small>${esc(s.name || '')}`, { direction: 'top', offset: [0, pick ? -15 : -12], permanent: true, className: 'sg-tip' }).addTo(stopLayer);
            return;
          }
          L.marker([s.lat, s.lng], { icon: L.divIcon({ className: '', html: `<div class="sg-stop ${s.state || ''}"></div>`, iconSize: [16, 16], iconAnchor: [8, 8] }) }).bindTooltip(esc(s.name || ''), { direction: 'top', offset: [0, -8], permanent: s.state === 'dest' || s.state === 'cur' }).addTo(stopLayer);
        });
        return api;
      },
      // buses: [{ id, pos, label, mine, here }] — each bus glides to its new position and turns to face where it's going
      buses(list) {
        const want = (list || []).filter((b) => b && b.pos);
        const keep = new Set(want.map((b, i) => String(b.id || b.label || i)));
        for (const [k, mk] of marks) if (!keep.has(k)) { busLayer.removeLayer(mk.m); marks.delete(k); }
        want.forEach((b, i) => {
          const k = String(b.id || b.label || i);
          const prev = marks.get(k);
          let sn = null;
          if (roadPts) {
            const near = passesNear(b.pos.lat, b.pos.lng, ON_ROAD_M);
            if (!near.length) sn = snapTo(b.pos.lat, b.pos.lng);
            else if (prev && prev.d != null) {
              // how plausible is each place on the road, given where the bus was: a little ahead is best,
              // going backwards or jumping far is unlikely (a dual carriageway or a loop is right next to it)
              const dir = (prev.back != null ? prev.back : !!b.back) ? -1 : 1;
              const score = (h) => { const step = (h.d - prev.d) * dir; return h.off + (step < -40 ? 2000 + Math.abs(step) : step > 3000 ? step : Math.abs(step) * 0.05); };
              sn = near.reduce((x, y) => (score(y) < score(x) ? y : x));
            } else sn = near.reduce((x, y) => (y.off < x.off ? y : x));
          }
          const onRoad = sn && sn.off <= ON_ROAD_M;
          const to = onRoad ? (() => { const p = pointAt(sn.d); return L.latLng(p.lat, p.lng); })() : L.latLng(b.pos.lat, b.pos.lng);
          if (b.track) { trackKey = k; trackBack = !!b.back; }
          let mk = prev;
          if (!mk) {
            const m = L.marker(to, { zIndexOffset: 1000, icon: L.divIcon({ className: '', html: `<div class="sg-vehw"><div class="sg-veh">${VEH_SVG(b.mine ? '#16C784' : b.color || '#3D7BFF')}</div></div>`, iconSize: [56, 56], iconAnchor: [28, 28] }) })
              .bindTooltip(esc(b.label || 'Bus'), { direction: 'top', offset: [0, -28], permanent: !!(b.mine || b.here || b.showLabel) }).addTo(busLayer);
            mk = { m, at: Date.now(), d: onRoad ? sn.d : null };
            if (onRoad) { mk.back = !!b.back; mk.bearing = headingAt(sn.d, mk.back); }
            marks.set(k, mk);
            if (k === trackKey) drawTrack(to, mk.d);
          } else {
            const from = mk.m.getLatLng(), gap = Math.min(5000, Math.max(800, Date.now() - mk.at));
            mk.at = Date.now();
            const veh = () => { const e = mk.m.getElement && mk.m.getElement(); return e && e.querySelector('.sg-veh'); };
            if (onRoad && mk.d != null && Math.abs(sn.d - mk.d) > 1 && Math.abs(sn.d - mk.d) < 30000) {
              // drive along the road from where it is to the new spot, turning with each bend
              const d0 = mk.d, d1 = sn.d, back = mk.back != null && Math.abs(d1 - d0) < 40 ? mk.back : b.back != null ? !!b.back : d1 < d0, t0 = performance.now();
              cancelAnimationFrame(mk.raf);
              const step = (t) => {
                const f = Math.min(1, (t - t0) / gap), d = d0 + (d1 - d0) * f, p = pointAt(d);
                mk.d = d; mk.m.setLatLng([p.lat, p.lng]);
                mk.back = back; mk.bearing = headingAt(d, back);
                const v = veh(); if (v) v.style.transform = `rotate(${mk.bearing}deg)`;
                if (k === trackKey) drawTrack(L.latLng(p.lat, p.lng), d);
                if (f < 1) mk.raf = requestAnimationFrame(step);
              };
              mk.raf = requestAnimationFrame(step);
            } else if (from.distanceTo(to) > 2 && from.distanceTo(to) < 30000) {
              mk.d = onRoad ? sn.d : null;
              const t0 = performance.now();
              cancelAnimationFrame(mk.raf);
              const step = (t) => { const f = Math.min(1, (t - t0) / gap), e = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2; mk.m.setLatLng([from.lat + (to.lat - from.lat) * e, from.lng + (to.lng - from.lng) * e]); if (f < 1) mk.raf = requestAnimationFrame(step); };
              mk.raf = requestAnimationFrame(step);
              mk.bearing = bearing(from, to);
              if (k === trackKey) drawTrack(to, mk.d);
            } else { mk.m.setLatLng(to); mk.d = onRoad ? sn.d : null; if (k === trackKey) drawTrack(to, mk.d); }
            mk.m.setTooltipContent(esc(b.label || 'Bus'));
          }
          const el = mk.m.getElement && mk.m.getElement();
          const w = el && el.querySelector('.sg-vehw');
          if (w) {
            w.classList.toggle('here', !!b.here);
            const hd = onRoad && Number.isFinite(mk.bearing) ? mk.bearing : Number.isFinite(b.pos.heading) && b.pos.heading !== null ? b.pos.heading : Number.isFinite(mk.bearing) ? mk.bearing : b.bearing;
            if (Number.isFinite(hd)) w.querySelector('.sg-veh').style.transform = `rotate(${hd}deg)`;
          }
          if ((b.mine || b.here || b.showLabel) && !mk.m.isTooltipOpen()) mk.m.openTooltip();
        });
        return api;
      },
      // keep these points in view as the bus moves (unless the person has just moved the map themselves)
      follow(points, o = {}) {
        const a = (points || []).filter((p) => p && Number.isFinite(p.lat)).map((p) => L.latLng(p.lat, p.lng));
        if (!a.length || Date.now() - touched < 20000) return api;
        // already comfortably in view (and not tiny): leave the map still, so nothing jumps
        const size = m.getSize(), inner = L.bounds(L.point(60, 70 + (o.top || 0)), L.point(size.x - 60, size.y - 40 - (o.bottom || 0)));
        const px = a.map((p) => m.latLngToContainerPoint(p));
        const allIn = px.every((p) => inner.contains(p));
        const spread = px.length > 1 ? Math.max(...px.map((p) => p.x)) - Math.min(...px.map((p) => p.x)) + Math.max(...px.map((p) => p.y)) - Math.min(...px.map((p) => p.y)) : 999;
        if (allIn && (spread > 120 || m.getZoom() >= 16)) return api;
        m._flying = true; setTimeout(() => { m._flying = false; }, 1200);
        if (a.length === 1) { const sz = m.getSize(); m.panTo(m.unproject(m.project(a[0]).add([0, (o.bottom || 0) / 2 - (o.top || 0) / 2])), { animate: true }); void sz; } else m.flyToBounds(L.latLngBounds(a), { paddingTopLeft: [70, 70 + (o.top || 0)], paddingBottomRight: [70, 40 + (o.bottom || 0)], maxZoom: 16, duration: 0.8 });
        return api;
      },
      bus(pos, o = {}) { return api.buses(pos ? [{ id: 'one', pos, label: o.label, mine: o.mine, here: o.here, track: o.track }] : []); },
      me(pos) {
        if (!pos) { if (meMark) { meMark.remove(); meMark = null; } return api; }
        if (!meMark) meMark = L.marker([pos.lat, pos.lng], { zIndexOffset: 900, icon: L.divIcon({ className: '', html: '<div class="sg-me"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) }).bindTooltip('You', { direction: 'top', offset: [0, -8] }).addTo(m);
        else meMark.setLatLng([pos.lat, pos.lng]);
        return api;
      },
      // Fit everything once; later calls only follow the bus if it moves out of view
      fit(force) {
        const a = pts();
        if (!a.length) return api;
        m._flying = true; setTimeout(() => { m._flying = false; }, 1200);
        if (force || !fitted) { if (a.length === 1) m.setView(a[0], 15); else m.fitBounds(L.latLngBounds(a), { padding: [30, 30], maxZoom: 16 }); fitted = true; }
        else { let out = false; busLayer.eachLayer((l) => { if (!m.getBounds().pad(-0.1).contains(l.getLatLng())) out = true; }); if (out) busLayer.eachLayer((l) => m.panTo(l.getLatLng())); }
        return api;
      },
      destroy() { m.remove(); },
    };
    setTimeout(() => m.invalidateSize(), 60);
    return api;
  };
  const roadCache = {};
  SG.roadPath = (routeId) => roadCache[routeId] || (roadCache[routeId] = fetch('/api/routes/' + routeId + '/path').then((r) => r.json()).then((j) => j.path || null).catch(() => { delete roadCache[routeId]; return null; }));
  // Follow this phone's location. Returns a stop() function.
  SG.watchMe = (cb, onErr) => {
    if (!navigator.geolocation) { onErr && onErr(new Error('This phone can’t share its location.')); return () => {}; }
    const id = navigator.geolocation.watchPosition(
      (p) => cb({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, heading: p.coords.heading, speed: p.coords.speed }),
      (e) => onErr && onErr(new Error(e.code === 1 ? 'Allow location for SwiftGo to see yourself on the map.' : 'Your location is not available right now.')),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
    );
    return () => navigator.geolocation.clearWatch(id);
  };

  // ---------- Light / dark mode: 'system' (follows the phone), 'light' or 'dark' ----------
  SG.theme = {
    get: () => { try { return localStorage.getItem('sg_theme') || 'system'; } catch { return 'system'; } },
    resolved: () => { const t = SG.theme.get(); return t === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : t; },
    apply() {
      const r = SG.theme.resolved();
      document.documentElement.dataset.theme = r;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = r === 'light' ? '#F2F5FA' : '#070B14';
      document.dispatchEvent(new CustomEvent('sg:theme', { detail: r }));
      return r;
    },
    set(t) { try { t === 'system' ? localStorage.removeItem('sg_theme') : localStorage.setItem('sg_theme', t); } catch {} return SG.theme.apply(); },
    // pages that support both looks call this once
    init() {
      SG.theme.apply();
      matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (SG.theme.get() === 'system') SG.theme.apply(); });
    },
  };

  // ---------- Install this app on the phone (home-screen app) ----------
  // Android/Chrome offers an install prompt we can trigger from a button; iPhone needs Share → Add to Home Screen.
  let installEvt = null;
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; document.dispatchEvent(new Event('sg:installable')); });
  addEventListener('appinstalled', () => { installEvt = null; document.querySelectorAll('.sg-inst').forEach((x) => x.remove()); });
  SG.install = {
    installed: () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
    ios: () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent),
    // Puts an "Install <name>" card at the start of `slot` when installing is possible and not dismissed.
    // force: show even if dismissed before (e.g. arriving from the Get the app page).
    offer(slot, { name, icon, key, force } = {}) {
      if (!slot || SG.install.installed()) return;
      const k = 'sg_inst_no_' + (key || name);
      let dismissed = false;
      try { dismissed = !!localStorage.getItem(k); } catch {}
      if (dismissed && !force) return;
      const draw = () => {
        if (slot.querySelector('.sg-inst') || SG.install.installed()) return;
        const ios = SG.install.ios();
        if (!installEvt && !ios) return; // this browser can't install (or it already is)
        const el = document.createElement('div');
        el.className = 'sg-inst';
        el.style.cssText = 'display:flex;align-items:center;gap:.8rem;padding:.8rem .9rem;border-radius:16px;background:var(--s1);border:1px solid var(--line2);margin-bottom:1rem';
        el.innerHTML = `<img src="${esc(icon)}" alt="" width="44" height="44" style="border-radius:11px;flex:none"><span style="flex:1;min-width:0"><b style="display:block">Install ${esc(name)}</b><span style="font-size:.85rem;color:var(--muted)">${ios ? 'Add it to your Home Screen. Opens full screen, works offline.' : 'Get the app on your phone. Opens full screen, works offline.'}</span></span><button type="button" class="btn primary sm" data-go>${ios ? 'How' : 'Install'}</button><button type="button" class="btn ghost sm" data-x aria-label="Not now" style="padding:.5rem .7rem">✕</button>`;
        el.querySelector('[data-x]').onclick = () => { try { localStorage.setItem(k, '1'); } catch {} el.remove(); };
        el.querySelector('[data-go]').onclick = async () => {
          if (installEvt) { installEvt.prompt(); const r = await installEvt.userChoice.catch(() => ({})); if (r.outcome === 'accepted') el.remove(); installEvt = null; return; }
          SG.choose({ title: `Add ${name} to your Home Screen`, options: [
            { value: 1, label: '1. Tap the Share button', sub: 'The square with an arrow, at the bottom of Safari' },
            { value: 2, label: '2. Tap “Add to Home Screen”', sub: 'Scroll down the list if you don’t see it' },
            { value: 3, label: '3. Tap “Add”', sub: `${name} now opens from its own icon` },
          ] });
        };
        slot.prepend(el);
      };
      draw();
      document.addEventListener('sg:installable', draw);
    },
  };

  window.SG = SG;
})();

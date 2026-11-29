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

  window.SG = SG;
})();

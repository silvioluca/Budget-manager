// ─── Stato applicazione ───────────────────────────────────────
  const state = {
    sidebarOpen: false,
    theme: 'dark',
    activeSection: 'inserimento',
  };

  // ─── Backend Firestore (stessa interfaccia del vecchio Apps Script) ──
  // Le spese sono IMPACCHETTATE per anno in users/{uid}/spese_anni/{anno}
  // (campo json = array di righe con `ord` di inserimento): un caricamento
  // costa ~1 lettura per anno invece di 1 per spesa — fondamentale per
  // restare nei limiti gratuiti di Firestore.
  // Ogni row in memoria porta anno+ord: update/delete localizzano così
  // la riga dentro il doc dell'anno giusto.
  function _rowInfo(rowIndex) {
    const row = allRows.find(r => r.rowIndex === rowIndex);
    return row && { anno: String(row.anno), ord: row.ord };
  }

  function _rowArrayToDoc([data, costo, descrizione, categoria, tipo, mese, anno]) {
    return {
      data: String(data),
      costo: String(costo),
      descrizione: String(descrizione),
      categoria: String(categoria),
      tipo: String(tipo),
      mese: String(mese),
      anno: String(anno),
    };
  }

  // Dati per-utente: ogni account ha il suo spazio users/{uid}
  function _userBase() {
    const u = firebase.auth().currentUser;
    if (!u) throw new Error('Utente non autenticato');
    return 'users/' + u.uid;
  }

  async function _annoLoad(db, base, anno) {
    const d = await db.doc(base + '/spese_anni/' + anno).get();
    return d.exists ? JSON.parse(d.data().json) : [];
  }

  async function _annoSave(db, base, anno, arr) {
    const ref = db.doc(base + '/spese_anni/' + anno);
    if (arr.length) await ref.set({ json: JSON.stringify(arr) });
    else await ref.delete();
  }

  // Migrazione una tantum: dai vecchi doc singoli (users/{uid}/spese)
  // ai doc impacchettati per anno; poi cancella i doc singoli.
  async function _migratePackIfNeeded(db, base) {
    const probe = await db.collection(base + '/spese_anni').limit(1).get();
    if (!probe.empty) return;

    const legacy = await db.collection(base + '/spese').orderBy('ord').get();
    if (legacy.empty) return;

    const byAnno = {};
    legacy.docs.forEach((d, i) => {
      const v = d.data();
      const a = String(v.anno || '0');
      if (!byAnno[a]) byAnno[a] = [];
      byAnno[a].push({ ...v, ord: v.ord ?? i });
    });
    for (const anno of Object.keys(byAnno)) {
      await _annoSave(db, base, anno, byAnno[anno]);
    }
    for (let i = 0; i < legacy.docs.length; i += 450) {
      const batch = db.batch();
      legacy.docs.slice(i, i + 450).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
  }

  async function asCall(params) {
    const db   = firebase.firestore();
    const base = _userBase();
    try {
      switch (params.action) {

        case 'read_all': {
          await _migratePackIfNeeded(db, base);
          const [anniSnap, muSnap, paSnap, riSnap] = await Promise.all([
            db.collection(base + '/spese_anni').get(),
            db.doc(base + '/meta/mutuo').get(),
            db.doc(base + '/meta/patrimonio').get(),
            db.doc(base + '/meta/ricorrenti').get(),
          ]);
          const all = [];
          anniSnap.forEach(d => { all.push(...JSON.parse(d.data().json)); });
          all.sort((a, b) => a.ord - b.ord);
          const rows = all.map((v, i) => ({
            rowIndex: i + 1, ord: v.ord,
            data: v.data, costo: v.costo, descrizione: v.descrizione,
            categoria: v.categoria, tipo: v.tipo, mese: v.mese, anno: v.anno,
          }));
          return {
            status: 'ok',
            rows,
            mutuo:      muSnap.exists ? JSON.parse(muSnap.data().json) : [],
            patrimonio: paSnap.exists ? JSON.parse(paSnap.data().json) : [],
            ricorrenti: riSnap.exists ? JSON.parse(riSnap.data().json) : [],
          };
        }

        case 'append': {
          const doc = _rowArrayToDoc(JSON.parse(params.row));
          doc.ord = Date.now();
          const arr = await _annoLoad(db, base, doc.anno);
          arr.push(doc);
          await _annoSave(db, base, doc.anno, arr);
          sessionStorage.removeItem(CACHE_KEY);
          return { status: 'ok', doc };
        }

        case 'update': {
          const info = _rowInfo(params.rowIndex);
          if (!info) throw new Error('rowIndex non trovato');
          const doc = _rowArrayToDoc(JSON.parse(params.row));
          doc.ord = info.ord;

          if (doc.anno === info.anno) {
            const arr = await _annoLoad(db, base, info.anno);
            const idx = arr.findIndex(r => r.ord === info.ord);
            if (idx < 0) throw new Error('riga non trovata');
            arr[idx] = doc;
            await _annoSave(db, base, info.anno, arr);
          } else {
            // La data è cambiata anno: sposta la riga tra i due doc
            const vecchio = await _annoLoad(db, base, info.anno);
            await _annoSave(db, base, info.anno, vecchio.filter(r => r.ord !== info.ord));
            const nuovo = await _annoLoad(db, base, doc.anno);
            nuovo.push(doc);
            await _annoSave(db, base, doc.anno, nuovo);
          }
          sessionStorage.removeItem(CACHE_KEY);
          return { status: 'ok' };
        }

        case 'delete': {
          const info = _rowInfo(params.rowIndex);
          if (!info) throw new Error('rowIndex non trovato');
          const arr = await _annoLoad(db, base, info.anno);
          await _annoSave(db, base, info.anno, arr.filter(r => r.ord !== info.ord));
          sessionStorage.removeItem(CACHE_KEY);
          return { status: 'ok' };
        }

        // Azioni di gruppo: raggruppa per anno, 1 lettura + 1 scrittura per anno.
        // params.ords = JSON array di ord; update_many applica params.fields
        // (solo categoria/tipo: campi che non spostano la riga di anno).
        case 'update_many':
        case 'delete_many': {
          const ords = new Set(JSON.parse(params.ords));
          const fields = params.action === 'update_many' ? JSON.parse(params.fields) : null;
          if (fields && Object.keys(fields).some(k => !['categoria','tipo'].includes(k))) throw new Error('campo non valido');
          const anni = [...new Set(allRows.filter(r => ords.has(r.ord)).map(r => String(r.anno)))];
          for (const anno of anni) {
            const arr = await _annoLoad(db, base, anno);
            const out = fields
              ? arr.map(r => ords.has(r.ord) ? { ...r, ...fields } : r)
              : arr.filter(r => !ords.has(r.ord));
            await _annoSave(db, base, anno, out);
          }
          sessionStorage.removeItem(CACHE_KEY);
          return { status: 'ok' };
        }

        // Import CSV: raggruppa per anno, 1 lettura + 1 scrittura per anno
        case 'append_many': {
          const rows = JSON.parse(params.rows);
          let ord = Date.now();
          const byAnno = {};
          rows.forEach(r => {
            const doc = _rowArrayToDoc(r);
            doc.ord = ord++;
            if (!byAnno[doc.anno]) byAnno[doc.anno] = [];
            byAnno[doc.anno].push(doc);
          });
          for (const anno of Object.keys(byAnno)) {
            const arr = await _annoLoad(db, base, anno);
            arr.push(...byAnno[anno]);
            await _annoSave(db, base, anno, arr);
          }
          sessionStorage.removeItem(CACHE_KEY);
          return { status: 'ok' };
        }

        // Salva mutuo, patrimonio o ricorrenti (doc meta/{nome}, campo json)
        case 'save_meta': {
          if (!['mutuo','patrimonio','ricorrenti'].includes(params.doc)) throw new Error('doc non valido');
          await db.doc(base + '/meta/' + params.doc).set({ json: params.json });
          sessionStorage.removeItem(CACHE_KEY);
          return { status: 'ok' };
        }

        default:
          throw new Error('Azione sconosciuta: ' + params.action);
      }
    } catch (e) {
      return { status: 'error', message: e.message };
    }
  }

  // Salva un doc meta (mutuo, patrimonio, ricorrenti); lancia se non riesce
  async function saveMeta(doc, data) {
    const json = await asCall({ action: 'save_meta', doc, json: JSON.stringify(data) });
    if (json.status !== 'ok') throw new Error(json.message);
  }

  // ─── Modali ───────────────────────────────────────────────────
  // Tutte <dialog>: focus, Esc e sfondo inerte li gestisce il browser.
  //   data-close / data-dismiss  pulsanti che chiudono
  //   data-guard                 chiede conferma se ci sono modifiche non salvate
  // confirmDialog() e noticeDialog() sostituiscono confirm() e alert().
  const askModal = document.getElementById('askModal');

  function formSnapshot(dlg) {
    return JSON.stringify([...dlg.querySelectorAll('input,select,textarea')].map(f => f.value));
  }

  function openModal(dlg) {
    if (!dlg.open) dlg.showModal();
    dlg.querySelector('.modal-body').scrollTop = 0;
    dlg._snapshot = formSnapshot(dlg);
  }

  function closeModal(dlg) { if (dlg.open) dlg.close(); }

  // Chiusura chiesta dall'utente senza scegliere (X, sfondo, Esc)
  async function requestClose(dlg) {
    if (dlg.dataset.busy) return;
    if ('guard' in dlg.dataset && formSnapshot(dlg) !== dlg._snapshot) {
      const ok = await confirmDialog({
        title: 'Scartare le modifiche?',
        text: 'Quello che hai cambiato in questa finestra non è ancora salvato.',
        confirm: 'Scarta', cancel: 'Continua a modificare',
      });
      if (!ok) return;
    }
    closeModal(dlg);
  }

  document.querySelectorAll('dialog.modal').forEach(dlg => {
    let downOnBackdrop = false; // un trascinamento partito da dentro non deve chiudere
    dlg.addEventListener('pointerdown', e => { downOnBackdrop = e.target === dlg; });
    dlg.addEventListener('click', e => {
      if (e.target.closest('[data-dismiss]')) { if (!dlg.dataset.busy) closeModal(dlg); return; }
      if (e.target.closest('[data-close]') || (e.target === dlg && downOnBackdrop)) requestClose(dlg);
    });
    dlg.addEventListener('cancel', e => {
      if (e.target !== dlg) return; // anche <input type=file> emette "cancel"
      e.preventDefault();
      requestClose(dlg);
    });
  });

  function modalFeedback(id, msg) {
    const el = document.getElementById(id);
    el.textContent = msg || '';
    el.className = 'form-feedback' + (msg ? ' visible error' : '');
    if (msg) el.scrollIntoView({ block: 'nearest' });
  }

  // Esegue fn con il pulsante occupato e la modale non chiudibile
  async function whileBusy(btn, label, fn) {
    const dlg = btn.closest('dialog');
    const prima = [...btn.childNodes];
    btn.disabled = true;
    btn.textContent = label;
    if (dlg) dlg.dataset.busy = '1';
    try { return await fn(); }
    finally {
      btn.disabled = false;
      btn.replaceChildren(...prima);
      if (dlg) delete dlg.dataset.busy;
    }
  }

  // Domanda con risposta true/false. Con `run` la modale resta aperta finché
  // l'operazione non riesce; se fallisce mostra l'errore e si può riprovare.
  let askQueue = Promise.resolve();
  function confirmDialog(opts) {
    askQueue = askQueue.then(() => new Promise(resolve => {
      const { title, text = '', confirm = 'Conferma', cancel = 'Annulla', danger = true, run = null, busy = 'Attendi…' } = opts;
      const okBtn = document.getElementById('askOk');
      const noBtn = document.getElementById('askCancel');
      let answer = false;
      document.getElementById('askTitle').textContent = title;
      document.getElementById('askText').textContent = text;
      modalFeedback('askFeedback', '');
      okBtn.textContent = confirm;
      okBtn.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
      noBtn.textContent = cancel || '';
      noBtn.hidden = !cancel;
      okBtn.onclick = async () => {
        if (run) {
          modalFeedback('askFeedback', '');
          try { await whileBusy(okBtn, busy, run); }
          catch (e) { modalFeedback('askFeedback', `Operazione non riuscita: ${e.message}`); return; }
        }
        answer = true;
        closeModal(askModal);
      };
      askModal.addEventListener('close', () => resolve(answer), { once: true });
      openModal(askModal);
      (cancel && danger ? noBtn : okBtn).focus();
    }));
    return askQueue;
  }

  function noticeDialog(title, text) {
    return confirmDialog({ title, text, confirm: 'Ho capito', cancel: null, danger: false });
  }

  // Esito positivo di un'azione: non interrompe
  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.innerHTML = ic('check');
    el.append(msg);
    document.getElementById('toastRoot').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 3200);
  }

  function ic(name) { return `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`; }

  // ─── Colori dei grafici: letti dai token CSS del tema attivo ──
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  function chartTheme() {
    const T = {
      ent: cssVar('--chart-ent'), usc: cssVar('--chart-usc'), accent: cssVar('--accent'),
      text: cssVar('--text'), soft: cssVar('--text-soft'), grid: cssVar('--chart-grid'),
      surface: cssVar('--surface'), empty: cssVar('--surface-2'), rest: cssVar('--border-strong'),
    };
    const D = Chart.defaults;
    D.color = T.soft;
    D.borderColor = T.grid;
    D.font.family = 'Archivo, system-ui, sans-serif';
    D.font.size = 12;
    D.maintainAspectRatio = false;
    D.animation = false; // si ridisegnano a ogni modifica: l'animazione sarebbe solo attesa
    Object.assign(D.plugins.legend.labels, { usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 16 });
    Object.assign(D.plugins.tooltip, { backgroundColor: T.text, titleColor: T.surface, bodyColor: T.surface, padding: 10, cornerRadius: 8, boxPadding: 4, usePointStyle: true });
    return T;
  }

  const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const alpha  = (hex, a) => `rgba(${hexRgb(hex).join(',')},${a})`;
  function mixHex(a, b, t) { // t = quota di a
    const A = hexRgb(a), B = hexRgb(b);
    return '#' + A.map((v, i) => Math.round(v * t + B[i] * (1 - t)).toString(16).padStart(2, '0')).join('');
  }
  function luminance(hex) {
    const [r, g, b] = hexRgb(hex).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  // Cella heatmap: una sola tinta dal chiaro allo scuro, testo sempre leggibile
  function heatCell(color, surface, intensity) {
    const bg = mixHex(color, surface, 0.12 + intensity * 0.88);
    const l = luminance(bg);
    return `background:${bg};color:${1.05 / (l + 0.05) > (l + 0.05) / 0.05 ? '#ffffff' : '#000000'}`;
  }
  // n gradazioni della stessa tinta, dalla più piena alla più tenue
  const ramp = (color, surface, n) => Array.from({ length: n }, (_, i) => mixHex(color, surface, 1 - 0.58 * i / Math.max(n - 1, 1)));

  function donutChart(canvasId, labels, values, colors, T, center = null) {
    const tot = values.reduce((a, b) => a + b, 0) || 1;
    return new Chart(document.getElementById(canvasId), {
      type: 'doughnut',
      data: { labels, datasets: [{ data: values, backgroundColor: colors, borderWidth: 2, borderColor: T.surface, hoverOffset: 4 }] },
      options: {
        responsive: true, cutout: '66%', layout: { padding: 4 },
        plugins: {
          legend: { position: 'bottom', labels: { padding: 10, generateLabels: chart => labels.map((l, i) => ({
            text: `${l} ${Math.round(values[i] / tot * 100)}%`, index: i, hidden: !chart.getDataVisibility(i),
            fillStyle: colors[i], strokeStyle: colors[i], lineWidth: 0, fontColor: T.soft, pointStyle: 'circle',
          })) } },
          tooltip: { callbacks: { label: ctx => ` ${fmtEur(ctx.parsed)} (${fmtPct(ctx.parsed / tot * 100)})` } },
        },
      },
      plugins: center ? [{
        id: 'centro',
        afterDraw({ ctx, chartArea: a }) {
          const x = (a.left + a.right) / 2, y = (a.top + a.bottom) / 2;
          ctx.save();
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillStyle = T.text; ctx.font = '600 18px Archivo, system-ui, sans-serif';
          ctx.fillText(center[0], x, y - 8);
          ctx.fillStyle = T.soft; ctx.font = '13px Archivo, system-ui, sans-serif';
          ctx.fillText(center[1], x, y + 13);
          ctx.restore();
        },
      }] : [],
    });
  }

  // Assi: sempre il punto delle migliaia (4.000 € come 25.000 €)
  function fmtAxis(v) { return v.toLocaleString('it-IT', { useGrouping: 'always' }) + ' €'; }

  function fmtPct(n) { return n.toLocaleString('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%'; }

  // ─── Elementi DOM ─────────────────────────────────────────────
  const layout       = document.getElementById('layout');
  const hamburgerBtn = document.getElementById('hamburgerBtn');
  const themeToggle  = document.getElementById('themeToggle');
  const navItems     = document.querySelectorAll('.nav-item');
  const sections     = document.querySelectorAll('.section');

  // ─── Sidebar toggle ───────────────────────────────────────────
  function toggleSidebar(force) {
    state.sidebarOpen = (force !== undefined) ? force : !state.sidebarOpen;
    layout.classList.toggle('sidebar-open', state.sidebarOpen);
    hamburgerBtn.setAttribute('aria-expanded', state.sidebarOpen);
  }

  // Desktop: aperta, e ricorda la scelta. Tablet/telefono: a scomparsa.
  const isDrawer = () => window.matchMedia('(max-width: 1024px)').matches;
  toggleSidebar(!isDrawer() && localStorage.getItem('bm-sidebar') !== 'chiusa');
  hamburgerBtn.addEventListener('click', () => {
    toggleSidebar();
    if (!isDrawer()) localStorage.setItem('bm-sidebar', state.sidebarOpen ? 'aperta' : 'chiusa');
  });
  window.matchMedia('(max-width: 1024px)').addEventListener('change', e => toggleSidebar(!e.matches && localStorage.getItem('bm-sidebar') !== 'chiusa'));

  // Mobile: pulsante "Altro" della bottom-nav e backdrop
  document.getElementById('bnavMenu').addEventListener('click', () => toggleSidebar());
  document.getElementById('sidebarBackdrop').addEventListener('click', () => toggleSidebar(false));

  // ─── Navigazione sezioni (sidebar + bottom-nav) ───────────────
  const bnavItems = document.querySelectorAll('.bnav-item[data-section]');

  function showSection(target) {
    if (target === state.activeSection) return;

    navItems.forEach(n => n.classList.toggle('active', n.dataset.section === target));
    bnavItems.forEach(n => n.classList.toggle('active', n.dataset.section === target));
    sections.forEach(s => s.classList.remove('active'));

    document.getElementById('sec-' + target).classList.add('active');
    state.activeSection = target;
    renderActiveSection(target);

    // Mobile/tablet: chiudi la sidebar dopo la scelta
    if (isDrawer()) toggleSidebar(false);
    window.scrollTo(0, 0);
  }

  navItems.forEach(item  => item.addEventListener('click', () => showSection(item.dataset.section)));
  bnavItems.forEach(item => item.addEventListener('click', () => showSection(item.dataset.section)));

  // ─── Tema ─────────────────────────────────────────────────────
  state.theme = document.documentElement.dataset.theme; // già applicato nel <head>
  updateThemeIcon();

  themeToggle.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.theme;
    localStorage.setItem('instrumenta-theme', state.theme);
    updateThemeIcon();
    renderActiveSection(); // i grafici leggono i colori dal tema
  });

  function updateThemeIcon() {
    themeToggle.innerHTML = ic(state.theme === 'dark' ? 'sun' : 'moon');
  }

  // ─── Form Inserimento ─────────────────────────────────────────
  const CATEGORIE = {
    uscita: {
      principali: ['Abbonamenti','Auto','Cibo','Mutuo','Previdenza c.','Svago','Spesa'],
      extra: ['Acquisti online','Altro','Bolletta gas','Bolletta luce','Bolletta rifiuti','Bolletta wifi','Casa','Regali','Riscaldamento','Spese condominiali','Spese mediche','Telefonia','Trasporti','Vestiti','Viaggi']
    },
    entrata: {
      principali: ['Stipendio','Affitto','Regali','Ripetizioni','Trasferimenti','Altro'],
      extra: []
    }
  };

  let currentType = 'uscita';
  let selectedCategory = '';

  const categoryGrid = document.getElementById('categoryGrid');
  const typeToggle   = document.getElementById('typeToggle');
  const btnSubmit    = document.getElementById('btnSubmit');
  const btnReset     = document.getElementById('btnReset');
  const formFeedback = document.getElementById('formFeedback');

  // Imposta data odierna di default
  const fieldData = document.getElementById('fieldData');
  fieldData.valueAsDate = new Date();

  function makePill(cat) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'chip';
    pill.textContent = cat;
    pill.setAttribute('aria-pressed', 'false');
    pill.addEventListener('click', () => {
      categoryGrid.querySelectorAll('.chip:not(.chip-more)').forEach(p => { p.classList.remove('active'); p.setAttribute('aria-pressed', 'false'); });
      pill.classList.add('active');
      pill.setAttribute('aria-pressed', 'true');
      selectedCategory = cat;
    });
    return pill;
  }

  function renderCategories() {
    selectedCategory = '';
    categoryGrid.innerHTML = '';
    const cats = CATEGORIE[currentType];

    cats.principali.forEach(cat => categoryGrid.appendChild(makePill(cat)));

    if (cats.extra.length > 0) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'chip chip-more';
      toggleBtn.innerHTML = `<span>Altre</span>${ic('down')}`;
      toggleBtn.setAttribute('aria-expanded', 'false');

      const extraWrap = document.createElement('div');
      extraWrap.className = 'cat-extra-wrap';
      cats.extra.forEach(cat => extraWrap.appendChild(makePill(cat)));

      toggleBtn.addEventListener('click', () => {
        const open = extraWrap.classList.toggle('visible');
        toggleBtn.setAttribute('aria-expanded', open);
        toggleBtn.firstElementChild.textContent = open ? 'Meno' : 'Altre';
      });

      categoryGrid.appendChild(toggleBtn);
      categoryGrid.appendChild(extraWrap);
    }
  }

  function setType(type) {
    currentType = type;
    document.querySelectorAll('.type-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.type === type);
      btn.setAttribute('aria-pressed', btn.dataset.type === type);
    });
    renderCategories();
  }

  typeToggle.querySelectorAll('.type-btn').forEach(btn => {
    btn.addEventListener('click', () => setType(btn.dataset.type));
  });

  function showFeedback(msg, type) {
    formFeedback.textContent = msg;
    formFeedback.className = `form-feedback visible ${type}`;
    clearTimeout(showFeedback.t);
    showFeedback.t = setTimeout(() => { formFeedback.className = 'form-feedback'; }, type === 'error' ? 8000 : 4000);
  }

  function resetForm() {
    document.getElementById('fieldData').valueAsDate = new Date();
    document.getElementById('fieldCosto').value = '';
    document.getElementById('fieldDescrizione').value = '';
    selectedCategory = '';
    renderCategories();
  }

  btnReset.addEventListener('click', resetForm);

  btnSubmit.addEventListener('click', async () => {
    const data        = document.getElementById('fieldData').value;
    const costo       = document.getElementById('fieldCosto').value;
    const descrizione = document.getElementById('fieldDescrizione').value.trim();

    const mancanti = [[data, 'data', 'fieldData'], [costo, 'costo', 'fieldCosto'], [descrizione, 'descrizione', 'fieldDescrizione'], [selectedCategory, 'categoria']].filter(c => !c[0]);
    if (mancanti.length) {
      showFeedback(`Per salvare manca: ${mancanti.map(c => c[1]).join(', ')}.`, 'error');
      if (mancanti[0][2]) document.getElementById(mancanti[0][2]).focus();
      return;
    }

    const [anno, mese]  = data.split('-').map(Number);
    const tipo          = currentType === 'entrata' ? 'Entrate' : 'Uscite';
    const costoNum      = parseImporto(costo);
    if (isNaN(costoNum) || costoNum <= 0) {
      showFeedback('Importo non valido: scrivi un numero maggiore di zero, es. 42,50.', 'error');
      return;
    }
    const costoFmt      = fmtCostoStore(costoNum);

    const row = [data, costoFmt, descrizione, selectedCategory, tipo, mese, anno];

    try {
      await whileBusy(btnSubmit, 'Salvataggio…', async () => {
        const json = await asCall({ action: 'append', row: JSON.stringify(row) });
        if (json.status !== 'ok') throw new Error(json.message);
        // Aggiorna i dati in memoria: elenco, dashboard e grafici la vedono subito
        allRows.push({ ...json.doc, rowIndex: allRows.length + 1 });
      });
      showFeedback(`Salvata: ${descrizione}, ${fmtEur(costoNum)}.`, 'success');
      resetForm();
      document.getElementById('emptyHint').hidden = true;
    } catch(e) {
      noticeDialog('Voce non salvata', `I dati inseriti sono ancora nel modulo: controlla la connessione e riprova.\n\nDettaglio: ${e.message}`);
    }
  });

  setType('uscita');
  document.getElementById('emptyHintAdd').addEventListener('click', () => showSection('inserimento'));

  // ─── Elenco spese ─────────────────────────────────────────────
  const TUTTE_CAT = [...CATEGORIE.uscita.principali, ...CATEGORIE.uscita.extra, ...CATEGORIE.entrata.principali].filter((v,i,a)=>a.indexOf(v)===i).sort();

  let allRows = [];
  let sortKey = 'data', sortDir = 'desc'; // default: più recente prima
  const selected = new Set(); // ord delle voci selezionate (stabile, a differenza di rowIndex)
  let visibleRows = [];

  const speseBody    = document.getElementById('speseBody');
  const speseTable   = document.getElementById('speseTable');
  const tableLoading = document.getElementById('tableLoading');
  const tableEmpty   = document.getElementById('tableEmpty');
  const elencoCount  = document.getElementById('elencoCount');
  let dataLoaded = false; // distingue "sto caricando" da "non c'è nulla"

  // Popola select categoria nei filtri
  const fCatEl = document.getElementById('fCategoria');
  TUTTE_CAT.forEach(c => { const o = document.createElement('option'); o.value=c; o.textContent=c; fCatEl.appendChild(o); });

  // Carica dati da Apps Script
  // ─── Caricamento globale ──────────────────────────────────────
  // Banner di caricamento iniziale
  const loadingBanner = (() => {
    const el = document.createElement('div');
    el.id = 'globalLoading';
    el.className = 'toast';
    el.innerHTML = '<svg class="ic spin" aria-hidden="true"><use href="#i-refresh"/></svg>Caricamento dati…';
    document.getElementById('toastRoot').appendChild(el);
    return el;
  })();

  let patrimonioRows = [];
  let ricorrentiRows = [];
  const CACHE_KEY = 'bm_data_cache_v2'; // v2: righe con ord (spese impacchettate per anno)
  const CACHE_TTL = 5 * 60 * 1000; // 5 minuti

  function saveCache(data) {
    try {
      const uid = firebase.auth().currentUser?.uid;
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), uid, data }));
    } catch(e) {}
  }

  function loadCache() {
    try {
      const raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const { ts, uid, data } = JSON.parse(raw);
      if (Date.now() - ts > CACHE_TTL) { sessionStorage.removeItem(CACHE_KEY); return null; }
      if (uid !== firebase.auth().currentUser?.uid) { sessionStorage.removeItem(CACHE_KEY); return null; }
      return data;
    } catch(e) { return null; }
  }

  function applyData(json) {
    allRows        = json.rows       || [];
    mAllRate       = json.mutuo      || [];
    patrimonioRows = json.patrimonio || [];
    ricorrentiRows = json.ricorrenti || [];
    dataLoaded     = true;
    loadingBanner.remove();
    renderActiveSection();
  }

  async function initApp(forceRefresh = false) {
    try {
      // Usa cache se disponibile e non forzato refresh
      if (!forceRefresh) {
        const cached = loadCache();
        if (cached) { applyData(cached); return true; }
      }

      const json = await asCall({ action: 'read_all' });
      if (json.status !== 'ok') throw new Error(json.message);

      saveCache(json);
      applyData(json);

    } catch(e) {
      loadingBanner.remove();
      const riprova = await confirmDialog({
        title: 'Dati non caricati',
        text: `Controlla la connessione e riprova.\n\nDettaglio: ${e.message}`,
        confirm: 'Riprova', cancel: 'Chiudi', danger: false,
      });
      if (riprova) return initApp(true);
      if (!dataLoaded) {
        tableLoading.style.display = 'none';
        tableEmpty.textContent = 'Dati non caricati. Premi "Aggiorna" per riprovare.';
        tableEmpty.style.display = 'block';
      }
      return false;
    }
    return true;
  }

  async function loadSheetData() {
    // Ora è solo un alias che riapplica i filtri se i dati ci sono già
    if (dataLoaded) {
      tableLoading.style.display = 'none';
      populateAnnoFilter();
      applyFilters();
      return;
    }
    // Altrimenti mostra loading e aspetta initApp (se è già fallito, resta il suo messaggio)
    if (tableEmpty.textContent.startsWith('Dati non caricati')) return;
    tableLoading.style.display = 'flex';
    speseTable.style.display = 'none';
    tableEmpty.style.display = 'none';
  }

  function populateAnnoFilter() {
    const fAnnoEl = document.getElementById('fAnno');
    const prev = fAnnoEl.value; // conserva il filtro scelto dopo ricariche/modifiche
    const anni = [...new Set(allRows.map(r => r.anno).filter(Boolean))].sort((a,b) => b-a);
    fAnnoEl.innerHTML = '<option value="">Tutti</option>';
    anni.forEach(a => { const o = document.createElement('option'); o.value=a; o.textContent=a; fAnnoEl.appendChild(o); });
    fAnnoEl.value = anni.includes(prev) ? prev : '';
  }

  // ─── Ricerca: tutte le parole devono comparire nella voce ─────
  const fCerca = document.getElementById('fCerca');
  const senzaAccenti = t => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const importoConSegno = r => (r.tipo === 'Uscite' ? -1 : 1) * parseCosto(r.costo);

  function corrisponde(r, parole) {
    const testo = senzaAccenti(`${r.descrizione} ${r.categoria} ${r.tipo}`);
    return parole.every(p => {
      if (testo.includes(p)) return true;
      if (p.includes('/')) return formatDataDisplay(r.data).includes(p);
      if (!/^\d[\d.,]*$/.test(p)) return false;
      // Importo dall'inizio: "50" trova 50,91; valgono 1.818,23, 1818,23 e 1818.23
      const costo = parseCosto(r.costo).toFixed(2);
      return costo.replace('.', ',').startsWith(p) || costo.startsWith(p) || fmtEur(parseCosto(r.costo)).startsWith(p);
    });
  }

  function applyFilters() {
    const fAnno     = document.getElementById('fAnno').value;
    const fMese     = document.getElementById('fMese').value;
    const fTipo     = document.getElementById('fTipo').value;
    const fCat      = document.getElementById('fCategoria').value;
    const parole    = senzaAccenti(fCerca.value).split(/\s+/).filter(Boolean);
    document.getElementById('fCercaX').hidden = !fCerca.value;

    const filtered = allRows.filter(r => {
      if (parole.length && !corrisponde(r, parole)) return false;
      if (fAnno && r.anno !== fAnno) return false;
      if (fMese && String(r.mese) !== fMese) return false;
      if (fTipo && r.tipo !== fTipo) return false;
      if (fCat  && r.categoria !== fCat) return false;
      return true;
    });

    // A parità di valore decide la data, poi l'ordine di inserimento
    const verso = sortDir === 'desc' ? -1 : 1;
    const perData = (a, b) => String(a.data).localeCompare(String(b.data)) || (a.ord - b.ord);
    filtered.sort((a, b) => {
      if (sortKey === 'data') return verso * perData(a, b);
      const c = sortKey === 'costo'
        ? importoConSegno(a) - importoConSegno(b)
        : String(a[sortKey]).localeCompare(String(b[sortKey]), 'it', { sensitivity: 'base', numeric: true });
      return c ? verso * c : -perData(a, b);
    });

    // La selezione resta limitata alle voci visibili: un'azione di gruppo
    // non deve mai toccare righe nascoste dai filtri
    const visibili = new Set(filtered.map(r => r.ord));
    [...selected].forEach(o => { if (!visibili.has(o)) selected.delete(o); });
    visibleRows = filtered;

    const conFiltri = Boolean(fAnno || fMese || fTipo || fCat || parole.length);
    elencoCount.textContent = conFiltri
      ? `${filtered.length} di ${allRows.length} voci`
      : `${filtered.length} ${filtered.length === 1 ? 'voce' : 'voci'}`;
    document.getElementById('btnClearFilters').hidden = !conFiltri;
    renderTable(filtered);
    updateBulkBar();
  }

  // ─── Selezione + barra azioni flottante ───────────────────────
  // Come School-manager: niente checkbox. Desktop: click sulla riga =
  // seleziona/deseleziona, doppio click = modifica. Mobile: tap sulla
  // maniglia = seleziona, tap altrove = espande il dettaglio.
  const bulkBar = document.getElementById('bulkBar');
  const isMobile = () => window.matchMedia('(max-width: 768px)').matches;

  function updateBulkBar() {
    const n = selected.size;
    bulkBar.hidden = n === 0;
    const allSel = visibleRows.length > 0 && visibleRows.every(r => selected.has(r.ord));
    const btnAll = document.getElementById('btnBulkAll');
    btnAll.classList.toggle('active', allSel);
    btnAll.title = allSel ? 'Deseleziona tutto' : 'Seleziona tutte le voci filtrate';
    btnAll.setAttribute('aria-label', btnAll.title);
    if (!n) return;
    const sel = visibleRows.filter(r => selected.has(r.ord));
    const saldo = sel.reduce((s, r) => s + (r.tipo === 'Uscite' ? -1 : 1) * parseCosto(r.costo), 0);
    document.getElementById('bulkCount').textContent = `${n} ${n === 1 ? 'voce selezionata' : 'voci selezionate'}`;
    document.getElementById('bulkSum').textContent = (saldo >= 0 ? '+' : '−') + fmtEur(Math.abs(saldo));
    document.getElementById('bulkSum').className = 'bulk-sum ' + (saldo >= 0 ? 'pos' : 'neg');
  }

  function toggleSelect(tr, ord) {
    if (selected.has(ord)) selected.delete(ord); else selected.add(ord);
    tr.classList.toggle('selected', selected.has(ord));
    updateBulkBar();
  }

  function clearSelection() {
    selected.clear();
    speseBody.querySelectorAll('tr.selected').forEach(tr => tr.classList.remove('selected'));
    updateBulkBar();
  }

  document.getElementById('btnBulkAll').addEventListener('click', () => {
    const allSel = visibleRows.length > 0 && visibleRows.every(r => selected.has(r.ord));
    if (allSel) selected.clear(); else visibleRows.forEach(r => selected.add(r.ord));
    speseBody.querySelectorAll('tr[data-ord]').forEach(tr => tr.classList.toggle('selected', selected.has(Number(tr.dataset.ord))));
    updateBulkBar();
  });
  document.getElementById('btnBulkClear').addEventListener('click', clearSelection);
  document.getElementById('btnBulkEdit').addEventListener('click', () => {
    const rows = visibleRows.filter(r => selected.has(r.ord));
    if (rows.length) openEditModal(rows);
  });
  document.getElementById('btnBulkDelete').addEventListener('click', () => {
    const rows = visibleRows.filter(r => selected.has(r.ord));
    if (rows.length) askDeleteRows(rows);
  });

  // Esc svuota la selezione (se c'è una modale aperta ci pensa lei)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (!notifPanel.hidden) { notifPanel.hidden = true; return; }
    if (state.activeSection === 'elenco' && selected.size) clearSelection();
  });

  // Tastiera sulle righe: Spazio seleziona, Invio modifica
  speseBody.addEventListener('keydown', (e) => {
    const tr = e.target.closest('tr[data-ord]');
    if (!tr || (e.key !== ' ' && e.key !== 'Enter')) return;
    e.preventDefault();
    const r = visibleRows.find(x => x.ord === Number(tr.dataset.ord));
    if (e.key === ' ') toggleSelect(tr, r.ord); else openEditModal([r]);
  });

  // Clic su un'intestazione: ordina per quella colonna, un altro clic inverte
  speseTable.tHead.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    if (key === sortKey) sortDir = sortDir === 'desc' ? 'asc' : 'desc';
    else { sortKey = key; sortDir = key === 'data' ? 'desc' : 'asc'; } // costo asc = uscite più alte in cima
    speseTable.tHead.querySelectorAll('th[data-sort]').forEach(t =>
      t.setAttribute('aria-sort', t !== th ? 'none' : sortDir === 'desc' ? 'descending' : 'ascending'));
    applyFilters();
  });

  const GRIP_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><circle cx="8" cy="6" r="1.6"/><circle cx="8" cy="12" r="1.6"/><circle cx="8" cy="18" r="1.6"/><circle cx="16" cy="6" r="1.6"/><circle cx="16" cy="12" r="1.6"/><circle cx="16" cy="18" r="1.6"/></svg>';

  function renderTable(rows) {
    tableLoading.style.display = 'none';
    speseBody.innerHTML = '';

    if (rows.length === 0) {
      speseTable.style.display = 'none';
      tableEmpty.textContent = allRows.length === 0 ? 'Nessuna voce registrata. Aggiungine una o importa un CSV.' : 'Nessuna voce corrisponde alla ricerca o ai filtri scelti.';
      tableEmpty.style.display = 'block';
      return;
    }

    speseTable.style.display = 'table';
    tableEmpty.style.display = 'none';

    rows.forEach(r => {
      const tr = document.createElement('tr');
      tr.dataset.ord = r.ord;
      tr.tabIndex = 0;
      const isUscita = r.tipo === 'Uscite';
      if (selected.has(r.ord)) tr.classList.add('selected');

      tr.innerHTML = `
        <td class="row-grip" title="Seleziona">${GRIP_SVG}</td>
        <td>${formatDataDisplay(r.data)}</td>
        <td title="${escHtml(r.descrizione)}">${escHtml(r.descrizione)}</td>
        <td>${escHtml(r.categoria)}</td>
        <td class="td-soft">${escHtml(r.tipo)}</td>
        <td class="td-costo ${isUscita ? 'uscita' : 'entrata'}">${isUscita ? '−' : '+'}${fmtEur(parseCosto(r.costo))}</td>`;
      speseBody.appendChild(tr);

      // Riga dettaglio (visibile solo su mobile, espansa al tap sulla riga)
      const trD = document.createElement('tr');
      trD.className = 'm-detail';
      trD.innerHTML = `
        <td colspan="6">
          <div class="m-detail-row">
            <span class="m-detail-label">Descrizione</span>
            <span class="m-detail-val">${escHtml(r.descrizione)}</span>
          </div>
          <div class="m-detail-row">
            <span class="m-detail-label">Tipo</span>
            <span class="m-detail-val">${escHtml(r.tipo)}</span>
          </div>
        </td>`;
      speseBody.appendChild(trD);

      tr.addEventListener('click', (e) => {
        if (isMobile() && !e.target.closest('.row-grip')) {
          tr.classList.toggle('m-open');
          trD.classList.toggle('m-visible');
          return;
        }
        toggleSelect(tr, r.ord);
      });
      tr.addEventListener('dblclick', () => {
        if (isMobile()) return;
        window.getSelection()?.removeAllRanges();
        selected.clear(); selected.add(r.ord);
        speseBody.querySelectorAll('tr[data-ord]').forEach(x => x.classList.toggle('selected', x === tr));
        updateBulkBar();
        openEditModal([r]);
      });
    });
  }

  function formatDataDisplay(d) {
    if (!d) return '';
    const p = d.split('-');
    if (p.length === 3) return `${p[2]}/${p[1]}/${p[0]}`;
    return d;
  }
  function escHtml(s) { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  // Dopo una modifica i dati in memoria sono già aggiornati: ridisegna la
  // sezione attiva (elenco, dashboard, tabelle, calendario…)
  function renderActiveSection(s = state.activeSection) {
    document.getElementById('emptyHint').hidden = !dataLoaded || allRows.length > 0 ||
      !['annuale','generale','tabelle','utenze','cashflow','calendario'].includes(s);
    if (s === 'elenco')     loadSheetData();
    if (s === 'annuale')    renderDashAnnuale();
    if (s === 'generale')   renderDashGenerale();
    if (s === 'tabelle')    renderTabelle();
    if (s === 'utenze')     renderUtenze();
    if (s === 'mutuo')      buildMutuo(mAllRate);
    if (s === 'cashflow')   renderCashflow();
    if (s === 'patrimonio') renderPatrimonio();
    if (s === 'calendario') renderCalendario();
    updateNotifiche();
  }

  // ─── Modale modifica (1 voce: tutti i campi; più voci: categoria/tipo) ──
  const editModal = document.getElementById('editModal');
  let editRows = null;

  function openEditModal(rows) {
    editRows = rows;
    const single = rows.length === 1;
    const r = rows[0];
    const catEl  = document.getElementById('emCategoria');
    const tipoEl = document.getElementById('emTipo');
    const keep = single ? '' : '<option value="">— invariato —</option>';
    const cats = [...TUTTE_CAT];
    if (single && r.categoria && !cats.includes(r.categoria)) cats.unshift(r.categoria);
    catEl.innerHTML  = keep + cats.map(c => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
    tipoEl.innerHTML = keep + '<option value="Uscite">Uscite</option><option value="Entrate">Entrate</option>';

    document.getElementById('emTitle').textContent = single ? 'Modifica voce' : `Modifica ${rows.length} voci`;
    document.getElementById('emSub').hidden = single;
    document.getElementById('emSingleFields').style.display = single ? '' : 'none';
    if (single) {
      document.getElementById('emData').value  = r.data;
      document.getElementById('emDesc').value  = r.descrizione;
      document.getElementById('emCosto').value = parseCosto(r.costo).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false });
      catEl.value  = r.categoria;
      tipoEl.value = r.tipo;
    } else {
      catEl.value = ''; tipoEl.value = '';
    }
    emError('');
    openModal(editModal);
    if (single && !isMobile()) document.getElementById('emDesc').focus();
  }

  function emError(msg) { modalFeedback('emFeedback', msg); }

  editModal.addEventListener('close', () => { editRows = null; });

  document.getElementById('emSalva').addEventListener('click', async () => {
    if (!editRows) return;
    const btn = document.getElementById('emSalva');
    const cat  = document.getElementById('emCategoria').value;
    const tipo = document.getElementById('emTipo').value;

    let params, applyLocal;
    if (editRows.length === 1) {
      const r     = editRows[0];
      const data  = document.getElementById('emData').value;
      const desc  = document.getElementById('emDesc').value.trim();
      const costo = parseImporto(document.getElementById('emCosto').value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return emError('Data non valida.');
      if (!desc) return emError('La descrizione è obbligatoria.');
      if (isNaN(costo) || costo < 0) return emError('Importo non valido (es. 1850,00).');
      const [anno, mese] = data.split('-').map(Number);
      const costoFmt = fmtCostoStore(costo);
      params = { action: 'update', rowIndex: r.rowIndex, row: JSON.stringify([data, costoFmt, desc, cat, tipo, mese, anno]) };
      applyLocal = () => Object.assign(r, { data, costo: costoFmt, descrizione: desc, categoria: cat, tipo, mese: String(mese), anno: String(anno) });
    } else {
      const fields = {};
      if (cat)  fields.categoria = cat;
      if (tipo) fields.tipo      = tipo;
      if (!Object.keys(fields).length) return emError('Scegli almeno una categoria o un tipo.');
      const ords = new Set(editRows.map(r => r.ord));
      params = { action: 'update_many', ords: JSON.stringify([...ords]), fields: JSON.stringify(fields) };
      applyLocal = () => allRows.forEach(r => { if (ords.has(r.ord)) Object.assign(r, fields); });
    }

    const n = editRows.length;
    emError('');
    try {
      await whileBusy(btn, 'Salvataggio…', async () => {
        const json = await asCall(params);
        if (json.status !== 'ok') throw new Error(json.message);
      });
      applyLocal();
      closeModal(editModal);
      selected.clear();
      renderActiveSection();
      toast(n === 1 ? 'Voce aggiornata' : `${n} voci aggiornate`);
    } catch(e) {
      emError(`Modifica non salvata, riprova. Dettaglio: ${e.message}`);
    }
  });

  // Invio nei campi = Salva
  editModal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') document.getElementById('emSalva').click();
  });

  // Usata dal calendario: apre la modale per una singola voce
  window.startEdit = function(_btn, rowIndex) {
    const r = allRows.find(x => x.rowIndex === rowIndex);
    if (r) openEditModal([r]);
  };

  // ─── Eliminazione (una o più voci) ────────────────────────────
  function askDeleteRows(rows) {
    const n = rows.length;
    const ords = new Set(rows.map(r => r.ord));
    confirmDialog({
      title: n === 1 ? 'Eliminare questa voce?' : `Eliminare ${n} voci?`,
      text: n === 1
        ? `${rows[0].descrizione}, ${fmtEur(parseCosto(rows[0].costo))} del ${formatDataDisplay(rows[0].data)}.\nNon si può annullare.`
        : `Saldo delle voci selezionate: ${document.getElementById('bulkSum').textContent}.\nNon si può annullare.`,
      confirm: n === 1 ? 'Elimina' : `Elimina ${n} voci`,
      busy: 'Eliminazione…',
      run: async () => {
        const json = await asCall({ action: 'delete_many', ords: JSON.stringify([...ords]) });
        if (json.status !== 'ok') throw new Error(json.message);
        allRows = allRows.filter(r => !ords.has(r.ord));
        allRows.forEach((r, i) => { r.rowIndex = i + 1; });
        selected.clear();
        renderActiveSection();
      },
    }).then(ok => { if (ok) toast(n === 1 ? 'Voce eliminata' : `${n} voci eliminate`); });
  }

  // Filtri: listener
  ['fAnno','fMese','fTipo','fCategoria'].forEach(id => {
    document.getElementById(id).addEventListener('change', applyFilters);
  });

  document.getElementById('btnClearFilters').addEventListener('click', () => {
    ['fCerca','fAnno','fMese','fTipo','fCategoria'].forEach(id => {
      document.getElementById(id).value = '';
    });
    applyFilters();
  });

  let cercaTimer;
  fCerca.addEventListener('input', () => { clearTimeout(cercaTimer); cercaTimer = setTimeout(applyFilters, 150); });
  function svuotaRicerca() { fCerca.value = ''; clearTimeout(cercaTimer); applyFilters(); fCerca.focus(); }
  document.getElementById('fCercaX').addEventListener('click', svuotaRicerca);
  fCerca.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !fCerca.value) return;
    e.preventDefault(); e.stopPropagation(); // Esc qui svuota la ricerca, non la selezione
    svuotaRicerca();
  });

  document.getElementById('btnReload').addEventListener('click', async (e) => {
    const ok = await whileBusy(e.currentTarget, 'Aggiornamento…', () => initApp(true));
    if (ok) toast('Dati aggiornati');
  });

  // ─── Tabelle ordinabili ───────────────────────────────────────
  // Lavora sulle righe già disegnate: 1° clic ordina, 2° inverte, 3° torna
  // all'ordine originale. Totali e note restano in fondo, le righe di dettaglio
  // seguono la loro. La scelta sopravvive ai ridisegni (cambio anno, tema…).
  const ordini = {}; // id tabella → { col, dir }

  function valoreCella(td) {
    const t = (td?.textContent || '').trim();
    if (!t || t === '—' || t === '–') return null;
    const g = t.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (g) return Number(g[3] + g[2] + g[1]);
    const n = t.replace(/[\s€%+]/g, '').replace('−', '-');
    if (/^-?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/.test(n)) return Number(n.replace(/\./g, '').replace(',', '.'));
    const m = Math.max(MESI_COMPLETI.indexOf(t), MESI_LABEL.indexOf(t));
    return m >= 0 ? m : t;
  }

  function enableSort(table) {
    if (!table?.tHead || !table.tBodies.length) return;
    const body = table.tBodies[0];
    const gruppi = [], coda = [];
    [...body.rows].forEach(tr => {
      if (tr.matches('.tot-row, .row-note')) coda.push(tr);
      else if (tr.matches('.m-detail') && gruppi.length) gruppi[gruppi.length - 1].push(tr);
      else gruppi.push([tr]);
    });
    const key = table.id || table.closest('[id$="Wrap"]')?.id;
    const ths = [...table.tHead.rows[0].cells];
    let stato = (key && ordini[key]) || null;

    const ordinati = ({ col, dir }) => {
      const v = new Map(gruppi.map(g => [g, valoreCella(g[0].cells[col])]));
      return [...gruppi].sort((a, b) => {
        const x = v.get(a), y = v.get(b);
        if (x === null || y === null) return (x === null) - (y === null); // celle vuote sempre in fondo
        const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'it', { sensitivity: 'base', numeric: true });
        return dir === 'asc' ? c : -c;
      });
    };
    const applica = () => {
      body.append(...(stato ? ordinati(stato) : gruppi).flat(), ...coda);
      ths.forEach((th, i) => th.setAttribute('aria-sort', stato?.col !== i ? 'none' : stato.dir === 'asc' ? 'ascending' : 'descending'));
      if (key) ordini[key] = stato;
    };

    ths.forEach((th, col) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'th-sort';
      btn.append(...th.childNodes);
      th.append(btn);
      th.addEventListener('click', () => {
        if (stato?.col !== col) {
          const numerica = gruppi.some(g => typeof valoreCella(g[0].cells[col]) === 'number');
          stato = { col, dir: numerica ? 'desc' : 'asc', primo: true };
          // Se è già in quest'ordine il clic sembrerebbe non fare nulla
          if (ordinati(stato).every((g, i) => g === gruppi[i])) stato.dir = stato.dir === 'asc' ? 'desc' : 'asc';
        } else if (stato.primo) stato = { col, dir: stato.dir === 'asc' ? 'desc' : 'asc' };
        else stato = null;
        applica();
      });
    });
    if (stato && stato.col >= ths.length) stato = null; // la vista ora ha meno colonne
    applica();
  }

  // ─── Dashboard Annuale ────────────────────────────────────────
  const MESI_LABEL    = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
  const MESI_COMPLETI = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno','Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'];

  let chartMensile = null, chartConfronto = null, chartDonut = null, chartWaterfall = null;

  function destroyCharts() {
    [chartMensile, chartConfronto, chartDonut, chartWaterfall].forEach(c => { if (c) { c.destroy(); } });
    chartMensile = chartConfronto = chartDonut = chartWaterfall = null;
    ['chartMensile','chartConfronto','chartDonut','chartWaterfall'].forEach(id => {
      const old = document.getElementById(id);
      if (old) { const nc = document.createElement('canvas'); nc.id = id; old.parentNode.replaceChild(nc, old); }
    });
  }

  function fmtEur(val) {
    return val.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: 'always' }) + ' €';
  }

  // I costi in archivio possono essere "1.850,00" (it-IT, formato con cui
  // l'app salva) o "1850.00" (dati storici): parseFloat diretto dava 1.85
  function parseCosto(s) {
    return parseImporto(s) || 0;
  }

  function getDashFilters() {
    return {
      anno:    document.getElementById('annoDashSelect').value,
      mese:    document.getElementById('meseDashSelect').value,
    };
  }

  function populateAnnoSelect() {
    const sel  = document.getElementById('annoDashSelect');
    const anni = [...new Set(allRows.map(r => r.anno).filter(Boolean))].sort((a,b) => b - a);
    const prev = sel.value; // conserva l'anno scelto quando la vista si ridisegna
    const cur  = String(new Date().getFullYear());
    sel.innerHTML = anni.map(a => `<option value="${a}">${a}</option>`).join('');
    if (anni.includes(prev)) sel.value = prev;
    else if (anni.includes(cur)) sel.value = cur;
  }

  function filterRows(rows, { anno, mese }) {
    return rows.filter(r => {
      if (anno && r.anno !== anno) return false;
      if (mese && String(r.mese) !== mese) return false;
      return true;
    });
  }

  function renderDashAnnuale() {
    if (!allRows.length) return;
    populateAnnoSelect();
    buildDash();
  }

  ['annoDashSelect','meseDashSelect'].forEach(id => {
    document.getElementById(id).addEventListener('change', buildDash);
  });

  function buildDash() {
    destroyCharts();
    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;
    const f       = getDashFilters();
    const rows    = filterRows(allRows, f);
    const entrate = rows.filter(r => r.tipo === 'Entrate');
    const uscite  = rows.filter(r => r.tipo === 'Uscite');

    const totEnt = entrate.reduce((s,r) => s + parseCosto(r.costo), 0);
    const totUsc = uscite.reduce((s,r)  => s + parseCosto(r.costo), 0);
    const saldo  = totEnt - totUsc;

    // ── KPI ──
    document.getElementById('kpiEntrate').textContent = fmtEur(totEnt);
    document.getElementById('kpiUscite').textContent  = fmtEur(totUsc);
    const kpiSaldoEl = document.getElementById('kpiSaldo');
    kpiSaldoEl.textContent = fmtEur(saldo);
    kpiSaldoEl.className = 'kpi-value ' + (saldo >= 0 ? 'kpi-green' : 'kpi-red');
    document.getElementById('kpiSaldoPct').textContent = totEnt > 0 ? `${fmtPct(saldo / totEnt * 100)} delle entrate` : '';

    // Barre percentuali entrate/uscite
    const totale = totEnt + totUsc;
    const pctEnt = totale > 0 ? (totEnt / totale * 100).toFixed(1) : 0;
    const pctUsc = totale > 0 ? (totUsc / totale * 100).toFixed(1) : 0;
    document.getElementById('kpiEntrateBar').style.width = pctEnt + '%';
    document.getElementById('kpiUsciteBar').style.width  = pctUsc + '%';

    // Tasso di risparmio
    const risparmio = totEnt > 0 ? ((saldo / totEnt) * 100) : 0;
    const kpiRisp = document.getElementById('kpiRisparmio');
    kpiRisp.textContent = fmtPct(risparmio);
    kpiRisp.className = 'kpi-value ' + (risparmio >= 0 ? '' : 'kpi-red');

    // Spesa media giornaliera
    const giorniPeriodo = (() => {
      if (f.mese) {
        return new Date(parseInt(f.anno), parseInt(f.mese), 0).getDate();
      }
      // Anno: conta i giorni con almeno una spesa
      const oggi = new Date();
      const fineAnno = new Date(parseInt(f.anno), 11, 31);
      const riferimento = fineAnno < oggi ? fineAnno : oggi;
      const inizioAnno = new Date(parseInt(f.anno), 0, 1);
      return Math.max(1, Math.round((riferimento - inizioAnno) / 86400000) + 1);
    })();
    const mediaGiorno = totUsc / giorniPeriodo;
    document.getElementById('kpiMediaGiorno').textContent = fmtEur(mediaGiorno);
    document.getElementById('kpiMediaGiornoSub').textContent = `su ${giorniPeriodo} giorni`;

    // ── Top 10 uscite (per descrizione) ──
    const top10map = {};
    uscite.forEach(r => { top10map[r.descrizione] = (top10map[r.descrizione] || 0) + parseCosto(r.costo); });
    const top10 = Object.entries(top10map).sort((a,b) => b[1]-a[1]).slice(0,10);
    const top10max = top10[0]?.[1] || 1;
    const top10El = document.getElementById('top10List');
    top10El.innerHTML = top10.length ? top10.map(([nome, val]) => `
      <div class="topn-row">
        <span class="topn-name" title="${escHtml(nome)}">${escHtml(nome)}</span>
        <span class="topn-amount">${fmtEur(val)}</span>
        <div class="topn-bar-wrap"><div class="topn-bar" style="width:${(val/top10max*100).toFixed(1)}%"></div></div>
      </div>`).join('') : '<p class="empty-line">Nessuna uscita nel periodo.</p>';

    // ── Top 5 categorie — grafico donut ──
    const catMap = {};
    uscite.forEach(r => { catMap[r.categoria] = (catMap[r.categoria] || 0) + parseCosto(r.costo); });
    chartDonut = buildDonut('chartDonut', catMap, T.usc, T);

    const ticksY = { color: textColor, callback: fmtAxis };
    const ticksX = { color: textColor };

    // ── Grafico andamento: se filtro mese → barre orizzontali entrate/uscite, altrimenti barre mensili ──
    if (f.mese) {
      // Vista mese: barra orizzontale entrate vs uscite
      document.getElementById('chartMensileTitle').textContent = `Entrate e uscite, ${MESI_COMPLETI[parseInt(f.mese)-1]}`;
      chartMensile = new Chart(document.getElementById('chartMensile'), {
        type: 'bar',
        data: {
          labels: ['Entrate', 'Uscite'],
          datasets: [{
            data: [totEnt, totUsc],
            backgroundColor: [T.ent, T.usc],
            borderRadius: 4, borderSkipped: false, maxBarThickness: 22
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true, maintainAspectRatio: false,
          plugins: { legend: { display: false }, tooltip: { callbacks: { label: ctx => ' ' + fmtEur(ctx.parsed.x) } } },
          scales: {
            x: { grid: { color: gridColor }, ticks: ticksY },
            y: { grid: { display: false }, ticks: ticksX }
          }
        }
      });
    } else {
      // Vista anno: barre mensili entrate + uscite
      const ent12 = Array(12).fill(0);
      const usc12 = Array(12).fill(0);
      entrate.forEach(r => { const m = parseInt(r.mese); if (m >= 1 && m <= 12) ent12[m-1] += parseCosto(r.costo); });
      uscite.forEach(r  => { const m = parseInt(r.mese); if (m >= 1 && m <= 12) usc12[m-1] += parseCosto(r.costo); });
      document.getElementById('chartMensileTitle').textContent = 'Entrate e uscite mensili';
      chartMensile = new Chart(document.getElementById('chartMensile'), {
        type: 'bar',
        data: { labels: MESI_LABEL, datasets: [
          { label: 'Entrate', data: ent12, backgroundColor: T.ent, borderRadius: 4, borderSkipped: false, maxBarThickness: 22 },
          { label: 'Uscite',  data: usc12, backgroundColor: T.usc,  borderRadius: 4, borderSkipped: false, maxBarThickness: 22 }
        ]},
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'top' } },
          scales: { x: { grid: { display: false }, ticks: ticksX }, y: { grid: { color: gridColor }, ticks: ticksY } } }
      });
    }

    // ── Waterfall guadagno mensile ──
    {
      const ent12 = Array(12).fill(0);
      const usc12 = Array(12).fill(0);
      entrate.forEach(r => { const m = parseInt(r.mese); if (m>=1&&m<=12) ent12[m-1] += parseCosto(r.costo); });
      uscite.forEach(r  => { const m = parseInt(r.mese); if (m>=1&&m<=12) usc12[m-1] += parseCosto(r.costo); });

      const delta = ent12.map((e,i) => e - usc12[i]); // guadagno mensile
      let cumulo = 0;
      // Barre flottanti: [base, top]
      const barData = delta.map(d => {
        const base = cumulo;
        cumulo += d;
        return d >= 0 ? [base, base + d] : [base + d, base];
      });
      const barColors = delta.map(d => d >= 0 ? T.ent : T.usc);

      // Barra totale finale
      const totale = delta.reduce((a,b) => a+b, 0);
      barData.push([0, totale]);
      barColors.push(T.accent);
      const wfLabels = [...MESI_LABEL, 'Totale'];

      chartWaterfall = new Chart(document.getElementById('chartWaterfall'), {
        type: 'bar',
        data: {
          labels: wfLabels,
          datasets: [{
            data: barData,
            backgroundColor: barColors,
            borderRadius: 4,
            borderSkipped: false,
          }]
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: ctx => {
                  const val = [...delta, totale][ctx.dataIndex];
                  return ' ' + (val >= 0 ? '+' : '') + fmtEur(val);
                }
              }
            }
          },
          scales: {
            x: { grid: { display: false }, ticks: ticksX },
            y: {
              grid: { color: gridColor },
              ticks: { color: textColor, callback: fmtAxis }
            }
          }
        }
      });
    }

    // ── Heatmap mese × categoria ──
    {
      // Categorie con almeno una spesa nel periodo
      const catSet = [...new Set(uscite.map(r => r.categoria).filter(Boolean))].sort();
      const matrix = {}; // matrix[cat][mese] = totale
      catSet.forEach(cat => { matrix[cat] = Array(12).fill(0); });
      uscite.forEach(r => {
        const m = parseInt(r.mese); if (m>=1&&m<=12&&matrix[r.categoria]) matrix[r.categoria][m-1] += parseCosto(r.costo);
      });
      // Max globale per normalizzare colori
      const allVals = catSet.flatMap(cat => matrix[cat]);
      const maxVal  = Math.max(...allVals, 1);

      let html = `<table class="heatmap-table">
        <thead><tr><th>Categoria</th>${MESI_LABEL.map(m=>`<th>${m}</th>`).join('')}</tr></thead><tbody>`;
      catSet.forEach(cat => {
        html += `<tr><td class="hm-label">${escHtml(cat)}</td>`;
        matrix[cat].forEach(val => {
          html += val === 0 ? '<td>–</td>'
            : `<td style="${heatCell(T.usc, T.surface, val / maxVal)}">${val.toLocaleString('it-IT',{maximumFractionDigits:0,useGrouping:'always'})}</td>`;
        });
        html += '</tr>';
      });
      html += '</tbody></table>';
      document.getElementById('heatmapWrap').innerHTML = html;
      enableSort(document.querySelector('#heatmapWrap table'));
    }

    // ── Grafico confronto periodo precedente (linee cumulate) ──
    let labelsCfr, dataCurr, dataPrev, titleCfr;

    if (f.mese) {
      // Confronto con mese precedente — accumulo giornaliero
      const meseNum  = parseInt(f.mese);
      const prevMese = meseNum === 1 ? 12 : meseNum - 1;
      const prevAnno = meseNum === 1 ? String(parseInt(f.anno) - 1) : f.anno;
      const giorniMese = new Date(parseInt(f.anno), meseNum, 0).getDate();

      const byDay     = Array(giorniMese).fill(0);
      const byDayPrev = Array(giorniMese).fill(0);

      uscite.forEach(r => {
        const d = new Date(r.data); if (isNaN(d)) return;
        const g = d.getDate() - 1; if (g >= 0 && g < giorniMese) byDay[g] += parseCosto(r.costo);
      });

      filterRows(allRows.filter(r => r.tipo === 'Uscite'), { anno: prevAnno, mese: String(prevMese) }).forEach(r => {
        const d = new Date(r.data); if (isNaN(d)) return;
        const g = d.getDate() - 1; const dMax = new Date(parseInt(prevAnno), prevMese, 0).getDate();
        if (g >= 0 && g < Math.min(giorniMese, dMax)) byDayPrev[g] += parseCosto(r.costo);
      });

      // Accumulo cumulato
      let cumCurr = 0, cumPrev = 0;
      dataCurr = byDay.map(v     => { cumCurr += v; return cumCurr; });
      dataPrev = byDayPrev.map(v => { cumPrev += v; return cumPrev; });
      labelsCfr = Array.from({length: giorniMese}, (_,i) => i+1);
      const pm = MESI_COMPLETI[prevMese-1].slice(0,3);
      const py = prevAnno !== f.anno ? ` ${prevAnno}` : '';
      titleCfr  = `Uscite di ${MESI_COMPLETI[meseNum-1].toLowerCase()} e ${pm}${py}`;

    } else {
      // Confronto con anno precedente — cumulo mensile
      const prevAnno = String(parseInt(f.anno) - 1);
      const usc12Curr = Array(12).fill(0);
      const usc12Prev = Array(12).fill(0);
      uscite.forEach(r => { const m = parseInt(r.mese); if (m>=1&&m<=12) usc12Curr[m-1] += parseCosto(r.costo); });
      filterRows(allRows.filter(r=>r.tipo==='Uscite'), { anno: prevAnno, mese: '' })
        .forEach(r => { const m = parseInt(r.mese); if (m>=1&&m<=12) usc12Prev[m-1] += parseCosto(r.costo); });
      let cumC = 0, cumP = 0;
      dataCurr  = usc12Curr.map(v => { cumC += v; return cumC; });
      dataPrev  = usc12Prev.map(v => { cumP += v; return cumP; });
      labelsCfr = MESI_LABEL;
      titleCfr  = `Uscite cumulate, ${f.anno} e ${prevAnno}`;
    }

    document.getElementById('chartConfrontoTitle').textContent = titleCfr;
    chartConfronto = new Chart(document.getElementById('chartConfronto'), {
      type: 'line',
      data: { labels: labelsCfr, datasets: [
        { label: 'Corrente', data: dataCurr, borderColor: T.usc, backgroundColor: alpha(T.usc,0.08), borderWidth: 2, pointRadius: 2, fill: true, tension: 0.3 },
        { label: 'Precedente', data: dataPrev, borderColor: T.soft, backgroundColor: 'transparent', borderWidth: 1.5, pointRadius: 1, borderDash: [4,3], tension: 0.3 }
      ]},
      options: { responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'top', labels: { boxWidth: 12, padding: 16 } },
          tooltip: { callbacks: { label: ctx => ' ' + fmtEur(ctx.parsed.y) } } },
        scales: { x: { grid: { display: false }, ticks: ticksX }, y: { grid: { color: gridColor }, ticks: ticksY } } }
    });

    // ── Tabella riepilogo mensile ──
    {
      const ent12 = Array(12).fill(0);
      const usc12 = Array(12).fill(0);
      entrate.forEach(r => { const m=parseInt(r.mese); if(m>=1&&m<=12) ent12[m-1]+=parseCosto(r.costo); });
      uscite.forEach(r  => { const m=parseInt(r.mese); if(m>=1&&m<=12) usc12[m-1]+=parseCosto(r.costo); });

      let html = `<thead><tr>
        <th>Mese</th><th>Entrate</th><th>Uscite</th><th>Saldo</th><th>Δ% mese prec.</th>
      </tr></thead><tbody>`;

      let prevUsc = null;
      MESI_COMPLETI.forEach((nome, i) => {
        const e = ent12[i], u = usc12[i], s = e - u;
        const delta = (prevUsc !== null && prevUsc > 0) ? ((u - prevUsc) / prevUsc * 100) : null;
        const deltaStr = delta === null ? '<span class="neu">—</span>'
          : `<span class="${delta > 0 ? 'neg' : delta < 0 ? 'pos' : 'neu'}">${delta > 0 ? '+' : ''}${fmtPct(delta)}</span>`;
        const rowClass = (e===0 && u===0) ? ' class="row-dim"' : '';
        html += `<tr${rowClass}>
          <td>${nome}</td>
          <td>${fmtEur(e)}</td>
          <td>${fmtEur(u)}</td>
          <td class="${s>=0?'pos':'neg'}">${fmtEur(s)}</td>
          <td>${deltaStr}</td>
        </tr>`;
        if (u > 0) prevUsc = u;
      });

      // Riga totale
      const totE = ent12.reduce((a,b)=>a+b,0), totU = usc12.reduce((a,b)=>a+b,0);
      html += `</tbody><tfoot><tr class="tot-row">
        <td>Totale</td>
        <td>${fmtEur(totE)}</td>
        <td>${fmtEur(totU)}</td>
        <td class="${totE-totU>=0?'pos':'neg'}">${fmtEur(totE-totU)}</td>
        <td></td>
      </tr></tfoot>`;
      document.getElementById('tabellaRiepilogoMensile').innerHTML = html;
      enableSort(document.getElementById('tabellaRiepilogoMensile'));
    }

    // ── Alert anomalie (mesi con uscite > media + 1.5σ) ──
    {
      const usc12 = Array(12).fill(0);
      uscite.forEach(r => { const m=parseInt(r.mese); if(m>=1&&m<=12) usc12[m-1]+=parseCosto(r.costo); });
      const attivi = usc12.filter(v => v > 0);
      if (attivi.length >= 3) {
        const media = attivi.reduce((a,b)=>a+b,0) / attivi.length;
        const varianza = attivi.reduce((s,v)=>s+Math.pow(v-media,2),0) / attivi.length;
        const sigma = Math.sqrt(varianza);
        const soglia = media + 1.5 * sigma;
        const anomalie = usc12.map((v,i)=>({mese:MESI_COMPLETI[i],val:v,i})).filter(x=>x.val>soglia);
        const wrap = document.getElementById('anomalieWrap');
        if (anomalie.length > 0) {
          wrap.hidden = false;
          document.getElementById('anomalieList').innerHTML = anomalie.map(a =>
            `<p><strong>${a.mese}</strong>: uscite di <strong>${fmtEur(a.val)}</strong>, il ${((a.val/media-1)*100).toFixed(0)}% sopra la media mensile (${fmtEur(media)}).</p>`).join('');
        } else {
          wrap.hidden = true;
        }
      } else {
        document.getElementById('anomalieWrap').hidden = true;
      }
    }
  }

  // ─── Dashboard Generale ───────────────────────────────────────
  let gChartArea = null, gChartWaterfall = null, gChartDonutUsc = null, gChartDonutEnt = null;

  function destroyGeneraleCharts() {
    [gChartArea, gChartWaterfall, gChartDonutUsc, gChartDonutEnt].forEach(c => { if (c) c.destroy(); });
    gChartArea = gChartWaterfall = gChartDonutUsc = gChartDonutEnt = null;
    ['gChartArea','gChartWaterfall','gChartDonutUsc','gChartDonutEnt'].forEach(id => {
      const old = document.getElementById(id);
      if (old) { const nc = document.createElement('canvas'); nc.id = id; old.parentNode.replaceChild(nc, old); }
    });
  }

  function populateGAnnoSelect() {
    const sel  = document.getElementById('gAnnoSelect');
    const anni = [...new Set(allRows.map(r => r.anno).filter(Boolean))].sort((a,b) => b-a);
    const cur  = sel.value;
    sel.innerHTML = '<option value="">Tutti</option>' + anni.map(a => `<option value="${a}">${a}</option>`).join('');
    if (cur) sel.value = cur;
  }

  ['gAnnoSelect'].forEach(id => {
    document.getElementById(id).addEventListener('change', renderDashGenerale);
  });

  // Prime 5 categorie + "Altre", così le percentuali sono sul totale vero
  function buildDonut(canvasId, dataMap, color, T) {
    const voci = Object.entries(dataMap).sort((a,b) => b[1]-a[1]);
    if (!voci.length) return null;
    const top = voci.slice(0, 5), altre = voci.slice(5).reduce((s, v) => s + v[1], 0);
    const colors = ramp(color, T.surface, top.length);
    if (altre > 0) { top.push(['Altre', altre]); colors.push(T.rest); }
    return donutChart(canvasId, top.map(v => v[0]), top.map(v => v[1]), colors, T);
  }

  function renderDashGenerale() {
    if (!allRows.length) return;
    populateGAnnoSelect();
    destroyGeneraleCharts();

    const fAnno = document.getElementById('gAnnoSelect').value;

    const filtered = allRows.filter(r => {
      if (fAnno && r.anno !== fAnno) return false;
      return true;
    });

    const uscite  = filtered.filter(r => r.tipo === 'Uscite');
    const entrate = filtered.filter(r => r.tipo === 'Entrate');
    const totEnt  = entrate.reduce((s,r) => s+parseCosto(r.costo), 0);
    const totUsc  = uscite.reduce((s,r)  => s+parseCosto(r.costo), 0);
    const saldo   = totEnt - totUsc;

    // KPI
    document.getElementById('gKpiEntrate').textContent = fmtEur(totEnt);
    document.getElementById('gKpiUscite').textContent  = fmtEur(totUsc);
    const gSaldoEl = document.getElementById('gKpiSaldo');
    gSaldoEl.textContent = fmtEur(saldo);
    gSaldoEl.className   = 'kpi-value ' + (saldo >= 0 ? 'kpi-green' : 'kpi-red');
    const totale = totEnt + totUsc;
    document.getElementById('gKpiEntrateBar').style.width = totale > 0 ? (totEnt/totale*100).toFixed(1)+'%' : '0%';
    document.getElementById('gKpiUsciteBar').style.width  = totale > 0 ? (totUsc/totale*100).toFixed(1)+'%' : '0%';
    const risparmio = totEnt > 0 ? saldo/totEnt*100 : 0;
    const gRisp = document.getElementById('gKpiRisparmio');
    gRisp.textContent = fmtPct(risparmio);
    gRisp.className   = 'kpi-value ' + (risparmio >= 0 ? '' : 'kpi-red');
    document.getElementById('gKpiSaldoPct').textContent = totEnt > 0 ? `${fmtPct(saldo/totEnt*100)} delle entrate` : '';
    const mesiUnici = new Set(uscite.map(r => r.anno+'-'+r.mese).filter(Boolean));
    const mediaM = mesiUnici.size ? totUsc/mesiUnici.size : 0;
    document.getElementById('gKpiMediaMensile').textContent = fmtEur(mediaM);
    document.getElementById('gKpiMediaMensileSub').textContent = `su ${mesiUnici.size} mesi`;

    // Top 10 uscite
    const top10map = {};
    uscite.forEach(r => { top10map[r.descrizione] = (top10map[r.descrizione]||0)+parseCosto(r.costo); });
    const top10 = Object.entries(top10map).sort((a,b)=>b[1]-a[1]).slice(0,10);
    const top10max = top10[0]?.[1] || 1;
    document.getElementById('gTop10List').innerHTML = top10.length
      ? top10.map(([nome,val]) => `<div class="topn-row"><span class="topn-name" title="${escHtml(nome)}">${escHtml(nome)}</span><span class="topn-amount">${fmtEur(val)}</span><div class="topn-bar-wrap"><div class="topn-bar" style="width:${(val/top10max*100).toFixed(1)}%"></div></div></div>`).join('')
      : '<p class="empty-line">Nessuna uscita nel periodo.</p>';

    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;
    const ticksY = { color: textColor, callback: fmtAxis };
    const ticksX = { color: textColor };

    // Donut uscite
    const catUscMap = {};
    uscite.forEach(r => { catUscMap[r.categoria] = (catUscMap[r.categoria]||0)+parseCosto(r.costo); });
    gChartDonutUsc = buildDonut('gChartDonutUsc', catUscMap, T.usc, T);

    // Donut entrate
    const catEntMap = {};
    entrate.forEach(r => { catEntMap[r.categoria] = (catEntMap[r.categoria]||0)+parseCosto(r.costo); });
    gChartDonutEnt = buildDonut('gChartDonutEnt', catEntMap, T.ent, T);

    // Anni filtrati
    const anni = [...new Set(filtered.map(r=>r.anno).filter(Boolean))].sort();

    // Grafico area
    const entPerAnno   = anni.map(a => entrate.filter(r=>r.anno===a).reduce((s,r)=>s+parseCosto(r.costo),0));
    const uscPerAnno   = anni.map(a => uscite.filter(r=>r.anno===a).reduce((s,r)=>s+parseCosto(r.costo),0));
    const saldoPerAnno = anni.map((_,i) => entPerAnno[i]-uscPerAnno[i]);
    gChartArea = new Chart(document.getElementById('gChartArea'), {
      type: 'line',
      data: { labels: anni, datasets: [
        { label: 'Entrate', data: entPerAnno,   borderColor: T.ent, backgroundColor: alpha(T.ent,0.12), borderWidth: 2, fill: true,  tension: 0.35, pointRadius: 4 },
        { label: 'Uscite',  data: uscPerAnno,   borderColor: T.usc, backgroundColor: alpha(T.usc,0.10),  borderWidth: 2, fill: true,  tension: 0.35, pointRadius: 4 },
        { label: 'Saldo',   data: saldoPerAnno, borderColor: T.accent, backgroundColor: 'transparent', borderWidth: 1.5, borderDash: [5,4], fill: false, tension: 0.35, pointRadius: 3 }
      ]},
      options: { responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'top', labels: { boxWidth: 10, padding: 14 } }, tooltip: { callbacks: { label: ctx => ' '+ctx.dataset.label+': '+fmtEur(ctx.parsed.y) } } },
        scales: { x: { grid: { display: false }, ticks: ticksX }, y: { grid: { color: gridColor }, ticks: ticksY } } }
    });

    // Waterfall trimestrale
    const trimestri = [], wfData = [], wfColors = [];
    anni.forEach(anno => {
      [1,2,3,4].forEach(q => {
        const mesiQ = q===1?[1,2,3]:q===2?[4,5,6]:q===3?[7,8,9]:[10,11,12];
        const eQ = entrate.filter(r=>r.anno===anno&&mesiQ.includes(parseInt(r.mese))).reduce((s,r)=>s+parseCosto(r.costo),0);
        const uQ = uscite.filter(r=>r.anno===anno&&mesiQ.includes(parseInt(r.mese))).reduce((s,r)=>s+parseCosto(r.costo),0);
        const delta = eQ - uQ;
        if (eQ > 0 || uQ > 0) { trimestri.push(`Q${q} ${anno}`); wfData.push(delta); wfColors.push(delta >= 0 ? T.ent : T.usc); }
      });
    });
    let cum = 0;
    const wfFloat = wfData.map(d => { const base=cum; cum+=d; return d>=0?[base,base+d]:[base+d,base]; });
    // Barra totale finale
    const wfTotale = wfData.reduce((a,b)=>a+b,0);
    trimestri.push('Totale');
    wfFloat.push([0, wfTotale]);
    wfColors.push(T.accent);

    gChartWaterfall = new Chart(document.getElementById('gChartWaterfall'), {
      type: 'bar',
      data: { labels: trimestri, datasets: [{ data: wfFloat, backgroundColor: wfColors, borderRadius: 4, borderSkipped: false }] },
      options: { responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: ctx => { const v=[...wfData, wfTotale][ctx.dataIndex]; return ' '+(v>=0?'+':'')+fmtEur(v); } } }
        },
        scales: { x: { grid: { color: gridColor }, ticks: { color: textColor, maxRotation: 45 } }, y: { grid: { color: gridColor }, ticks: ticksY } } }
    });

    // Heatmap anno × categoria
    const catSet  = [...new Set(uscite.map(r=>r.categoria).filter(Boolean))].sort();
    const matrix  = {};
    catSet.forEach(cat => { matrix[cat] = {}; anni.forEach(a => { matrix[cat][a] = 0; }); });
    uscite.forEach(r => { if (matrix[r.categoria]) matrix[r.categoria][r.anno] = (matrix[r.categoria][r.anno]||0)+parseCosto(r.costo); });
    const allVals  = catSet.flatMap(cat => anni.map(a => matrix[cat][a]));
    const maxVal   = Math.max(...allVals, 1);
    let html = `<table class="heatmap-table"><thead><tr><th>Categoria</th>${anni.map(a=>`<th>${a}</th>`).join('')}</tr></thead><tbody>`;
    catSet.forEach(cat => {
      html += `<tr><td class="hm-label">${escHtml(cat)}</td>`;
      anni.forEach(a => {
        const val = matrix[cat][a] || 0;
        html += val === 0 ? '<td>–</td>'
          : `<td style="${heatCell(T.usc, T.surface, val / maxVal)}">${val.toLocaleString('it-IT',{maximumFractionDigits:0,useGrouping:'always'})}</td>`;
      });
      html += '</tr>';
    });
    html += '</tbody></table>';
    document.getElementById('gHeatmapWrap').innerHTML = html;
    enableSort(document.querySelector('#gHeatmapWrap table'));

    // ── Tabella riepilogo per anno ──
    {
      let thtml = `<thead><tr>
        <th>Anno</th><th>Entrate</th><th>Uscite</th><th>Saldo</th>
        <th>Risp. %</th><th>Media mensile</th><th>Δ% anno prec.</th>
      </tr></thead><tbody>`;

      let prevUscAnno = null;
      anni.forEach(anno => {
        const eA = entrate.filter(r=>r.anno===anno).reduce((s,r)=>s+parseCosto(r.costo),0);
        const uA = uscite.filter(r=>r.anno===anno).reduce((s,r)=>s+parseCosto(r.costo),0);
        const sA = eA - uA;
        const rA = eA > 0 ? sA/eA*100 : null;
        const mesiA = new Set(uscite.filter(r=>r.anno===anno).map(r=>r.mese).filter(Boolean));
        const medA  = mesiA.size ? uA/mesiA.size : 0;
        const delta = (prevUscAnno !== null && prevUscAnno > 0) ? ((uA-prevUscAnno)/prevUscAnno*100) : null;
        const deltaStr = delta===null ? '<span class="neu">—</span>'
          : `<span class="${delta>0?'neg':delta<0?'pos':'neu'}">${delta>0?'+':''}${fmtPct(delta)}</span>`;
        thtml += `<tr>
          <td>${anno}</td>
          <td>${fmtEur(eA)}</td>
          <td>${fmtEur(uA)}</td>
          <td class="${sA>=0?'pos':'neg'}">${fmtEur(sA)}</td>
          <td class="${rA === null ? 'zero' : rA >= 0 ? '' : 'neg'}">${rA === null ? '—' : fmtPct(rA)}</td>
          <td>${fmtEur(medA)}</td>
          <td>${deltaStr}</td>
        </tr>`;
        if (uA > 0) prevUscAnno = uA;
      });

      const totE2 = entrate.reduce((s,r)=>s+parseCosto(r.costo),0);
      const totU2 = uscite.reduce((s,r)=>s+parseCosto(r.costo),0);
      const totS2 = totE2 - totU2;
      thtml += `</tbody><tfoot><tr class="tot-row">
        <td>Totale</td>
        <td>${fmtEur(totE2)}</td>
        <td>${fmtEur(totU2)}</td>
        <td class="${totS2>=0?'pos':'neg'}">${fmtEur(totS2)}</td>
        <td></td><td></td><td></td>
      </tr></tfoot>`;
      document.getElementById('tabellaRiepilogoAnno').innerHTML = thtml;
      enableSort(document.getElementById('tabellaRiepilogoAnno'));
    }
  }

  // ─── Sezione Tabelle ──────────────────────────────────────────

  // Tab switching (Uscite / Entrate)
  document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn[data-tab]').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    });
  });

  // Filtri tabelle
  function populateTabAnnoSelect() {
    const sel  = document.getElementById('tabAnnoSelect');
    const anni = [...new Set(allRows.map(r => r.anno).filter(Boolean))].sort((a,b) => b-a);
    const cur  = sel.value;
    sel.innerHTML = anni.map(a => `<option value="${a}">${a}</option>`).join('');
    if (cur && anni.includes(cur)) sel.value = cur;
    else { const y = String(new Date().getFullYear()); if (anni.includes(y)) sel.value = y; }
  }

  function buildPivotAnno(rows, tipo, annoSel) {
    // Righe = categorie, colonne = mesi
    const cats = [...new Set(rows.filter(r=>r.tipo===tipo).map(r=>r.categoria).filter(Boolean))].sort();
    const table = {};
    cats.forEach(c => { table[c] = Array(12).fill(0); });
    rows.filter(r=>r.tipo===tipo).forEach(r => {
      const m = parseInt(r.mese); if (m>=1&&m<=12 && table[r.categoria]) table[r.categoria][m-1] += parseCosto(r.costo);
    });
    const totRow = Array(12).fill(0);
    cats.forEach(c => { table[c].forEach((v,i) => { totRow[i] += v; }); });

    const isEnt = tipo === 'Entrate';
    const isSaldo = tipo === '__saldo__';

    let h = `<thead><tr><th>${annoSel}</th>`;
    MESI_LABEL.forEach(m => { h += `<th>${m}</th>`; });
    h += `<th class="col-tot">Totale</th></tr></thead><tbody>`;

    cats.forEach(c => {
      const tot = table[c].reduce((a,b)=>a+b,0);
      if (tot === 0) return;
      h += `<tr><td>${escHtml(c)}</td>`;
      table[c].forEach(v => {
        h += v===0 ? `<td class="zero">—</td>` : `<td>${fmtEur(v)}</td>`;
      });
      h += `<td class="col-tot ${isSaldo?(tot>=0?'pos':'neg'):''}">${fmtEur(tot)}</td></tr>`;
    });

    const totTot = totRow.reduce((a,b)=>a+b,0);
    h += `</tbody><tfoot><tr class="tot-row"><td>Totale</td>`;
    totRow.forEach(v => { h += `<td class="${isSaldo?(v>=0?'pos':'neg'):''}">${fmtEur(v)}</td>`; });
    h += `<td class="col-tot ${isSaldo?(totTot>=0?'pos':'neg'):''}">${fmtEur(totTot)}</td></tr></tfoot>`;
    return h;
  }

  function buildPivotTutti(rows, tipo) {
    // Righe = categorie, colonne = anni
    const anni = [...new Set(rows.map(r=>r.anno).filter(Boolean))].sort();
    const cats = [...new Set(rows.filter(r=>r.tipo===tipo).map(r=>r.categoria).filter(Boolean))].sort();
    const table = {};
    cats.forEach(c => { table[c] = {}; anni.forEach(a => { table[c][a] = 0; }); });
    rows.filter(r=>r.tipo===tipo).forEach(r => {
      if (table[r.categoria]) table[r.categoria][r.anno] = (table[r.categoria][r.anno]||0) + parseCosto(r.costo);
    });

    const isEnt = tipo === 'Entrate';
    const isSaldo = tipo === '__saldo__';

    let h = `<thead><tr><th>Categoria</th>`;
    anni.forEach(a => { h += `<th>${a}</th>`; });
    h += `<th class="col-tot">Totale</th></tr></thead><tbody>`;

    cats.forEach(c => {
      const tot = anni.reduce((s,a) => s+(table[c][a]||0), 0);
      if (tot === 0) return;
      h += `<tr><td>${escHtml(c)}</td>`;
      anni.forEach(a => {
        const v = table[c][a]||0;
        h += v===0 ? `<td class="zero">—</td>` : `<td>${fmtEur(v)}</td>`;
      });
      h += `<td class="col-tot ${isSaldo?(tot>=0?'pos':'neg'):''}">${fmtEur(tot)}</td></tr>`;
    });

    // Riga totali
    const totAnno = {};
    anni.forEach(a => { totAnno[a] = cats.reduce((s,c)=>s+(table[c][a]||0),0); });
    const totTot = anni.reduce((s,a)=>s+totAnno[a],0);
    h += `</tbody><tfoot><tr class="tot-row"><td>Totale</td>`;
    anni.forEach(a => { h += `<td class="${isSaldo?(totAnno[a]>=0?'pos':'neg'):''}">${fmtEur(totAnno[a])}</td>`; });
    h += `<td class="col-tot ${isSaldo?(totTot>=0?'pos':'neg'):''}">${fmtEur(totTot)}</td></tr></tfoot>`;
    return h;
  }

  function buildPivotSaldoAnno(rows, annoSel) {
    // Saldo = entrate - uscite per categoria x mese
    const cats = [...new Set(rows.map(r=>r.categoria).filter(Boolean))].sort();
    const tableEnt = {}, tableUsc = {};
    cats.forEach(c => { tableEnt[c] = Array(12).fill(0); tableUsc[c] = Array(12).fill(0); });
    rows.filter(r=>r.tipo==='Entrate').forEach(r => { const m=parseInt(r.mese); if(m>=1&&m<=12&&tableEnt[r.categoria]) tableEnt[r.categoria][m-1]+=parseCosto(r.costo); });
    rows.filter(r=>r.tipo==='Uscite').forEach(r  => { const m=parseInt(r.mese); if(m>=1&&m<=12&&tableUsc[r.categoria]) tableUsc[r.categoria][m-1]+=parseCosto(r.costo); });

    let h = `<thead><tr><th>Saldo ${annoSel}</th>`;
    MESI_LABEL.forEach(m => { h += `<th>${m}</th>`; });
    h += `<th class="col-tot">Totale</th></tr></thead><tbody>`;

    cats.forEach(c => {
      const saldi = Array(12).fill(0).map((_,i) => (tableEnt[c][i]||0)-(tableUsc[c][i]||0));
      const tot = saldi.reduce((a,b)=>a+b,0);
      if (saldi.every(v=>v===0)) return;
      h += `<tr><td>${escHtml(c)}</td>`;
      saldi.forEach(v => { h += v===0?`<td class="zero">—</td>`:`<td class="${v>=0?'pos':'neg'}">${fmtEur(v)}</td>`; });
      h += `<td class="col-tot ${tot>=0?'pos':'neg'}">${fmtEur(tot)}</td></tr>`;
    });

    const totMese = Array(12).fill(0).map((_,i) => cats.reduce((s,c)=>(s+(tableEnt[c][i]||0)-(tableUsc[c][i]||0)),0));
    const totTot  = totMese.reduce((a,b)=>a+b,0);
    h += `</tbody><tfoot><tr class="tot-row"><td>Totale</td>`;
    totMese.forEach(v => { h += `<td class="${v>=0?'pos':'neg'}">${fmtEur(v)}</td>`; });
    h += `<td class="col-tot ${totTot>=0?'pos':'neg'}">${fmtEur(totTot)}</td></tr></tfoot>`;
    return h;
  }

  function buildPivotSaldoTutti(rows) {
    const anni = [...new Set(rows.map(r=>r.anno).filter(Boolean))].sort();
    const cats = [...new Set(rows.map(r=>r.categoria).filter(Boolean))].sort();
    const tableEnt = {}, tableUsc = {};
    cats.forEach(c => { tableEnt[c] = {}; tableUsc[c] = {}; anni.forEach(a => { tableEnt[c][a]=0; tableUsc[c][a]=0; }); });
    rows.filter(r=>r.tipo==='Entrate').forEach(r => { if(tableEnt[r.categoria]) tableEnt[r.categoria][r.anno]=(tableEnt[r.categoria][r.anno]||0)+parseCosto(r.costo); });
    rows.filter(r=>r.tipo==='Uscite').forEach(r  => { if(tableUsc[r.categoria]) tableUsc[r.categoria][r.anno]=(tableUsc[r.categoria][r.anno]||0)+parseCosto(r.costo); });

    let h = `<thead><tr><th>Saldo</th>`;
    anni.forEach(a => { h += `<th>${a}</th>`; });
    h += `<th class="col-tot">Totale</th></tr></thead><tbody>`;

    cats.forEach(c => {
      const saldi = {};
      anni.forEach(a => { saldi[a] = (tableEnt[c][a]||0)-(tableUsc[c][a]||0); });
      const tot = anni.reduce((s,a)=>s+saldi[a],0);
      if (anni.every(a=>saldi[a]===0)) return;
      h += `<tr><td>${escHtml(c)}</td>`;
      anni.forEach(a => { h += saldi[a]===0?`<td class="zero">—</td>`:`<td class="${saldi[a]>=0?'pos':'neg'}">${fmtEur(saldi[a])}</td>`; });
      h += `<td class="col-tot ${tot>=0?'pos':'neg'}">${fmtEur(tot)}</td></tr>`;
    });

    const totAnno = {};
    anni.forEach(a => { totAnno[a] = cats.reduce((s,c)=>(s+(tableEnt[c][a]||0)-(tableUsc[c][a]||0)),0); });
    const totTot = anni.reduce((s,a)=>s+totAnno[a],0);
    h += `</tbody><tfoot><tr class="tot-row"><td>Totale</td>`;
    anni.forEach(a => { h += `<td class="${totAnno[a]>=0?'pos':'neg'}">${fmtEur(totAnno[a])}</td>`; });
    h += `<td class="col-tot ${totTot>=0?'pos':'neg'}">${fmtEur(totTot)}</td></tr></tfoot>`;
    return h;
  }

  function renderTabelle() {
    if (!allRows.length) return;
    populateTabAnnoSelect();

    const modo    = document.getElementById('tabModoSelect').value;
    const annoSel = document.getElementById('tabAnnoSelect').value;

    document.getElementById('tabAnnoWrap').style.display = modo==='anno' ? '' : 'none';

    const filtered = allRows.filter(r => {
      if (modo==='anno' && r.anno !== annoSel) return false;
      return true;
    });

    if (modo === 'anno') {
      document.getElementById('pivotUscite').innerHTML  = buildPivotAnno(filtered, 'Uscite', annoSel);
      document.getElementById('pivotEntrate').innerHTML = buildPivotAnno(filtered, 'Entrate', annoSel);
    } else {
      document.getElementById('pivotUscite').innerHTML  = buildPivotTutti(filtered, 'Uscite');
      document.getElementById('pivotEntrate').innerHTML = buildPivotTutti(filtered, 'Entrate');
    }
    ['pivotUscite','pivotEntrate'].forEach(id => enableSort(document.getElementById(id)));
    applyPivotState();
  }

  // Pivot collassata di default: visibile solo la riga Totale; toggle per il dettaglio
  let pivotExpanded = false;

  function applyPivotState() {
    ['pivotUscite','pivotEntrate'].forEach(id => {
      document.getElementById(id).classList.toggle('pv-collapsed', !pivotExpanded);
    });
    const btn = document.getElementById('btnPivotToggle');
    btn.textContent = pivotExpanded ? 'Nascondi dettaglio' : 'Mostra dettaglio';
    btn.setAttribute('aria-expanded', pivotExpanded);
  }

  document.getElementById('btnPivotToggle').addEventListener('click', () => {
    pivotExpanded = !pivotExpanded;
    applyPivotState();
  });

  // Mutuo: su mobile le righe del piano si espandono al tap (delegazione)
  document.getElementById('mTabella').addEventListener('click', (e) => {
    if (!window.matchMedia('(max-width: 768px)').matches) return;
    const tr = e.target.closest('tr');
    if (!tr || tr.classList.contains('m-detail') || !tr.parentElement.matches('tbody')) return;
    const det = tr.nextElementSibling;
    if (det && det.classList.contains('m-detail')) {
      tr.classList.toggle('m-open');
      det.classList.toggle('m-visible');
    }
  });

  // ── Export CSV ──
  document.getElementById('btnDownloadCsv').addEventListener('click', () => {
    const modo    = document.getElementById('tabModoSelect').value;
    const annoSel = document.getElementById('tabAnnoSelect').value;
    const activeTab = document.querySelector('.tab-btn.active')?.dataset.tab || 'uscite';
    if (!allRows.length) { noticeDialog('Niente da scaricare', 'Non ci sono ancora voci registrate.'); return; }

    const filtered = allRows.filter(r => {
      if (modo==='anno' && r.anno !== annoSel) return false;
      return true;
    });

    const tipo   = activeTab === 'uscite' ? 'Uscite' : 'Entrate';
    const rows   = filtered.filter(r => r.tipo === tipo);
    const cols   = modo==='anno' ? MESI_LABEL : [...new Set(rows.map(r=>r.anno).filter(Boolean))].sort();
    const cats   = [...new Set(rows.map(r=>r.categoria).filter(Boolean))].sort();
    const keyFn  = modo==='anno' ? (r) => parseInt(r.mese)-1 : (r) => cols.indexOf(r.anno);

    const table = {};
    cats.forEach(c => { table[c] = Array(cols.length).fill(0); });
    rows.forEach(r => { const idx=keyFn(r); if(idx>=0&&table[r.categoria]) table[r.categoria][idx]+=parseCosto(r.costo); });

    let csv = ['Categoria,' + cols.join(',') + ',Totale'];
    cats.forEach(c => {
      const vals = table[c];
      const tot  = vals.reduce((a,b)=>a+b,0);
      if (tot === 0) return;
      csv.push([c, ...vals.map(v=>v.toFixed(2)), tot.toFixed(2)].join(','));
    });
    const totRow = Array(cols.length).fill(0);
    cats.forEach(c => { table[c].forEach((v,i) => { totRow[i]+=v; }); });
    csv.push(['Totale', ...totRow.map(v=>v.toFixed(2)), totRow.reduce((a,b)=>a+b,0).toFixed(2)].join(','));

    // I browser bloccano l'apertura di data: URL, quindi si scarica un vero file
    csvDownload(`tabella-${activeTab}-${modo === 'anno' ? annoSel : 'tutti-gli-anni'}.csv`, csv);
  });

  ['tabModoSelect','tabAnnoSelect'].forEach(id => {
    document.getElementById(id).addEventListener('change', renderTabelle);
  });

  // ─── Sezione Utenze domestiche ────────────────────────────────
  const UTENZE = [
    { cat: 'Spese condominiali', get color() { return cssVar('--cat-1'); }, label: 'Condominio',
      icon: `<svg viewBox="0 0 18 18" fill="none"><rect x="4" y="2.5" width="10" height="13" rx="1" stroke="currentColor" stroke-width="1.4"/><line x1="7" y1="6" x2="8.2" y2="6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><line x1="9.8" y1="6" x2="11" y2="6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><line x1="7" y1="9" x2="8.2" y2="9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><line x1="9.8" y1="9" x2="11" y2="9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M8 15.5v-2.5h2v2.5" stroke="currentColor" stroke-width="1.4"/></svg>` },
    { cat: 'Riscaldamento',      get color() { return cssVar('--cat-2'); }, label: 'Riscaldamento',
      icon: `<svg viewBox="0 0 18 18" fill="none"><rect x="2.5" y="5" width="13" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4"/><line x1="5.5" y1="5" x2="5.5" y2="13" stroke="currentColor" stroke-width="1.4"/><line x1="9" y1="5" x2="9" y2="13" stroke="currentColor" stroke-width="1.4"/><line x1="12.5" y1="5" x2="12.5" y2="13" stroke="currentColor" stroke-width="1.4"/><line x1="4" y1="15.5" x2="4" y2="13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><line x1="14" y1="15.5" x2="14" y2="13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>` },
    { cat: 'Bolletta luce',      get color() { return cssVar('--cat-3'); }, label: 'Luce',
      icon: `<svg viewBox="0 0 18 18" fill="none"><path d="M9 2a5 5 0 0 1 2.8 9.14c-.5.35-.8.9-.8 1.51V13H7v-.35c0-.61-.3-1.16-.8-1.51A5 5 0 0 1 9 2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><line x1="7.2" y1="15" x2="10.8" y2="15" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>` },
    { cat: 'Bolletta gas',       get color() { return cssVar('--cat-4'); }, label: 'Gas',
      icon: `<svg viewBox="0 0 18 18" fill="none"><path d="M9 2s4.5 4 4.5 8a4.5 4.5 0 0 1-9 0C4.5 6 9 2 9 2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9 8s2 1.8 2 3.4a2 2 0 0 1-4 0C7 9.8 9 8 9 8z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>` },
    { cat: 'Telefonia',          get color() { return cssVar('--cat-5'); }, label: 'Telefonia',
      icon: `<svg viewBox="0 0 18 18" fill="none"><rect x="5.5" y="2" width="7" height="14" rx="1.5" stroke="currentColor" stroke-width="1.4"/><line x1="8" y1="13.5" x2="10" y2="13.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>` },
    { cat: 'Bolletta rifiuti',   get color() { return cssVar('--cat-6'); }, label: 'Rifiuti',
      icon: `<svg viewBox="0 0 18 18" fill="none"><path d="M3.5 5h11M7 5V3.5h4V5M5 5l.7 10h6.6L13 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><line x1="7.5" y1="7.5" x2="7.8" y2="12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><line x1="10.5" y1="7.5" x2="10.2" y2="12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>` },
    { cat: 'Bolletta wifi',      get color() { return cssVar('--cat-7'); }, label: 'Wi-Fi',
      icon: `<svg viewBox="0 0 18 18" fill="none"><path d="M2.5 7a9.2 9.2 0 0 1 13 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M5 9.8a5.6 5.6 0 0 1 8 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M7.4 12.4a2.3 2.3 0 0 1 3.2 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="9" cy="14.6" r="1" fill="currentColor"/></svg>` },
  ];

  // Pill "Tutte": mostra tutte le utenze insieme nei grafici
  const U_ALL = { cat: '__all__', label: 'Tutte' };

  let uChartPeso = null, uChartArea = null, uChartStacked = null;


  function destroyUtenzeCharts() {
    [uChartPeso, uChartArea, uChartStacked].forEach(c => { if (c) c.destroy(); });
    uChartPeso = uChartArea = uChartStacked = null;
    ['uChartPeso','uChartArea','uChartStacked'].forEach(id => {
      const old = document.getElementById(id);
      if (old) { const nc = document.createElement('canvas'); nc.id = id; old.parentNode.replaceChild(nc, old); }
    });
  }

  function populateUAnnoSelect() {
    const sel  = document.getElementById('uAnnoSelect');
    const anni = [...new Set(allRows.map(r => r.anno).filter(Boolean))].sort((a,b) => b-a);
    const cur  = sel.value;
    sel.innerHTML = anni.map(a => `<option value="${a}">${a}</option>`).join('');
    if (cur && anni.includes(cur)) sel.value = cur;
    else { const y = String(new Date().getFullYear()); if (anni.includes(y)) sel.value = y; }
  }

  ['uAnnoSelect'].forEach(id => {
    document.getElementById(id).addEventListener('change', renderUtenze);
  });

  function renderUtenze() {
    if (!allRows.length) return;
    populateUAnnoSelect();
    destroyUtenzeCharts();

    const anno    = document.getElementById('uAnnoSelect').value;
    const annoPrec = String(parseInt(anno) - 1);

    const filterFn = (a) => allRows.filter(r => {
      if (r.anno !== a) return false;
      if (r.tipo !== 'Uscite') return false;
      return true;
    });

    // Tutte le righe (tutti gli anni) — per grafici storici
    const filteredRows = allRows;

    const rows     = filterFn(anno);
    const rowsPrec = filterFn(annoPrec);

    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;
    const ticksY = { color: textColor, callback: fmtAxis };
    const ticksX = { color: textColor };

    // Calcola totali per utenza
    const totali = {}, totaliPrec = {}, mensili = {}, mensiliPrec = {};
    UTENZE.forEach(u => {
      totali[u.cat]      = rows.filter(r=>r.categoria===u.cat).reduce((s,r)=>s+parseCosto(r.costo),0);
      totaliPrec[u.cat]  = rowsPrec.filter(r=>r.categoria===u.cat).reduce((s,r)=>s+parseCosto(r.costo),0);
      mensili[u.cat]     = Array(12).fill(0);
      mensiliPrec[u.cat] = Array(12).fill(0);
      rows.filter(r=>r.categoria===u.cat).forEach(r => { const m=parseInt(r.mese); if(m>=1&&m<=12) mensili[u.cat][m-1]+=parseCosto(r.costo); });
      rowsPrec.filter(r=>r.categoria===u.cat).forEach(r => { const m=parseInt(r.mese); if(m>=1&&m<=12) mensiliPrec[u.cat][m-1]+=parseCosto(r.costo); });
    });

    // ── KPI cards ──
    const kpiGrid = document.getElementById('uKpiGrid');
    kpiGrid.innerHTML = '';
    UTENZE.forEach(u => {
      const tot  = totali[u.cat];
      const prec = totaliPrec[u.cat];
      const mesiAttivi = mensili[u.cat].filter(v=>v>0).length || 1;
      const media = tot / mesiAttivi;
      const delta = prec > 0 ? ((tot-prec)/prec*100) : null;
      const deltaHtml = delta === null ? ''
        : `, <span class="${delta<=0?'pos':'neg'}">${delta>0?'+':''}${fmtPct(delta)}</span> sul ${annoPrec}`;
      kpiGrid.innerHTML += `
        <div class="kpi-card" style="--c:${u.color}">
          <span class="kpi-label">${u.icon}${u.label}</span>
          <span class="kpi-value">${fmtEur(tot)}</span>
          <span class="kpi-sub">${tot ? `${fmtEur(media)} al mese${deltaHtml}` : 'nessuna spesa'}</span>
        </div>`;
    });

    // ── Grafico peso — donut ──
    const utenzeAttive = UTENZE.filter(u=>totali[u.cat]>0);
    uChartPeso = donutChart('uChartPeso', utenzeAttive.map(u => u.label), utenzeAttive.map(u => totali[u.cat]), utenzeAttive.map(u => u.color), T);

    // ── Pill + Grafico area aggregato per anno (una utenza alla volta) ──
    {
      const anniTutti = [...new Set(allRows.filter(r=>r.tipo==='Uscite').map(r=>r.anno).filter(Boolean))].sort();
      const utenzeDisp = UTENZE.filter(u => allRows.some(r=>r.tipo==='Uscite'&&r.categoria===u.cat));
      if (!window._uAreaActive || (window._uAreaActive !== U_ALL.cat && !utenzeDisp.find(u=>u.cat===window._uAreaActive))) {
        window._uAreaActive = U_ALL.cat;
      }

      // Pill ("Tutte" + una per utenza)
      renderUtenzePills('uAreaPills', [U_ALL, ...utenzeDisp], window._uAreaActive, u => {
        window._uAreaActive = u.cat;
        buildUAreaChart(anniTutti, u === U_ALL ? null : u, filteredRows, gridColor, textColor, ticksY, utenzeDisp);
      });

      const selA = window._uAreaActive===U_ALL.cat ? null : utenzeDisp.find(u=>u.cat===window._uAreaActive);
      buildUAreaChart(anniTutti, selA, filteredRows, gridColor, textColor, ticksY, utenzeDisp);
    }

    // ── Heatmap con totali (celle vuote bianche) ──
    {
      const allVals = UTENZE.flatMap(u => mensili[u.cat]);
      const maxVal  = Math.max(...allVals, 1);
      const totRow  = Array(12).fill(0);

      let th = `<thead><tr>
        <th>Utenza</th>
        ${MESI_LABEL.map(m=>`<th>${m}</th>`).join('')}
        <th class="col-tot">Totale</th>
        <th class="col-tot">Media</th>
      </tr></thead><tbody>`;

      UTENZE.forEach(u => {
        if (totali[u.cat]===0) return;
        const tot  = totali[u.cat];
        const mAtt = mensili[u.cat].filter(v=>v>0).length||1;
        mensili[u.cat].forEach((v,i) => { totRow[i]+=v; });

        th += `<tr>`;
        th += `<td>${u.label}</td>`;
        mensili[u.cat].forEach(v => {
          th += v === 0 ? '<td></td>'
            : `<td style="${heatCell(u.color, T.surface, v / maxVal * 0.8)}">${v.toLocaleString('it-IT',{maximumFractionDigits:0,useGrouping:'always'})}</td>`;
        });
        th += `<td class="col-tot">${fmtEur(tot)}</td>`;
        th += `<td class="col-tot">${fmtEur(tot/mAtt)}</td>`;
        th += `</tr>`;
      });

      const totTot = totRow.reduce((a,b)=>a+b,0);
      th += `</tbody><tfoot><tr class="tot-row"><td>Totale</td>`;
      totRow.forEach(v=>{ th+=`<td>${fmtEur(v)}</td>`; });
      th += `<td class="col-tot">${fmtEur(totTot)}</td><td class="col-tot">${fmtEur(totTot/(totRow.filter(v=>v>0).length||1))}</td>`;
      th += `</tr></tfoot>`;

      document.getElementById('uTabellaRiepilogo').innerHTML = th;
      enableSort(document.getElementById('uTabellaRiepilogo'));
    }

    // ── Pill + barre mensili per categoria (tutti gli anni) ──
    {
      const anniTutti = [...new Set(allRows.filter(r=>r.tipo==='Uscite').map(r=>r.anno).filter(Boolean))].sort();
      const utenzeDisp = UTENZE.filter(u => filteredRows.some(r=>r.tipo==='Uscite'&&r.categoria===u.cat));
      if (!window._uStackedActive || (window._uStackedActive !== U_ALL.cat && !utenzeDisp.find(u=>u.cat===window._uStackedActive))) {
        window._uStackedActive = U_ALL.cat;
      }

      renderUtenzePills('uStackedPills', [U_ALL, ...utenzeDisp], window._uStackedActive, u => {
        window._uStackedActive = u.cat;
        buildUMonthlyChart(anniTutti, u === U_ALL ? null : u, filteredRows, gridColor, textColor, ticksY, utenzeDisp);
      });

      const selS = window._uStackedActive===U_ALL.cat ? null : utenzeDisp.find(u=>u.cat===window._uStackedActive);
      buildUMonthlyChart(anniTutti, selS, filteredRows, gridColor, textColor, ticksY, utenzeDisp);
    }
  }

  function renderUtenzePills(wrapId, voci, attiva, onPick) {
    const wrap = document.getElementById(wrapId);
    wrap.innerHTML = '';
    voci.forEach(u => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'chip' + (u.cat === attiva ? ' active' : '');
      pill.setAttribute('aria-pressed', u.cat === attiva);
      pill.innerHTML = (u.color ? `<i style="--c:${u.color}"></i>` : '') + u.label;
      pill.addEventListener('click', () => {
        [...wrap.children].forEach(p => { p.classList.toggle('active', p === pill); p.setAttribute('aria-pressed', p === pill); });
        onPick(u);
      });
      wrap.appendChild(pill);
    });
  }

  function buildUAreaChart(anniTutti, u, filteredRows, gridColor, textColor, ticksY, utenzeDisp) {
    if (uChartArea) uChartArea.destroy();
    const oldA = document.getElementById('uChartArea');
    if (oldA) { const nc = document.createElement('canvas'); nc.id='uChartArea'; oldA.parentNode.replaceChild(nc,oldA); }

    // u = null → tutte le utenze insieme
    const list = u ? [u] : (utenzeDisp || []);

    const datasets = list.map(x => ({
      label: x.label,
      data: anniTutti.map(a =>
        filteredRows.filter(r=>r.tipo==='Uscite'&&r.categoria===x.cat&&r.anno===a)
                    .reduce((s,r)=>s+parseCosto(r.costo),0)
      ),
      borderColor: x.color,
      backgroundColor: u ? alpha(x.color, 0.12) : 'transparent',
      borderWidth: 2, fill: !!u, tension: 0.3,
      pointRadius: u ? 5 : 3,
      pointBackgroundColor: x.color
    }));

    uChartArea = new Chart(document.getElementById('uChartArea'), {
      type: 'line',
      data: { labels: anniTutti, datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: !u, position: 'bottom', labels: { boxWidth: 12, padding: 12 } },
          tooltip: { callbacks: { label: ctx => ' ' + ctx.dataset.label + ': ' + fmtEur(ctx.parsed.y) } }
        },
        scales: {
          x: { grid: { color: gridColor }, ticks: { color: textColor } },
          y: { grid: { color: gridColor }, ticks: ticksY }
        }
      }
    });
  }


  function buildUMonthlyChart(anniTutti, u, filteredRows, gridColor, textColor, ticksY, utenzeDisp) {
    if (uChartStacked) uChartStacked.destroy();
    const oldS = document.getElementById('uChartStacked');
    if (oldS) { const nc = document.createElement('canvas'); nc.id='uChartStacked'; oldS.parentNode.replaceChild(nc,oldS); }

    // Etichette: "Gen 2024", "Feb 2024", ... per tutti gli anni
    const labels = [];
    anniTutti.forEach(anno => MESI_LABEL.forEach(ml => labels.push(`${ml} ${anno}`)));

    // u = null → tutte le utenze insieme (barre impilate)
    const list = u ? [u] : (utenzeDisp || []);

    const datasets = list.map(x => {
      const data = [];
      anniTutti.forEach(anno => {
        MESI_LABEL.forEach((ml, mi) => {
          const v = filteredRows.filter(r=>r.tipo==='Uscite'&&r.categoria===x.cat&&r.anno===anno&&parseInt(r.mese)===mi+1)
                                .reduce((s,r)=>s+parseCosto(r.costo),0);
          data.push(v || null); // null per celle vuote (non disegna barra)
        });
      });
      return {
        label: x.label,
        data,
        backgroundColor: x.color,
        borderRadius: 3,
        borderSkipped: false,
      };
    });

    uChartStacked = new Chart(document.getElementById('uChartStacked'), {
      type: 'bar',
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: !u, position: 'bottom', labels: { boxWidth: 12, padding: 12 } },
          tooltip: { callbacks: { label: ctx => ctx.parsed.y ? ' ' + ctx.dataset.label + ': ' + fmtEur(ctx.parsed.y) : '' } }
        },
        scales: {
          x: {
            stacked: !u,
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              maxRotation: 45,
              callback(val, idx) {
                // Mostra solo le etichette di gennaio
                return labels[idx].startsWith('Gen') ? labels[idx].replace('Gen ','') : '';
              }
            }
          },
          y: { stacked: !u, grid: { color: gridColor }, ticks: ticksY }
        }
      }
    });
  }

  // ─── Sezione Mutuo ────────────────────────────────────────────
  const MUTUO_SHEET = 'Mutuo';
  let mChartDonut = null, mChartCapInt = null;
  let mAllRate = [];
  let mTabAttivo = 'tutte';

  window.mSetTab = function(tab) {
    mTabAttivo = tab;
    const attivo = { tutte: 'mTabTutte', pagate: 'mTabPagate', residue: 'mTabResiduo' }[tab];
    document.querySelectorAll('#mTabTutte,#mTabPagate,#mTabResiduo').forEach(b => b.classList.toggle('active', b.id === attivo));
    renderMutuoTabella(mAllRate);
  };

  function renderMutuo() {
    if (!mAllRate.length) return;
    buildMutuo(mAllRate);
  }

  function parseMutuoNum(s) {
    if (!s && s !== 0) return 0;
    if (typeof s === 'number') return s;
    const str = String(s).trim();
    // Formato italiano con virgola decimale: "34.712,62" → 34712.62
    if (str.includes(',')) {
      return parseFloat(str.replace(/\./g, '').replace(',', '.')) || 0;
    }
    // Numero con punto decimale anglosassone (come arriva dal JSON): "34712.62" → 34712.62
    return parseFloat(str) || 0;
  }

  function formatDataMutuo(d) {
    if (!d) return '';
    const s = String(d).trim();
    // ISO datetime: 2019-05-31T22:00:00.000Z
    const dt = new Date(s);
    if (!isNaN(dt)) {
      const dd = String(dt.getUTCDate()).padStart(2,'0');
      const mm = String(dt.getUTCMonth()+1).padStart(2,'0');
      const yy = dt.getUTCFullYear();
      return `${dd}/${mm}/${yy}`;
    }
    return s;
  }

  function buildMutuo(rows) {
    if (!rows.length) {
      if (dataLoaded) document.getElementById('mTabella').innerHTML = '<tbody><tr class="row-note"><td>Nessun piano ancora. Creane uno con "Configura mutuo" oppure importa un CSV.</td></tr></tbody>';
      return;
    }

    // Colonne: Nr, Data, Debito, Debito pagato, Percentuale, Rata, Interesse, Capitale, Pagata
    // Indici: 0    1     2       3               4            5     6           7         8

    const oggi = new Date();
    oggi.setHours(0,0,0,0);

    // Funzione per parsare la data dalla riga (può essere Date JS, stringa ISO, stringa italiana)
    function parseDataRata(val) {
      if (!val) return null;
      const dt = new Date(String(val).trim());
      if (isNaN(dt)) return null;
      // Usa UTC per evitare sfasamenti di fuso orario
      return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
    }

    // Rate pagate = data <= oggi (indipendente dal campo Pagata)
    const ratePagate  = rows.filter(r => { const d = parseDataRata(r[1]); return d && d <= oggi; });
    const rateResidue = rows.filter(r => { const d = parseDataRata(r[1]); return !d || d > oggi; });

    // Debito iniziale = debito della prima rata
    const debitoIniziale = parseMutuoNum(rows[0]?.[2]);

    // Debito residuo = debito dell'ultima rata pagata (o iniziale se nessuna pagata)
    const ultimaPagata  = ratePagate[ratePagate.length - 1];
    const debitoResiduo = ultimaPagata ? parseMutuoNum(ultimaPagata[2]) : debitoIniziale;
    const debitoPagato  = debitoIniziale - debitoResiduo;
    const percPagata    = debitoIniziale > 0 ? (debitoPagato / debitoIniziale * 100) : 0;

    // Tempo rimanente
    const mesiRimanenti = rateResidue.length;
    const anni  = Math.floor(mesiRimanenti / 12);
    const mesi  = mesiRimanenti % 12;
    const tempoStr = anni > 0 ? `${anni}a ${mesi}m` : `${mesi} mesi`;

    // Prossima rata
    const prossima     = rateResidue[0];
    const prossimaData = prossima ? formatDataMutuo(prossima[1]) : '—';

    // Totale interessi/capitale pagati
    const totCapPagato = ratePagate.reduce((s,r)=>s+parseMutuoNum(r[7]),0);
    const totIntPagati = ratePagate.reduce((s,r)=>s+parseMutuoNum(r[6]),0);

    // ── KPI ──
    document.getElementById('mKpiTotale').textContent  = fmtEur(debitoIniziale);
    document.getElementById('mKpiPagato').textContent  = fmtEur(debitoPagato);
    document.getElementById('mKpiResiduo').textContent = fmtEur(debitoResiduo);
    document.getElementById('mKpiPerc').textContent    = fmtPct(percPagata);
    document.getElementById('mKpiPercBar').style.width = percPagata.toFixed(1) + '%';
    document.getElementById('mKpiTempo').textContent   = tempoStr;
    document.getElementById('mKpiTempoSub').textContent = prossima ? `Prossima: ${prossimaData}` : 'Completato';

    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;

    // ── Donut stato rimborso ──
    if (mChartDonut) mChartDonut.destroy();
    const oldD = document.getElementById('mChartDonut');
    if (oldD) { const nc = document.createElement('canvas'); nc.id='mChartDonut'; oldD.parentNode.replaceChild(nc,oldD); }

    mChartDonut = donutChart('mChartDonut', ['Pagato', 'Residuo'], [debitoPagato, debitoResiduo], [T.accent, T.rest], T, [fmtPct(percPagata), 'rimborsato']);

    // ── Donut capitale vs interessi pagati ──
    if (mChartCapInt) mChartCapInt.destroy();
    const oldC = document.getElementById('mChartCapInt');
    if (oldC) { const nc = document.createElement('canvas'); nc.id='mChartCapInt'; oldC.parentNode.replaceChild(nc,oldC); }

    mChartCapInt = donutChart('mChartCapInt', ['Capitale', 'Interessi'], [totCapPagato, totIntPagati], [T.accent, cssVar('--cat-3')], T, [fmtEur(totCapPagato + totIntPagati), 'totale versato']);

    // ── Tabella ──
    renderMutuoTabella(rows);
  }

  function renderMutuoTabella(rows) {
    const oggi = new Date(); oggi.setHours(0,0,0,0);
    function parseDataRata(val) {
      if (!val) return null;
      if (val instanceof Date) return val;
      const s = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return new Date(s);
      if (/^\d{2}\/\d{2}\/\d{4}/.test(s)) { const [dd,mm,yy]=s.split('/'); return new Date(`${yy}-${mm}-${dd}`); }
      return new Date(s);
    }
    let filtered;
    if (mTabAttivo === 'pagate')  filtered = rows.filter(r => { const d=parseDataRata(r[1]); return d && d<=oggi; });
    else if (mTabAttivo === 'residue') filtered = rows.filter(r => { const d=parseDataRata(r[1]); return !d || d>oggi; });
    else filtered = rows;

    let h = `<thead><tr>
      <th>Nr</th>
      <th class="ta-l">Data</th>
      <th>Debito</th>
      <th>Debito pagato</th>
      <th>%</th>
      <th>Rata</th>
      <th>Interesse</th>
      <th>Capitale</th>
    </tr></thead><tbody>`;

    filtered.forEach(r => {
      const d = parseDataRata(r[1]);
      const pagata = d && d <= oggi;
      h += `<tr${pagata ? '' : ' class="row-dim"'}>
        <td>${escHtml(r[0]||'')}</td>
        <td class="ta-l">${escHtml(formatDataMutuo(r[1]))}</td>
        <td>${r[2]?fmtEur(parseMutuoNum(r[2])):''}</td>
        <td>${r[3]?fmtEur(parseMutuoNum(r[3])):''}</td>
        <td>${r[4]?fmtPct(parseMutuoNum(r[4])):''}</td>
        <td>${r[5]?fmtEur(parseMutuoNum(r[5])):''}</td>
        <td>${r[6]?fmtEur(parseMutuoNum(r[6])):''}</td>
        <td>${r[7]?fmtEur(parseMutuoNum(r[7])):''}</td>
      </tr>`;
      // Riga dettaglio (solo mobile, espansa al tap)
      h += `<tr class="m-detail"><td colspan="3">
        <div class="m-detail-row"><span class="m-detail-label">Rata nr</span><span class="m-detail-val">${r[0]||''}</span></div>
        <div class="m-detail-row"><span class="m-detail-label">Debito pagato</span><span class="m-detail-val">${r[3]?fmtEur(parseMutuoNum(r[3])):'—'}</span></div>
        <div class="m-detail-row"><span class="m-detail-label">% pagata</span><span class="m-detail-val">${r[4]?fmtPct(parseMutuoNum(r[4])):'—'}</span></div>
        <div class="m-detail-row"><span class="m-detail-label">Interesse</span><span class="m-detail-val">${r[6]?fmtEur(parseMutuoNum(r[6])):'—'}</span></div>
        <div class="m-detail-row"><span class="m-detail-label">Capitale</span><span class="m-detail-val">${r[7]?fmtEur(parseMutuoNum(r[7])):'—'}</span></div>
      </td></tr>`;
    });

    h += '</tbody>';
    document.getElementById('mTabella').innerHTML = h;
    enableSort(document.getElementById('mTabella'));
  }

  // ─── Sezione Cashflow ─────────────────────────────────────────
  let cfChartArea = null, cfChartBarUsc = null, cfChartBarEnt = null;

  function renderCashflow() {
    if (!allRows.length) return;

    const cfAnnoEl   = document.getElementById('cfAnnoSelect');

    // Popola anni
    const anniDisp = [...new Set(allRows.map(r => r.anno).filter(Boolean))].sort((a,b) => b-a);
    if (cfAnnoEl.options.length === 0) {
      anniDisp.forEach(a => { const o = document.createElement('option'); o.value = a; o.textContent = a; cfAnnoEl.appendChild(o); });
    }

    const anno = cfAnnoEl.value || anniDisp[0];
    if (!cfAnnoEl.value) cfAnnoEl.value = anno;

    const fmtEur = v => v.toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always', maximumFractionDigits:0 });
    const MESI   = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];

    // Righe dell'anno selezionato (tutte, per calcolo corretto)
    let rowsAnno = allRows.filter(r => r.anno === anno);

    // ── Aggregazione per mese ──
    const entratePerMese = Array(12).fill(0);
    const uscitePerMese  = Array(12).fill(0);
    rowsAnno.forEach(r => {
      const m = parseInt(r.mese) - 1;
      if (m < 0 || m > 11) return;
      const v = parseCosto(r.costo);
      if (r.tipo === 'Entrate') entratePerMese[m] += v;
      else uscitePerMese[m] += v;
    });

    // Mesi con dati reali
    const oggi = new Date();
    const meseCorrente = oggi.getFullYear().toString() === anno ? oggi.getMonth() : 11;
    const mesiConDati  = entratePerMese.filter((v,i) => v > 0 || uscitePerMese[i] > 0).length || 1;

    // ── Totali reali anno ──
    const totEntrate = entratePerMese.reduce((s,v) => s+v, 0);
    const totUscite  = uscitePerMese.reduce((s,v) => s+v, 0);

    // ── Media mensile (sui mesi con dati) ──
    const mediaEntrate = totEntrate / mesiConDati;
    const mediaUscite  = totUscite  / mesiConDati;
    const mediaSaldo   = mediaEntrate - mediaUscite;

    // ── Top 5 categorie uscite ──
    const catUsc = {};
    rowsAnno.filter(r => r.tipo !== 'Entrate').forEach(r => {
      const v = parseCosto(r.costo);
      catUsc[r.categoria] = (catUsc[r.categoria] || 0) + v;
    });
    const top5Usc = Object.entries(catUsc).sort((a,b) => b[1]-a[1]).slice(0,5);
    const sumTop5Usc  = top5Usc.reduce((s,[,v]) => s+v, 0);
    const meanTop5Usc = sumTop5Usc / mesiConDati;

    // ── Top 5 categorie entrate ──
    const catEnt = {};
    rowsAnno.filter(r => r.tipo === 'Entrate').forEach(r => {
      const v = parseCosto(r.costo);
      catEnt[r.categoria] = (catEnt[r.categoria] || 0) + v;
    });
    const top5Ent = Object.entries(catEnt).sort((a,b) => b[1]-a[1]).slice(0,5);

    // ── Previsione: mesi futuri × media mensile ──
    const mesiFuturi  = Math.max(0, 11 - meseCorrente);
    const prevEntrate = mediaEntrate * mesiFuturi;
    const prevUscite  = mediaUscite  * mesiFuturi;
    const proiezione  = mediaSaldo   * mesiFuturi;

    // ── KPI ──
    document.getElementById('cfKpiEntrate').textContent   = fmtEur(mediaEntrate);
    document.getElementById('cfKpiUscite').textContent    = fmtEur(mediaUscite);
    const saldoEl = document.getElementById('cfKpiSaldo');
    saldoEl.textContent = fmtEur(mediaSaldo);
    saldoEl.className   = 'kpi-value ' + (mediaSaldo >= 0 ? 'kpi-green' : 'kpi-red');
    const projEl = document.getElementById('cfKpiProiezione');
    projEl.textContent = fmtEur(proiezione);
    projEl.className   = 'kpi-value ' + (proiezione >= 0 ? 'kpi-green' : 'kpi-red');

    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;

    // ── Grafico area storico + previsione ──
    const dataEntStorico = entratePerMese.map((v,i) => i <= meseCorrente ? v : null);
    const dataUscStorico  = uscitePerMese.map((v,i)  => i <= meseCorrente ? v : null);
    const dataEntPrev    = entratePerMese.map((v,i) => i >= meseCorrente ? (i === meseCorrente ? (v || mediaEntrate) : mediaEntrate) : null);
    const dataUscPrev    = uscitePerMese.map((v,i)  => i >= meseCorrente ? (i === meseCorrente ? (v || mediaUscite)  : mediaUscite)  : null);

    if (cfChartArea) cfChartArea.destroy();
    const cA = document.getElementById('cfChartArea');
    const nA = document.createElement('canvas'); nA.id = 'cfChartArea';
    cA.parentNode.replaceChild(nA, cA);
    cfChartArea = new Chart(nA, {
      type: 'line',
      data: { labels: MESI, datasets: [
        { label: 'Entrate',        data: dataEntStorico, borderColor:T.ent, backgroundColor:alpha(T.ent,0.08), borderWidth:2, pointRadius:3, fill:true, tension:0.3, spanGaps:false },
        { label: 'Uscite',         data: dataUscStorico, borderColor:T.usc, backgroundColor:alpha(T.usc,0.08),  borderWidth:2, pointRadius:3, fill:true, tension:0.3, spanGaps:false },
        { label: 'Entrate (prev)', data: dataEntPrev,    borderColor:T.ent, backgroundColor:'transparent', borderWidth:2, borderDash:[6,4], pointRadius:2, fill:false, tension:0.3, spanGaps:true },
        { label: 'Uscite (prev)',  data: dataUscPrev,    borderColor:T.usc, backgroundColor:'transparent', borderWidth:2, borderDash:[6,4], pointRadius:2, fill:false, tension:0.3, spanGaps:true },
      ]},
      options: { responsive:true, maintainAspectRatio:false,
        plugins: { legend:{ position:'bottom', labels:{ boxWidth:12, padding:16 }}, tooltip:{ callbacks:{ label: ctx => ' ' + fmtEur(ctx.parsed.y||0) }}},
        scales: { x:{ grid:{display:false}}, y:{ grid:{color:gridColor}, ticks:{ callback: fmtAxis }}}
      }
    });

    // ── Barre top5 uscite ──
    if (cfChartBarUsc) cfChartBarUsc.destroy();
    const cBU = document.getElementById('cfChartBarUsc');
    const nBU = document.createElement('canvas'); nBU.id = 'cfChartBarUsc';
    cBU.parentNode.replaceChild(nBU, cBU);
    cfChartBarUsc = new Chart(nBU, {
      type:'bar',
      data:{ labels: top5Usc.map(([k])=>k), datasets:[
        { label:'Totale anno', data: top5Usc.map(([,v])=>v), backgroundColor:mixHex(T.usc, T.surface, 0.4), borderRadius: 4, borderSkipped: false, maxBarThickness: 22 },
        { label:'Media/mese',  data: top5Usc.map(([,v])=>v/mesiConDati), backgroundColor:T.usc, borderRadius: 4, borderSkipped: false, maxBarThickness: 22 },
      ]},
      options:{ responsive:true, maintainAspectRatio:false, indexAxis:'y',
        plugins:{ legend:{ position:'bottom', labels:{ boxWidth:10, padding:12 }}, tooltip:{ callbacks:{ label: ctx => ' ' + fmtEur(ctx.parsed.x) }}},
        scales:{ x:{ grid:{color:gridColor}, ticks:{ callback: fmtAxis }}, y:{ grid:{display:false} }}
      }
    });

    // ── Barre top5 entrate ──
    if (cfChartBarEnt) cfChartBarEnt.destroy();
    const cBE = document.getElementById('cfChartBarEnt');
    const nBE = document.createElement('canvas'); nBE.id = 'cfChartBarEnt';
    cBE.parentNode.replaceChild(nBE, cBE);
    cfChartBarEnt = new Chart(nBE, {
      type:'bar',
      data:{ labels: top5Ent.map(([k])=>k), datasets:[
        { label:'Totale anno', data: top5Ent.map(([,v])=>v), backgroundColor:mixHex(T.ent, T.surface, 0.4), borderRadius: 4, borderSkipped: false, maxBarThickness: 22 },
        { label:'Media/mese',  data: top5Ent.map(([,v])=>v/mesiConDati), backgroundColor:T.ent, borderRadius: 4, borderSkipped: false, maxBarThickness: 22 },
      ]},
      options:{ responsive:true, maintainAspectRatio:false, indexAxis:'y',
        plugins:{ legend:{ position:'bottom', labels:{ boxWidth:10, padding:12 }}, tooltip:{ callbacks:{ label: ctx => ' ' + fmtEur(ctx.parsed.x) }}},
        scales:{ x:{ grid:{color:gridColor}, ticks:{ callback: fmtAxis }}, y:{ grid:{display:false} }}
      }
    });

    // ── Tabella cashflow classica ──
    let html = `<thead><tr>
      <th>Mese</th>
      <th>Entrate</th>
      <th>Uscite</th>
      <th>Saldo mese</th>
      <th>Saldo cumulato</th>
      <th>Nota</th>
    </tr></thead><tbody>`;

    let saldoCumulato = 0;
    MESI.forEach((label, i) => {
      const futuro = i > meseCorrente;
      const e = futuro ? mediaEntrate : entratePerMese[i];
      const u = futuro ? mediaUscite  : uscitePerMese[i];
      const vuoto = !futuro && e === 0 && u === 0;
      const saldo = e - u;
      saldoCumulato += saldo;
      const nota = futuro
        ? '<span class="badge">previsione</span>'
        : i === meseCorrente
          ? '<span class="badge badge-amber">in corso</span>'
          : '';
      html += `<tr${futuro ? ' class="row-dim"' : ''}>
        <td>${label}</td>
        <td>${vuoto?'—':fmtEur(e)}</td>
        <td>${vuoto?'—':fmtEur(u)}</td>
        <td class="${vuoto?'':saldo>=0?'pos':'neg'}">${vuoto?'—':fmtEur(saldo)}</td>
        <td class="${saldoCumulato>=0?'pos':'neg'}">${fmtEur(saldoCumulato)}</td>
        <td>${nota}</td>
      </tr>`;
    });

    // Riga riepilogo
    const totPrevE = totEntrate + prevEntrate;
    const totPrevU = totUscite  + prevUscite;
    const totPrevS = totPrevE - totPrevU;
    html += `<tr class="tot-row">
      <td>Anno completo</td>
      <td>${fmtEur(totPrevE)}</td>
      <td>${fmtEur(totPrevU)}</td>
      <td class="${totPrevS>=0?'pos':'neg'}">${fmtEur(totPrevS)}</td>
      <td class="${totPrevS>=0?'pos':'neg'}">${fmtEur(totPrevS)}</td>
      <td></td>
    </tr>`;
    html += `<tr class="row-note">
      <td colspan="6">
        Top 5 uscite: ${fmtEur(sumTop5Usc)} totale, ${fmtEur(meanTop5Usc)} media/mese
      </td>
    </tr>`;
    html += '</tbody>';
    document.getElementById('cfTabella').innerHTML = html;
    enableSort(document.getElementById('cfTabella'));
  }

  ['cfAnnoSelect'].forEach(id => {
    document.getElementById(id).addEventListener('change', renderCashflow);
  });


  // ─── Sezione Patrimonio ───────────────────────────────────────
  let patChartDonut = null;

  function renderPatrimonio() {
    const rows = patrimonioRows;
    const fmtEur = v => v.toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always', maximumFractionDigits:0 });

    if (!rows.length) {
      ['patKpiAttivi','patKpiPassivi','patKpiNetto'].forEach(id => document.getElementById(id).textContent = '—');
      if (patChartDonut) { patChartDonut.destroy(); patChartDonut = null; }
      document.getElementById('patDonutLegend').innerHTML = '<p class="empty-line">Nessuna voce. Aggiungi attivi e passivi con "Modifica patrimonio".</p>';
      ['patTabellaAttivi','patTabellaPassivi'].forEach(id => document.getElementById(id).innerHTML = '');
      return;
    }

    const attivi  = rows.filter(r => r.tipologia.toLowerCase().includes('attiv'));
    const passivi = rows.filter(r => r.tipologia.toLowerCase().includes('passiv'));
    const totAttivi  = attivi.reduce((s,r)  => s + r.valore, 0);
    const totPassivi = passivi.reduce((s,r) => s + r.valore, 0);
    const netto      = totAttivi - totPassivi;

    document.getElementById('patKpiAttivi').textContent  = fmtEur(totAttivi);
    document.getElementById('patKpiPassivi').textContent = fmtEur(totPassivi);
    const nettoEl = document.getElementById('patKpiNetto');
    nettoEl.textContent = fmtEur(netto);
    nettoEl.className   = 'kpi-value ' + (netto >= 0 ? 'kpi-green' : 'kpi-red');

    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;

    // Attivi in gradazioni di verde, passivi di rosso, dal valore più grande
    const perValore = (a, b) => b.valore - a.valore;
    const voci   = [...attivi.sort(perValore), ...passivi.sort(perValore)];
    const colori = [...ramp(T.ent, T.surface, attivi.length), ...ramp(T.usc, T.surface, passivi.length)];
    const totAll = totAttivi + totPassivi || 1;

    if (patChartDonut) patChartDonut.destroy();
    const cD = document.getElementById('patChartDonut');
    const nD = document.createElement('canvas'); nD.id = 'patChartDonut';
    cD.parentNode.replaceChild(nD, cD);

    patChartDonut = donutChart('patChartDonut', voci.map(r => r.asset), voci.map(r => r.valore), colori, T, [fmtEur(netto), 'netto']);
    patChartDonut.options.plugins.legend.display = false; // la legenda con i valori è sotto
    patChartDonut.update('none');

    document.getElementById('patDonutLegend').innerHTML = voci.map((r, i) => `
      <div><i style="background:${colori[i]}"></i><span title="${escHtml(r.asset)}">${escHtml(r.asset)}</span><span>${fmtEur(r.valore)}</span><span>${fmtPct(r.valore / totAll * 100)}</span></div>`).join('');

    // Tabelle
    const buildTable = (arr) => {
      const tot = arr.reduce((s,r) => s+r.valore, 0);
      let h = `<thead><tr><th>Asset</th><th>Valore</th><th>%</th></tr></thead><tbody>`;
      arr.sort((a,b) => b.valore-a.valore).forEach(r => {
        const pct = fmtPct(tot > 0 ? r.valore/tot*100 : 0);
        h += `<tr>
          <td>${escHtml(r.asset)}</td>
          <td>${fmtEur(r.valore)}</td>
          <td>${pct}</td>
        </tr>`;
      });
      h += `<tr class="tot-row"><td>Totale</td><td>${fmtEur(tot)}</td><td></td></tr></tbody>`;
      return h;
    };

    document.getElementById('patTabellaAttivi').innerHTML  = buildTable(attivi);
    document.getElementById('patTabellaPassivi').innerHTML = buildTable(passivi);
    ['patTabellaAttivi','patTabellaPassivi'].forEach(id => enableSort(document.getElementById(id)));
  }


  // ─── Sezione Calendario ───────────────────────────────────────
  let calYear  = new Date().getFullYear();
  let calMonth = new Date().getMonth(); // 0-indexed
  let calChartLine = null;
  let calMinMs = 0, calMaxMs = 0;
  let calRangeStart = null, calRangeEnd = null;

  function renderCalendario() {
    if (!allRows.length) return;
    renderCalKpi();
    renderCalGrid();
    renderProssime();
    renderHeatmap();
    initCalSlider();
    renderCalChart();
  }

  function renderCalGrid() {
    const fmtEur = v => v.toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always', maximumFractionDigits:0 });

    // Aggiorna header mese
    const mesi = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno','Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'];
    document.getElementById('calMonthLabel').textContent = mesi[calMonth] + ' ' + calYear;

    // Spese del mese
    const speseDelMese = {};
    allRows.forEach(r => {
      if (!r.data) return;
      const d = new Date(r.data);
      if (d.getFullYear() === calYear && d.getMonth() === calMonth) {
        const day = d.getDate();
        if (!speseDelMese[day]) speseDelMese[day] = [];
        speseDelMese[day].push(r);
      }
    });

    // Costruisci griglia
    const firstDay = new Date(calYear, calMonth, 1).getDay(); // 0=dom
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const startOffset = (firstDay === 0) ? 6 : firstDay - 1; // lun=0

    let html = '';
    // Intestazioni giorni
    ['Lun','Mar','Mer','Gio','Ven','Sab','Dom'].forEach(g => {
      html += `<div class="cal-wd">${g}</div>`;
    });

    // Celle vuote iniziali
    for (let i = 0; i < startOffset; i++) html += '<div></div>';

    // Giorni
    const oggi = new Date();
    for (let d = 1; d <= daysInMonth; d++) {
      const spese = speseDelMese[d] || [];
      const totUsc = spese.filter(r => r.tipo === 'Uscite').reduce((s,r) => s + (parseCosto(r.costo)), 0);
      const totEnt = spese.filter(r => r.tipo === 'Entrate').reduce((s,r) => s + (parseCosto(r.costo)), 0);
      const isOggi = oggi.getDate()===d && oggi.getMonth()===calMonth && oggi.getFullYear()===calYear;

      const descr = [totEnt > 0 && `entrate ${fmtEur(totEnt)}`, totUsc > 0 && `uscite ${fmtEur(totUsc)}`].filter(Boolean).join(', ') || 'nessuna voce';
      html += `<button type="button" class="cal-day${isOggi?' cal-today':''}" onclick="calDayClick(${d})" aria-label="${d} ${mesi[calMonth]}: ${descr}">
        <span class="cal-num">${d}</span>
        ${totEnt > 0 ? `<span class="cal-amt pos">+${fmtEur(totEnt)}</span>` : ''}
        ${totUsc > 0 ? `<span class="cal-amt neg">−${fmtEur(totUsc)}</span>` : ''}
      </button>`;
    }

    document.getElementById('calGrid').innerHTML = html;
  }

  // Anno e mese espliciti: la heatmap apre anche giorni fuori dal mese mostrato
  const calPopup = document.getElementById('calPopup');
  let calPopupDate = null;

  window.calDayClick = function(day, year = calYear, month = calMonth) {
    const date = `${year}-${String(month+1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
    const spese = allRows.filter(r => r.data === date);
    const eur = v => v.toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always' });
    const somma = tipo => spese.filter(r => r.tipo === tipo).reduce((s,r) => s + parseCosto(r.costo), 0);
    const totUsc = somma('Uscite'), totEnt = somma('Entrate');

    const titolo = new Date(year, month, day).toLocaleDateString('it-IT', { weekday:'long', day:'numeric', month:'long', year:'numeric' });
    document.getElementById('calPopupT').textContent = titolo.charAt(0).toUpperCase() + titolo.slice(1);
    document.getElementById('calPopupSub').textContent = spese.length
      ? `${spese.length} ${spese.length === 1 ? 'operazione' : 'operazioni'}, tocca per modificare` : '';

    document.getElementById('calPopupBody').innerHTML = !spese.length
      ? '<p class="empty-line">Nessuna spesa registrata in questo giorno.</p>'
      : `<div class="calp-list">${spese.map(r => {
          const usc = r.tipo !== 'Entrate';
          return `<button type="button" class="calp-row" onclick="calEditSpesa(${r.rowIndex})">
            <span><b>${escHtml(r.descrizione || r.categoria)}</b><small>${escHtml(r.categoria)}</small></span>
            <span class="calp-val${usc ? '' : ' pos'}">${usc ? '−' : '+'}${eur(parseCosto(r.costo))}</span>${ic('pencil')}
          </button>`;
        }).join('')}</div>
        <div class="calp-tot"><span>${totEnt > 0 ? `Entrate ${eur(totEnt)}` : ''}</span><span>${totUsc > 0 ? `Uscite ${eur(totUsc)}` : ''}</span></div>`;

    calPopupDate = date;
    openModal(calPopup);
  };

  document.getElementById('calPopupAdd').addEventListener('click', () => {
    closeModal(calPopup);
    // Apri il form inserimento con data precompilata
    showSection('inserimento');
    fieldData.value = calPopupDate;
  });

  // Click su una voce del popup → apre la modale di modifica (resta sul
  // calendario, che si ridisegna dopo il salvataggio)
  window.calEditSpesa = function(rowIndex) {
    closeModal(calPopup);
    window.startEdit(null, rowIndex);
  };

  function renderCalChart() {
    if (!allRows.length) return;

    const fmtEur    = v => v.toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always', maximumFractionDigits:0 });
    const T = chartTheme(), gridColor = T.grid, textColor = T.soft;

    const rangeStart = calRangeStart;
    const rangeEnd   = calRangeEnd;
    if (!rangeStart || !rangeEnd) return;

    const MESI_SHORT = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
    const labels = [], dataEnt = [], dataUsc = [];
    const cur = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 1);
    const end = new Date(rangeEnd.getFullYear(),   rangeEnd.getMonth(),   1);
    while (cur <= end) {
      const y = cur.getFullYear(), m = cur.getMonth();
      labels.push(`${MESI_SHORT[m]} ${y}`);
      const mRows = allRows.filter(r => {
        if (!r.data) return false;
        const d = new Date(r.data);
        return d.getFullYear() === y && d.getMonth() === m;
      });
      dataEnt.push(mRows.filter(r => r.tipo === 'Entrate').reduce((s,r) => s + (parseCosto(r.costo)), 0));
      dataUsc.push(mRows.filter(r => r.tipo === 'Uscite').reduce((s,r)  => s + (parseCosto(r.costo)), 0));
      cur.setMonth(cur.getMonth() + 1);
    }

    if (calChartLine) calChartLine.destroy();
    const cL = document.getElementById('calChartLine');
    const nL = document.createElement('canvas'); nL.id = 'calChartLine';
    cL.parentNode.replaceChild(nL, cL);

    calChartLine = new Chart(nL, {
      type: 'line',
      data: { labels, datasets: [
        { label:'Entrate', data:dataEnt, borderColor:T.ent, backgroundColor:alpha(T.ent,0.1), borderWidth:2, pointRadius:3, fill:true, tension:0.3 },
        { label:'Uscite',  data:dataUsc, borderColor:T.usc, backgroundColor:alpha(T.usc,0.1),  borderWidth:2, pointRadius:3, fill:true, tension:0.3 },
      ]},
      options: {
        responsive:true, maintainAspectRatio:false,
        plugins: { legend:{ position:'bottom', labels:{ boxWidth:12, padding:16 }},
          tooltip:{ callbacks:{ label: ctx => ' ' + fmtEur(ctx.parsed.y) }}},
        scales: { x:{ grid:{color:gridColor}, ticks:{ maxTicksLimit:12 }},
          y:{ grid:{color:gridColor}, ticks:{ callback: fmtAxis }}}
      }
    });

    // Aggiorna label range
    const fmt = d => `${MESI_SHORT[d.getMonth()]} ${d.getFullYear()}`;
    document.getElementById('calRangeLabel').textContent = fmt(rangeStart) + ' – ' + fmt(rangeEnd);
  }

  function renderHeatmap() {
    const container = document.getElementById('calHeatmap');
    if (!container || !allRows.length) return;

    // Aggrega spese totali per giorno
    const spesaPerGiorno = {};
    allRows.filter(r => r.tipo === 'Uscite' && r.data).forEach(r => {
      const v = parseCosto(r.costo);
      spesaPerGiorno[r.data] = (spesaPerGiorno[r.data] || 0) + v;
    });

    const valori = Object.values(spesaPerGiorno);
    const maxVal = valori.length ? Math.max(...valori) : 1;

    // Genera ultimi 52 settimane (364 giorni) come GitHub
    const oggi = new Date();
    oggi.setHours(0,0,0,0);
    const startDate = new Date(oggi);
    startDate.setDate(startDate.getDate() - 363);
    // Allinea a lunedì
    while (startDate.getDay() !== 1) startDate.setDate(startDate.getDate() - 1);

    const fmtDate = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const fmtEur  = v => v.toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always', maximumFractionDigits:0 });

    // Settimane come colonne, giorni (lun-dom) come righe
    const weeks = [];
    const cur = new Date(startDate);
    while (cur <= oggi) {
      const week = [];
      for (let d = 0; d < 7; d++) {
        const key = fmtDate(cur);
        const val = spesaPerGiorno[key] || 0;
        week.push({ date: key, val, isFuture: cur > oggi });
        cur.setDate(cur.getDate() + 1);
      }
      weeks.push(week);
    }

    // Intensità: una sola tinta, più piena = più spesa
    const T = chartTheme();
    const tinta = t => mixHex(T.usc, T.surface, 0.2 + t * 0.8);
    const getColor = val => val ? tinta(Math.min(val / maxVal, 1)) : T.empty;

    const MESI = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
    const GIORNI = ['L','M','M','G','V','S','D'];

    // ── Dimensione celle adattiva: tutto deve stare nella larghezza disponibile ──
    // Larghezza utile = container − colonna label giorni (~20px)
    const availW = Math.max(120, (container.clientWidth || container.parentElement.clientWidth || 320) - 24);
    let gap   = 3;
    let cellW = Math.floor((availW - gap * (weeks.length - 1)) / weeks.length);
    let shownWeeks = weeks;
    if (cellW < 6) {
      // Schermo stretto: celle minime 6px, mostra solo le ultime settimane che ci stanno
      gap = 2;
      cellW = 6;
      const fit = Math.max(4, Math.floor((availW + gap) / (cellW + gap)));
      shownWeeks = weeks.slice(-fit);
    } else if (cellW > 14) {
      cellW = 14;
    }

    // Label mesi sopra
    let monthLabels = `<div style="gap:${gap}px;margin-bottom:4px;padding-left:20px;">`;
    let lastMonth = -1;
    const meseDi = week => Number(week[0].date.slice(5, 7)) - 1;
    shownWeeks.forEach((week, i) => {
      const m = meseDi(week);
      // un mese con meno di 3 settimane visibili non ha spazio per l'etichetta
      const spazio = shownWeeks[i + 2] ? meseDi(shownWeeks[i + 2]) === m : true;
      monthLabels += `<span style="flex:0 0 ${cellW}px;width:${cellW}px;white-space:nowrap;">${m !== lastMonth && spazio ? MESI[m] : ''}</span>`;
      lastMonth = m;
    });
    monthLabels += '</div>';

    // Griglia: giorni sull'asse Y, settimane su X
    let grid = `<div style="gap:${gap}px;"><div style="display:grid;gap:${gap}px;width:${20 - gap}px;">`;
    GIORNI.forEach((g, i) => grid += `<span style="height:${cellW}px;line-height:${cellW}px;">${i % 2 ? '' : g}</span>`);
    grid += '</div>';

    shownWeeks.forEach(week => {
      grid += `<div style="display:grid;gap:${gap}px;">`;
      week.forEach(({ date, val, isFuture }) => {
        const [y, m, d] = date.split('-').map(Number);
        const tip = formatDataDisplay(date) + (val > 0 ? `: ${fmtEur(val)}` : '');
        grid += `<i title="${tip}" style="width:${cellW}px;height:${cellW}px;background:${isFuture ? 'transparent' : getColor(val)}"${val > 0 ? ` onclick="calDayClick(${d},${y},${m - 1})"` : ''}></i>`;
      });
      grid += '</div>';
    });
    grid += '</div>';

    const legend = `<div class="hm-legend"><span>Meno</span>${[0, 0.25, 0.5, 0.75, 1].map(t => `<i style="background:${t ? tinta(t) : T.empty}"></i>`).join('')}<span>Di più</span></div>`;

    container.innerHTML = monthLabels + grid + legend;
  }

  // Ridisegna la heatmap quando cambia la larghezza (rotazione, resize)
  let _hmResizeT;
  window.addEventListener('resize', () => {
    clearTimeout(_hmResizeT);
    _hmResizeT = setTimeout(() => {
      if (state.activeSection === 'calendario') renderHeatmap();
    }, 200);
  });

  // Dual-handle slider
  function initCalSlider() {
    const thumbL = document.getElementById('calThumbL');
    const thumbR = document.getElementById('calThumbR');
    const track  = document.getElementById('calTrackFill');
    const wrap   = document.getElementById('calSliderWrap');
    if (!thumbL || thumbL.dataset.init) return;
    thumbL.dataset.init = '1';

    const allDates = allRows.map(r => r.data ? new Date(r.data).getTime() : null).filter(Boolean);
    if (!allDates.length) return;

    calMinMs = Math.min(...allDates);
    calMaxMs = Date.now();

    let posL = 0, posR = 1; // 0..1

    function msToPos(ms) { return (ms - calMinMs) / (calMaxMs - calMinMs); }
    function posToMs(p)   { return calMinMs + p * (calMaxMs - calMinMs); }
    function posToDate(p) { const ms = posToMs(p); const d = new Date(ms); d.setDate(1); return d; }

    function updateFromPos() {
      calRangeStart = posToDate(posL);
      calRangeEnd   = posToDate(posR);
      const pctL = (posL * 100).toFixed(1) + '%';
      const pctR = (posR * 100).toFixed(1) + '%';
      thumbL.style.left = pctL;
      thumbR.style.left = pctR;
      [[thumbL, posL, calRangeStart], [thumbR, posR, calRangeEnd]].forEach(([t, p, d]) => {
        t.setAttribute('aria-valuemin', 0); t.setAttribute('aria-valuemax', 100);
        t.setAttribute('aria-valuenow', Math.round(p * 100));
        t.setAttribute('aria-valuetext', d.toLocaleDateString('it-IT', { month:'long', year:'numeric' }));
      });
      track.style.left  = pctL;
      track.style.width = ((posR - posL) * 100).toFixed(1) + '%';
      renderCalChart();
    }

    // Imposta defaults: tutto il range
    posL = 0; posR = 1;
    updateFromPos();

    function makeDraggable(thumb, isLeft) {
      thumb.addEventListener('mousedown', e => {
        e.preventDefault();
        const rect = wrap.getBoundingClientRect();
        function onMove(ev) {
          const p = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
          if (isLeft)  { posL = Math.min(p, posR - 0.01); }
          else         { posR = Math.max(p, posL + 0.01); }
          updateFromPos();
        }
        function onUp() { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); }
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
      // Touch
      thumb.addEventListener('touchstart', e => {
        e.preventDefault();
        const rect = wrap.getBoundingClientRect();
        function onMove(ev) {
          const touch = ev.touches[0];
          const p = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
          if (isLeft)  { posL = Math.min(p, posR - 0.01); }
          else         { posR = Math.max(p, posL + 0.01); }
          updateFromPos();
        }
        function onUp() { thumb.removeEventListener('touchmove', onMove); thumb.removeEventListener('touchend', onUp); }
        thumb.addEventListener('touchmove', onMove, { passive: false });
        thumb.addEventListener('touchend', onUp);
      });
    }

    makeDraggable(thumbL, true);
    makeDraggable(thumbR, false);

    [thumbL, thumbR].forEach(thumb => thumb.addEventListener('keydown', e => {
      const verso = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
      if (!verso) return;
      e.preventDefault();
      const passo = verso * 0.02;
      if (thumb === thumbL) posL = Math.max(0, Math.min(posL + passo, posR - 0.01));
      else                  posR = Math.min(1, Math.max(posR + passo, posL + 0.01));
      updateFromPos();
    }));
  }


  // ── Nav mese calendario ──
  document.getElementById('calPrevMonth').addEventListener('click', () => {
    calMonth--; if (calMonth < 0) { calMonth = 11; calYear--; }
    renderCalGrid();
  });
  document.getElementById('calNextMonth').addEventListener('click', () => {
    calMonth++; if (calMonth > 11) { calMonth = 0; calYear++; }
    renderCalGrid();
  });

  // ═══ CSV utils ═══════════════════════════════════════════════
  // Ogni riga restituita porta .line = numero di riga nel file (per i report).
  // Gestisce i campi tra virgolette ("Spesa, varie" o "12,50" con separatore ,)
  function csvParseText(text) {
    const raw = text.replace(/^﻿/, '').split(/\r?\n/);
    const first = raw.find(l => l.trim()) || '';
    const delim = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : ',';
    const out = [];
    raw.forEach((l, i) => {
      if (!l.trim()) return;
      const cells = [];
      let cur = '', q = false;
      for (let j = 0; j < l.length; j++) {
        const ch = l[j];
        if (q) {
          if (ch === '"' && l[j + 1] === '"') { cur += '"'; j++; }
          else if (ch === '"') q = false;
          else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === delim) { cells.push(cur.trim()); cur = ''; }
        else cur += ch;
      }
      cells.push(cur.trim());
      cells.line = i + 1;
      cells.raw = l;
      out.push(cells);
    });
    return out;
  }

  function csvDownload(filename, lines) {
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // "dd/mm/yyyy" o "yyyy-mm-dd" → ISO; null se invalida
  function parseDataFlex(s) {
    s = String(s || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (m) return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
    return null;
  }

  // "1.234,56" | "1234.56" | "12,5" | "1.850" | "€ 42" → numero (NaN se invalido)
  function parseImporto(s) {
    s = String(s ?? '').trim().replace(/[€\s ]/g, '');
    if (!s) return NaN;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ''); // solo separatori migliaia
    if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
    return parseFloat(s);
  }

  // Formato con cui i costi vengono salvati (it-IT, 2 decimali)
  function fmtCostoStore(n) {
    return n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // ═══ Elenco spese: import / export CSV ═══════════════════════
  document.getElementById('btnCsvExport').addEventListener('click', () => {
    if (!allRows.length) { noticeDialog('Niente da esportare', 'Non ci sono ancora voci registrate.'); return; }
    const lines = ['Data;Costo;Descrizione;Categoria;Tipo'];
    [...allRows]
      .sort((a, b) => new Date(b.data) - new Date(a.data))
      .forEach(r => lines.push([r.data, r.costo, String(r.descrizione||'').replace(/;/g, ','), r.categoria, r.tipo].join(';')));
    csvDownload('spese.csv', lines);
  });

  // Import spese: bottone → modale con istruzioni e modello
  const csvImportModal = document.getElementById('csvImportModal');
  document.getElementById('btnCsvImport').addEventListener('click', () => openModal(csvImportModal));
  document.getElementById('btnCsvChooseFile').addEventListener('click', () => {
    closeModal(csvImportModal);
    document.getElementById('csvFileInput').click();
  });
  document.getElementById('btnCsvTemplate').addEventListener('click', () => {
    csvDownload('modello-spese.csv', [
      'Data;Costo;Descrizione;Categoria;Tipo',
      '15/01/2026;42,50;Spesa supermercato;Spesa;Uscite',
      '27/01/2026;1500,00;Stipendio gennaio;Stipendio;Entrate',
    ]);
  });

  document.getElementById('csvFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const cells = csvParseText(await file.text());
    csvReport = analizzaCsvSpese(cells, file.name);
    renderCsvReport();
    openModal(csvReportModal);
  });

  // ─── Import: analisi riga per riga + modale di anteprima ──────
  const csvReportModal = document.getElementById('csvReportModal');
  let csvReport = null;

  function analizzaCsvSpese(cells, fileName) {
    const rep = { fileName, valide: [], scartate: [], totaleRighe: 0 };
    if (!cells.length) return rep;
    const start = /data/i.test(cells[0][0] || '') && isNaN(parseImporto(cells[0][1])) ? 1 : 0;
    // Chiavi delle voci già presenti, per segnalare i doppioni
    const keyOf = (data, costo, desc) => `${data}|${costo.toFixed(2)}|${desc.toLowerCase()}`;
    const esistenti = new Set(allRows.map(r => keyOf(r.data, parseCosto(r.costo), String(r.descrizione || ''))));
    const nelFile = new Set();

    for (let i = start; i < cells.length; i++) {
      const c = cells[i];
      rep.totaleRighe++;
      const errori = [];
      const dataIso = parseDataFlex(c[0]);
      if (!c[0]) errori.push('data mancante');
      else if (!dataIso || !isDataValida(dataIso)) errori.push(`data non valida "${c[0]}"`);
      let costo = parseImporto(c[1]);
      if (!c[1]) errori.push('costo mancante');
      else if (isNaN(costo)) errori.push(`costo non valido "${c[1]}"`);
      const desc = (c[2] || '').trim();
      if (!desc) errori.push('descrizione mancante');
      if (c.length < 3) errori.push(`solo ${c.length} colonn${c.length === 1 ? 'a' : 'e'} (separatore errato?)`);
      if (errori.length) { rep.scartate.push({ line: c.line, raw: c.raw, motivo: errori.join(', ') }); continue; }

      const avvisi = [];
      const tipoRaw = String(c[4] || '').trim().toLowerCase();
      let tipo;
      if (tipoRaw.startsWith('e')) tipo = 'Entrate';
      else if (tipoRaw.startsWith('u')) tipo = 'Uscite';
      else { tipo = 'Uscite'; avvisi.push(tipoRaw ? `tipo "${c[4]}" non riconosciuto → Uscite` : 'tipo mancante → Uscite'); }
      if (costo < 0) { costo = Math.abs(costo); avvisi.push('importo negativo → reso positivo'); }
      let cat = (c[3] || '').trim();
      if (!cat) { cat = 'Altro'; avvisi.push('categoria mancante → Altro'); }
      else if (!TUTTE_CAT.includes(cat)) {
        const match = TUTTE_CAT.find(x => x.toLowerCase() === cat.toLowerCase());
        if (match) cat = match; else avvisi.push(`categoria "${cat}" non presente nell'elenco`);
      }
      const k = keyOf(dataIso, costo, desc);
      const duplicato = esistenti.has(k) ? 'già presente' : nelFile.has(k) ? 'ripetuta nel file' : '';
      nelFile.add(k);
      const [anno, mese] = dataIso.split('-').map(Number);
      rep.valide.push({ line: c.line, data: dataIso, costo, desc, cat, tipo, anno, mese, avvisi, duplicato });
    }
    return rep;
  }

  function isDataValida(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return y > 1900 && dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  function csvRigheDaImportare() {
    if (!csvReport) return [];
    const skipDup = document.getElementById('csvSkipDup').checked;
    return csvReport.valide.filter(v => !(skipDup && v.duplicato));
  }

  function renderCsvReport() {
    const rep = csvReport;
    const nDup = rep.valide.filter(v => v.duplicato).length;
    const nAvv = rep.valide.filter(v => v.avvisi.length).length;
    document.getElementById('csvRepFile').textContent = `${rep.fileName}, ${rep.totaleRighe} ${rep.totaleRighe === 1 ? 'riga' : 'righe'} di dati`;
    document.getElementById('csvSkipDupWrap').hidden = !nDup;
    document.getElementById('csvRepScarta').hidden = !rep.scartate.length;
    document.getElementById('csvSkipDupLabel').textContent = `Escludi i possibili doppioni (${nDup})`;

    const stat = (n, label, cls) => `<div class="csv-stat ${cls}"><span class="csv-stat-n">${n}</span><span class="csv-stat-l">${label}</span></div>`;
    document.getElementById('csvRepStats').innerHTML =
      stat(rep.valide.length, 'valide', 'ok') +
      stat(rep.scartate.length, 'scartate', rep.scartate.length ? 'err' : '') +
      stat(nAvv, 'con avvisi', nAvv ? 'warn' : '') +
      stat(nDup, 'possibili doppioni', nDup ? 'warn' : '');

    let html = '';
    if (rep.scartate.length) {
      html += `<p class="csv-rep-h err">Righe scartate (non verranno importate)</p>
        <table class="csv-rep-table"><thead><tr><th>Riga</th><th>Motivo</th><th>Contenuto</th></tr></thead><tbody>` +
        rep.scartate.map(s => `<tr class="err"><td>${s.line}</td><td>${escHtml(s.motivo)}</td><td class="csv-raw" title="${escHtml(s.raw)}">${escHtml(s.raw)}</td></tr>`).join('') +
        '</tbody></table>';
    }
    if (rep.valide.length) {
      html += `<p class="csv-rep-h">Righe valide</p>
        <table class="csv-rep-table"><thead><tr><th>Riga</th><th>Data</th><th>Descrizione</th><th>Categoria</th><th>Tipo</th><th class="num">Costo</th></tr></thead><tbody>` +
        rep.valide.map(v => {
          const note = [...v.avvisi, ...(v.duplicato ? [`possibile doppione (${v.duplicato})`] : [])];
          return `<tr class="${v.duplicato ? 'dup' : v.avvisi.length ? 'warn' : ''}">
            <td>${v.line}</td><td>${formatDataDisplay(v.data)}</td>
            <td title="${escHtml(v.desc)}">${escHtml(v.desc)}${note.length ? `<div class="csv-note">${escHtml(note.join(' · '))}</div>` : ''}</td>
            <td>${escHtml(v.cat)}</td><td>${v.tipo}</td>
            <td class="num">${fmtEur(v.costo)}</td></tr>`;
        }).join('') + '</tbody></table>';
    }
    if (!rep.totaleRighe) html = '<p class="empty-line">Il file non contiene righe di dati.</p>';
    document.getElementById('csvRepBody').innerHTML = html;
    document.querySelectorAll('#csvRepBody table').forEach(enableSort);
    modalFeedback('csvRepFeedback', '');
    updateCsvImportBtn();
  }

  function updateCsvImportBtn() {
    const n = csvRigheDaImportare().length;
    const btn = document.getElementById('csvRepImporta');
    btn.disabled = n === 0;
    btn.textContent = n ? `Importa ${n} ${n === 1 ? 'voce' : 'voci'}` : 'Nessuna voce da importare';
  }

  document.getElementById('csvSkipDup').addEventListener('change', updateCsvImportBtn);
  csvReportModal.addEventListener('close', () => { csvReport = null; });
  document.getElementById('csvRepScarta').addEventListener('click', () => {
    if (!csvReport?.scartate.length) return;
    csvDownload('righe-scartate.csv', ['Riga;Motivo;Contenuto originale',
      ...csvReport.scartate.map(s => [s.line, s.motivo.replace(/;/g, ','), '"' + s.raw.replace(/"/g, '""') + '"'].join(';'))]);
  });

  document.getElementById('csvRepImporta').addEventListener('click', async () => {
    const righe = csvRigheDaImportare();
    if (!righe.length) return;
    const rows = righe.map(v => [v.data, fmtCostoStore(v.costo), v.desc, v.cat, v.tipo, v.mese, v.anno]);
    modalFeedback('csvRepFeedback', '');
    const json = await whileBusy(document.getElementById('csvRepImporta'), 'Importazione…',
      () => asCall({ action: 'append_many', rows: JSON.stringify(rows) }));
    if (json.status !== 'ok') {
      modalFeedback('csvRepFeedback', `Importazione non riuscita. Prima di riprovare controlla l'elenco: con più anni nel file, alcuni potrebbero essere già salvati. Dettaglio: ${json.message}`);
      return;
    }
    closeModal(csvReportModal);
    await initApp(true);
    noticeDialog('Importazione completata', righe.length === 1 ? '1 voce aggiunta al registro.' : `${righe.length} voci aggiunte al registro.`);
  });

  // ═══ Mutuo: configurazione + CSV ══════════════════════════════
  const mutuoModal = document.getElementById('mutuoModal');

  function mcShowError(msg) { modalFeedback('mcFeedback', msg); }

  // Se c'è già un piano chiede conferma; ritorna true se il nuovo è salvato
  async function salvaPianoMutuo(rows, onError) {
    const salva = () => saveMeta('mutuo', rows);
    if (mAllRate.length) {
      const ok = await confirmDialog({
        title: 'Sostituire il piano esistente?',
        text: `Le ${mAllRate.length} rate attuali verranno sostituite da ${rows.length} nuove rate.\nNon si può annullare.`,
        confirm: 'Sostituisci', busy: 'Salvataggio…', run: salva,
      });
      if (!ok) return false;
    } else {
      try { await salva(); } catch (e) { onError(e); return false; }
    }
    mAllRate = rows;
    buildMutuo(mAllRate);
    toast(`Piano salvato: ${rows.length} rate`);
    return true;
  }

  document.getElementById('btnMutuoConfig').addEventListener('click', () => {
    const now = new Date();
    const inp = document.getElementById('mcPrimaRata');
    if (!inp.value) inp.value = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
    mcShowError('');
    openModal(mutuoModal);
  });

  document.getElementById('mcGenera').addEventListener('click', async () => {
    const debito = parseFloat(document.getElementById('mcDebito').value);
    const rata   = parseFloat(document.getElementById('mcRata').value);
    const tasso  = parseFloat(document.getElementById('mcTasso').value);
    const giorno = Math.min(28, Math.max(1, parseInt(document.getElementById('mcGiorno').value) || 1));
    const pm     = document.getElementById('mcPrimaRata').value; // YYYY-MM

    if (!(debito > 0) || !(rata > 0) || isNaN(tasso) || tasso < 0 || !pm) {
      mcShowError('Compila tutti i campi con valori validi.');
      return;
    }
    const im = tasso / 100 / 12;
    if (rata <= debito * im) {
      mcShowError('Rata troppo bassa: non copre gli interessi mensili.');
      return;
    }
    mcShowError('');

    const [py, pmm] = pm.split('-').map(Number);
    const rows = [];
    let residuo = debito, nr = 1;
    let d = new Date(py, pmm - 1, giorno);
    while (residuo > 0.005 && nr <= 1200) {
      const interesse = residuo * im;
      const capitale  = Math.min(rata - interesse, residuo);
      const pagato    = debito - residuo;
      const iso = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      rows.push([
        nr, iso,
        residuo.toFixed(2),
        pagato.toFixed(2),
        (pagato / debito * 100).toFixed(1),
        (interesse + capitale).toFixed(2),
        interesse.toFixed(2),
        capitale.toFixed(2),
        '',
      ]);
      residuo -= capitale;
      nr++;
      d = new Date(d.getFullYear(), d.getMonth() + 1, giorno);
    }

    if (await salvaPianoMutuo(rows, e => mcShowError(`Piano non salvato, riprova. Dettaglio: ${e.message}`))) closeModal(mutuoModal);
  });

  document.getElementById('btnMutuoCsvTemplate').addEventListener('click', () => {
    csvDownload('modello-mutuo.csv', [
      'Nr;Data;Debito;Debito pagato;Percentuale;Rata;Interesse;Capitale;Pagata',
      '1;01/06/2019;120000.00;0.00;0.0;550.00;250.00;300.00;',
      '2;01/07/2019;119700.00;300.00;0.3;550.00;249.38;300.62;',
    ]);
  });

  // Import mutuo: bottone → modale con istruzioni e modello
  const mutuoCsvModal = document.getElementById('mutuoCsvModal');
  document.getElementById('btnMutuoCsvImport').addEventListener('click', () => openModal(mutuoCsvModal));
  document.getElementById('btnMutuoChooseFile').addEventListener('click', () => {
    closeModal(mutuoCsvModal);
    document.getElementById('mutuoCsvInput').click();
  });

  document.getElementById('mutuoCsvInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const cells = csvParseText(await file.text());
    if (!cells.length) { noticeDialog('File vuoto', `${file.name} non contiene righe.`); return; }

    const start = /^nr/i.test(cells[0][0]) ? 1 : 0;
    const rows = cells.slice(start).filter(c => c.length >= 8 && c[1]);
    if (!rows.length) {
      noticeDialog('Nessuna riga valida', `In ${file.name} non ci sono righe con le colonne attese:\nNr; Data; Debito; Debito pagato; Percentuale; Rata; Interesse; Capitale; Pagata`);
      return;
    }
    salvaPianoMutuo(rows, e => noticeDialog('Piano non salvato', `Controlla la connessione e ripeti l'importazione.\n\nDettaglio: ${e.message}`));
  });

  // ═══ Patrimonio: editor attivi/passivi ════════════════════════
  const patModal = document.getElementById('patModal');
  const patList  = document.getElementById('patEditList');

  function patAddEditorRow(item = {}) {
    const row = document.createElement('div');
    row.className = 'pat-edit-row';
    row.innerHTML = `
      <input class="form-input" type="text" placeholder="Nome asset" value="${escHtml(item.asset || '')}" data-f="asset" aria-label="Nome">
      <select class="filter-select" data-f="tipologia" aria-label="Tipologia">
        <option value="Attivo">Attivo</option>
        <option value="Passivo">Passivo</option>
      </select>
      <input class="form-input" type="number" step="0.01" placeholder="Valore €" value="${item.valore ?? ''}" data-f="valore" aria-label="Valore in euro">
      <button type="button" class="btn-icon danger" title="Rimuovi" aria-label="Rimuovi">${ic('x')}</button>`;
    row.querySelector('[data-f="tipologia"]').value =
      String(item.tipologia || '').toLowerCase().includes('passiv') ? 'Passivo' : 'Attivo';
    row.querySelector('button').addEventListener('click', () => row.remove());
    patList.appendChild(row);
  }

  document.getElementById('btnPatEdit').addEventListener('click', () => {
    patList.innerHTML = '';
    if (patrimonioRows.length) patrimonioRows.forEach(patAddEditorRow);
    else patAddEditorRow();
    modalFeedback('patFeedback', '');
    openModal(patModal);
  });

  document.getElementById('patAddRow').addEventListener('click', () => { patAddEditorRow(); patList.lastElementChild.querySelector('input').focus(); });

  document.getElementById('patSalva').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const items = [...patList.children].map(row => ({
      asset:     row.querySelector('[data-f="asset"]').value.trim(),
      tipologia: row.querySelector('[data-f="tipologia"]').value,
      valore:    parseFloat(row.querySelector('[data-f="valore"]').value) || 0,
    })).filter(i => i.asset);

    modalFeedback('patFeedback', '');
    try { await whileBusy(btn, 'Salvataggio…', () => saveMeta('patrimonio', items)); }
    catch (err) { modalFeedback('patFeedback', `Patrimonio non salvato, riprova. Dettaglio: ${err.message}`); return; }
    patrimonioRows = items;
    closeModal(patModal);
    renderPatrimonio();
    toast('Patrimonio aggiornato');
  });

  // ═══ Spese ricorrenti ═════════════════════════════════════════
  const RIC_FREQ = { mensile: 1, bimestrale: 2, trimestrale: 3, semestrale: 6, annuale: 12 };
  const RIC_FREQ_LABEL = { mensile: 'Mensile', bimestrale: 'Bimestrale', trimestrale: 'Trimestrale', semestrale: 'Semestrale', annuale: 'Annuale' };

  // Prossima occorrenza >= oggi, avanzando dalla data salvata secondo la frequenza
  function ricProssima(item) {
    const step = RIC_FREQ[item.ricorrenza] || 12;
    const oggi = new Date(); oggi.setHours(0,0,0,0);
    let d = new Date(item.prossima);
    if (isNaN(d)) return null;
    let guard = 0;
    while (d < oggi && guard < 600) { d = new Date(d.getFullYear(), d.getMonth() + step, d.getDate()); guard++; }
    return d;
  }

  function ricGiorniMancanti(d) {
    const oggi = new Date(); oggi.setHours(0,0,0,0);
    return Math.round((d - oggi) / 86400000);
  }

  const fmtEurRic = v => (+v).toLocaleString('it-IT', { style:'currency', currency:'EUR', useGrouping:'always', maximumFractionDigits: 0 });

  // Spese in arrivo entro `giorni`: una riga per spesa (solo la prossima occorrenza)
  function ricOccorrenze(giorni) {
    return ricorrentiRows
      .map((it, idx) => ({ ...it, _idx: idx, next: ricProssima(it) }))
      .filter(it => it.next && ricGiorniMancanti(it.next) <= giorni)
      .sort((a, b) => a.next - b.next);
  }

  // Tick "pagata": avanza la ricorrenza alla prossima occorrenza e salva.
  // La voce resta in "Gestisci", sparisce da prossime spese e notifiche.
  window.ricPagata = async function(idx) {
    const it = ricorrentiRows[idx];
    if (!it) return;
    const cur = ricProssima(it);
    if (!cur) return;
    const step = RIC_FREQ[it.ricorrenza] || 12;
    const next = new Date(cur.getFullYear(), cur.getMonth() + step, cur.getDate());
    const prima = it.prossima;
    it.prossima = `${next.getFullYear()}-${String(next.getMonth()+1).padStart(2,'0')}-${String(next.getDate()).padStart(2,'0')}`;

    try { await saveMeta('ricorrenti', ricorrentiRows); }
    catch (e) {
      it.prossima = prima;
      noticeDialog('Pagamento non registrato', `La scadenza di ${it.nome} è rimasta invariata. Controlla la connessione e riprova.\n\nDettaglio: ${e.message}`);
      return;
    }
    toast(`${it.nome}: prossima scadenza ${next.toLocaleDateString('it-IT')}`);
    renderProssime();
    renderCalKpi();
    updateNotifiche();
  };

  // Card "Prossime spese" con pill Settimana / Mese / Anno
  let ricRangeDays = 31;

  function renderProssime() {
    const list = document.getElementById('ricUpcomingList');
    const occ = ricOccorrenze(ricRangeDays);
    if (!occ.length) {
      list.innerHTML = ricorrentiRows.length
        ? '<p class="empty-line">Nessuna spesa in arrivo nel periodo selezionato.</p>'
        : '<p class="empty-line">Nessuna ricorrenza configurata. Usa "Gestisci" per aggiungerne.</p>';
      return;
    }
    list.innerHTML = occ.map(it => {
      const giorni = ricGiorniMancanti(it.next);
      const urgente = giorni <= 31;
      const quando = giorni === 0 ? 'oggi' : giorni === 1 ? 'domani' : `tra ${giorni} giorni`;
      return `
        <div class="ric-row">
          <span class="ric-nome">${escHtml(it.nome)}</span>
          <span class="ric-freq">${RIC_FREQ_LABEL[it.ricorrenza] || it.ricorrenza}</span>
          <span class="ric-importo">${it.importo ? fmtEurRic(it.importo) : ''}</span>
          <span class="ric-data">${it.next.toLocaleDateString('it-IT')}</span>
          <span class="badge${urgente ? ' badge-amber' : ''}">${quando}</span>
          <button type="button" class="btn-icon ok" title="Segna come pagata" aria-label="Segna ${escHtml(it.nome)} come pagata" onclick="ricPagata(${it._idx})">${ic('check')}</button>
        </div>`;
    }).join('');
  }

  document.querySelectorAll('#ricRangePills button').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('#ricRangePills button').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      ricRangeDays = parseInt(pill.dataset.range);
      renderProssime();
    });
  });

  // KPI della sezione calendario
  function renderCalKpi() {
    const oggi = new Date();
    const anno = String(oggi.getFullYear());
    const mese = oggi.getMonth() + 1;
    const prevAnno = mese === 1 ? String(oggi.getFullYear() - 1) : anno;
    const prevMese = mese === 1 ? 12 : mese - 1;

    // Spesa in arrivo: l'occorrenza più vicina
    const prox = ricOccorrenze(365)[0];
    const kProx = document.getElementById('calKpiProssima');
    const kProxSub = document.getElementById('calKpiProssimaSub');
    if (prox) {
      const giorni = ricGiorniMancanti(prox.next);
      kProx.textContent = prox.nome + (prox.importo ? `, ${fmtEurRic(prox.importo)}` : '');
      kProxSub.textContent = `${prox.next.toLocaleDateString('it-IT')}, ${giorni === 0 ? 'oggi' : giorni === 1 ? 'domani' : 'tra ' + giorni + ' giorni'}`;
    } else {
      kProx.textContent = '—';
      kProxSub.textContent = 'nessuna ricorrenza configurata';
    }

    const opsOf = (a, m) => allRows.filter(r => r.anno === a && parseInt(r.mese) === m);
    const cur  = opsOf(anno, mese);
    const prev = opsOf(prevAnno, prevMese);
    const uscTot = rows => rows.filter(r => r.tipo === 'Uscite').reduce((s,r) => s + parseCosto(r.costo), 0);

    document.getElementById('calKpiOpsCur').textContent = cur.length;
    document.getElementById('calKpiOpsCurSub').textContent = `uscite ${fmtEur(uscTot(cur))}`;
    document.getElementById('calKpiOpsPrev').textContent = prev.length;
    document.getElementById('calKpiOpsPrevSub').textContent = `uscite ${fmtEur(uscTot(prev))}`;
  }

  // ═══ Notifiche (campanella in header) ═════════════════════════
  function updateNotifiche() {
    const inArrivo = ricOccorrenze(31);
    const badge = document.getElementById('notifBadge');
    const list  = document.getElementById('notifList');

    badge.hidden = !inArrivo.length;
    badge.textContent = inArrivo.length;

    list.innerHTML = inArrivo.length
      ? inArrivo.map(it => {
          const giorni = ricGiorniMancanti(it.next);
          const quando = giorni === 0 ? 'oggi' : giorni === 1 ? 'domani' : `tra ${giorni} giorni`;
          return `<div class="notif-item">
            <div>
              <div class="notif-nome">${escHtml(it.nome)}${it.importo ? ', ' + fmtEurRic(it.importo) : ''}</div>
              <div class="notif-sub">${it.next.toLocaleDateString('it-IT')}, ${quando}</div>
            </div>
          </div>`;
        }).join('')
      : '<p class="notif-empty">Nessuna notifica.</p>';
  }

  const notifPanel = document.getElementById('notifPanel');
  document.getElementById('notifBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    notifPanel.hidden = !notifPanel.hidden;
  });
  document.addEventListener('click', (e) => {
    if (!notifPanel.hidden && !e.target.closest('.notif-wrap')) notifPanel.hidden = true;
  });

  // Editor ricorrenze (modale)
  const ricModal = document.getElementById('ricModal');
  const ricEditList = document.getElementById('ricEditList');

  function ricAddEditorRow(item = {}) {
    const row = document.createElement('div');
    row.className = 'ric-edit-row';
    const freqOpts = Object.keys(RIC_FREQ)
      .map(f => `<option value="${f}">${RIC_FREQ_LABEL[f]}</option>`).join('');
    row.innerHTML = `
      <input class="form-input" type="text" placeholder="Nome (es. Bollo auto)" value="${escHtml(item.nome || '')}" data-f="nome" aria-label="Nome">
      <input class="form-input" type="number" step="0.01" placeholder="Importo €" value="${item.importo ?? ''}" data-f="importo" aria-label="Importo in euro">
      <select class="filter-select" data-f="ricorrenza" aria-label="Frequenza">${freqOpts}</select>
      <input class="form-input" type="date" value="${item.prossima || ''}" data-f="prossima" aria-label="Prossima scadenza">
      <button type="button" class="btn-icon danger" title="Rimuovi" aria-label="Rimuovi">${ic('x')}</button>`;
    if (item.ricorrenza) row.querySelector('[data-f="ricorrenza"]').value = item.ricorrenza;
    row.querySelector('button').addEventListener('click', () => row.remove());
    ricEditList.appendChild(row);
  }

  document.getElementById('btnRicEdit').addEventListener('click', () => {
    ricEditList.innerHTML = '';
    if (ricorrentiRows.length) ricorrentiRows.forEach(ricAddEditorRow);
    else ricAddEditorRow();
    modalFeedback('ricFeedback', '');
    openModal(ricModal);
  });

  document.getElementById('ricAddRow').addEventListener('click', () => { ricAddEditorRow(); ricEditList.lastElementChild.querySelector('input').focus(); });

  document.getElementById('ricSalva').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    // Una riga a metà verrebbe scartata in silenzio: meglio dirlo
    const incomplete = [...ricEditList.children].some(row => {
      const nome = row.querySelector('[data-f="nome"]').value.trim(), data = row.querySelector('[data-f="prossima"]').value;
      return !nome !== !data;
    });
    if (incomplete) { modalFeedback('ricFeedback', 'Ogni ricorrenza ha bisogno di nome e prossima scadenza.'); return; }

    const items = [...ricEditList.children].map(row => ({
      nome:       row.querySelector('[data-f="nome"]').value.trim(),
      importo:    parseFloat(row.querySelector('[data-f="importo"]').value) || 0,
      ricorrenza: row.querySelector('[data-f="ricorrenza"]').value,
      prossima:   row.querySelector('[data-f="prossima"]').value,
    })).filter(i => i.nome && i.prossima);

    modalFeedback('ricFeedback', '');
    try { await whileBusy(btn, 'Salvataggio…', () => saveMeta('ricorrenti', items)); }
    catch (err) { modalFeedback('ricFeedback', `Ricorrenze non salvate, riprova. Dettaglio: ${err.message}`); return; }
    ricorrentiRows = items;
    closeModal(ricModal);
    toast('Ricorrenze aggiornate');
    renderProssime();
    renderCalKpi();
    updateNotifiche();
  });

  // ── Logout ──
  document.getElementById('logoutBtn').addEventListener('click', async () => {
    sessionStorage.removeItem(CACHE_KEY);
    await firebase.auth().signOut();
    window.location.replace('login.html');
  });

  // ── Avvio app (solo dopo auth Firebase) ──
  bmAuthReady.then(user => {
    if (!bmIsAllowed(user)) return; // redirect gestito dal guard in app.html

    // Avatar Google in header: compare solo se la foto si carica davvero
    if (user.photoURL) {
      const av = new Image();
      av.className = 'user-avatar';
      av.alt = '';
      av.referrerPolicy = 'no-referrer';
      av.title = user.displayName || user.email;
      av.onload = () => document.getElementById('logoutBtn').after(av);
      av.src = user.photoURL;
    }

    initApp();
  });

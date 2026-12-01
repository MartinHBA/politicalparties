(() => {
  const $ = id => document.getElementById(id);
  const source = $('source');
  let parties = [], selected = new Set(), request = 0, nextId = 0, controller;
  let listSignature = '';
  let customized = false, draft = null;
  try {
    const saved = JSON.parse(sessionStorage.getItem('coalitionDraft'));
    sessionStorage.removeItem('coalitionDraft');
    if (saved && [...source.options].some(option => option.value === saved.source) &&
        Array.isArray(saved.parties) && saved.parties.every(p => typeof p.name === 'string' &&
        Number.isInteger(p.seats) && p.seats >= 0 && p.seats <= 150 && /^#[\da-f]{6}$/i.test(p.color))) {
      draft = saved;
      source.value = saved.source;
    }
  } catch { /* Start with the latest poll if the previous local draft is invalid. */ }

  function saveDraft() {
    sessionStorage.setItem('coalitionDraft', JSON.stringify({
      source: source.value, customized,
      parties: parties.map(({ name, seats, color }) => ({ name, seats, color })),
      selectedNames: parties.filter(p => selected.has(p.id)).map(p => p.name),
    }));
    localStorage.setItem('selectedOption', customized ? `Vlastný scenár · ${source.value}` : source.value);
  }

  function error(message) {
    $('page-error').textContent = message;
    $('page-error').hidden = !message;
  }

  function toggle(id) {
    selected.has(id) ? selected.delete(id) : selected.add(id);
    renderSelection();
    renderChart();
  }

  function renderChart() {
    UI.chart($('parliament'), parties, selected, toggle);
  }

  function renderSelection() {
    const signature = JSON.stringify(parties.map(p => [p.id, p.name, p.seats, p.color]));
    if (signature !== listSignature) {
      listSignature = signature;
      const fragment = document.createDocumentFragment();
      parties.forEach(p => {
        const row = UI.el('label', 'party-option');
        const checkbox = UI.el('input');
        checkbox.type = 'checkbox';
        checkbox.dataset.partyId = p.id;
        checkbox.setAttribute('aria-label', `Zahrnúť ${p.name}`);
        const bar = UI.el('span', 'party-bar');
        bar.style.setProperty('--party-color', p.color);
        const fill = UI.el('span');
        fill.style.width = `${p.seats / Math.max(...parties.map(party => party.seats), 1) * 100}%`;
        bar.append(fill);
        row.append(checkbox, UI.el('span', 'party-name', p.name), UI.el('span', 'seat-count', p.seats), bar);
        fragment.append(row);
      });
      $('party-selection').replaceChildren(fragment);
    }
    $('party-selection').querySelectorAll('input').forEach(input => {
      input.checked = selected.has(Number(input.dataset.partyId));
    });
    const seats = parties.filter(p => selected.has(p.id)).reduce((sum, p) => sum + p.seats, 0);
    $('selected-total').textContent = seats;
    $('chart-selected').textContent = selected.size ? seats : parties.reduce((sum, p) => sum + p.seats, 0);
    $('chart-caption-label').textContent = selected.size ? 'mandátov vo výbere' : 'mandátov v parlamente';
    $('majority-progress').style.width = `${Math.min(100, seats / 150 * 100)}%`;
    $('majority-progress').style.background = seats >= 76 ? 'var(--green)' : 'var(--ink)';
    $('majority-status').textContent = seats >= 76 ? `Väčšina · ${seats - 76} mandátov navyše` : `Do väčšiny chýba ${76 - seats}`;
    $('majority-status').style.color = seats >= 76 ? 'var(--green)' : '';
    $('calculation-hint').textContent = selected.size
      ? `Koalície zo zvolených strán (${selected.size}).`
      : 'Bez výberu zahrnieme všetky strany.';
    $('select-all').textContent = selected.size === parties.length && parties.length ? 'Zrušiť výber' : 'Vybrať všetky';
    $('submit-combinations-button').disabled = !parties.some(p => p.seats > 0);
    $('define-exclusions-button').disabled = parties.length < 2;
  }

  function renderEditor() {
    const fragment = document.createDocumentFragment();
    parties.forEach(p => {
      const row = UI.el('div', 'party-edit-row');
      const color = UI.el('input'), name = UI.el('input'), seats = UI.el('input');
      const remove = UI.el('button', 'icon-button');
      color.type = 'color'; color.value = p.color;
      color.setAttribute('aria-label', `Farba ${p.name}`);
      name.type = 'text'; name.value = p.name; name.maxLength = 80;
      name.setAttribute('aria-label', 'Názov strany');
      seats.type = 'number'; seats.value = p.seats; seats.min = 0; seats.max = 150; seats.step = 1;
      seats.setAttribute('aria-label', `Mandáty ${p.name}`);
      remove.type = 'button'; remove.innerHTML = UI.icon('close');
      remove.setAttribute('aria-label', `Odstrániť ${p.name}`);
      function update() {
        customized = true;
        p.name = name.value.trim() || 'Nová strana';
        p.seats = Math.max(0, Math.min(150, Math.floor(Number(seats.value) || 0)));
        p.color = color.value;
        renderSelection(); renderChart();
      }
      name.addEventListener('input', update);
      seats.addEventListener('input', update);
      color.addEventListener('input', update);
      remove.addEventListener('click', () => {
        customized = true;
        parties = parties.filter(value => value.id !== p.id);
        selected.delete(p.id);
        renderEditor(); renderSelection(); renderChart();
      });
      row.append(color, name, seats, remove);
      fragment.append(row);
    });
    $('party-fields-area').replaceChildren(fragment);
  }

  async function load() {
    const ticket = ++request;
    controller?.abort();
    controller = new AbortController();
    error('');
    $('submit-combinations-button').disabled = true;
    $('define-exclusions-button').disabled = true;
    try {
      const response = await fetch(`/fetch?source=${encodeURIComponent(source.value)}`, { signal: controller.signal });
      if (!response.ok) throw new Error('Prieskum sa nepodarilo načítať. Skúste to znova.');
      const data = await response.json();
      if (ticket !== request) return;
      const restored = draft?.source === source.value ? draft : null;
      parties = (restored ? restored.parties : data.parties).map(p => ({ ...p, id: ++nextId })).sort((a, b) => b.seats - a.seats);
      customized = Boolean(restored?.customized);
      selected.clear();
      if (Array.isArray(restored?.selectedNames)) parties.forEach(p => { if (restored.selectedNames.includes(p.name)) selected.add(p.id); });
      draft = null;
      $('poll-date').textContent = data.date;
      $('chart-agency').textContent = source.value.split(' - ')[0];
      document.querySelector('.poll-subtitle').textContent = source.value.startsWith('Voľby') ? 'Oficiálne výsledky volieb' : 'Mandáty podľa volebného prieskumu';
      const credit = $('credit-info-display');
      credit.replaceChildren();
      const text = data.creditInfo || 'Zdroj neuvedený', url = text.match(/https:\/\/[^\s]+/);
      if (url) {
        credit.append(document.createTextNode(text.slice(0, url.index)));
        const link = UI.el('a', '', 'Pôvodný článok');
        link.href = url[0]; link.target = '_blank'; link.rel = 'noopener noreferrer';
        credit.append(link);
      } else credit.textContent = text;
      localStorage.setItem('selectedOption', source.value);
      localStorage.setItem('agencyDate', data.date || '');
      $('agency-tabs').querySelectorAll('button').forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.agency === source.value.split(' - ')[0]));
      });
      renderEditor(); renderSelection(); renderChart();
    } catch (e) {
      if (ticket === request && e.name !== 'AbortError') {
        error(e.message);
        $('parliament').replaceChildren(UI.el('p', 'loading-note', 'Dáta sa nepodarilo načítať.'));
      }
    }
  }

  function included() {
    return parties.filter(p => p.seats > 0 && (!selected.size || selected.has(p.id)))
      .map(({ name, seats, color }) => ({ name, seats, color }));
  }
  $('party-selection').addEventListener('change', event => {
    if (event.target.matches('input[data-party-id]')) toggle(Number(event.target.dataset.partyId));
  });
  $('reset-selection').addEventListener('click', () => { selected.clear(); renderSelection(); renderChart(); });
  $('select-all').addEventListener('click', () => {
    selected = selected.size === parties.length ? new Set() : new Set(parties.map(p => p.id));
    renderSelection(); renderChart();
  });
  $('add-another-party').addEventListener('click', () => {
    customized = true;
    parties.push({ id: ++nextId, name: 'Nová strana', seats: 0, color: '#808080' });
    renderEditor(); renderSelection(); renderChart();
    $('party-fields-area').lastElementChild.querySelector('input[type=text]').focus();
  });
  $('submit-combinations-button').addEventListener('click', async () => {
    const button = $('submit-combinations-button'); button.disabled = true;
    try { const values = included(); saveDraft(); UI.goResults(await UI.post('/submit', { parties: values }), values); }
    catch (e) { error(e.message); button.disabled = false; }
  });
  $('define-exclusions-button').addEventListener('click', () => {
    const values = included();
    if (values.length < 2) { UI.toast('Pre vzájomné vylúčenia vyberte aspoň dve strany.'); return; }
    UI.write('partyNames', values.map(p => p.name)); UI.write('partiesData', values);
    saveDraft();
    location.href = '/exclusions';
  });
  const agencies = ['NMS', 'IPSOS', 'AKO', 'Focus', 'Voľby NRSR'];
  agencies.filter(agency => [...source.options].some(option => option.value.startsWith(`${agency} - `))).forEach(agency => {
    const button = UI.el('button', 'agency-tab', agency === 'Voľby NRSR' ? 'Voľby 2023' : agency);
    button.type = 'button'; button.dataset.agency = agency; button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      source.value = [...source.options].find(option => option.value.startsWith(`${agency} - `)).value;
      load();
    });
    $('agency-tabs').append(button);
  });
  source.addEventListener('change', load);
  if (source.options.length) load();
  else $('parliament').append(UI.el('p', 'loading-note', 'Zatiaľ nie sú dostupné žiadne prieskumy.'));
})();

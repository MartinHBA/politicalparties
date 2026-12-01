(() => {
  const raw = UI.read('chartData', null);
  const data = Array.isArray(raw) ? raw.filter(item => item && Array.isArray(item.labels) &&
    Array.isArray(item.values) && Array.isArray(item.colors) && item.labels.length === item.values.length) : [];
  const active = new Map(), output = document.getElementById('combinations');
  document.getElementById('selectedOption').textContent = localStorage.getItem('selectedOption') || 'Koaličná kalkulačka';
  const context = UI.read('calculationContext', {});
  if (Array.isArray(context.exclusions) && context.exclusions.length) {
    const note = document.getElementById('results-context');
    note.textContent = 'Uplatnené vylúčenia: ' + context.exclusions.map(pair => `${pair.FirstParty} × ${pair.SecondParty}`).join('; ');
    note.hidden = false;
  }
  data.forEach(combination => combination.labels.forEach(name => active.set(name, true)));
  active.forEach((_, name) => {
    const label = UI.el('label'), input = UI.el('input');
    input.type = 'checkbox'; input.checked = true;
    input.addEventListener('change', () => { active.set(name, input.checked); render(); });
    label.append(input, document.createTextNode(name));
    document.getElementById('checkboxes').append(label);
  });
  function seats(item) { return item.totalSeats ?? item.values.reduce((sum, value) => sum + value, 0); }
  function render() {
    const shown = data.filter(combination => combination.labels.every(name => active.get(name)));
    shown.sort(document.getElementById('result-sort').value === 'seats'
      ? (a, b) => seats(b) - seats(a)
      : (a, b) => a.labels.length - b.labels.length || seats(a) - seats(b));
    document.getElementById('result-count').textContent = `${shown.length} ${shown.length === 1 ? 'možná koalícia' : shown.length < 5 && shown.length > 0 ? 'možné koalície' : 'možných koalícií'}`;
    output.replaceChildren(...shown.map(combination => UI.combinationCard(combination)));
    if (!shown.length) {
      const empty = UI.el('div', 'empty-state');
      const missing = !Array.isArray(raw);
      empty.append(UI.el('h2', '', missing ? 'Najprv vyberte prieskum' : data.length ? 'Žiadna koalícia nezodpovedá filtru' : 'Bez parlamentnej väčšiny'),
        UI.el('p', '', missing ? 'V kalkulačke zvoľte strany a spustite výpočet koalícií.' : data.length ? 'Zapnite viac strán alebo sa vráťte k svojmu výberu.' : 'Vybrané strany nedosahujú 76 mandátov. Skúste iný výber.'),
        UI.el('a', 'button secondary', missing ? 'Otvoriť kalkulačku' : 'Upraviť výber'));
      empty.lastElementChild.href = '/';
      output.append(empty);
    }
  }
  document.getElementById('result-sort').addEventListener('change', render);
  render();
})();

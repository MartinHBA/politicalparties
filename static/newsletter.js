// The development branch exposes the existing subscription feature via this flag.
(() => {
  if (document.body.dataset.newsletter !== 'true') return;
  const section = UI.el('section', 'newsletter');
  section.setAttribute('aria-labelledby', 'newsletter-title');
  section.innerHTML = `<div><h2 id="newsletter-title">Nové prieskumy do e-mailu</h2><p>Prihláste sa na odber aktualizácií.</p></div><form><div class="newsletter-fields"><label>E-mail<input type="email" name="email" autocomplete="email" required></label><button class="button primary" type="submit">Prihlásiť na odber</button></div><label class="newsletter-consent"><input type="checkbox" name="consent" required>Súhlasím so zasielaním e-mailových noviniek o aktualizáciách stránky.</label><input class="newsletter-trap" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true"><p class="newsletter-status" role="status" aria-live="polite"></p></form>`;
  document.querySelector('main').append(section);
  const form = section.querySelector('form'), status = section.querySelector('.newsletter-status');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button'); button.disabled = true;
    status.textContent = 'Ukladám odber…';
    try {
      const response = await fetch('/api/subscribe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: form.elements.email.value.trim(), consent: form.elements.consent.checked, website: form.elements.website.value }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Odber sa nepodarilo uložiť.');
      status.textContent = result.status === 'already_subscribed' ? 'Tento e-mail už odoberá novinky.' : 'Ďakujeme. Odber je uložený.';
      form.reset();
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
})();

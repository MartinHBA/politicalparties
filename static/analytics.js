// Preserve the existing site's analytics only on its deployed Azure hosts.
(() => {
  if (!['politicalparties.azurewebsites.net', 'politicalpartiesdev.azurewebsites.net'].includes(location.hostname)) return;
  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
  window.gtag('js', new Date());
  window.gtag('config', 'G-QXR2KE4GRN');
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtag/js?id=G-QXR2KE4GRN';
  document.head.append(script);
})();

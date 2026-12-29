/* GA4 loader: default measurement ID enabled out of the box.
   settings/integrationsPublic (public read) can override it from admin. */
var DEFAULT_GA4_ID = 'G-WXY5YT9T8L';
(function () {
  'use strict';
  try {
    var cached = localStorage.getItem('hinokaGa4Id') || '';
    load(cached || DEFAULT_GA4_ID);
    if (window.firebase && firebase.apps && firebase.apps.length) {
      firebase.firestore().collection('settings').doc('integrationsPublic').get()
        .then(function (snap) {
          var id = snap.exists ? String((snap.data() || {}).ga4Id || '') : '';
          if (id) { localStorage.setItem('hinokaGa4Id', id); load(id); }
          else { localStorage.setItem('hinokaGa4Id', DEFAULT_GA4_ID); load(DEFAULT_GA4_ID); }
        }).catch(function () {});
    }
  } catch (e) {}
  function load(id) {
    if (!/^G-[A-Z0-9]+$/i.test(id) || window.__ga4Loaded) return;
    window.__ga4Loaded = true;
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
    document.head.appendChild(s);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', id);
  }
})();

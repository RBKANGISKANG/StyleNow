/* StyleNow "book now" button for a business's own website.
   <script async src=".../embed.js" data-url="https://…/shops/x/book?…" data-text="Termin buchen" data-color="#e8445a"></script>
   Draws one link where the script stands. No cookies, no tracking, no requests. */
(function () {
  var s = document.currentScript;
  if (!s || !s.parentNode) return;
  var url = s.getAttribute('data-url') || '';
  if (!/^https?:\/\//i.test(url)) return;
  var color = s.getAttribute('data-color') || '';
  var a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.className = 'stylenow-button';
  a.textContent = s.getAttribute('data-text') || 'Termin buchen';
  a.style.cssText = 'display:inline-block;padding:14px 26px;border-radius:999px;color:#fff;font:700 16px system-ui,sans-serif;text-decoration:none;cursor:pointer';
  a.style.background = /^#[0-9a-f]{3,8}$/i.test(color) ? color : '#e8445a';
  s.parentNode.insertBefore(a, s);
})();

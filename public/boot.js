// Runs before the page draws: someone signed in before sees the loading state,
// not the landing page, while the app checks the session (app.js keeps this flag
// up to date). A file rather than inline, so the Content-Security-Policy can forbid inline scripts.
try {
  const cls = document.documentElement.classList;
  if (localStorage.getItem('exectly.signedIn')) cls.add('signed-in');
  // The landing's opening is hidden from the first paint, until js/landing.js plays it (style.css shows it anyway after a moment).
  else if (!matchMedia('(prefers-reduced-motion: reduce)').matches && !location.hash) cls.add('lp-intro');
} catch {}

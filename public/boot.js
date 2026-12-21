// Runs before the page draws: someone signed in before sees the loading state,
// not the landing page, while the app checks the session (app.js keeps this flag
// up to date). A file rather than inline, so the Content-Security-Policy can forbid inline scripts.
try {
  if (localStorage.getItem('exectly.signedIn')) document.documentElement.classList.add('signed-in');
} catch {}

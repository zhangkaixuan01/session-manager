try {
  const t = localStorage.getItem('sm-theme') === 'light' ? 'light' : 'dark'
  if (t === 'dark') document.documentElement.classList.add('dark')
  document.documentElement.style.colorScheme = t
  // Paint before the stylesheet loads, then follow in-app appearance changes.
  const fallback = t === 'light' ? '#f2f3f6' : '#1d1e23'
  document.documentElement.style.backgroundColor = `var(--sm-canvas, ${fallback})`
} catch {}

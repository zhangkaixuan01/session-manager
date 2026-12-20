try {
  const t = localStorage.getItem('sm-theme') === 'light' ? 'light' : 'dark'
  if (t === 'dark') document.documentElement.classList.add('dark')
  document.documentElement.style.colorScheme = t
  document.documentElement.style.backgroundColor = t === 'light' ? '#ffffff' : '#0d0e11'
} catch {}

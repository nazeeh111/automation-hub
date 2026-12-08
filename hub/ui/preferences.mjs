const themeKey = 'automation-hub-appearance';
const themes = new Set(['system', 'light', 'dark']);

export function initializeTheme() {
  let theme = 'system';
  try {
    const value = localStorage.getItem(themeKey);
    if (themes.has(value)) theme = value;
  } catch { /* Browser storage may be disabled. */ }
  document.documentElement.dataset.theme = theme;
  return theme;
}

export function applyTheme(value) {
  const theme = themes.has(value) ? value : 'system';
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(themeKey, theme); } catch { /* Preference remains saved by Hub. */ }
}

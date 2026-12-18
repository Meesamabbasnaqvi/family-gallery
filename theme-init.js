try {
  var t = localStorage.getItem('fg_theme') || 'indigo';
  document.documentElement.dataset.theme = t;
} catch (e) { }

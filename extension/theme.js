// Runs before the page paints. Without a saved choice the page follows the system setting.
function applyTheme() {
  const theme = localStorage.getItem("theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}
applyTheme();
// Follow a change made in another Quill page.
addEventListener("storage", event => {
  if (event.key === "theme") applyTheme();
});

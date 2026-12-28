// Loaded first in every page outside of the editor, so that nothing is drawn in the wrong theme.
function readStoredSettings() {
    try {
        return JSON.parse(localStorage.getItem("performance-settings"))?.state ?? {};
    } catch {
        return {};
    }
}
function applyAppearance({ theme, layout, colorblindMode, uiScale }) {
    const body = document.body;
    body.dataset.theme = theme === "light" ? "light" : "dark";
    body.dataset.layout = ["sharp", "compact"].includes(layout) ? layout : "rounded";
    if (colorblindMode && colorblindMode !== "none") body.dataset.colorblind = colorblindMode;
    else delete body.dataset.colorblind;
    body.style.setProperty("--ui-scale", uiScale || 1);
}
applyAppearance(readStoredSettings());

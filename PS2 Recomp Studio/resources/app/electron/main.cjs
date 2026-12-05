// PS2 Recomp Studio: Electron main process. Starts the backend and opens the UI.
const { app, BrowserWindow, shell, dialog } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// the Studio folder: where its program is on Windows; on Linux the shared Electron lives elsewhere,
// so it is the folder this app is in (PS2 Recomp Studio/resources/app/electron -> PS2 Recomp Studio)
process.env.PS2RS_ROOT = process.env.PS2RS_ROOT ||
  (process.platform === "win32" ? path.dirname(app.getPath("exe")) : path.resolve(__dirname, "..", "..", ".."));
let serverInfo = null;
// lets the Studio restart itself after an update (remote step "restart")
globalThis.__ps2rsRestart = () => { app.relaunch(); app.exit(0); };
async function createWindow() {
  if (!serverInfo) {
    const { startServer } = await import(pathToFileURL(path.join(__dirname, "..", "server", "index.js")).href);
    serverInfo = await startServer({ port: 0, host: "127.0.0.1" });
  }
  const win = new BrowserWindow({
    width: 1240, height: 820, minWidth: 940, minHeight: 600,
    title: "PS2 Recomp Studio", backgroundColor: "#080c15", autoHideMenuBar: true, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith("http")) shell.openExternal(url); return { action: "deny" }; });
  win.once("ready-to-show", () => win.show());
  win.loadURL(`http://127.0.0.1:${serverInfo.port}/`);
}
app.whenReady().then(() => createWindow().catch((err) => { dialog.showErrorBox("PS2 Recomp Studio failed to start", String(err && err.stack ? err.stack : err)); app.quit(); }));
app.on("window-all-closed", () => app.quit());

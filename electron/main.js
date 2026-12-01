const { app, BrowserWindow, ipcMain, safeStorage, screen, dialog, session, nativeImage } = require("electron");
const { lockAllSessions } = require("./permissions");
const { setIdentity, singleInstance, guardRenderer, withTaskbarProgress } = require("./window-life");
const { loadAppIcon } = require("./appicon");

// Same identity as the installer (package.json build.appId) so Windows attributes notifications to the app.
setIdentity(app, require("../package.json"));
// One app: a second launch (shortcut, post-update relaunch) focuses the first window instead.
let mainWindow = null;
const primaryInstance = singleInstance(app, () => mainWindow);
if (!primaryInstance) app.quit();
const { fitWindowSize, FLOOR } = require("./window-size");
const { placeWindow, loadState, trackWindow } = require("./window-place");
const path = require("node:path");
const { handlers, assistantOptions } = require("./handlers");
const { serveAssistantPort } = require("./assistant-port");
const { showSplash, attachSplash } = require("./splash");
const { initAutoUpdater } = require("./updater");
const { systemPreferences } = require("electron");

// system_accent lives in handlers.js (electron/osui.js): lightened for the dark UI, with live accent-color-changed.

const DEV_URL = process.env.NOUGENNEWS_DEV_URL;

function isAppFrame(frame) {
  if (!frame || frame.parent) return false;
  return DEV_URL ? frame.url.startsWith(DEV_URL) : frame.url.startsWith("file:");
}

function createWindow(splash) {
  // Last position on the display it was on, or centred on the cursor's display and sized to fit (window-place.js).
  const userDir = app.getPath("userData");
  const place = placeWindow({ saved: loadState(userDir), screen });
  const win = new BrowserWindow({
    ...place.bounds,
    // The same floor the fit uses, enforced by the window: a resize cannot shrink it below a usable layout.
    minWidth: FLOOR.width,
    minHeight: FLOOR.height,
    show: false,
    backgroundColor: "#000000",
    autoHideMenuBar: true,
    icon: loadAppIcon({ nativeImage, platform: process.platform }),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  // attachSplash shows the window when it is ready (with its own safety timeout). maximize() on a hidden window
  // would show it early on Windows, so a restored maximized state is applied once it is shown.
  if (place.maximized) win.once("show", () => win.maximize());
  trackWindow({ win, screen, userDir });
  {
    const zoom = require("./zoom");
    zoom.attachZoom(win, zoom.fileZoomStore(path.join(app.getPath("userData"), "zoom.json")));
  }
  // No pop-ups, ever: links open in the in-app sidebar.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e, url) => {
    if (!DEV_URL || !url.startsWith(DEV_URL)) e.preventDefault();
  });
  mainWindow = win;
  guardRenderer(win, { dialog, log: (m) => console.log(`[window] ${m}`) });
  attachSplash(win, splash);
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
}

// Guest pages in the sidebar get no preload, no Node, and only http(s).
app.on("web-contents-created", (_e, contents) => {
  contents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    if (!/^https?:\/\//i.test(String(params.src || ""))) event.preventDefault();
  });
  // The attach check above runs once. Without this, a guest could navigate itself to file: or other non-web URLs
  // after it attaches. Applies to guest pages only; the app's own page is not a webview.
  contents.on("will-navigate", (event, url) => {
    if (contents.getType() === "webview" && !/^https?:\/\//i.test(String(url || ""))) event.preventDefault();
  });
  if (contents.getType() === "webview") {
    // A guest asking for a new window is denied; the link opens in place instead.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) setImmediate(() => contents.loadURL(url));
      return { action: "deny" };
    });
  }
});

app.whenReady().then(() => {
  if (!primaryInstance) return;
  // Permissions: fullscreen and sanitized clipboard writes only, for web content and sidebar browser (permissions.js).
  lockAllSessions({ app, session, log: (m) => console.log(`[permissions] ${m}`) });
  // Long archive jobs show taskbar progress until they finish.
  for (const cmd of ["archive_promote", "archive_export"]) {
    const run = handlers[cmd];
    if (typeof run === "function") handlers[cmd] = (args) => withTaskbarProgress(mainWindow, () => run(args));
  }
  const splash = showSplash();
  require("./keys").applySaved({ userDir: app.getPath("userData"), crypt: safeStorage });
  ipcMain.handle("cmd", (e, cmd, args) => {
    // Every command answers only the app's own top-level page (security checklist: validate the sender of all IPC
    // messages). Embedded players and sidebar pages never get the bridge; this holds even if one somehow did.
    if (!isAppFrame(e.senderFrame)) throw new Error("Not allowed");
    const fn = Object.prototype.hasOwnProperty.call(handlers, cmd) ? handlers[cmd] : null;
    if (!fn) throw new Error(`Unknown command: ${cmd}`);
    return fn(args);
  });
  // The county's streams carry no cross-origin header, which the page's video player needs. This host only.
  session.defaultSession.webRequest.onHeadersReceived({ urls: ["https://pbctrafficstreams.pbc.gov/hls/*"] }, (details, done) => {
    done({ responseHeaders: { ...details.responseHeaders, "Access-Control-Allow-Origin": ["*"] } });
  });
  createWindow(splash);
  initAutoUpdater();
  require("./ttsport").attachTtsPort({
    ipcMain,
    isAppFrame,
    synth: (args) => require("./kokoro").kokoroSynthFast(args),
  });
  // Streaming assistant: the page sends one end of a MessageChannel with its question, and the answer streams back
  // over it step by step (electron/assistant-port.js). Only the app's own page may open one.
  ipcMain.on("assistant_port", (e, args) => {
    const [port] = e.ports || [];
    if (!port) return;
    if (!isAppFrame(e.senderFrame)) { port.close(); return; }
    serveAssistantPort(port, assistantOptions(args && typeof args === "object" ? args : {}), { ask: require("./assistant").ask });
  });
  // The reader changed the Windows accent color: pages that follow it repaint (Settings > Use the Windows accent color).
  if (typeof systemPreferences.on === "function" && process.platform !== "linux") {
    systemPreferences.on("accent-color-changed", (_e, color) => {
      const osui = require("./osui");
      const hex = osui.readableOnDark(osui.accentHex(color));
      if (hex) for (const w of BrowserWindow.getAllWindows()) w.webContents.send("os-accent", hex);
    });
  }
  app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

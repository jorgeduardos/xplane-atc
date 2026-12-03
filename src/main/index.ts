import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  AirportIdentSchema,
  IPC,
  MapFeaturesRequestSchema,
  type RawFrameView,
  type SimSettings,
} from '../shared/ipc';
import { TelemetryService } from '../core/telemetry/TelemetryService';
import { XPlaneWebAdapter } from '../core/sim/xplane/XPlaneWebAdapter';
import { MockSimAdapter, MockScenarioSchema } from '../core/sim/mock/MockSimAdapter';
import { ReplayAdapter } from '../core/sim/replay/ReplayAdapter';
import { readRecording } from '../core/telemetry/recording';
import type { SimAdapter } from '../core/sim/SimAdapter';
import { SettingsStore } from './settings';
import { NavDataManager, checkXPlaneRoot, detectXPlaneRoot } from './navdata';
import { DEFAULT_REQUEST, FlightPlanStore } from './flightplan';
import { FlightStateService } from './flightstate';
import { mapNavFeatures } from '../core/map/features';
import { FlightPlanRequestSchema } from '../core/flightplan';
import scenarioFlightPlan from '../../fixtures/flightplans/n31634-kdwh-kgls.json';
import { writeFileSync } from 'node:fs';
import defaultMockScenario from '../../fixtures/scenarios/mock-kdwh-17r-departure.json';

const isDev = !app.isPackaged && process.env['ELECTRON_RENDERER_URL'] !== undefined;

let win: BrowserWindow | null = null;
const settings = new SettingsStore(join(app.getPath('userData'), 'settings.json'));
const recordingsDir = join(app.getPath('userData'), 'recordings');
const telemetry = new TelemetryService({ appVersion: app.getVersion() });
const navdata = new NavDataManager(join(app.getPath('userData'), 'navdata.sqlite'));
const flightPlans = new FlightPlanStore(join(app.getPath('userData'), 'flightplan.json'), navdata);
const flightState = new FlightStateService(navdata);

function createWindow(): void {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#0b0f14',
    title: 'X-Plane ATC',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win?.show());

  // Renderer may never navigate or open windows.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  if (isDev) void win.loadURL(process.env['ELECTRON_RENDERER_URL'] as string);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
  win.on('closed', () => (win = null));
}

function buildAdapter(s: SimSettings): SimAdapter {
  switch (s.source) {
    case 'xplane-web':
      return new XPlaneWebAdapter({ host: s.host, port: s.port });
    case 'mock':
      return new MockSimAdapter(MockScenarioSchema.parse(defaultMockScenario), {
        speed: s.mockSpeed,
      });
    case 'replay': {
      if (!s.replayPath) throw new Error('no replay file selected');
      return new ReplayAdapter(readRecording(s.replayPath), { speed: s.replaySpeed, loop: true });
    }
  }
}

async function applySettings(s: SimSettings): Promise<void> {
  try {
    await telemetry.setAdapter(buildAdapter(s), s.staleAfterMs);
    flightState.resetSession();
  } catch (err) {
    // Never fall back to mock data silently: fall back to the live X-Plane
    // adapter, which reports its own (dis)connection state honestly.
    console.error('[main] failed to start adapter, falling back to X-Plane', err);
    settings.update({ source: 'xplane-web' });
    await telemetry.setAdapter(buildAdapter(settings.get()), s.staleAfterMs);
    flightState.resetSession();
  }
}

/** Only our own renderer may call IPC. */
function assertTrustedSender(e: IpcMainInvokeEvent): void {
  const url = e.senderFrame?.url ?? '';
  const ok = isDev
    ? url.startsWith(process.env['ELECTRON_RENDERER_URL'] as string)
    : url.startsWith('file://');
  if (!ok || e.sender !== win?.webContents) throw new Error('untrusted IPC sender');
}

function handle<T>(
  channel: string,
  fn: (e: IpcMainInvokeEvent, arg: unknown) => Promise<T> | T,
): void {
  ipcMain.handle(channel, async (e, arg: unknown) => {
    assertTrustedSender(e);
    return fn(e, arg);
  });
}

function registerIpc(): void {
  handle(IPC.getSettings, () => settings.get());
  handle(IPC.updateSettings, async (_e, patch) => {
    const before = settings.get();
    const next = settings.update(patch);
    const restart =
      before.source !== next.source ||
      before.host !== next.host ||
      before.port !== next.port ||
      before.staleAfterMs !== next.staleAfterMs ||
      before.replayPath !== next.replayPath ||
      before.replaySpeed !== next.replaySpeed ||
      before.mockSpeed !== next.mockSpeed;
    if (restart) await applySettings(next);
    return next;
  });
  handle(IPC.chooseReplayFile, async () => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, {
      title: 'Open telemetry recording',
      defaultPath: recordingsDir,
      filters: [{ name: 'Telemetry recordings', extensions: ['gz', 'ndjson'] }],
      properties: ['openFile'],
    });
    const path = r.canceled ? null : (r.filePaths[0] ?? null);
    if (path) {
      // Validate before accepting: recordings are untrusted input.
      readRecording(path);
    }
    return path;
  });
  handle(IPC.startRecording, () => {
    try {
      mkdirSync(recordingsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const path = join(recordingsDir, `telemetry-${stamp}.ndjson.gz`);
      telemetry.startRecording(path);
      return { path };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle(IPC.stopRecording, async () => ({ path: await telemetry.stopRecording() }));
  handle(IPC.openRecordingsFolder, async () => {
    mkdirSync(recordingsDir, { recursive: true });
    await shell.openPath(recordingsDir);
  });
  handle(IPC.navdataStatus, () => navdata.status());
  handle(IPC.navdataChooseRoot, async () => {
    if (!win) return navdata.status();
    const r = await dialog.showOpenDialog(win, {
      title: 'Select your X-Plane 12 folder',
      properties: ['openDirectory'],
    });
    const root = r.canceled ? null : (r.filePaths[0] ?? null);
    if (!root) return navdata.status();
    const invalid = checkXPlaneRoot(root);
    if (invalid) {
      await dialog.showMessageBox(win, {
        type: 'error',
        message: 'Not an X-Plane 12 folder',
        detail: invalid,
      });
      return navdata.status();
    }
    settings.update({ xplaneRoot: root });
    void navdata.load(root);
    return navdata.status();
  });
  handle(IPC.navdataReimport, () => {
    void navdata.load(settings.get().xplaneRoot, true);
    return navdata.status();
  });
  handle(IPC.navdataAirport, (_e, ident) => {
    const parsed = AirportIdentSchema.safeParse(ident);
    return parsed.success ? navdata.airportInfo(parsed.data) : null;
  });
  handle(IPC.mapFeatures, (_e, req) => {
    const r = MapFeaturesRequestSchema.safeParse(req);
    const repo = navdata.repository();
    if (!r.success || !repo) return null;
    const { zoom, ...box } = r.data;
    return mapNavFeatures(repo, box, zoom);
  });
  handle(IPC.mapPlan, () => flightState.planFeatures());
  handle(IPC.fsGet, () => ({ view: flightState.currentView(), recent: flightState.recent() }));
  handle(IPC.fpGet, () => flightPlans.get());
  handle(IPC.fpBuild, (_e, req) => flightPlans.build(req));
  handle(IPC.fpScenario, () =>
    flightPlans.build(FlightPlanRequestSchema.parse(scenarioFlightPlan)),
  );
  handle(IPC.fpImport, async () => {
    if (!win) return null;
    const root = settings.get().xplaneRoot;
    const r = await dialog.showOpenDialog(win, {
      title: 'Import X-Plane flight plan',
      ...(root ? { defaultPath: join(root, 'Output', 'FMS plans') } : {}),
      filters: [{ name: 'X-Plane flight plan', extensions: ['fms'] }],
      properties: ['openFile'],
    });
    const path = r.canceled ? null : (r.filePaths[0] ?? null);
    if (!path) return null;
    return flightPlans.importFms(path, flightPlans.get().request ?? DEFAULT_REQUEST);
  });
  handle(IPC.fpExport, async () => {
    const text = flightPlans.fms();
    const plan = flightPlans.get().plan;
    if (!win || !text || !plan) return { error: 'No valid flight plan to export' };
    const root = settings.get().xplaneRoot;
    const name = `${plan.departure}${plan.destination}.fms`;
    const r = await dialog.showSaveDialog(win, {
      title: 'Export flight plan for X-Plane',
      defaultPath: root ? join(root, 'Output', 'FMS plans', name) : name,
      filters: [{ name: 'X-Plane flight plan', extensions: ['fms'] }],
    });
    if (r.canceled || !r.filePath) return null;
    try {
      writeFileSync(r.filePath, text);
      return { path: r.filePath };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
}

/** Use the saved X-Plane folder, else auto-detect (and remember) one. */
async function loadNavData(): Promise<void> {
  let root = settings.get().xplaneRoot;
  if (!root) {
    root = detectXPlaneRoot();
    if (root) settings.update({ xplaneRoot: root });
  }
  await navdata.load(root);
}

function wirePushes(): void {
  navdata.changed.on((s) => {
    win?.webContents.send(IPC.navdataPush, s);
    if (s.state === 'ready') flightState.navdataChanged();
  });
  flightPlans.changed.on((plan) => flightState.setPlan(plan));
  telemetry.telemetry.on((t) => flightState.onTelemetry(t));
  flightState.view.on((v) => win?.webContents.send(IPC.fsView, v));
  flightState.events.on((e) => win?.webContents.send(IPC.fsEvent, e));
  flightState.mapPlan.on((p) => win?.webContents.send(IPC.mapPlanPush, p));
  telemetry.telemetry.on((t) => win?.webContents.send(IPC.telemetry, t));
  telemetry.status.on((s) => win?.webContents.send(IPC.status, s));
  let lastRaw = 0;
  telemetry.rawFrames.on((f) => {
    if (f.monoMs - lastRaw < 500) return; // dev panel: 2 Hz is plenty
    lastRaw = f.monoMs;
    const view: RawFrameView = {
      monoMs: f.monoMs,
      values: { ...f.values } as RawFrameView['values'],
    };
    win?.webContents.send(IPC.rawFrame, view);
  });
}

app.whenReady().then(async () => {
  registerIpc();
  wirePushes();
  flightState.setPlan(flightPlans.get().plan);
  createWindow();
  await applySettings(settings.get());
  void loadNavData();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  void telemetry.shutdown();
  void navdata.shutdown();
});

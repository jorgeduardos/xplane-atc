import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type RendererApi } from '../shared/ipc-contract';

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  // Block body: never hand a renderer return value back across the bridge.
  const listener = (_e: IpcRendererEvent, v: T): void => {
    cb(v);
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Narrow, typed surface. No generic invoke/send is exposed to the renderer.
const api: RendererApi = {
  getSettings: () => ipcRenderer.invoke(IPC.getSettings),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  chooseReplayFile: () => ipcRenderer.invoke(IPC.chooseReplayFile),
  startRecording: () => ipcRenderer.invoke(IPC.startRecording),
  stopRecording: () => ipcRenderer.invoke(IPC.stopRecording),
  openRecordingsFolder: () => ipcRenderer.invoke(IPC.openRecordingsFolder),
  onTelemetry: (cb) => subscribe(IPC.telemetry, cb),
  onStatus: (cb) => subscribe(IPC.status, cb),
  onRawFrame: (cb) => subscribe(IPC.rawFrame, cb),
  getNavDataStatus: () => ipcRenderer.invoke(IPC.navdataStatus),
  chooseXPlaneRoot: () => ipcRenderer.invoke(IPC.navdataChooseRoot),
  reimportNavData: () => ipcRenderer.invoke(IPC.navdataReimport),
  lookupAirport: (ident) => ipcRenderer.invoke(IPC.navdataAirport, ident),
  onNavDataStatus: (cb) => subscribe(IPC.navdataPush, cb),
  getFlightPlan: () => ipcRenderer.invoke(IPC.fpGet),
  buildFlightPlan: (req) => ipcRenderer.invoke(IPC.fpBuild, req),
  loadScenarioFlightPlan: () => ipcRenderer.invoke(IPC.fpScenario),
  importFms: () => ipcRenderer.invoke(IPC.fpImport),
  exportFms: () => ipcRenderer.invoke(IPC.fpExport),
  getFlightState: () => ipcRenderer.invoke(IPC.fsGet),
  onFlightState: (cb) => subscribe(IPC.fsView, cb),
  onFlightEvent: (cb) => subscribe(IPC.fsEvent, cb),
  getMapFeatures: (req) => ipcRenderer.invoke(IPC.mapFeatures, req),
  getMvaCharts: () => ipcRenderer.invoke(IPC.mvaList),
  importMvaCharts: () => ipcRenderer.invoke(IPC.mvaImport),
  removeMvaChart: (id) => ipcRenderer.invoke(IPC.mvaRemove, id),
  getMapPlan: () => ipcRenderer.invoke(IPC.mapPlan),
  onMapPlan: (cb) => subscribe(IPC.mapPlanPush, cb),
  getAiStatus: () => ipcRenderer.invoke(IPC.aiStatus),
  getAiSettings: () => ipcRenderer.invoke(IPC.aiSettingsGet),
  updateAiSettings: (patch) => ipcRenderer.invoke(IPC.aiSettingsUpdate, patch),
  setApiKey: (key) => ipcRenderer.invoke(IPC.aiKeySet, key),
  clearApiKey: () => ipcRenderer.invoke(IPC.aiKeyClear),
  aiConnect: () => ipcRenderer.invoke(IPC.aiConnect),
  atcReset: () => ipcRenderer.invoke(IPC.atcReset),
  aiDisconnect: () => ipcRenderer.invoke(IPC.aiDisconnect),
  aiSendText: (text) => ipcRenderer.invoke(IPC.aiSendText, text),
  getTranscript: () => ipcRenderer.invoke(IPC.aiTranscript),
  getUsage: () => ipcRenderer.invoke(IPC.aiUsage),
  aiPtt: (active) => ipcRenderer.send(IPC.aiPtt, active),
  aiAudio: (pcm16) => ipcRenderer.send(IPC.aiAudio, pcm16),
  aiPlayback: (p) => ipcRenderer.send(IPC.aiPlayback, p),
  onAiStatus: (cb) => subscribe(IPC.aiStatusPush, cb),
  onTranscript: (cb) => subscribe(IPC.aiTranscriptPush, cb),
  onAtcAudio: (cb) => subscribe(IPC.aiAudioPush, cb),
  onAiLog: (cb) => subscribe(IPC.aiLogPush, cb),
};

contextBridge.exposeInMainWorld('atc', api);

<script lang="ts">
  import CopyButton from './CopyButton.svelte';
  import { app } from '../state.svelte';
  import type { SimSource } from '../../../../shared/ipc';

  let host = $state('localhost');
  let port = $state(8086);
  let recError = $state<string | null>(null);
  let lastSaved = $state<string | null>(null);

  $effect(() => {
    if (app.settings) {
      host = app.settings.host;
      port = app.settings.port;
    }
  });

  async function setSource(source: SimSource): Promise<void> {
    if (source === 'replay' && !app.settings?.replayPath) {
      const path = await window.atc.chooseReplayFile();
      if (!path) return;
      await app.update({ replayPath: path, source });
      return;
    }
    await app.update({ source });
  }

  async function chooseReplay(): Promise<void> {
    const path = await window.atc.chooseReplayFile();
    if (path) await app.update({ replayPath: path, source: 'replay' });
  }

  async function toggleRecording(): Promise<void> {
    recError = null;
    if (app.status?.recording.active) {
      const r = await window.atc.stopRecording();
      lastSaved = r.path;
    } else {
      const r = await window.atc.startRecording();
      if ('error' in r) recError = r.error;
    }
  }

  const sources: { id: SimSource; label: string }[] = [
    { id: 'xplane-web', label: 'X-Plane' },
    { id: 'mock', label: 'Mock' },
    { id: 'replay', label: 'Replay' },
  ];
  const fileName = (p: string | null | undefined): string =>
    p ? (p.split(/[\\/]/).pop() ?? p) : '—';
</script>

<div class="space-y-4 text-sm">
  <section class="rounded-md border border-edge bg-panel p-3">
    <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
      Telemetry source
    </div>
    <div class="grid grid-cols-3 gap-1 rounded bg-panel-2 p-1">
      {#each sources as s (s.id)}
        <button
          class="rounded px-2 py-1 text-xs font-medium transition {app.settings?.source === s.id
            ? 'bg-info/20 text-info'
            : 'text-dim hover:text-ink'}"
          onclick={() => setSource(s.id)}
        >
          {s.label}
        </button>
      {/each}
    </div>

    {#if app.settings?.source === 'xplane-web'}
      <div class="mt-3 grid grid-cols-[1fr_5rem] gap-2">
        <label class="text-xs text-dim">
          Host
          <input
            class="mt-1 w-full rounded border border-edge bg-panel-2 px-2 py-1 text-ink"
            bind:value={host}
          />
        </label>
        <label class="text-xs text-dim">
          Port
          <input
            class="num mt-1 w-full rounded border border-edge bg-panel-2 px-2 py-1 text-ink"
            type="number"
            bind:value={port}
          />
        </label>
      </div>
      <button
        class="mt-2 rounded border border-edge px-2 py-1 text-xs text-dim hover:text-ink"
        onclick={() => app.update({ host, port: Number(port) })}
      >
        Apply &amp; reconnect
      </button>
    {:else if app.settings?.source === 'replay'}
      <div class="mt-3 text-xs text-dim">
        File: <span class="text-ink">{fileName(app.settings.replayPath)}</span>
      </div>
      <div class="mt-2 flex items-center gap-2">
        <button
          class="rounded border border-edge px-2 py-1 text-xs text-dim hover:text-ink"
          onclick={chooseReplay}
        >
          Choose…
        </button>
        <select
          class="rounded border border-edge bg-panel-2 px-2 py-1 text-xs"
          value={app.settings.replaySpeed}
          onchange={(e) => app.update({ replaySpeed: Number(e.currentTarget.value) })}
        >
          {#each [0.5, 1, 2, 4, 8] as sp (sp)}<option value={sp}>{sp}×</option>{/each}
        </select>
      </div>
    {:else if app.settings?.source === 'mock'}
      <p class="mt-3 text-xs text-dim">
        Scripted kinematics from <span class="text-ink">fixtures/scenarios</span>. Not real
        simulator data.
      </p>
      <select
        class="mt-2 rounded border border-edge bg-panel-2 px-2 py-1 text-xs"
        value={app.settings.mockScenario}
        onchange={(e) =>
          app.update({
            mockScenario: e.currentTarget.value as 'kdwh-departure' | 'kdwh-kgls-rnav14',
          })}
      >
        <option value="kdwh-departure">KDWH 17R departure</option>
        <option value="kdwh-kgls-rnav14">KDWH → KGLS RNAV 14 (full flight)</option>
      </select>
      <select
        class="mt-2 rounded border border-edge bg-panel-2 px-2 py-1 text-xs"
        value={app.settings.mockSpeed}
        onchange={(e) => app.update({ mockSpeed: Number(e.currentTarget.value) })}
      >
        {#each [1, 2, 4, 8] as sp (sp)}<option value={sp}>{sp}×</option>{/each}
      </select>
    {/if}
  </section>

  <section class="rounded-md border border-edge bg-panel p-3">
    <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">Recording</div>
    <div class="flex gap-2">
      <button
        class="rounded px-3 py-1 text-xs font-semibold {app.status?.recording.active
          ? 'bg-bad/20 text-bad'
          : 'bg-panel-2 text-ink hover:bg-edge'}"
        onclick={toggleRecording}
      >
        {app.status?.recording.active ? 'Stop recording' : 'Start recording'}
      </button>
      <button
        class="rounded border border-edge px-2 py-1 text-xs text-dim hover:text-ink"
        onclick={() => window.atc.openRecordingsFolder()}
      >
        Open folder
      </button>
    </div>
    {#if recError}<p class="mt-2 text-xs text-bad">{recError}</p>{/if}
    {#if lastSaved && !app.status?.recording.active}<p class="mt-2 truncate text-xs text-dim">
        Saved {fileName(lastSaved)}
      </p>{/if}
  </section>

  {#if app.status}
    <section class="rounded-md border border-edge bg-panel p-3 text-xs">
      <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
        Diagnostics
      </div>
      <dl class="num grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt class="text-dim">frames</dt>
        <dd>{app.status.framesReceived}</dd>
        <dt class="text-dim">rate</dt>
        <dd>{app.status.frameRateHz} Hz</dd>
        <dt class="text-dim">datarefs</dt>
        <dd>{app.status.resolvedCount} resolved</dd>
        <dt class="text-dim">reconnects</dt>
        <dd>{app.status.reconnects}</dd>
      </dl>
      {#if app.status.missing.length}
        <div class="mt-2 text-warn">Missing ({app.status.missing.length}):</div>
        <ul class="num mt-1 max-h-28 overflow-auto text-[11px] text-dim">
          {#each app.status.missing as m (m)}<li>{m}</li>{/each}
        </ul>
      {/if}
      {#if app.status.typeMismatches.length}
        <div class="mt-2 text-warn">Type mismatches:</div>
        <ul class="num mt-1 text-[11px] text-dim">
          {#each app.status.typeMismatches as m (m)}<li>{m}</li>{/each}
        </ul>
      {/if}
      {#if app.status.lastError}
        <div class="mt-2 flex items-start gap-2">
          <p class="flex-1 break-words text-bad">{app.status.lastError}</p>
          <CopyButton text={app.status.lastError} />
        </div>
      {/if}
    </section>
  {/if}
</div>

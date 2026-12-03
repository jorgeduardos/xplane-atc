<script lang="ts">
  import { app } from '../state.svelte';
  import { phaseLabel } from '../format';
  import { comms } from '../comms.svelte';

  const sourceLabel = { 'xplane-web': 'X-Plane', mock: 'MOCK SIM', replay: 'REPLAY' } as const;

  const sim = $derived.by(() => {
    const s = app.status;
    const t = app.telemetry;
    if (!s) return { tone: 'bad', text: 'No simulator' };
    switch (s.state.kind) {
      case 'disconnected':
        return {
          tone: 'bad',
          text: `Disconnected${s.state.reason ? ` · ${s.state.reason}` : ''}${
            s.state.retryInMs ? ` · retry ${(s.state.retryInMs / 1000).toFixed(1)}s` : ''
          }`,
        };
      case 'connecting':
        return { tone: 'warn', text: 'Connecting…' };
      case 'connected-no-flight':
        return {
          tone: 'warn',
          text: `Connected (X-Plane ${s.state.simVersion ?? '?'}) · no flight loaded`,
        };
      case 'resolving':
        return { tone: 'warn', text: 'Resolving datarefs…' };
      case 'streaming': {
        if (s.invalidReason) return { tone: 'bad', text: s.invalidReason };
        if (t?.quality.paused) return { tone: 'warn', text: 'Simulator paused' };
        if (t?.quality.stale)
          return { tone: 'bad', text: `Telemetry stale (${(t.quality.ageMs / 1000).toFixed(1)}s)` };
        return {
          tone: 'ok',
          text: `Streaming · ${s.frameRateHz.toFixed(1)} Hz${s.state.simVersion ? ` · ${s.state.simVersion}` : ''} · API ${s.state.apiVersion}`,
        };
      }
    }
  });

  const dot = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad' } as Record<string, string>;
</script>

<header class="flex items-center gap-4 border-b border-edge bg-panel px-4 py-2 text-sm">
  <div class="font-semibold tracking-wide">X-PLANE ATC</div>
  {#if app.status}
    <span
      class="rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wider {app.status.source ===
      'xplane-web'
        ? 'bg-info/15 text-info'
        : 'bg-warn/20 text-warn'}"
    >
      {sourceLabel[app.status.source]}
    </span>
  {/if}
  <div class="flex items-center gap-2">
    <span class="h-2.5 w-2.5 rounded-full {dot[sim.tone]}"></span>
    <span class="text-ink/90">{sim.text}</span>
  </div>
  {#if app.flight?.phase}
    <span class="rounded bg-panel-2 px-2 py-0.5 text-xs text-ink" title="Inferred flight phase">
      {phaseLabel(app.flight.phase)}
    </span>
  {/if}
  <div class="ml-auto flex items-center gap-4 text-xs text-dim">
    {#if app.status?.recording.active}
      <span class="flex items-center gap-1.5 text-bad">
        <span class="h-2 w-2 animate-pulse rounded-full bg-bad"></span>REC {app.status.recording
          .lines}
      </span>
    {/if}
    <span class="flex items-center gap-1.5">
      PTT
      <span
        class="h-2.5 w-2.5 rounded-full {comms.keyed
          ? 'bg-bad'
          : app.status?.ptt.active
            ? 'bg-ok'
            : 'bg-edge'}"
      ></span>
    </span>
    <span
      class={comms.status?.budget.level === 'blocked'
        ? 'text-bad'
        : comms.status?.conn.kind === 'ready'
          ? 'text-ok'
          : comms.status?.conn.kind === 'error'
            ? 'text-bad'
            : ''}
    >
      AI: {!comms.status || comms.status.provider === 'off'
        ? 'off'
        : comms.status.budget.level === 'blocked'
          ? 'budget reached'
          : `${comms.status.provider === 'mock' ? 'mock' : comms.status.model} · ${comms.status.conn.kind}`}
    </span>
  </div>
</header>

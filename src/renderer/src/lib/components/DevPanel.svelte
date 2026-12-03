<script lang="ts">
  import { app } from '../state.svelte';
  import EventLog from './EventLog.svelte';

  const rawJson = $derived(app.raw ? JSON.stringify(app.raw.values, null, 2) : 'no frames yet');
  const normJson = $derived(
    app.telemetry ? JSON.stringify(app.telemetry, null, 2) : 'no telemetry yet',
  );
</script>

<div class="grid h-full grid-cols-3 gap-3">
  <EventLog />
  <section class="flex min-h-0 flex-col rounded-md border border-edge bg-panel">
    <div
      class="border-b border-edge px-3 py-1.5 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase"
    >
      Raw frame (sim units, 2 Hz)
    </div>
    <pre
      class="num min-h-0 flex-1 overflow-auto p-3 text-[11px] leading-snug text-ink/80 select-text">{rawJson}</pre>
  </section>
  <section class="flex min-h-0 flex-col rounded-md border border-edge bg-panel">
    <div
      class="border-b border-edge px-3 py-1.5 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase"
    >
      Normalized telemetry
    </div>
    <pre
      class="num min-h-0 flex-1 overflow-auto p-3 text-[11px] leading-snug text-ink/80 select-text">{normJson}</pre>
  </section>
</div>

<script lang="ts">
  import type { AnyFlightEvent } from '../../../../shared/ipc';
  import { app } from '../state.svelte';

  const tone = (e: AnyFlightEvent): string =>
    e.priority <= 1 ? 'text-bad' : e.priority === 2 ? 'text-warn' : 'text-ink/80';
  const clock = (ms: number): string => {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const detail = (e: AnyFlightEvent): string =>
    Object.entries(e.payload)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
</script>

<section class="flex min-h-0 flex-col rounded-md border border-edge bg-panel">
  <div
    class="border-b border-edge px-3 py-1.5 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase"
  >
    Flight events (sim time, newest first)
  </div>
  <ol class="num min-h-0 flex-1 overflow-auto p-2 text-[11px] leading-snug select-text">
    {#each app.events as e (e.id + e.at.simMs)}
      <li class="flex gap-2 {tone(e)}">
        <span class="text-dim">{clock(e.at.simMs)}</span>
        <span class="w-44 shrink-0">{e.type}</span>
        <span class="truncate text-dim">{detail(e)}</span>
      </li>
    {:else}
      <li class="text-dim">none yet</li>
    {/each}
  </ol>
</section>

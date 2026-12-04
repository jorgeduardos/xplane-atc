<script lang="ts">
  import { onMount } from 'svelte';
  import type { MvaChartView } from '../../../../shared/ipc-contract';

  // FAA MVA charts are not distributed with the app (D-008): the user downloads
  // the AIXM XML from the FAA MVA/MIA page and imports it here.
  const STALE_DAYS = 365;
  let charts = $state<MvaChartView[]>([]);
  let errors = $state<string[]>([]);
  let busy = $state(false);

  const days = (ms: number): number => Math.floor((Date.now() - ms) / 86_400_000);

  onMount(async () => {
    charts = await window.atc.getMvaCharts();
  });

  async function importCharts(): Promise<void> {
    busy = true;
    try {
      const r = await window.atc.importMvaCharts();
      charts = r.charts;
      errors = r.errors;
    } finally {
      busy = false;
    }
  }
  async function remove(id: string): Promise<void> {
    charts = await window.atc.removeMvaChart(id);
  }
</script>

<section class="rounded-md border border-edge bg-panel p-3 text-xs">
  <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
    Minimum vectoring altitudes
  </div>
  {#if !charts.length}
    <p class="text-dim">
      No MVA charts imported. Download your area's MVA charts (AIXM XML) from the FAA MVA/MIA page
      and import them. Without them ATC never gives vectors.
    </p>
  {:else}
    <ul class="space-y-1">
      {#each charts as c (c.id)}
        <li class="flex items-baseline gap-2">
          <span class="text-ink">{c.label}</span>
          <span class="text-dim" title={c.sourceFile}>
            {c.version ?? 'no version'} · {c.sectors} sectors · imported {days(c.importedAtMs)} d ago
          </span>
          <button class="ml-auto text-dim hover:text-bad" onclick={() => remove(c.id)}>
            remove
          </button>
        </li>
        {#if days(c.importedAtMs) > STALE_DAYS}
          <li class="text-warn">
            {c.label} was imported over a year ago. The FAA revises MVA charts without a fixed cycle;
            check for a newer version.
          </li>
        {/if}
      {/each}
    </ul>
    <p class="mt-2 text-dim">
      Where charts overlap, the highest value is used. Not for real-world navigation.
    </p>
  {/if}
  {#each errors as e, i (i)}<p class="mt-1 break-words text-bad">{e}</p>{/each}
  <button
    class="mt-3 rounded border border-edge px-2 py-1 text-dim hover:text-ink disabled:opacity-40"
    onclick={importCharts}
    disabled={busy}
  >
    Import MVA charts…
  </button>
</section>

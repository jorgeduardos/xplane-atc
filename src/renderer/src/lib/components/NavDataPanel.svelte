<script lang="ts">
  import { app } from '../state.svelte';
  import { airacAgeCycles } from '../format';

  const nd = $derived(app.navdata);
  const age = $derived(nd?.cycle ? airacAgeCycles(nd.cycle) : null);
  const total = $derived(nd?.datasets.reduce((s, d) => s + d.rows, 0) ?? 0);
  const rejected = $derived(nd?.datasets.reduce((s, d) => s + d.rejected, 0) ?? 0);
  const short = (p: string | null): string =>
    p ? (p.split(/[\\/]/).filter(Boolean).slice(-2).join('/') ?? p) : '—';

  async function choose(): Promise<void> {
    app.navdata = await window.atc.chooseXPlaneRoot();
  }
  async function reimport(): Promise<void> {
    app.navdata = await window.atc.reimportNavData();
  }
</script>

<section class="rounded-md border border-edge bg-panel p-3 text-xs">
  <div
    class="mb-2 flex items-center text-[10px] font-semibold tracking-[0.14em] text-dim uppercase"
  >
    Navigation data
    {#if nd?.state === 'ready'}<span class="ml-auto text-ok normal-case tracking-normal">
        ready
      </span>
    {:else if nd?.state === 'importing'}<span class="ml-auto text-info normal-case tracking-normal">
        importing…
      </span>
    {:else if nd?.state === 'error'}<span class="ml-auto text-bad normal-case tracking-normal">
        error
      </span>
    {:else}<span class="ml-auto text-warn normal-case tracking-normal">not set up</span>{/if}
  </div>

  {#if !nd || nd.state === 'no-root'}
    <p class="text-dim">
      X-Plane 12 was not found automatically. Select its folder to import airports, fixes and
      procedures from your installed data.
    </p>
  {:else}
    <dl class="num grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      <dt class="text-dim">folder</dt>
      <dd class="truncate" title={nd.root ?? ''}>{short(nd.root)}</dd>
      <dt class="text-dim">AIRAC</dt>
      <dd class={nd.cycle ? 'text-ink' : 'text-dim'}>
        {nd.cycle ?? '—'}{nd.usingCustomData ? ' (Custom Data)' : ' (X-Plane default)'}
      </dd>
      {#if nd.state === 'importing'}
        <dt class="text-dim">step</dt>
        <dd>
          {nd.progress?.dataset ?? 'starting'}{nd.progress?.rows ? ` · ${nd.progress.rows}` : ''}
        </dd>
      {:else if nd.state === 'ready'}
        <dt class="text-dim">records</dt>
        <dd>{total.toLocaleString()}{rejected ? ` (${rejected} rejected)` : ''}</dd>
      {/if}
    </dl>
    {#if nd.state === 'error'}<p class="mt-2 break-words text-bad">{nd.error}</p>{/if}
    {#if nd.state === 'ready' && age !== null && age > 1}
      <p class="mt-2 text-warn">
        Cycle {nd.cycle} is about {age} cycles old. Procedures may differ from current charts; the app
        uses what your simulator's GPS uses.
      </p>
    {/if}
  {/if}

  <div class="mt-3 flex gap-2">
    <button
      class="rounded border border-edge px-2 py-1 text-dim hover:text-ink"
      onclick={choose}
      disabled={nd?.state === 'importing'}
    >
      {nd?.root ? 'Change folder…' : 'Select X-Plane folder…'}
    </button>
    {#if nd?.root}
      <button
        class="rounded border border-edge px-2 py-1 text-dim hover:text-ink disabled:opacity-40"
        onclick={reimport}
        disabled={nd.state === 'importing'}
      >
        Re-import
      </button>
    {/if}
  </div>
</section>

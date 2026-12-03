<script lang="ts">
  import { app } from '../state.svelte';
  import { phaseLabel } from '../format';

  const f = $derived(app.flight);
</script>

<section class="rounded-md border border-edge bg-panel p-3 text-xs">
  <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
    Flight state
  </div>
  <dl class="num grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
    <dt class="text-dim">phase</dt>
    <dd class="text-ink">{phaseLabel(f?.phase ?? null)}</dd>
    <dt class="text-dim">next waypoint</dt>
    <dd>{f?.nextWaypoint ?? '—'}</dd>
    <dt class="text-dim">approach</dt>
    <dd>{f?.approach ?? '—'}{f?.nextApproachFix ? ` · next ${f.nextApproachFix}` : ''}</dd>
    <dt class="text-dim">to destination</dt>
    <dd>{f?.distDestNm != null ? `${f.distDestNm.toFixed(1)} nm` : '—'}</dd>
    <dt class="text-dim">runway</dt>
    <dd>{f?.runway ?? '—'}</dd>
  </dl>
  {#if f?.contextIssues.length}
    <ul class="mt-2 list-disc pl-4 text-warn">
      {#each f.contextIssues as i (i)}<li>{i}</li>{/each}
    </ul>
  {/if}
  {#if !app.events.length}<p class="mt-2 text-dim">No flight events yet.</p>{/if}
</section>

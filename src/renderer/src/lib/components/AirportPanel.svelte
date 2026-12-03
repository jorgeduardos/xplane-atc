<script lang="ts">
  import type { AirportInfoView } from '../../../../shared/ipc';
  import { app } from '../state.svelte';
  import { formatFreqKhz } from '../format';

  let query = $state('');
  let info = $state<AirportInfoView | null>(null);
  let notFound = $state<string | null>(null);

  async function lookup(e?: Event): Promise<void> {
    e?.preventDefault();
    const q = query.trim();
    if (!q) return;
    info = await window.atc.lookupAirport(q);
    notFound = info ? null : q.toUpperCase();
  }

  const KIND_LABEL: Record<string, string> = {
    atis: 'ATIS',
    unicom: 'CTAF/UNICOM',
    delivery: 'Clearance',
    ground: 'Ground',
    tower: 'Tower',
    approach: 'Approach',
    departure: 'Departure',
  };
  const ORDER = ['atis', 'delivery', 'ground', 'tower', 'unicom', 'approach', 'departure'];
  const freqs = $derived(
    info ? [...info.frequencies].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)) : [],
  );
</script>

<div class="space-y-4 text-sm">
  <form class="flex gap-2" onsubmit={lookup}>
    <input
      class="num w-40 rounded border border-edge bg-panel-2 px-2 py-1 uppercase"
      placeholder="ICAO, e.g. KDWH"
      maxlength="7"
      bind:value={query}
    />
    <button
      class="rounded border border-edge px-3 py-1 text-xs text-dim hover:text-ink disabled:opacity-40"
      disabled={app.navdata?.state !== 'ready'}
    >
      Look up
    </button>
    {#if app.navdata?.state !== 'ready'}
      <span class="self-center text-xs text-dim">Navigation data not ready.</span>
    {/if}
  </form>

  {#if notFound}
    <p class="text-xs text-warn">{notFound}: not in the installed navigation data.</p>
  {/if}

  {#if info}
    <section class="rounded-md border border-edge bg-panel p-4">
      <div class="flex items-baseline gap-3">
        <h2 class="num text-xl font-semibold">{info.icao}</h2>
        <span class="text-dim">{info.name}</span>
        <span class="ml-auto text-[10px] text-dim uppercase">
          {info.source} · AIRAC {info.cycle ?? '—'}
        </span>
      </div>
      <dl class="num mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        <dt class="text-dim">elevation</dt>
        <dd>
          {#if info.navElevationFt !== null}
            {Math.round(info.navElevationFt)} ft
            {#if Math.round(info.navElevationFt) !== Math.round(info.elevationFt)}
              <span
                class="text-warn"
                title="apt.dat (scenery) and earth_aptmeta.dat (ARINC) disagree; ATC uses ARINC"
              >
                (scenery: {Math.round(info.elevationFt)} ft)
              </span>
            {/if}
          {:else}
            {Math.round(info.elevationFt)} ft <span class="text-dim">(scenery)</span>
          {/if}
        </dd>
        <dt class="text-dim">position</dt>
        <dd>{info.lat.toFixed(5)}, {info.lon.toFixed(5)}</dd>
        <dt class="text-dim">transition alt/level</dt>
        <dd>
          {info.transitionAltFt !== null
            ? `${info.transitionAltFt} ft`
            : 'unavailable'}{info.transitionLevelFl !== null
            ? ` · FL${info.transitionLevelFl}`
            : ''}
        </dd>
      </dl>
    </section>

    <div class="grid grid-cols-2 gap-4">
      <section class="rounded-md border border-edge bg-panel p-3">
        <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
          Frequencies
        </div>
        {#if freqs.length === 0}<p class="text-xs text-dim">None in navdata.</p>{/if}
        <table class="num w-full text-xs">
          <tbody>
            {#each freqs as f (f.kind + f.khz + f.name)}
              <tr>
                <td class="py-0.5 text-dim">{KIND_LABEL[f.kind] ?? f.kind}</td>
                <td class="py-0.5">{formatFreqKhz(f.khz)}</td>
                <td class="py-0.5 text-dim">{f.name}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </section>

      <section class="rounded-md border border-edge bg-panel p-3">
        <div class="mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
          Runways
        </div>
        <table class="num w-full text-xs">
          <tbody>
            {#each info.runways as r, i (i)}
              <tr>
                <td class="py-0.5">{r.ends.map((e) => e.ident).join('/')}</td>
                <td class="py-0.5 text-dim">
                  {Math.round(r.lengthFt)} × {Math.round(r.widthFt)} ft
                </td>
                <td class="py-0.5 text-dim">
                  {r.ends
                    .map((e) => `${e.headingTrueDeg.toFixed(0).padStart(3, '0')}°T`)
                    .join(' / ')}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        <div class="mt-3 mb-1 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
          Approaches (CIFP)
        </div>
        {#if info.approaches.length === 0}<p class="text-xs text-dim">None in navdata.</p>{/if}
        <ul class="text-xs">
          {#each info.approaches as a (a.ident)}
            <li><span class="num text-dim">{a.ident}</span> {a.name}</li>
          {/each}
        </ul>
      </section>
    </div>
  {/if}
</div>

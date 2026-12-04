<script lang="ts">
  import { onMount } from 'svelte';
  import type { FlightPlanRequest, FlightPlanState } from '../../../../shared/ipc';
  import { app } from '../state.svelte';

  type Form = {
    callsign: string;
    aircraftIcao: string;
    flightRules: 'IFR' | 'VFR';
    departure: string;
    departureRunway: string;
    sid: string;
    sidTrans: string;
    destination: string;
    arrivalRunway: string;
    star: string;
    starTrans: string;
    approach: string;
    approachTrans: string;
    alternate: string;
    cruiseAltFt: number;
    cruiseTasKt: string;
    routeText: string;
    remarks: string;
  };

  let form = $state<Form>(toForm(null));
  let st = $state<FlightPlanState | null>(null);
  let busy = $state(false);
  let exported = $state<string | null>(null);

  function toForm(r: FlightPlanRequest | null): Form {
    return {
      callsign: r?.callsign ?? '',
      aircraftIcao: r?.aircraftIcao ?? '',
      flightRules: r?.flightRules ?? 'IFR',
      departure: r?.departure ?? '',
      departureRunway: r?.departureRunway ?? '',
      sid: r?.sid?.ident ?? '',
      sidTrans: r?.sid?.transition ?? '',
      destination: r?.destination ?? '',
      arrivalRunway: r?.arrivalRunway ?? '',
      star: r?.star?.ident ?? '',
      starTrans: r?.star?.transition ?? '',
      approach: r?.approach?.ident ?? '',
      approachTrans: r?.approach?.transition ?? '',
      alternate: r?.alternate ?? '',
      cruiseAltFt: r?.cruiseAltFt ?? 3000,
      cruiseTasKt: r?.cruiseTasKt != null ? String(r.cruiseTasKt) : '',
      routeText: r?.routeText ?? '',
      remarks: r?.remarks ?? '',
    };
  }
  const opt = (s: string): string | null => (s.trim() ? s.trim().toUpperCase() : null);
  const proc = (id: string, tr: string) =>
    opt(id) ? { ident: opt(id) as string, transition: opt(tr) } : null;
  function toRequest(f: Form): FlightPlanRequest {
    return {
      callsign: f.callsign.trim().toUpperCase(),
      aircraftIcao: f.aircraftIcao.trim().toUpperCase(),
      flightRules: f.flightRules,
      departure: f.departure.trim().toUpperCase(),
      departureRunway: opt(f.departureRunway),
      sid: proc(f.sid, f.sidTrans),
      destination: f.destination.trim().toUpperCase(),
      arrivalRunway: opt(f.arrivalRunway),
      star: proc(f.star, f.starTrans),
      approach: proc(f.approach, f.approachTrans),
      alternate: opt(f.alternate),
      cruiseAltFt: Number(f.cruiseAltFt),
      cruiseTasKt: f.cruiseTasKt.trim() ? Number(f.cruiseTasKt) : null,
      routeText: f.routeText.trim().toUpperCase(),
      remarks: f.remarks.trim(),
    };
  }

  function apply(s: FlightPlanState | null): void {
    if (!s) return;
    st = s;
    if (s.request) form = toForm(s.request);
    exported = null;
  }

  onMount(() => {
    void window.atc.getFlightPlan().then((s) => {
      apply(s);
      // Prefill identity from the sim when the form is empty (sim values, not invented).
      if (!s.request && app.telemetry) {
        form.callsign = app.telemetry.aircraft.tailNumber ?? '';
        form.aircraftIcao = app.telemetry.aircraft.icaoType ?? '';
      }
    });
  });

  async function run(fn: () => Promise<FlightPlanState | null>): Promise<void> {
    busy = true;
    try {
      apply(await fn());
    } finally {
      busy = false;
    }
  }
  async function exportFms(): Promise<void> {
    const r = await window.atc.exportFms();
    exported = r ? ('path' in r ? `Saved ${r.path}` : r.error) : null;
  }

  const ready = $derived(app.navdata?.state === 'ready');
  const plan = $derived(st?.plan ?? null);
  const base = 'mt-1 w-full rounded border border-edge bg-panel-2 px-2 py-1 text-ink';
  const input = `${base} num uppercase`;
  const label = 'text-[11px] text-dim';
</script>

<div class="space-y-4 text-sm">
  <div class="flex flex-wrap gap-2">
    <button
      class="rounded bg-info/20 px-3 py-1 text-xs font-semibold text-info disabled:opacity-40"
      disabled={!ready || busy}
      onclick={() => run(() => window.atc.buildFlightPlan(toRequest(form)))}
    >
      Validate &amp; save
    </button>
    <button
      class="rounded border border-edge px-3 py-1 text-xs text-dim hover:text-ink disabled:opacity-40"
      disabled={!ready || busy}
      onclick={() => run(() => window.atc.importFms())}
    >
      Import .fms…
    </button>
    <button
      class="rounded border border-edge px-3 py-1 text-xs text-dim hover:text-ink disabled:opacity-40"
      disabled={!plan || busy}
      onclick={exportFms}
    >
      Export .fms…
    </button>
    <button
      class="ml-auto rounded border border-edge px-3 py-1 text-xs text-dim hover:text-ink disabled:opacity-40"
      disabled={!ready || busy}
      onclick={() => run(() => window.atc.loadScenarioFlightPlan())}
    >
      Load test scenario
    </button>
  </div>
  {#if !ready}<p class="text-xs text-warn">
      Navigation data is not ready; plans can't be validated yet.
    </p>{/if}
  {#if exported}<p class="truncate text-xs text-dim">{exported}</p>{/if}

  <section class="grid grid-cols-6 gap-3 rounded-md border border-edge bg-panel p-3">
    <label class={label}>
      Callsign<input class={input} bind:value={form.callsign} maxlength="10" />
    </label>
    <label class={label}>
      Aircraft<input class={input} bind:value={form.aircraftIcao} maxlength="10" />
    </label>
    <label class={label}>
      Rules<select class={input} bind:value={form.flightRules}>
        <option>IFR</option><option>VFR</option>
      </select>
    </label>
    <label class={label}>
      Cruise alt (ft)<input class={input} type="number" step="500" bind:value={form.cruiseAltFt} />
    </label>
    <label class={label}>
      TAS (kt)<input class={input} bind:value={form.cruiseTasKt} maxlength="3" />
    </label>
    <label class={label}>
      Alternate<input class={input} bind:value={form.alternate} maxlength="7" />
    </label>

    <label class={label}>
      Departure<input class={input} bind:value={form.departure} maxlength="7" />
    </label>
    <label class={label}>
      Dep runway<input class={input} bind:value={form.departureRunway} maxlength="4" />
    </label>
    <label class={label}>SID<input class={input} bind:value={form.sid} maxlength="12" /></label>
    <label class={label}>
      SID trans<input class={input} bind:value={form.sidTrans} maxlength="12" />
    </label>
    <div class="col-span-2"></div>

    <label class={label}>
      Destination<input class={input} bind:value={form.destination} maxlength="7" />
    </label>
    <label class={label}>
      Arr runway<input class={input} bind:value={form.arrivalRunway} maxlength="4" />
    </label>
    <label class={label}>STAR<input class={input} bind:value={form.star} maxlength="12" /></label>
    <label class={label}>
      STAR trans<input class={input} bind:value={form.starTrans} maxlength="12" />
    </label>
    <label class={label}>
      Approach<input
        class={input}
        bind:value={form.approach}
        maxlength="24"
        placeholder="R17 or RNAV 17"
      />
    </label>
    <label class={label}>
      Appr trans<input class={input} bind:value={form.approachTrans} maxlength="12" />
    </label>

    <label class="{label} col-span-6">
      Route<input class={input} bind:value={form.routeText} placeholder="e.g. DCT FIX1 V20 FIX2" />
    </label>
    <label class="{label} col-span-6">
      Remarks<input class={base} bind:value={form.remarks} maxlength="500" />
    </label>
  </section>

  {#if st?.issues.length}
    <section class="rounded-md border border-bad/40 bg-bad/10 p-3 text-xs">
      <div class="mb-1 font-semibold text-bad">Not saved: fix these</div>
      <ul class="list-disc pl-4">
        {#each st.issues as i (i)}<li>{i}</li>{/each}
      </ul>
    </section>
  {/if}
  {#if st?.warnings.length}
    <section class="rounded-md border border-warn/40 bg-warn/10 p-3 text-xs">
      <ul class="list-disc pl-4 text-warn">
        {#each st.warnings as w (w)}<li>{w}</li>{/each}
      </ul>
    </section>
  {/if}

  {#if plan}
    <section class="rounded-md border border-edge bg-panel p-3">
      <div class="mb-2 flex text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">
        Active plan · {plan.callsign} · {plan.departure} → {plan.destination}
        <span class="ml-auto normal-case tracking-normal">AIRAC {plan.cycle ?? '—'}</span>
      </div>
      <table class="num w-full text-xs">
        <thead class="text-left text-dim">
          <tr>
            <th class="py-1">#</th><th>Ident</th><th>Type</th><th>Via</th><th>Lat</th><th>Lon</th>
          </tr>
        </thead>
        <tbody>
          {#each plan.waypoints as w, i (i)}
            <tr class="border-t border-edge/50">
              <td class="py-0.5 text-dim">{i + 1}</td>
              <td>{w.ident}</td>
              <td class="text-dim">{w.kind === 'navaid' ? (w.navaidType ?? 'navaid') : w.kind}</td>
              <td class="text-dim">{w.via}</td>
              <td>{w.lat.toFixed(5)}</td>
              <td>{w.lon.toFixed(5)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <p class="mt-2 text-xs text-dim">
        {plan.sid
          ? `SID ${plan.sid.ident}${plan.sid.transition ? '.' + plan.sid.transition : ''} · `
          : ''}
        {plan.star
          ? `STAR ${plan.star.ident}${plan.star.transition ? '.' + plan.star.transition : ''} · `
          : ''}
        {plan.approach
          ? `Approach ${plan.approach.ident}${plan.approach.transition ? ' via ' + plan.approach.transition : ''}`
          : 'No approach'} · cruise {plan.cruiseAltFt} ft
      </p>
    </section>
  {/if}
</div>

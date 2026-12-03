<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from './lib/state.svelte';
  import StatusBar from './lib/components/StatusBar.svelte';
  import TelemetryPanel from './lib/components/TelemetryPanel.svelte';
  import SourcePanel from './lib/components/SourcePanel.svelte';
  import DevPanel from './lib/components/DevPanel.svelte';
  import NavDataPanel from './lib/components/NavDataPanel.svelte';
  import AirportPanel from './lib/components/AirportPanel.svelte';
  import FlightPlanPanel from './lib/components/FlightPlanPanel.svelte';
  import FlightStateCard from './lib/components/FlightStateCard.svelte';
  import MapPanel from './lib/components/MapPanel.svelte';

  let tab = $state<'dashboard' | 'map' | 'plan' | 'airport' | 'developer'>('dashboard');
  onMount(() => app.init());
</script>

<div class="flex h-full flex-col">
  <StatusBar />
  <nav class="flex gap-1 border-b border-edge bg-panel px-3 text-xs">
    {#each [['dashboard', 'Dashboard'], ['map', 'Map'], ['plan', 'Flight plan'], ['airport', 'Airport'], ['developer', 'Developer']] as [id, label] (id)}
      <button
        class="border-b-2 px-3 py-2 font-medium {tab === id
          ? 'border-info text-ink'
          : 'border-transparent text-dim hover:text-ink'}"
        onclick={() => (tab = id as typeof tab)}
      >
        {label}
      </button>
    {/each}
    <span class="ml-auto self-center text-[10px] tracking-wider text-dim uppercase">
      Simulation only, not for real-world navigation
    </span>
  </nav>
  <main class="grid min-h-0 flex-1 grid-cols-[1fr_300px] gap-4 p-4">
    <div class="min-h-0 overflow-auto">
      {#if tab === 'dashboard'}
        <TelemetryPanel />
      {:else if tab === 'map'}
        <MapPanel />
      {:else if tab === 'plan'}
        <FlightPlanPanel />
      {:else if tab === 'airport'}
        <AirportPanel />
      {:else}
        <DevPanel />
      {/if}
    </div>
    <aside class="min-h-0 space-y-4 overflow-auto">
      <FlightStateCard /><SourcePanel /><NavDataPanel />
    </aside>
  </main>
</div>

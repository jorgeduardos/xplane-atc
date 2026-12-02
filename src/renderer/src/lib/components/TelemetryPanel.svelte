<script lang="ts">
  import Tile from './Tile.svelte';
  import { app } from '../state.svelte';
  import { fixed, freqKhz, heading, latLon, signed, thousands, zulu, dash } from '../format';

  const t = $derived(app.telemetry);
  const degraded = $derived(!!t && (t.quality.stale || t.quality.paused));
</script>

{#if !t}
  <div class="flex h-full items-center justify-center text-dim">Waiting for telemetry…</div>
{:else}
  <div class="space-y-4 {degraded ? 'opacity-60' : ''}">
    <section class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Tile
        label="Indicated alt"
        value={thousands(t.position.altIndicatedFt)}
        unit="ft"
        big
        sub={`baro ${fixed(t.radios.altimeterInHg, 2)} inHg`}
      />
      <Tile
        label="Heading (mag)"
        value={heading(t.motion.headingMagDeg)}
        unit="°"
        big
        sub={`true ${heading(t.motion.headingTrueDeg)} · var ${signed(t.motion.magVarDeg, 1)}`}
      />
      <Tile
        label="Ground speed"
        value={fixed(t.motion.gsKt)}
        unit="kt"
        big
        sub={`IAS ${fixed(t.motion.iasKt)} · TAS ${fixed(t.motion.tasKt)}`}
      />
      <Tile
        label="Vertical speed"
        value={signed(t.position.vsFpm)}
        unit="fpm"
        big
        tone={t.position.vsFpm !== null && Math.abs(t.position.vsFpm) > 1500 ? 'warn' : 'normal'}
      />
    </section>

    <section class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Tile
        label="Position"
        value={latLon(t.position.latDeg, t.position.lonDeg)}
        sub={`${t.position.latDeg.toFixed(5)}, ${t.position.lonDeg.toFixed(5)}`}
      />
      <Tile
        label="Track (mag)"
        value={heading(t.motion.trackMagDeg)}
        unit="°"
        sub={`true ${heading(t.motion.trackTrueDeg)}`}
      />
      <Tile
        label="Altitude MSL / AGL"
        value={thousands(t.position.altMslTrueFt)}
        unit="ft"
        sub={`AGL ${thousands(t.position.altAglFt)} · press ${thousands(t.position.altPressureFt)}`}
      />
      <Tile
        label="State"
        value={t.state.onGround ? 'ON GROUND' : 'AIRBORNE'}
        tone={t.state.onGround ? 'dim' : 'ok'}
        sub={`engines ${t.state.enginesRunning.map((e) => (e ? 'RUN' : 'OFF')).join('/') || dash} · gear ${fixed(t.state.gearDownRatio, 1)}`}
      />
    </section>

    <section class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Tile
        label={`COM1${t.radios.txSelect === 'com1' ? ' · TX' : ''}`}
        value={freqKhz(t.radios.com1.activeKhz)}
        tone={t.radios.txSelect === 'com1' ? 'ok' : 'normal'}
        sub={`stby ${freqKhz(t.radios.com1.standbyKhz)}`}
      />
      <Tile
        label={`COM2${t.radios.txSelect === 'com2' ? ' · TX' : ''}`}
        value={freqKhz(t.radios.com2.activeKhz)}
        tone={t.radios.txSelect === 'com2' ? 'ok' : 'normal'}
        sub={`stby ${freqKhz(t.radios.com2.standbyKhz)}`}
      />
      <Tile
        label="Transponder"
        value={t.radios.xpdr.code ?? dash}
        sub={`mode ${t.radios.xpdr.mode.toUpperCase()}`}
        tone={t.radios.xpdr.mode === 'alt' ? 'ok' : 'warn'}
      />
      <Tile
        label="NAV1 / NAV2"
        value={freqKhz(t.radios.nav1Khz)}
        sub={`NAV2 ${freqKhz(t.radios.nav2Khz)}`}
      />
    </section>

    <section class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Tile
        label="GPS waypoint"
        value={t.nav.gps.activeWaypointId ?? dash}
        sub={`${fixed(t.nav.gps.distNm, 1)} nm · brg ${heading(t.nav.gps.bearingMagDeg)} · HSI ${t.nav.hsiSource}`}
      />
      <Tile
        label="Autopilot"
        value={t.nav.autopilot.engaged === null ? dash : t.nav.autopilot.engaged ? 'ON' : 'OFF'}
        sub={`sel alt ${thousands(t.nav.autopilot.selectedAltFt)} · lat ${fixed(t.nav.autopilot.lateralMode)} · vert ${fixed(t.nav.autopilot.verticalMode)}`}
      />
      <Tile
        label="Wind at aircraft"
        value={t.environment.windDirTrueDeg === null
          ? dash
          : `${heading(t.environment.windDirTrueDeg)}T/${fixed(t.environment.windKt)}`}
        unit="kt"
        sub={`vis ${fixed(t.environment.visibilitySm, 1)} sm · OAT ${fixed(t.environment.oatC)}°C`}
      />
      <Tile
        label="Sim QNH / time"
        value={fixed(t.environment.qnhInHg, 2)}
        unit="inHg"
        sub={`${zulu(t.t.simZuluSec)} · x${t.quality.simSpeed}`}
      />
    </section>

    <section class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Tile label="Aircraft" value={t.aircraft.icaoType ?? dash} sub={t.aircraft.uiName ?? ''} />
      <Tile
        label="Tail (acf)"
        value={t.aircraft.tailNumber ?? dash}
        sub="callsign comes from the flight plan"
      />
      <Tile
        label="Attitude"
        value={`${signed(t.attitude.pitchDeg, 1)}° / ${signed(t.attitude.rollDeg, 1)}°`}
        sub={`pitch / roll · slip ${fixed(t.attitude.slipDeg, 1)}`}
      />
      <Tile
        label="Telemetry"
        value={`#${t.seq}`}
        tone={t.quality.stale ? 'bad' : t.quality.paused ? 'warn' : 'ok'}
        sub={`age ${fixed(t.quality.ageMs)} ms${t.quality.stale ? ' · STALE' : ''}${t.quality.paused ? ' · PAUSED' : ''}`}
      />
    </section>
  </div>
{/if}

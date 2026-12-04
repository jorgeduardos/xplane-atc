<script lang="ts">
  import CopyButton from './CopyButton.svelte';
  import { onMount, tick } from 'svelte';
  import { comms } from '../comms.svelte';

  let keyInput = $state('');
  let keyMsg = $state<string | null>(null);
  let text = $state('');
  let busy = $state(false);
  let settingsMsg = $state<string | null>(null);
  let list: HTMLOListElement;

  const s = $derived(comms.status);
  const st = $derived(comms.settings);
  const conn = $derived(s?.conn.kind ?? 'idle');
  const voices = [
    'alloy',
    'ash',
    'ballad',
    'coral',
    'echo',
    'sage',
    'shimmer',
    'verse',
    'marin',
    'cedar',
  ] as const;

  onMount(() => {
    void comms.refreshUsage();
    const t = setInterval(() => void comms.refreshUsage(), 5000);
    return () => clearInterval(t);
  });

  $effect(() => {
    void comms.transcript.length;
    void tick().then(() => list?.scrollTo({ top: list.scrollHeight }));
  });

  async function saveKey(): Promise<void> {
    const r = await window.atc.setApiKey(keyInput);
    keyInput = '';
    keyMsg = 'error' in r ? r.error : `Saved in the macOS Keychain (…${r.last4})`;
  }
  async function connect(): Promise<void> {
    busy = true;
    try {
      await (comms.connected ? window.atc.aiDisconnect() : window.atc.aiConnect());
    } finally {
      busy = false;
    }
  }
  async function send(): Promise<void> {
    const t = text.trim();
    if (!t) return;
    text = '';
    const r = await window.atc.aiSendText(t);
    if (r !== 'sent' && r !== 'note_only') comms.log = [`send: ${r}`, ...comms.log];
  }
  async function save(patch: Parameters<typeof comms.saveSettings>[0]): Promise<void> {
    settingsMsg = await comms.saveSettings(patch);
  }
  const money = (v: number): string => `$${v.toFixed(v < 1 ? 3 : 2)}`;
  const time = (ms: number): string => new Date(ms).toLocaleTimeString();
  const label = 'text-[11px] text-dim';
  const input = 'mt-1 w-full rounded border border-edge bg-panel-2 px-2 py-1 text-ink';
  const card = 'rounded-md border border-edge bg-panel p-3';
  const head = 'mb-2 text-[10px] font-semibold tracking-[0.14em] text-dim uppercase';
</script>

<div class="grid h-full grid-cols-[1fr_340px] gap-4 text-sm">
  <!-- transcript -->
  <section class="{card} flex min-h-0 flex-col">
    <div class="{head} flex items-center">
      Radio transcript
      {#if s?.budget.level === 'blocked'}
        <span class="ml-auto normal-case tracking-normal text-bad">{s.budget.message}</span>
      {:else if s?.budget.level === 'warn'}
        <span class="ml-auto normal-case tracking-normal text-warn">{s.budget.message}</span>
      {/if}
    </div>
    <ol bind:this={list} class="min-h-0 flex-1 space-y-2 overflow-auto pr-1 select-text">
      {#each comms.transcript as t (t.id)}
        <li
          class="flex gap-2 {t.role === 'atc' ? 'text-info' : 'text-ink'} {t.final
            ? ''
            : 'opacity-60'}"
        >
          <span class="num w-16 shrink-0 text-[11px] text-dim">{time(t.atMs)}</span>
          <span class="w-12 shrink-0 text-[11px] font-semibold uppercase text-dim">
            {t.role === 'atc' ? 'ATC' : 'You'}
          </span>
          <span>
            {t.text}
            {#if t.facility}<span class="text-[11px] text-dim"> · {t.facility}</span>{/if}
          </span>
        </li>
      {:else}
        <li class="text-dim">
          {comms.connected
            ? `Hold ${st?.pttKey ?? 'the PTT key'} (or your X-Plane intercom PTT) and talk. Tune COM to an ATC frequency first.`
            : 'Not connected.'}
        </li>
      {/each}
    </ol>
    <form class="mt-2 flex gap-2" onsubmit={(e) => (e.preventDefault(), void send())}>
      <input
        class="{input} mt-0 flex-1"
        placeholder={comms.connected ? 'Type a transmission (for testing)…' : 'Connect to send'}
        bind:value={text}
        maxlength="500"
        disabled={!comms.connected}
      />
      <button
        type="button"
        class="rounded px-4 font-semibold select-none {comms.keyed
          ? 'bg-bad text-white'
          : 'bg-panel-2 text-ink'} disabled:opacity-40"
        disabled={!comms.connected}
        onpointerdown={() => comms.setAppPtt(true)}
        onpointerup={() => comms.setAppPtt(false)}
        onpointerleave={() => comms.setAppPtt(false)}
      >
        {comms.keyed ? 'TRANSMITTING' : 'Hold to talk'}
      </button>
    </form>
    {#if comms.micError}<p class="mt-1 text-xs text-bad">{comms.micError}</p>{/if}
  </section>

  <aside class="min-h-0 space-y-3 overflow-auto">
    <section class={card}>
      <div class="{head} flex">
        AI controller
        <span
          class="ml-auto normal-case tracking-normal {conn === 'ready'
            ? 'text-ok'
            : conn === 'error'
              ? 'text-bad'
              : 'text-dim'}"
        >
          {conn}
        </span>
      </div>
      {#if st}
        <label class={label}>
          Provider
          <select
            class={input}
            value={st.provider}
            onchange={(e) => save({ provider: e.currentTarget.value as 'off' | 'mock' | 'openai' })}
          >
            <option value="off">Off</option>
            <option value="mock">Offline mock (free, typed only)</option>
            <option value="openai">OpenAI Realtime</option>
          </select>
        </label>
        {#if st.provider === 'openai'}
          <div class="mt-2 grid grid-cols-2 gap-2">
            <label class={label}>
              Model
              <select
                class={input}
                value={st.model}
                onchange={(e) => save({ model: e.currentTarget.value })}
              >
                <option value="gpt-realtime-2.1-mini">2.1 mini (economy)</option>
                <option value="gpt-realtime-2.1">2.1 (premium)</option>
              </select>
            </label>
            <label class={label}>
              Voice
              <select
                class={input}
                value={st.voice}
                onchange={(e) => save({ voice: e.currentTarget.value as (typeof voices)[number] })}
              >
                {#each voices as v (v)}<option>{v}</option>{/each}
              </select>
            </label>
          </div>
          <label class="mt-2 flex items-center gap-2 text-xs text-dim">
            <input
              type="checkbox"
              checked={st.transcriptionModel !== null}
              onchange={(e) =>
                save({
                  transcriptionModel: e.currentTarget.checked ? 'gpt-4o-mini-transcribe' : null,
                })}
            />
            Transcribe my transmissions (~$0.003/min)
          </label>
        {/if}
        <button
          class="mt-3 w-full rounded bg-info/20 px-3 py-1.5 text-xs font-semibold text-info disabled:opacity-40"
          disabled={busy ||
            st.provider === 'off' ||
            (st.provider === 'openai' && !s?.key.configured)}
          onclick={connect}
        >
          {comms.connected ? 'Disconnect' : conn === 'connecting' ? 'Connecting…' : 'Connect'}
        </button>
        {#if s?.lastError}
          <div class="mt-2 flex items-start gap-2">
            <p class="flex-1 text-xs break-words text-bad">{s.lastError}</p>
            <CopyButton text={s.lastError} />
          </div>
        {/if}
        {#if settingsMsg}<p class="mt-2 text-xs text-bad">{settingsMsg}</p>{/if}
        <p class="mt-2 text-[11px] text-dim">
          PTT: X-Plane <span class="num">sim/operation/intercom_ptt</span>, or hold
          <span class="num">{st.pttKey}</span> in this window.
        </p>
      {/if}
    </section>

    {#if s}
      {@const a = s.atc.active}
      <section class={card}>
        <div class="{head} flex">
          ATC clearances
          <button
            class="ml-auto normal-case tracking-normal text-dim hover:text-ink"
            title="Clear all clearances and assignments (new flight)"
            onclick={() => window.atc.atcReset()}
          >
            reset
          </button>
        </div>
        {#if !a.clearedTo}
          <p class="text-xs text-dim">
            No IFR clearance yet. On the ground, call delivery or ground and request your IFR
            clearance.
          </p>
        {:else}
          <dl class="num grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
            <dt class="text-dim">cleared to</dt>
            <dd>{a.clearedTo}</dd>
            <dt class="text-dim">altitude</dt>
            <dd>{a.altitudeFt === null ? '—' : `${a.altitudeFt} ft`}</dd>
            <dt class="text-dim">squawk</dt>
            <dd>{a.squawk ?? '—'}</dd>
            {#if a.departureFreqKhz !== null}
              <dt class="text-dim">departure</dt>
              <dd>{(a.departureFreqKhz / 1000).toFixed(3)}</dd>
            {/if}
            {#if a.runway}
              <dt class="text-dim">runway</dt>
              <dd>{a.runway}</dd>
            {/if}
            {#if a.approach}
              <dt class="text-dim">approach</dt>
              <dd>
                {a.approach.name}{a.approach.fix
                  ? ` via ${a.approach.fix}`
                  : ' via vectors'}{a.onProcedure ? ' · on procedure' : ''}
              </dd>
            {/if}
            {#if a.contact}
              <dt class="text-dim">contact</dt>
              <dd class="text-warn">{a.contact.name} {(a.contact.khz / 1000).toFixed(3)}</dd>
            {/if}
            {#if a.headingDeg !== null}
              <dt class="text-dim">heading</dt>
              <dd>{String(a.headingDeg).padStart(3, '0')}°</dd>
            {/if}
            {#if a.directTo}
              <dt class="text-dim">direct</dt>
              <dd>{a.directTo}</dd>
            {/if}
          </dl>
          <ul class="mt-2 space-y-1 text-[11px]">
            {#each s.atc.clearances.slice().reverse().slice(0, 4) as c (c.id)}
              <li class="text-dim">
                <span
                  class={c.status === 'read_back_ok'
                    ? 'text-ok'
                    : c.status === 'read_back_incorrect'
                      ? 'text-warn'
                      : c.status === 'superseded'
                        ? 'text-dim/60'
                        : 'text-ink'}
                >
                  {c.kind.replace('_', ' ')} · {c.status.replace(/_/g, ' ')}
                </span>
                · {c.issuedBy}
              </li>
            {/each}
          </ul>
          {#if s.atc.notes.length}
            <div class="mt-2 flex items-start gap-2 border-t border-edge pt-1">
              <ul class="flex-1 space-y-0.5 text-[10px] text-dim select-text">
                {#each s.atc.notes.slice(-3).reverse() as n, i (i)}<li>· {n}</li>{/each}
              </ul>
              <CopyButton text={s.atc.notes.join('\n')} />
            </div>
          {/if}
        {/if}
      </section>
    {/if}

    {#if st?.provider === 'openai'}
      <section class={card}>
        <div class={head}>OpenAI API key</div>
        {#if s?.key.configured}
          <p class="text-xs text-ok">Saved in OS credential storage (…{s.key.last4}).</p>
        {:else if s && !s.key.encryptionAvailable}
          <p class="text-xs text-bad">
            OS credential storage is unavailable; a key can't be saved safely.
          </p>
        {:else}
          <p class="text-xs text-dim">
            No key saved. It is encrypted with the macOS Keychain and never shown again.
          </p>
        {/if}
        <form class="mt-2 flex gap-2" onsubmit={(e) => (e.preventDefault(), void saveKey())}>
          <input
            class="{input} mt-0 flex-1"
            type="password"
            autocomplete="off"
            placeholder="sk-…"
            bind:value={keyInput}
          />
          <button
            class="rounded border border-edge px-2 text-xs text-dim hover:text-ink"
            disabled={!keyInput}
          >
            Save
          </button>
        </form>
        {#if s?.key.configured}
          <button
            class="mt-2 text-xs text-dim hover:text-bad"
            onclick={() => window.atc.clearApiKey()}
          >
            Remove key
          </button>
        {/if}
        {#if keyMsg}<p class="mt-1 text-xs text-dim">{keyMsg}</p>{/if}
      </section>
    {/if}

    {#if st}
      <section class={card}>
        <div class={head}>Budget (blocks AI at the limit)</div>
        <div class="grid grid-cols-3 gap-2">
          {#each [['sessionUsd', 'Session'], ['dailyUsd', 'Day'], ['monthlyUsd', 'Month']] as const as [k, l] (k)}
            <label class={label}>
              {l} $
              <input
                class="{input} num"
                type="number"
                min="0"
                step="0.5"
                value={st.budget[k]}
                onchange={(e) =>
                  save({ budget: { ...st.budget, [k]: Number(e.currentTarget.value) } })}
              />
            </label>
          {/each}
        </div>
      </section>
    {/if}

    {#if comms.usage}
      {@const u = comms.usage}
      <section class={card}>
        <div class={head}>Usage</div>
        <dl class="num grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
          <dt class="text-dim">session</dt>
          <dd>{money(u.totals.sessionUsd)} · {u.sessionResponses} responses</dd>
          <dt class="text-dim">per hour</dt>
          <dd>{u.costPerHourUsd === null ? '—' : money(u.costPerHourUsd)}</dd>
          <dt class="text-dim">today</dt>
          <dd>{money(u.totals.dailyUsd)}</dd>
          <dt class="text-dim">this month</dt>
          <dd>{money(u.totals.monthlyUsd)}</dd>
          <dt class="text-dim">tokens</dt>
          <dd>
            audio {u.sessionTokens.audioIn}+{u.sessionTokens.audioCached}c in / {u.sessionTokens
              .audioOut} out · text
            {u.sessionTokens.textIn}+{u.sessionTokens.textCached}c / {u.sessionTokens.textOut}
          </dd>
        </dl>
        <p class="mt-1 text-[11px] text-dim">
          Prices: {u.pricingVersion} (userData/pricing.json). Measured from API usage, not estimated.
        </p>
        {#if u.pricingIssue}<p class="mt-1 text-xs text-warn">{u.pricingIssue}</p>{/if}
        {#if u.unpricedRecords}<p class="mt-1 text-xs text-warn">
            {u.unpricedRecords} records had no price.
          </p>{/if}
        {#if u.toolCalls.length}
          <div class="mt-2 text-[11px] text-dim">Recent tool calls</div>
          <ul class="num text-[11px]">
            {#each u.toolCalls.slice(0, 6) as c, i (i)}
              <li class={c.ok ? 'text-ink/80' : 'text-warn'}>
                {c.name}{c.errorCode ? ` → ${c.errorCode}` : ''}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}
  </aside>
</div>

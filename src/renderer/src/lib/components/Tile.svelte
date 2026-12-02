<script lang="ts">
  interface Props {
    label: string;
    value: string;
    unit?: string;
    sub?: string;
    tone?: 'normal' | 'ok' | 'warn' | 'bad' | 'dim';
    big?: boolean;
  }
  let { label, value, unit = '', sub = '', tone = 'normal', big = false }: Props = $props();

  const toneClass = $derived(
    {
      normal: 'text-ink',
      ok: 'text-ok',
      warn: 'text-warn',
      bad: 'text-bad',
      dim: 'text-dim',
    }[tone],
  );
</script>

<div class="rounded-md border border-edge bg-panel px-3 py-2">
  <div class="text-[10px] font-semibold tracking-[0.14em] text-dim uppercase">{label}</div>
  <div class="mt-0.5 flex items-baseline gap-1">
    <span class="num {big ? 'text-3xl' : 'text-xl'} leading-tight {toneClass}">{value}</span>
    {#if unit}<span class="text-xs text-dim">{unit}</span>{/if}
  </div>
  {#if sub}<div class="num mt-0.5 truncate text-[11px] text-dim">{sub}</div>{/if}
</div>

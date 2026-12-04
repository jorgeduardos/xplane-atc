<script lang="ts">
  // Copies text to the clipboard (errors, logs) so it can be pasted elsewhere.
  let { text, label = 'Copy' }: { text: string; label?: string } = $props();
  let done = $state(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      done = true;
      setTimeout(() => (done = false), 1500);
    } catch {
      done = false;
    }
  }
</script>

<button
  class="shrink-0 rounded border border-edge px-1.5 py-0.5 text-[10px] text-dim hover:text-ink"
  onclick={copy}
  title="Copy to clipboard"
>
  {done ? 'Copied' : label}
</button>

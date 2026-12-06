<script lang="ts">
  import { onMount } from 'svelte';
  import { preloadSodium } from '$lib/sodium.svelte.js';

  let { children } = $props();

  // DT-01 : libsodium n'est préchargé QUE sur la route chat (E2EE).
  // Fire-and-forget : ne bloque jamais le rendu ; en cas d'échec,
  // preloadSodium() log l'erreur et les opérations crypto ultérieures
  // retenteront le chargement via ensureSodium() (crypto.ts / e2ee.ts).
  onMount(() => {
    void preloadSodium();
  });
</script>

{@render children()}

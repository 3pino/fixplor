<script lang="ts">
  let { size = 16, class: className = '' }: { size?: number; class?: string } = $props();
</script>

<svg class="fake-icon {className}" width={size} height={size}></svg>

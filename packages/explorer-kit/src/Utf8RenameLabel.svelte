<script lang="ts">
  // メニューの「UTF-8 の名前に変更」の文。押す前に分かるように、変えた後の名前を下に出す
  let { name }: { name: string } = $props();
</script>

<span class="menu-item-label explorer-utf8-name">UTF-8 の名前に変更<span class="menu-item-reason">{name}</span></span>

<style>
  /* A long name wraps instead of widening the menu */
  .explorer-utf8-name {
    max-width: 16rem;
  }
</style>

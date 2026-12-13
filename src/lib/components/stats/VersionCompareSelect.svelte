<script lang="ts">
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";

  interface VersionItem {
    versionId: string;
    label: string;
    color: string;
  }

  let {
    versions,
    selected = $bindable([]),
    label,
    allLabel,
    noneLabel,
    countLabel,
  }: {
    /** All selectable versions, in display order, each with its chart color. */
    versions: VersionItem[];
    /** The selected version ids. Any subset is allowed, including none. */
    selected?: string[];
    /** Accessible name for the trigger. */
    label: string;
    /** Shown on the trigger when every version is selected. */
    allLabel: string;
    /** Shown on the trigger when nothing is selected. */
    noneLabel: string;
    /** Shown on the trigger for a subset of two or more versions. */
    countLabel: (count: number) => string;
  } = $props();

  const allSelected = $derived(selected.length === versions.length);
  const triggerText = $derived(
    allSelected
      ? allLabel
      : selected.length === 0
        ? noneLabel
        : selected.length === 1
          ? (versions.find((version) => version.versionId === selected[0])?.label ?? countLabel(1))
          : countLabel(selected.length),
  );

  function toggleAll(): void {
    selected = allSelected ? [] : versions.map((version) => version.versionId);
  }

  function toggle(versionId: string): void {
    if (selected.includes(versionId)) {
      selected = selected.filter((id) => id !== versionId);
    } else {
      // Preserve display order so colors and legend stay stable.
      selected = versions
        .map((version) => version.versionId)
        .filter((id) => id === versionId || selected.includes(id));
    }
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger
    aria-label={label}
    title={triggerText}
    class="border-input hover:bg-accent hover:text-accent-foreground focus-visible:ring-ring inline-flex h-11 min-w-0 flex-1 items-center justify-between gap-1 border bg-transparent px-2 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none sm:h-10 @sm:w-48 @sm:flex-none @sm:gap-2 @sm:px-3 pointer-coarse:h-11"
  >
    {#if allSelected && versions.length > 1}
      <span class="truncate @sm:hidden">{countLabel(versions.length)}</span>
      <span class="hidden truncate @sm:inline">{triggerText}</span>
    {:else}
      <span class="truncate">{triggerText}</span>
    {/if}
    <ChevronDown class="size-4 shrink-0 opacity-60" aria-hidden="true" />
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" class="max-h-80 w-56 overflow-y-auto">
    <DropdownMenu.Item
      closeOnSelect={false}
      onSelect={toggleAll}
      class="min-h-11 justify-between sm:min-h-9 pointer-coarse:min-h-11"
    >
      <span>{allLabel}</span>
      {#if allSelected}
        <Check class="size-4 shrink-0" aria-hidden="true" />
      {/if}
    </DropdownMenu.Item>
    <DropdownMenu.Separator />
    {#each versions as version (version.versionId)}
      <DropdownMenu.CheckboxItem
        class="min-h-11 sm:min-h-9 pointer-coarse:min-h-11"
        checked={selected.includes(version.versionId)}
        closeOnSelect={false}
        onCheckedChange={() => {
          toggle(version.versionId);
        }}
      >
        <span class="size-2.5 shrink-0" style:background-color={version.color} aria-hidden="true"
        ></span>
        <span class="truncate">{version.label}</span>
      </DropdownMenu.CheckboxItem>
    {/each}
  </DropdownMenu.Content>
</DropdownMenu.Root>

<template>
  <section class="subsystem-inspector" :class="{ 'subsystem-inspector--embedded': embedded }" :aria-label="outline.owner.opaque ? 'External package interface' : 'Subsystem interface'" @click.capture="preserveTextSelection">
    <header class="subsystem-inspector__header">
      <div><small>{{ outline.owner.opaque ? 'EXTERNAL DEPENDENCY' : outline.owner.placementKind === 'libraries' ? 'SHARED LIBRARY' : 'SUBSYSTEM' }}</small><h2>{{ outline.owner.title }}</h2><p>{{ outline.owner.root }}</p></div>
      <button v-if="!embedded" type="button" class="subsystem-inspector__close" aria-label="Close subsystem" @click="$emit('close')">×</button>
    </header>
    <nav v-if="!outline.owner.opaque" class="subsystem-inspector__navigation nodrag nopan" aria-label="In this subsystem">
      <button type="button" @click="programElement?.scrollIntoView({ block: 'start' })">Explanation</button>
      <button v-if="outline.programs?.length" type="button" @click="programsElement?.scrollIntoView({ block: 'start' })">Programs <small>{{ outline.programs.length }}</small></button>
      <button type="button" @click="interfaceElement?.scrollIntoView({ block: 'start' })">Interface</button>
      <button type="button" @click="filesElement?.scrollIntoView({ block: 'start' })">Files <small>{{ outline.files.length }}</small></button>
    </nav>
    <div class="subsystem-inspector__body">
      <p class="subsystem-inspector__summary">{{ outline.owner.opaque ? 'External package · source remains opaque' : `${outline.files.length} file${outline.files.length === 1 ? '' : 's'} · ${measuredFiles ? measuredLines.toLocaleString() + ' measured source lines' + (measuredFiles < outline.files.length ? ` (${measuredFiles}/${outline.files.length} files)` : '') : 'Source size unavailable'}` }}</p>
      <section v-if="!outline.owner.opaque" ref="programElement" class="subsystem-inspector__section" aria-label="Subsystem explanation">
        <h3>Explanation</h3>
        <div v-if="outline.owner.description" class="subsystem-inspector__description"><slot name="text" :text="outline.owner.description" source-path="genesis/subsystems.md">{{ outline.owner.description }}</slot></div>
        <p v-else class="subsystem-inspector__hint">No explanation in Genesis.</p>
      </section>
      <section v-if="!outline.owner.opaque && (outline.programs?.length || outline.programStatus !== 'valid')" ref="programsElement" class="subsystem-inspector__section" aria-label="Subsystem Programs">
        <h3>Programs <span>{{ outline.programs?.length || 0 }}</span></h3>
        <div v-if="outline.programStatus !== 'valid'" class="subsystem-inspector__coverage" role="status">
          <p>Program descriptions need refresh.</p>
        </div>
        <button v-for="program in outline.programs || []" :key="program.id" type="button" class="subsystem-inspector__program nodrag nopan" @click="$emit('open-program', program.id)"><strong>{{ program.title }} →</strong><span>{{ program.description }}</span></button>
      </section>
      <section ref="interfaceElement" class="subsystem-inspector__section" aria-label="Subsystem interface">
        <h3>Interface <small v-if="outline.publicEntries.some(entry => entry.coverage !== 'complete')" title="Export analysis is partial. Unknown return information is omitted.">Partial</small></h3>
        <p v-if="!outline.publicEntries.length" class="subsystem-inspector__hint" title="No intended directory-level contract is recorded; observed imports and available exports are shown separately.">Intended API not declared.</p>
        <p v-if="outline.dependencyCoverage !== 'complete' && !outline.owner.opaque" class="subsystem-inspector__coverage" role="status" title="Unobserved imports do not prove an export is internal or unused.">Import analysis {{ outline.dependencyCoverage || 'unavailable' }}.</p>
        <label v-if="(outline.exportCount || outline.publicSymbols.length) > 12" class="subsystem-inspector__search">Find a signature<input v-model="symbolQuery" type="search" placeholder="Operation, component, value or type"></label>
        <details v-for="group in signatureGroups" :key="group.key" class="subsystem-inspector__surface nodrag nopan" :open="group.open" @toggle="$event.target.open && expandedGroups.add(group.key)">
          <summary :title="group.explanation">{{ group.title }} · {{ group.count }}</summary>
          <div v-if="group.open || expandedGroups.has(group.key)">
            <div class="subsystem-inspector__signatures">
              <template v-for="symbol in group.symbols.slice(0, 200)" :key="`${symbol.source?.symbolId || symbol.importPaths?.join(',')}:${symbol.qualifiedName || symbol.name}:${symbol.start?.line || ''}`">
                <div v-if="symbol.source" class="subsystem-inspector__declaration">
                  <button type="button" class="subsystem-inspector__signature nodrag nopan" :title="`Open ${symbol.source.path}:${symbol.source.line || ''}`" @click="$emit('inspect', symbol.source)">
                    <small>{{ symbol.kind || 'Declaration' }}</small><code :title="signature(symbol)">{{ signature(symbol) }}</code><span v-if="symbol.returnType" class="subsystem-inspector__returns">→ {{ symbol.returnType }}</span><span class="subsystem-inspector__source">{{ basename(symbol.source.path) }} ↗</span>
                    <span v-if="symbol.declared || symbol.importPaths?.length" class="subsystem-inspector__evidence">Declared export</span>
                  </button>
                  <details v-if="symbol.consumers?.length" class="subsystem-inspector__consumers nodrag nopan">
                    <summary :title="symbol.consumerEvidence === 'file' || group.key === 'candidates' ? 'Show files that import the source file; use of this particular export is unproven.' : 'Show files that import this declaration.'">{{ symbol.consumerEvidence === 'file' || group.key === 'candidates' ? 'Source file imported by' : 'Imported by' }} {{ [...new Set(symbol.consumers.map(file => file.subsystemId))].length }} subsystem{{ new Set(symbol.consumers.map(file => file.subsystemId)).size === 1 ? '' : 's' }} · {{ symbol.consumers.length }} file{{ symbol.consumers.length === 1 ? '' : 's' }}</summary>
                    <button v-for="file in symbol.consumers" :key="file.id" type="button" class="subsystem-inspector__consumer" @click="$emit('inspect', { path: file.path })"><code>{{ file.path }}</code><span aria-hidden="true">→</span></button>
                  </details>
                  <p v-else-if="group.key === 'available'" class="subsystem-inspector__no-imports" title="No imports are recorded in the current analysis. This does not prove the export is unused.">No recorded imports</p>
                </div>
                <div v-else class="subsystem-inspector__signature subsystem-inspector__signature--unresolved"><small>{{ symbol.kind || 'Declaration' }}</small><code :title="signature(symbol)">{{ signature(symbol) }}</code><span v-if="symbol.returnType" class="subsystem-inspector__returns">→ {{ symbol.returnType }}</span><span>{{ outline.owner.opaque ? 'External package' : 'Implementation location not resolved' }}</span></div>
              </template>
            </div>
            <p v-if="group.symbols.length > 200" class="subsystem-inspector__hint">Showing 200 matches. Refine the search.</p>
          </div>
        </details>
        <p v-if="symbolQuery.trim() && !signatureGroups.length" class="subsystem-inspector__hint" role="status">No declarations match this search.</p>
        <details v-if="outline.programStatus !== 'valid' || outline.programDiagnostics?.length" class="subsystem-inspector__technical nodrag nopan">
          <summary>Analysis details</summary>
          <p v-if="outline.programStatus !== 'valid'">Genesis explanation index needs repair.</p>
          <p v-for="diagnostic in outline.programDiagnostics || []" :key="diagnostic.code + diagnostic.message">{{ diagnostic.message }}</p>
        </details>
        <details v-if="outline.publicEntries.length" class="subsystem-inspector__technical nodrag nopan">
          <summary>Import paths · {{ outline.publicEntries.length }}</summary>
          <div v-for="(entry, index) in outline.publicEntries" :key="index"><code>{{ entry.importPath }}</code><p>{{ entry.conditions.join(' · ') || 'Default conditions' }}<span v-if="entry.target"> · {{ entry.target }}</span></p><p v-if="!entry.symbols.length">Public declarations have not been resolved for this path.</p></div>
        </details>
      </section>
      <section v-if="outline.operations.length" class="subsystem-inspector__section">
        <h3>Receives UI calls <span>{{ outline.operations.length }}</span></h3>
        <button v-for="call in outline.operations" :key="call.id" type="button" class="subsystem-inspector__signature nodrag nopan" @click="$emit('inspect', { path: call.file.path, symbol: call.controllerSymbol })"><code>{{ [call.key?.protocol, call.key?.method, call.key?.operation].filter(Boolean).join(' · ') || call.id }}</code><span>{{ basename(call.file.path) }} ↗<template v-if="call.pages.length"> · {{ call.pages.map(page => page.title).join(', ') }}</template></span></button>
      </section>
      <section v-if="!outline.owner.opaque" ref="filesElement" class="subsystem-inspector__section subsystem-inspector__files">
        <h3>Files <span>{{ outline.files.length }}</span></h3><p class="subsystem-inspector__hint">Click a file to open it. Bars compare source size.</p>
        <div class="subsystem-inspector__file-tools nodrag nopan">
          <label class="subsystem-inspector__search">Find a file<input v-model="query" type="search" placeholder="Name or path"></label>
          <label class="subsystem-inspector__sort">Sort<select v-model="sortBy"><option value="name">Name</option><option value="type">File type</option><option value="size">Size · largest first</option></select></label>
        </div>
        <Vibe64SubsystemTreeBranch :items="tree" :folder-state="folderState" :searching="!!query.trim()" :selected-id="selected?.id || ''" @select="selected = $event" @inspect="$emit('inspect', $event)" />
        <template v-if="!tree.length">
          <p v-if="query.trim()" class="subsystem-inspector__hint" role="status">No files match this search.</p>
          <p v-else class="subsystem-inspector__hint">No files are recorded for this subsystem.</p>
          <button v-if="query.trim()" type="button" class="subsystem-inspector__clear nodrag nopan" @click="query = ''">Clear search</button>
        </template>
      </section>
    </div>
  </section>
</template>
<script setup>
import { computed, ref, watch } from 'vue';
import Vibe64SubsystemTreeBranch from './Vibe64SubsystemTreeBranch.vue';
const props = defineProps({ outline: { type: Object, required: true }, embedded: Boolean });
defineEmits(['close', 'inspect', 'open-program']);
function preserveTextSelection(event) {
  if (!event.detail) return;
  const selected = event.view?.getSelection();
  const control = event.target.closest('button, a, summary');
  if (control && selected && !selected.isCollapsed && control.contains(selected.anchorNode) && control.contains(selected.focusNode)) {
    event.preventDefault();
    event.stopPropagation();
  }
}
const query = ref('');
const filesElement = ref(null);
const interfaceElement = ref(null);
const programElement = ref(null);
const programsElement = ref(null);
const folderState = ref(new Map());
const symbolQuery = ref('');
const sortBy = ref('name');
const selected = ref(null);
const expandedGroups = ref(new Set());
const signatureGroups = computed(() => {
  const term = symbolQuery.value.trim().toLocaleLowerCase();
  const observed = props.outline.observedSymbols || [];
  const observedIds = new Set(observed.map(symbol => symbol.source.symbolId));
  return [
    { key: 'observed', title: 'Imported by other subsystems', primary: true, symbols: observed, explanation: 'These particular declarations are imported across this directory boundary. Imports do not prove runtime calls or intended API membership.' },
    { key: 'declared', title: 'Declared API', primary: !observed.length, symbols: props.outline.publicSymbols.filter(symbol => !observedIds.has(symbol.source?.symbolId)), explanation: 'Explicit package or module exports, including members with no observed consumers.' },
    { key: 'candidates', title: 'Exports from externally used files', primary: !observed.length && !props.outline.publicSymbols.length, symbols: props.outline.boundarySymbols, explanation: 'These files are imported by other subsystems, but imports of these particular exports are unproven. This is not a declared API.' },
    { key: 'available', title: 'Other available exports', primary: false, symbols: props.outline.availableSymbols || [], explanation: 'Available under the language’s visibility rules. They may be internal, unused or useful to future consumers; current analysis does not decide intent.' }
  ].filter(group => group.symbols.length).map(group => {
    const symbols = group.symbols.filter(symbol => !term || `${symbol.qualifiedName || ''} ${symbol.name || ''} ${symbol.source?.path || ''}`.toLocaleLowerCase().includes(term));
    // A search counts what it found, and opens the groups that hold a match; a group without one has nothing to show.
    return { ...group, symbols, count: symbols.length, open: group.primary || (!!term && symbols.length > 0) };
  }).filter(group => !term || group.symbols.length);
});
const measuredFiles = computed(() => props.outline.files.filter(file => Number.isSafeInteger(file.sourceLines)).length);
const measuredLines = computed(() => props.outline.files.reduce((total, file) => total + (Number.isSafeInteger(file.sourceLines) ? file.sourceLines : 0), 0));
function signature(symbol) { return (symbol.qualifiedName || symbol.name) + (Array.isArray(symbol.parameters) ? `(${symbol.parameters.join(', ')})` : ''); }
function basename(path) { return path.split('/').pop(); }
const tree = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  function compare(a, b) {
    if (a.kind !== b.kind) return a.kind === 'file' ? -1 : 1;
    if (a.kind === 'file') {
      if (sortBy.value === 'size') {
        const size = item => Number.isSafeInteger(item.file.sourceLines) ? item.file.sourceLines : -1;
        if (size(a) !== size(b)) return size(b) - size(a);
      }
      if (sortBy.value === 'type') {
        const extension = item => item.name.includes('.') ? item.name.split('.').at(-1).toLocaleLowerCase() : '';
        const typeOrder = extension(a).localeCompare(extension(b));
        if (typeOrder) return typeOrder;
      }
    }
    return byName(a, b);
  }
  function arrange(items) {
    return items.flatMap(item => {
      if (item.kind === 'file') return !term || item.file.path.toLocaleLowerCase().includes(term) ? [item] : [];
      const children = arrange(item.children);
      return children.length ? [{ ...item, children }] : [];
    }).sort(compare);
  }
  return arrange(props.outline.tree);
});
watch(() => props.outline.owner.id, () => { query.value = ''; symbolQuery.value = ''; selected.value = null; sortBy.value = 'name'; folderState.value = new Map(); expandedGroups.value = new Set(); });
</script>
<style scoped>
.subsystem-inspector, .subsystem-inspector__signature { user-select: text; -webkit-user-select: text; }
.subsystem-inspector__coverage p { margin: 4px 0; overflow-wrap: anywhere; }
.subsystem-inspector { position: absolute; z-index: 10; top: 14px; bottom: 42px; right: 14px; width: min(560px, calc(100% - 28px)); display: flex; flex-direction: column; min-height: 0; color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface-container-lowest)); border: 1px solid rgb(var(--v-theme-outline-variant)); border-radius: 14px; box-shadow: 0 12px 40px rgba(var(--v-theme-shadow), 0.16); }
.subsystem-inspector--embedded { position: relative; inset: auto; width: 100%; box-shadow: none; border: 0; }
.subsystem-inspector--embedded .subsystem-inspector__header small { display: none; }
.subsystem-inspector--embedded h2 { font-size: 18px; }
.subsystem-inspector__navigation { display: flex; gap: 4px; padding: 0 18px; border-bottom: 1px solid rgb(var(--v-theme-outline-variant)); background: rgb(var(--v-theme-surface-container-lowest)); position: sticky; top: 0; z-index: 1; }
.subsystem-inspector__navigation button { min-height: 44px; padding: 0 10px; font: inherit; font-size: 13px; color: rgb(var(--v-theme-subsystem)); background: transparent; border: 0; border-bottom: 2px solid transparent; cursor: pointer; }
.subsystem-inspector__navigation button:hover { background: rgba(var(--v-theme-subsystem), 0.08); border-bottom-color: rgba(var(--v-theme-subsystem), 0.6); }
.subsystem-inspector__navigation small { font-size: 11px; color: rgb(var(--v-theme-on-surface-variant)); margin-left: 4px; }
.subsystem-inspector__section { scroll-margin-top: 48px; }
.subsystem-inspector__header { display: flex; justify-content: space-between; gap: 10px; padding: 12px 18px; border-bottom: 1px solid rgb(var(--v-theme-outline-variant)); background: rgb(var(--v-theme-surface-container-low)); border-radius: 14px 14px 0 0; }
.subsystem-inspector__header small { color: rgb(var(--v-theme-on-surface-variant)); letter-spacing: .08em; font-size: 10px; }
.subsystem-inspector h2 { margin: 3px 0; font-size: 22px; }
.subsystem-inspector__header p { margin: 0; font: 13px/20px ui-monospace, monospace; color: rgb(var(--v-theme-on-surface-variant)); overflow-wrap: anywhere; }
.subsystem-inspector__close { background: transparent; border: 0; cursor: pointer; align-self: flex-start; font-size: 24px; line-height: 44px; width: 44px; min-height: 44px; border-radius: 6px; color: rgb(var(--v-theme-on-surface-variant)); }
.subsystem-inspector__body { padding: 10px 18px; overflow: auto; min-height: 0; overscroll-behavior: contain; }
.subsystem-inspector--embedded .subsystem-inspector__body { overflow: visible; }
.subsystem-inspector__description { font-size: 15px; line-height: 23px; margin: 0 0 8px; }
.subsystem-inspector__summary { color: rgb(var(--v-theme-on-surface-variant)); font-size: 12px; margin: 0 0 8px; }
.subsystem-inspector__section { padding: 10px 0; border-top: 1px solid rgb(var(--v-theme-outline-variant)); }
.subsystem-inspector h3 { margin: 0 0 6px; font-size: 17px; font-weight: 650; }
.subsystem-inspector h3 span { font-size: 11px; color: rgb(var(--v-theme-on-surface-variant)); background: rgb(var(--v-theme-surface-container-high)); padding: 2px 6px; border-radius: 10px; margin-left: 5px; }
.subsystem-inspector__hint { font-size: 12px; line-height: 19px; color: rgb(var(--v-theme-on-surface-variant)); margin: 4px 0 7px; }
.subsystem-inspector__coverage { font-size: 12px; line-height: 18px; color: rgb(var(--v-theme-warning)); margin: 4px 0 8px; }
.subsystem-inspector__surface { margin: 5px 0; }
.subsystem-inspector__signature .subsystem-inspector__evidence { grid-column: 1; color: rgb(var(--v-theme-subsystem)); font-size: 10px; }
.subsystem-inspector__declaration { background: rgb(var(--v-theme-surface-container-low)); border: 1px solid rgb(var(--v-theme-outline-variant)); border-radius: 8px; }
.subsystem-inspector__declaration .subsystem-inspector__signature { border: 0; background: transparent; }
.subsystem-inspector__no-imports { margin: 0 10px 6px 96px; font-size: 11px; color: rgb(var(--v-theme-on-surface-variant)); }
.subsystem-inspector__consumers { margin: 0 10px 4px 96px; font-size: 11px; }
.subsystem-inspector__consumers summary { padding: 4px 0; font-size: 11px; color: rgb(var(--v-theme-subsystem)); }
.subsystem-inspector__consumer { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 36px; padding: 5px 8px; text-align: left; color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface-container-lowest)); border: 1px solid rgb(var(--v-theme-outline-variant)); border-radius: 5px; cursor: pointer; }
.subsystem-inspector__consumer + .subsystem-inspector__consumer { margin-top: 3px; }
.subsystem-inspector__consumer code { font-size: 12px; overflow-wrap: anywhere; }
.subsystem-inspector__consumer:hover { background: rgba(var(--v-theme-subsystem), 0.08); }
.subsystem-inspector__signatures { display: flex; flex-direction: column; gap: 4px; }
.subsystem-inspector__signature { display: grid; grid-template-columns: 76px minmax(0, 1fr) auto; align-items: center; gap: 4px 10px; width: 100%; min-height: 38px; text-align: left; padding: 7px 10px; color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface-container-low)); border: 1px solid rgb(var(--v-theme-outline-variant)); cursor: pointer; border-radius: 8px; overflow-wrap: anywhere; }
.subsystem-inspector__signature:hover { background: rgba(var(--v-theme-subsystem), 0.08); border-color: rgba(var(--v-theme-subsystem), 0.6); }
.subsystem-inspector__signature--unresolved { cursor: default; }
.subsystem-inspector__signature small { font-size: 10px; color: rgb(var(--v-theme-on-surface-variant)); text-transform: uppercase; }
.subsystem-inspector__signature code { grid-column: 2; grid-row: 1; min-width: 0; font-size: 13px; line-height: 22px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.subsystem-inspector__signature:not(:has(small)) code { grid-column: 1 / 3; }
.subsystem-inspector__signature .subsystem-inspector__returns { grid-column: 2; font: 11px/16px ui-monospace, monospace; }
.subsystem-inspector__signature span { font-size: 11px; color: rgb(var(--v-theme-on-surface-variant)); }
.subsystem-inspector__signature .subsystem-inspector__source { grid-column: 3; grid-row: 1; color: rgb(var(--v-theme-subsystem)); max-width: 160px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.subsystem-inspector__technical { margin-top: 14px; font-size: 12px; color: rgb(var(--v-theme-on-surface-variant)); }
.subsystem-inspector__technical div { padding: 8px 0; border-bottom: 1px solid rgb(var(--v-theme-outline-variant)); }
.subsystem-inspector__technical p { margin: 3px 0; overflow-wrap: anywhere; }
.subsystem-inspector summary { cursor: pointer; padding: 7px 0; font-size: 13px; }
.subsystem-inspector__search { display: flex; align-items: center; gap: 10px; font-size: 12px; color: rgb(var(--v-theme-on-surface-variant)); margin: 12px 0; }
.subsystem-inspector__search input { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid rgb(var(--v-theme-outline-variant)); border-radius: 6px; color: rgb(var(--v-theme-on-surface)); }
.subsystem-inspector__clear { min-height: 44px; min-width: 44px; padding: 0 12px; font-size: 13px; color: rgb(var(--v-theme-subsystem)); border: 1px solid rgb(var(--v-theme-outline-variant)); border-radius: 8px; cursor: pointer; }
.subsystem-inspector__file-tools { display: flex; align-items: center; gap: 12px; margin: 8px 0; flex-wrap: wrap; }
.subsystem-inspector__file-tools .subsystem-inspector__search { flex: 1; margin: 0; }
.subsystem-inspector__file-tools input, .subsystem-inspector__sort select { min-height: 44px; font: inherit; }
.subsystem-inspector__sort { display: flex; align-items: center; gap: 8px; font-size: 12px; color: rgb(var(--v-theme-on-surface-variant)); }
.subsystem-inspector__sort select { max-width: 190px; padding: 6px 8px; border: 1px solid rgb(var(--v-theme-outline-variant)); border-radius: 6px; background: rgb(var(--v-theme-surface-container-lowest)); color: rgb(var(--v-theme-on-surface)); }
.subsystem-inspector button:focus-visible, .subsystem-inspector summary:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
@media (max-width: 600px) { .subsystem-inspector__signature { grid-template-columns: 64px minmax(0, 1fr); gap: 2px 6px; } .subsystem-inspector__signature .subsystem-inspector__source { grid-column: 2; grid-row: auto; max-width: 100%; } .subsystem-inspector__signature small { font-size: 9px; white-space: nowrap; } .subsystem-inspector:not(.subsystem-inspector--embedded) { top: 8px; right: 8px; bottom: 32px; width: calc(100% - 16px); } .subsystem-inspector__header { padding: 12px 16px; } .subsystem-inspector__body { padding: 10px 16px; } }
@media (max-width: 600px) { .subsystem-inspector__consumers, .subsystem-inspector__no-imports { margin-left: 10px; } .subsystem-inspector__consumers summary, .subsystem-inspector__consumer { min-height: 44px; } }
.subsystem-inspector__program { display: block; width: 100%; padding: 10px 0; text-align: left; border-bottom: 1px solid rgb(var(--v-theme-outline-variant)); cursor: pointer; color: inherit; }
.subsystem-inspector__program span { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; font-size: 12px; line-height: 18px; color: rgb(var(--v-theme-on-surface-variant)); margin-top: 2px; }
</style>

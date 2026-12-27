<template>
  <div
    class="vibe64-stream-terminal"
    :style="{ '--vibe64-stream-terminal-background': terminalColours.background, '--vibe64-stream-terminal-foreground': terminalColours.foreground }"
    :aria-label="ariaLabel"
    aria-live="off"
    role="log"
    tabindex="0"
  >
    <div ref="terminalHost" class="vibe64-stream-terminal__mount" />
    <p v-if="terminalError" class="vibe64-stream-terminal__error text-body-medium" role="alert">
      {{ terminalError }}
    </p>
  </div>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import stripAnsi from "strip-ansi";
import { useVibe64TerminalDisplay } from "@/composables/useVibe64TerminalDisplay.js";
import { terminalColours } from "@/theme/terminal.js";

/**
 * A read-only terminal that shows output streamed to it through `append`:
 * nothing typed in it goes anywhere, so its connection only answers the
 * display's size bookkeeping.
 */
const STREAM_TERMINAL_CONNECTION = Object.freeze({
  cancelTerminalResizeReport() {},
  resetInitialTerminalResize() {},
  resetReportedTerminalSize() {},
  scheduleTerminalResizeReport() {},
  async sendTerminalData() {
    return false;
  }
});

/**
 * The most text the terminal keeps for a copy: the display keeps only its scrollback rows, so a stream that runs on
 * for as long as it is open keeps its latest output, and the copy says that earlier output is not kept.
 */
const KEPT_TEXT_CHARACTERS = 2 * 1024 * 1024;
const EARLIER_OUTPUT_NOT_KEPT = "… earlier output not kept …\n";

/** xterm moves to the next line only on CR LF, so a lone LF gains its CR. */
function terminalLineEndings(chunk, afterCarriageReturn) {
  const converted = chunk.replace(/(?<!\r)\n/gu, "\r\n");
  return afterCarriageReturn && chunk.startsWith("\n") ? converted.slice(1) : converted;
}

const props = defineProps({
  ariaLabel: {
    default: "Output",
    type: String
  },
  scrollback: {
    default: 5000,
    type: Number
  }
});

const emit = defineEmits(["follow-change"]);

const terminalHost = ref(null);
const terminalError = ref("");
const appendedChunks = [];
let keptCharacters = 0;
let earlierOutputDropped = false;
let lastChunkEndedWithCarriageReturn = false;

const display = useVibe64TerminalDisplay({
  connection: STREAM_TERMINAL_CONNECTION,
  terminalHost,
  terminalError,
  readOnly: () => true,
  fitOnResize: () => true,
  reportOutput() {},
  scrollbackRows: props.scrollback
});

function append(text) {
  const chunk = String(text ?? "");
  if (!chunk) {
    return;
  }
  appendedChunks.push(chunk);
  keptCharacters += chunk.length;
  while (keptCharacters > KEPT_TEXT_CHARACTERS && appendedChunks.length > 1) {
    keptCharacters -= appendedChunks.shift().length;
    earlierOutputDropped = true;
  }
  display.appendTerminalOutput(terminalLineEndings(chunk, lastChunkEndedWithCarriageReturn));
  lastChunkEndedWithCarriageReturn = chunk.endsWith("\r");
}

function reset() {
  appendedChunks.length = 0;
  keptCharacters = 0;
  earlierOutputDropped = false;
  lastChunkEndedWithCarriageReturn = false;
  display.resetTerminalDisplay();
}

/** What the terminal shows, as text: its colour and cursor codes are for the display, never for a copy. */
function text() {
  return (earlierOutputDropped ? EARLIER_OUTPUT_NOT_KEPT : "") + stripAnsi(appendedChunks.join(""));
}

function followLatest() {
  display.scrollTerminalToBottom();
}

watch(display.terminalFollowing, (following) => {
  emit("follow-change", following);
});

onMounted(() => {
  void display.setupTerminalUi();
});

onBeforeUnmount(() => {
  display.disposeTerminalDisplay();
});

defineExpose({
  append,
  followLatest,
  reset,
  text
});
</script>

<style scoped>
.vibe64-stream-terminal {
  background: var(--vibe64-stream-terminal-background);
  border-radius: 0.45rem;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 12rem;
  min-width: 0;
  overflow: hidden;
  padding: 0.5rem;
}

.vibe64-stream-terminal:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}

.vibe64-stream-terminal__mount {
  flex: 1 1 auto;
  min-height: 0;
}

.vibe64-stream-terminal__mount :deep(.xterm) {
  height: 100%;
}

/* xterm.css paints its viewport black, which shows below the last whole row: it takes the terminal's own background. */
.vibe64-stream-terminal__mount :deep(.xterm .xterm-viewport) {
  background-color: var(--vibe64-stream-terminal-background);
}

.vibe64-stream-terminal__error {
  /* The terminal is dark in either appearance, so its message keeps the terminal's own text colour. */
  color: var(--vibe64-stream-terminal-foreground);
  margin: 0.5rem 0 0;
}
</style>

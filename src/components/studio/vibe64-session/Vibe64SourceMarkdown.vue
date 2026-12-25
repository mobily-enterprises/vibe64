<script setup>
import { computed } from "vue";
import { Marked } from "marked";
import GithubMarkdown from "@/components/studio/GithubMarkdown.vue";
import { markdownDocumentLinkTarget } from "@/lib/vibe64SourceEditorLinks.js";

// A session's Markdown file, formatted. An AI writes these files, so the preview
// loads no image, as lesson text and teacher notes do: an image would make the
// person's browser request whatever address the file names. An image of the
// project's own files becomes a link to it (the editor opens it in its image
// preview); any other image shows its alt text, and the shared allowlist keeps no
// <img> of raw HTML (images: false). The editor handles clicks on links.
const props = defineProps({
  // The document's path in the source tree, which its relative links start from.
  path: { type: String, default: "" },
  text: { type: String, default: "" }
});
const renderer = new Marked({
  async: false,
  gfm: true,
  walkTokens(token) {
    if (token.type !== "image") return;
    if (markdownDocumentLinkTarget(props.path, token.href)) {
      token.type = "link";
      // An image with no alt text is named by its address, so its link has words to see and click.
      if (!token.text) token.tokens = [{ type: "text", raw: token.href, text: token.href }];
      return;
    }
    token.type = "text";
    token.raw = token.text = token.text || "";
    delete token.tokens;
  }
});
const html = computed(() => props.text ? renderer.parse(props.text) : "");
</script>

<template>
  <GithubMarkdown :html="html" :images="false" />
</template>

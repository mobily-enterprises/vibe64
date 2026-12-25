---
title: Why Vibe64
description: Vibe64 gives AI a safe workspace and the project context needed to make understandable, verifiable changes.
layout: doc
aside: false
---

<script setup>
import { withBase } from "vitepress";
</script>

<div class="vibe-marketing vibe-home">
<section class="vibe-hero">
<div class="vibe-hero__inner">
<div class="vibe-mode-pill" role="group" aria-label="Vibe64 principles">
<span>Safe workspace</span>
<span>Project context</span>
<em>Checked</em>
</div>
<h1>Make beautiful apps, inside and out</h1>
<p>
Vibe64 gives your coding agent an isolated place to work, while Genesis explains
what the product is, how the code is organised, and which technology rules apply.
</p>
<div class="vibe-prompt-box">
<div class="vibe-prompt-box__text">Make a change to my project</div>
<div class="vibe-prompt-box__footer">
<span>+</span>
<strong>Start safely</strong>
<a :href="withBase('/start-building')" aria-label="Start building">↑</a>
</div>
</div>
</div>
</section>

<section class="vibe-showcase-list" aria-label="Why Vibe64">
<article class="vibe-showcase-card">
<div class="vibe-showcase-copy">
<p class="vibe-step"><strong>01</strong> / 04 <span>Your real project stays safe</span></p>
<h2>Each task gets an isolated Git workspace.</h2>
<p>
Try the change, inspect the diff, run checks, and keep it only when it is ready.
Unrelated work in the main checkout stays outside the session.
</p>
<a class="vibe-button vibe-button--primary" :href="withBase('/start-building')">Start building</a>
</div>
<div class="vibe-showcase-visual vibe-showcase-visual--worktree" aria-hidden="true">
<div class="vibe-browser-mock">
<div class="vibe-browser-bar"><span></span><span></span><span></span><em>vibe64/session</em></div>
<div class="vibe-workflow-board">
<div><b>task</b><span>one clear job</span></div>
<div><b>workspace</b><span>isolated</span></div>
<div><b>main project</b><span>left alone</span></div>
<div><b>status</b><span>ready to review</span></div>
</div>
</div>
</div>
</article>

<article class="vibe-showcase-card vibe-showcase-card--reverse">
<div class="vibe-showcase-copy">
<p class="vibe-step"><strong>02</strong> / 04 <span>Context belongs to the project</span></p>
<h2>Genesis gives the agent intent, structure, and technology guidance.</h2>
<p>
The Blueprint records product intent. Program explains public operations by
subsystem. Stack selects relevant guidance, skills, resources, indexers, and
verification commands without forcing every project into a Vibe64 project type.
</p>
<a class="vibe-button vibe-button--primary" :href="withBase('/supported-tech')">Technology support</a>
</div>
<div class="vibe-showcase-visual vibe-showcase-visual--prompt" aria-hidden="true">
<div class="vibe-terminal-mock">
<p>Project guidance</p>
<code>Use existing public operations and helpers.</code>
<code>Follow the selected Stack and Agent Skills.</code>
<code>Verify the concrete result.</code>
</div>
</div>
</article>

<article class="vibe-showcase-card">
<div class="vibe-showcase-copy">
<p class="vibe-step"><strong>03</strong> / 04 <span>Understand what changed</span></p>
<h2>Review the code, its checks, and two useful views of the system.</h2>
<p>
Machine City maps files and functions. Program City shows the smaller conceptual
view of subsystems and public operations. Both are derived navigation aids, not
claims that an AI proved the whole application correct.
</p>
<a class="vibe-button vibe-button--primary" :href="withBase('/start-building')">Start building</a>
</div>
<div class="vibe-showcase-visual vibe-showcase-visual--review" aria-hidden="true">
<div class="vibe-pr-mock">
<div class="vibe-pr-mock__top">Review evidence</div>
<ul>
<li><span></span> Git diff available</li>
<li><span></span> Declared checks run</li>
<li><span></span> Program explanation available</li>
<li><span></span> Risks stated clearly</li>
</ul>
</div>
</div>
</article>

<article class="vibe-showcase-card vibe-showcase-card--reverse">
<div class="vibe-showcase-copy">
<p class="vibe-step"><strong>04</strong> / 04 <span>Execution stays controlled</span></p>
<h2>Vibe64 owns the machine-facing work.</h2>
<p>
Vibe64 owns Git credentials, session processes, ports, previews, proxying, and
its exact managed browser runtime. Genesis describes project requirements;
Vibe64 decides whether this host can run them safely.
</p>
<a class="vibe-button vibe-button--primary" :href="withBase('/start-building')">Start building</a>
</div>
<div class="vibe-showcase-visual vibe-showcase-visual--runtime" aria-hidden="true">
<div class="vibe-runtime-mock">
<div>Git <span>controlled</span></div>
<div>runtime <span>pinned</span></div>
<div>browser <span>managed</span></div>
<div>preview <span>isolated</span></div>
</div>
</div>
</article>
</section>

<section class="vibe-faq-section" aria-labelledby="vibe-faq-heading">
<div class="vibe-faq-inner">
<div class="vibe-faq-intro">
<p>FAQ</p>
<h2 id="vibe-faq-heading">Frequently asked questions</h2>
</div>
<div class="vibe-faq-list">
<details class="vibe-faq-item" open>
<summary>Is Vibe64 free?</summary>
<p>Yes. It is open source. Your AI provider, Git host, hosting provider, or other services may still have their own costs and limits.</p>
</details>

<details class="vibe-faq-item">
<summary>Does Vibe64 replace developers?</summary>
<p>No. It gives an agent better context and a safer place to work. People still decide what is intended, what is correct, and what should ship.</p>
</details>

<details class="vibe-faq-item">
<summary>Does it replace Git, Codex, or my framework?</summary>
<p>No. Vibe64 coordinates Git and the coding agent you use. Genesis supplies portable project context. Your source, framework, tools, and tests remain the application.</p>
</details>

<details class="vibe-faq-item">
<summary>What happens when the AI gets it wrong?</summary>
<p>The work remains isolated. Review the diff and evidence, ask for another change, or discard the session without declaring the mistake to be intended behavior.</p>
</details>

<details class="vibe-faq-item">
<summary>Will it work with my stack?</summary>
<p>A new project starts with a technology-neutral Genesis foundation and asks before selecting relevant Stack components. Existing repositories and local folders keep their own technology choices.</p>
</details>
</div>
</div>
</section>
</div>

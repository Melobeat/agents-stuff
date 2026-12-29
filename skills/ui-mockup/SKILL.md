---
name: ui-mockup
description: >-
  Create and compare browser mockups and wireframes for software UI decisions and related interface visuals such as layouts, themes, components, icons, and style guides. Use when asked for a UI preview or when a software-interface choice would benefit from visual comparison; offer first unless directly requested. Not for general slides, branding, illustrations, diagrams, routine styling tweaks, or nonvisual coding tasks.
compatibility: >-
  Portable Agent Skill; interactive browser controls are host-dependent. Use a static local HTML preview when they are unavailable.
---

# UI Mockup

Create local visual examples that help a user decide how an application interface or related UI asset should look. This is an exploratory design companion, not a live-app editor.

## Workflow

1. **Start with consent.** If the user directly requests a mockup, wireframe, comparison, or preview, begin. Otherwise, when a software UI decision would materially benefit from seeing options, briefly offer a visual preview and wait. If the user asks for text-only guidance or declines a preview, continue in text without generating or re-offering one. Do not turn conceptual discussion or routine coding into a preview task.
2. **Gather only needed context.** Clarify the design question, relevant constraints, target platform or viewport, and where to save the preview. For the location, offer concrete options (for example, a dedicated folder outside the project, a project-local scratch folder, or a path they name); if they have no preference, use a dedicated folder outside the project. Inspect only relevant UI code, theme definitions, and assets, read-only. Reuse the project's visual system unless asked to change it; avoid unrelated or sensitive files and use representative placeholders instead of real data when possible.
3. **Choose fidelity.** For a native GUI (for example, WPF), confirm whether the requested preview is a browser concept or must be native-rendered when that is unclear. A browser mockup is not proof of native control behavior or rendering. If the requested fidelity cannot be provided with available tools, explain the limit instead of implying otherwise.
4. **Create the options.** For a comparison, default to 2–3 meaningfully different directions; for a single showcase, create one. Put the options on one self-contained HTML page (stacked sections or a simple switcher), using the same sample content, state, and viewport for each so differences stay comparable. Label each option with a short name and rationale, and explain what changes and what stays fixed. Use HTML/CSS and inline SVG where useful. Write previews to the agreed location. Do not modify application source in preview mode.
5. **Show and collect feedback.** Before sharing, verify statically that the HTML's assets are self-contained or local (except any explicitly approved network use), that referenced files are present, and that every option is labeled. If the host can render the preview, open it once at the target viewport (or a representative default) and check that it loads, the options are clearly labeled and meaningfully distinct, and there is no obvious overflow. If you cannot render it, do not claim visual verification. Use interactive browser feedback only when the host already supports it; otherwise, provide the local HTML file path and simple instructions to open it. Collect the user's selection or comments in chat, and revise as requested.
6. **Offer implementation separately.** After a design is selected, ask whether the user wants it implemented. Selection alone is not permission to edit. Change project files only after a separate, explicit go-ahead; then follow the existing stack and conventions, validate the change, and report what changed. If implementation is not approved, stop at the preview.

## Local and dependency boundaries

- Keep previews local. Do not upload project content, publish a preview, load remote assets, or call an external design catalog unless the user explicitly asks and approves the specific network use.
- Do not inject a preview into a running application or act as a live-page editor.
- Prefer host tools already available. Before installing any helper, explain its purpose, source, scope, and command, then wait for approval. If approval is declined, use a static HTML preview instead.
- If a local preview server is needed and available, bind it to loopback only, stop it after the review, and do not expose it publicly. Keep generated preview files until the user asks for cleanup; do not delete them automatically.

## Finish

Report the preview location, the options shown, relevant fidelity or host limitations, and whether any project files were changed. Clearly distinguish a visual concept from an implemented or native-rendered interface.

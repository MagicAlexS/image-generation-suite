# Changelog

## 1.4.1 — 2026-12-05

- Fix list tabs (Characters, Styles, LoRAs, Macros): lists now scroll internally instead of pushing entries below the window, keep their scroll position when an item is selected, and show a visible scrollbar.
- Replace the outfit description single-line input with a multi-line textarea that wraps on narrow screens.
- Support loading the extension over plain HTTP (e.g. LAN access without HTTPS) by replacing crypto.randomUUID with a fallback implementation.
- Support prompt injection in text completion mode via a user-placed {{igs_injection}} tag that is resolved in place at generation time; without the tag, instructions are appended to the end of the prompt. Position/depth settings remain chat-completion only.
- Align the extension's entry in the extensions menu with the other entries.
- Expand regression coverage to 45 automated tests, all passing.

## 1.4.0 — 2026-10-05

- Add SillyTavern settings, custom ComfyUI, and custom A1111 / Forge connection modes. New profiles follow the host's image-generation configuration; existing profiles retain their custom settings.
- Use SillyTavern's native image command in host mode and reuse its saved image URL through the extension's existing insertion flow.
- Place ComfyUI workflow selection before connection and parameters. Support shared workflow loading, new workflows, API-format JSON imports, editing, and saving copies.
- Add typed custom variables, replacement previews, workflow validation, and hints showing which generation parameters the workflow uses.
- Simplify parameter controls with size presets, width/height swapping, random seed selection, and collapsible advanced settings. Preserve independent parameters when switching custom modes.
- Expand Simplified Chinese UI text and regression coverage. All 40 automated tests pass; browser interaction checks use mocked backend responses. Real image generation has not been verified against a running backend.

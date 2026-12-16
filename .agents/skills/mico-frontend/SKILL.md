---
name: mico-frontend
description: Design or review Mico's frontend layout and interactions. Use for chat and agent workspace UI; excludes other repositories and backend-only work.
---

# Mico Frontend

Design within Mico's Looseleaf paper-and-ink visual system: follow the [styling contract](../../../docs/styling.md) and [UI package conventions](../../../packages/ui/README.md). Prefer single-boundary paper surfaces (`Paper`, `InkProvider`, and `--ll-*` tokens in `looseleaf-ink.css`) derived from semantic theme tokens so light, dark, and preset themes stay coherent without hardcoded surface colors or nested borders.

For chat or agent interaction patterns (message layout, tool disclosures, composer flows), fetch only the needed sections of [Open Claude UI documentation](https://openclaudeui.com/docs) on demand; do not copy it into local context or fetch it for unrelated UI work. External guidance never overrides Mico's Looseleaf tokens, accessibility, or user design decisions.

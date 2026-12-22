---
name: "OrbitDesk — Quiet Studio"
description: "Editorial, zero-gradient design system for OrbitDesk. Warm paper light mode (#FAF9F7) and warm graphite dark mode (#111110), Instrument Serif display headings, Geist UI/body, JetBrains Mono metadata, and restrained vermilion reserved for unsent Gmail drafts & final send."
---

## Overview

**OrbitDesk · Quiet Studio** replaces gradients, neon glows, and colored card clutter with calm, gallery-grade software craft inspired by warm editorial tools and Swiss precision interfaces. Every screen follows the **90 / 8 / 2** visual rule:

- **90% Neutral Canvas & Ink:** Flat warm paper (`#FAF9F7`) in Light mode and warm graphite (`#111110`) in Dark mode, separated by crisp `1px` hairlines (`#E3E0D8` / `#2B2A26`).
- **8% Monochrome Controls:** Primary buttons, active toggles, and the send arrow use solid ink (`#171614` on light / `#F2F0EA` on dark).
- **2% Restrained Vermilion Accent:** `#C2412D` (light) / `#E0644E` (dark) is reserved exclusively for unsent Gmail draft attention and the final human-approved `Approve & Send` / `Send this exact reply` action.

## Typography

- **Display / Editorial Greetings & Modal Titles:** `Instrument Serif` (`400`)
- **UI & Body:** `Geist` (`400 / 500 / 600 / 700`)
- **Eyebrows, Timestamps, Metadata & Shortcuts:** `JetBrains Mono` (`400 / 500`, `tabular-nums`)

## Color Tokens

```yaml
colors:
  light:
    bg: "#FAF9F7"
    surface: "#FFFFFF"
    sidebar: "#F3F1EC"
    subtle: "#ECEAE3"
    hairline: "#E3E0D8"
    hairline-strong: "#D3CFC4"
    ink: "#171614"
    ink-secondary: "#5A5750"
    ink-muted: "#8B877E"
    vermilion: "#C2412D"
  dark:
    bg: "#111110"
    surface: "#181816"
    sidebar: "#141413"
    subtle: "#22211F"
    hairline: "#2B2A26"
    hairline-strong: "#3B3934"
    ink: "#F2F0EA"
    ink-secondary: "#A8A49B"
    ink-muted: "#6E6A62"
    vermilion: "#E0644E"
  account-dots:
    personal: "#2563A6 / #6EA8E5"
    edu: "#5B4B9E / #A799E2"
    work: "#2E6F5E / #68B49E"
    alt: "#A16207 / #D9A441"
    club: "#A33D48 / #E07A86"
    archive: "#6B5B95 / #B1A3DC"
```

## Layout & Safety Rules

- **Open Chat Canvas:** Unboxed assistant replies directly on the paper/graphite background with hairline dividers; subtle neutral bubbles only for user messages; rounded `1px`-bordered floating composer.
- **Per-Chat Account Chips:** Monochrome hairline pills with deterministic `6.5px` muted editorial dots (`data-acct-idx="0..5"`).
- **Minimalist Send Confirmation Sheet:** Clean hairline metadata ledger, full readable draft body, mandatory authorization checkbox, and two actions (`Cancel` + vermilion `Send this exact reply`).
- **Strict Scope:** Google Classroom remains strictly read-only; Zoho Mail is Phase 2 roadmap only; Microsoft/Outlook and WhatsApp are excluded.

## Figma Reference

- File: `https://www.figma.com/design/ODLGS0m9frhcUplq9ZvgBW/OrbitDesk`
- Canonical Page: `05 · OrbitDesk Quiet Studio` (node `33:2`)

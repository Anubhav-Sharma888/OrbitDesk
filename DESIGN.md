---
name: "OrbitDesk — Luminous Command Center"
description: "A vibrant, tactile, daylight-first design system for OrbitDesk, unifying 9 Google Workspace apps, BYOK AI Agent, and remote MCP tools across personal, work, and student accounts."
---

## Overview

OrbitDesk is a multi-account personal command center built to feel alive, luminous, and joyful rather than clinical or wireframe-dull. The aesthetic pairs **Crisp Sky & Coral** daylight surfaces with **Tactile Pill & Soft Squircle** geometry, subtle translucent layering, and crisp CSS gradients. Every screen balances high-density Workspace orchestration (9 Google apps, AI tool traces, human-approval reply cards, and permission matrices) with generous breathing room, clear focal hierarchy, and unmistakable visual warmth.

## Colors

The palette is anchored in a luminous **Azure Primary** (`#006194` light / `#93CCFF` dark), a fresh **Teal Secondary** (`#006A61` light / `#6BD8CB` dark) for sync and momentum states, and a vibrant **Coral Tertiary** (`#B90538` light / `#FFB2B7` dark) for urgent deadlines and human-approval highlights. Light-mode surfaces step cleanly from `#F7F9FF` sky-tinted canvas to `#FFFFFF` elevated cards (`surface-container-lowest`) and `#F1F4FA` / `#EBEEF4` recessed containers.

- **Primary:** Represents focus, primary actions (`+ Quick task`, `Review & send`), and active navigation pills.
- **Secondary:** Represents live sync, momentum progress, and completed tool traces (`OK`).
- **Tertiary:** Represents high-priority deadlines, coral highlights, and human-in-the-loop attention markers.
- **Warning / Amber:** Dedicated to safety guardrails (protected internal Sheets, manual send approval reminders).

```yaml
colors:
  success: "#0D9488"
  on-success: "#1D1D1D"
  success-container: "#CCFBF1"
  on-success-container: "#115E59"
  warning: "#D97706"
  on-warning: "#2A2A2A"
  warning-container: "#FEF3C7"
  on-warning-container: "#92400E"
  info: "#0284C7"
  on-info: "#131313"
  info-container: "#E0F2FE"
  on-info-container: "#075985"
  light:
    primary: "#006194"
    on-primary: "#FFFFFF"
    primary-container: "#007BB9"
    on-primary-container: "#FDFCFF"
    secondary: "#006A61"
    on-secondary: "#FFFFFF"
    secondary-container: "#86F2E4"
    on-secondary-container: "#006F66"
    tertiary: "#B90538"
    on-tertiary: "#FFFFFF"
    tertiary-container: "#DC2C4F"
    on-tertiary-container: "#FFFBFF"
    error: "#BA1A1A"
    on-error: "#FFFFFF"
    error-container: "#FFDAD6"
    on-error-container: "#93000A"
    background: "#F7F9FF"
    on-background: "#181C20"
    surface: "#F7F9FF"
    surface-dim: "#D7DAE0"
    surface-bright: "#F7F9FF"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#F1F4FA"
    surface-container: "#EBEEF4"
    surface-container-high: "#E5E8EE"
    surface-container-highest: "#DFE3E8"
    on-surface: "#181C20"
    surface-variant: "#DBE3EE"
    on-surface-variant: "#3F4850"
    outline: "#707881"
    outline-variant: "#BFC7D2"
    inverse-surface: "#2D3135"
    inverse-on-surface: "#EEF1F7"
    inverse-primary: "#93CCFF"
    shadow: "#000000"
    scrim: "#000000"
  dark:
    primary: "#93CCFF"
    on-primary: "#003351"
    primary-container: "#3198DC"
    on-primary-container: "#001524"
    secondary: "#6BD8CB"
    on-secondary: "#003732"
    secondary-container: "#29A195"
    on-secondary-container: "#001D1A"
    tertiary: "#FFB2B7"
    on-tertiary: "#67001B"
    tertiary-container: "#FF516A"
    on-tertiary-container: "#300008"
    error: "#FFB4AB"
    on-error: "#690005"
    error-container: "#93000A"
    on-error-container: "#FFDAD6"
    background: "#101418"
    on-background: "#DFE3E8"
    surface: "#101418"
    surface-dim: "#101418"
    surface-bright: "#353A3E"
    surface-container-lowest: "#0A0F13"
    surface-container-low: "#181C20"
    surface-container: "#1C2024"
    surface-container-high: "#262A2F"
    surface-container-highest: "#31353A"
    on-surface: "#DFE3E8"
    surface-variant: "#3F4850"
    on-surface-variant: "#BFC7D2"
    outline: "#89929B"
    outline-variant: "#3F4850"
    inverse-surface: "#DFE3E8"
    inverse-on-surface: "#2D3135"
    inverse-primary: "#006398"
    shadow: "#000000"
    scrim: "#000000"
```

## Typography

OrbitDesk uses **Outfit** for expressive, geometric headlines and hero metrics, **Hanken Grotesk** for crisp, highly legible body copy and dense permission labels, and **Red Hat Mono** for script property names, MCP tool trace identifiers, and timestamps. All numbers in metrics, countdowns, and badges use `tabular-nums`.

```yaml
typography:
  display-lg:
    fontFamily: "Outfit"
    fontSize: 40px
    fontWeight: 700
    lineHeight: 46px
    letterSpacing: -0.75px
  display-lg-mobile:
    fontFamily: "Outfit"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.5px
  headline-lg:
    fontFamily: "Outfit"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.4px
  headline-md:
    fontFamily: "Outfit"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.25px
  headline-sm:
    fontFamily: "Outfit"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  title-md:
    fontFamily: "Hanken Grotesk"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Hanken Grotesk"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0px
  body-md:
    fontFamily: "Hanken Grotesk"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Hanken Grotesk"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.1px
  label-lg:
    fontFamily: "Hanken Grotesk"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Hanken Grotesk"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.25px
  label-sm:
    fontFamily: "Hanken Grotesk"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 14px
    letterSpacing: 0.35px
  mono-md:
    fontFamily: "Red Hat Mono"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "Red Hat Mono"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

Desktop screens (`1440x900`) use a persistent `240px` left navigation rail paired with a fluid main workspace (`padding: 24px`, `gap: 20px` between bento cards). Mobile screens (`390x844`) collapse into a single-column scroll with `16px` horizontal gutters, `16px` card gaps, and a floating bottom glass dock with `96px` bottom clearance. A strict `4px` base unit (`4px`, `8px`, `12px`, `16px`, `20px`, `24px`, `32px`) governs all internal padding and grid gutters.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 20px
  gutter-2xl: 24px
  section: 32px
  page-margin: 24px
```

## Elevation & Depth

OrbitDesk combines **tonal surface stepping** with **soft sky-tinted ambient shadows** and **1px translucent hairline borders** (`outline-variant` at subtle opacity). Elevated cards sit on `light-surface-container-lowest` (`#FFFFFF`) over `light-surface` (`#F7F9FF`), with crisp CSS gradients reserved for the Living Orbit core, quick-access app tiles, and active primary pills. Heavy full-screen animated blurs are avoided; subtle translucent glass (`bg-light-surface-container-lowest/90 backdrop-blur-md`) is used only on floating mobile docks and modal overlays.

## Shapes

Tactile Pill & Soft Squircle geometry gives OrbitDesk its friendly, modern feel. Primary cards use `16px` (`md`) or `20px` (`lg`) corners, inner tiles step down to `12px` (`DEFAULT`), and all action buttons, status pills, nav active indicators, and prompt chips use `9999px` (`full`) pill radii.

```yaml
rounded:
  sm: 8px
  DEFAULT: 12px
  md: 16px
  lg: 20px
  xl: 24px
  full: 9999px
```

## Motion & Micro-interaction

Interactions feel immediate and tactile. Hover and press states settle in `120ms` (`state-change`), while drawers, modals, and trace cards expand in `220ms` (`surface-enter`). Orbit rings use gentle, low-CPU CSS transforms or static luminous halos; layout-thrashing animations are never used.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone:** Warm, clear, action-oriented, and trustworthy. Never robotic or hype-heavy.
- **Capitalisation:** Sentence case for headings, labels, and buttons (`Sync now`, `Review & send`, `Connect a Google account`).
- **Safety & Transparency:** Always surface human-in-the-loop boundaries clearly (`v1 · Not sent`, `Human approval required`, `Read-only`).
- **Numbers & Dates:** Use `tabular-nums`, concise relative dates (`Today · 2:30 PM`, `Dec 22`), and clear account badges (`Personal`, `Work`, `Edu`).

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Chip** → `@components/chip.html` — `chip-action`, `chip-input`, `chip-with-icon`
- **Toggle** → `@components/toggle.html` — `toggle-standard`, `toggle-label`, `toggle-description`

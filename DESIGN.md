---
name: "OrbitDesk — Haven v3.0"
description: "Calm, high-clarity design system for OrbitDesk. Morning Mist (#F3F6F5) light mode and Deep Fjord (#0F1616) dark mode, Plus Jakarta Sans display/headlines, DM Sans body, JetBrains Mono metadata, diffuse whisper shadows, and semantic pastel categorization."
---

## Overview

**OrbitDesk · Haven v3.0** pairs serene misty surfaces with crisp teal identity and calm semantic pastels inspired by modern calm-productivity tools (Craft, Things, Amie). Every screen prioritizes legibility, generous breathing room, diffuse whisper shadows, and strict human-in-the-loop safety — with **zero CSS gradients** and **zero neon glows**.

- **Morning Mist (Light):** Soft neutral canvas (`#F3F6F5`), crisp white cards (`#FFFFFF`), whisper-tinted sidebar (`#EDF2F0`), subtle sage-grey hairlines (`#DCE5E2`), deep forest-slate ink (`#142624`).
- **Deep Fjord (Dark):** Calm dark fjord canvas (`#0F1616`), elevated slate-teal surfaces (`#172121`), recessed rail (`#131C1C`), subtle borders (`#263534`), crisp mist ink (`#E8F1EF`).
- **Primary Brand Teal:** `#1A6F67` (light, white ink AA+) / `#56BBAE` (dark, `#0F1616` ink AA+).
- **Coral Approvals & Hard Caps:** `#C64B55` fill (deepened for AA white text in both light & dark modes) reserved for unsent Gmail draft attention, human approval gates, and hard weekly spend caps.

## Typography

- **Display / Headings / Modals:** `Plus Jakarta Sans` (`400 / 500 / 600 / 700`)
- **UI & Body:** `DM Sans` (`400 / 500 / 600`)
- **Eyebrows, Timestamps, Usage Meters & Metadata:** `JetBrains Mono` (`400 / 500`, `tabular-nums`)

## Color Tokens

### Surfaces & Ink

| Token | Light (*Morning Mist*) | Dark (*Deep Fjord*) | Usage |
| --- | --- | --- | --- |
| `--bg` | `#F3F6F5` | `#0F1616` | App canvas |
| `--surface` | `#FFFFFF` | `#172121` | Cards, sheets, composer |
| `--surface-low` | `#EDF2F0` | `#131C1C` | Subtle rows, inset panels |
| `--surface-container` | `#E9EFED` | `#1D2929` | Pills, containers |
| `--surface-high` | `#E2EAE7` | `#233130` | Hover states, user bubbles |
| `--sidebar-bg` | `#EDF2F0` | `#131C1C` | Persistent left rail & drawer |
| `--border` | `#DCE5E2` | `#263534` | Hairline dividers |
| `--border-strong` | `#C4D2CE` | `#384B4A` | Input & button borders |
| `--text` | `#142624` | `#E8F1EF` | Primary ink |
| `--muted` | `#4C6360` | `#9BB2AE` | Secondary copy |
| `--subtle` | `#647A77` | `#829A96` | Metadata & hints (WCAG AA) |
| `--primary` | `#1A6F67` | `#56BBAE` | Brand teal / seafoam accent |
| `--on-primary` | `#FFFFFF` | `#0F1616` | Text on primary fill |
| `--primary-container` | `#155953` | `#45A89C` | Primary hover fill |
| `--primary-soft` | `#E0F2EF` | `#193533` | Active nav & soft badges |
| `--primary-line` | `rgba(26,111,103,0.28)` | `rgba(86,187,174,0.32)` | Primary hairline borders |

### Semantic Pastels

| Role | Light Accent / Bg / Fg | Dark Accent / Bg / Fg | Usage |
| --- | --- | --- | --- |
| **Gmail Sky** (`--info`) | `#466AE0` / `#ECF0FD` / `#3050BD` | `#7B98F5` / `#1D2640` / `#A8BDF8` | Gmail messages & inbox blocks |
| **Calendar Apricot** (`--warning`) | `#D6722E` / `#FDF1E7` / `#9A4E1A` | `#EA9659` / `#352319` / `#F3B78B` | Calendar events & reminders |
| **Classroom Sage** (`--success`) | `#2A7E56` / `#E5F4EC` / `#1E5E3F` | `#61BC90` / `#193025` / `#8CD3AF` | Classroom (read-only) & synced status |
| **AI / Automation Dusty Iris** (`--ai`) | `#685EB0` / `#EFEFF9` / `#4B4388` | `#9E96DF` / `#26233B` / `#C4BFF0` | AI assistant, automations, milestones |
| **Coral Approvals & Hard Caps** (`--tertiary`) | `#C64B55` / `#FCEDEE` / `#A53841` | `#C64B55` / `#381E22` / `#F0939A` | Unsent draft approval & hard spend cap |

## Elevation & Radii

- **Radii:** `--r-sm: 8px`, `--r-default: 11px`, `--r-md: 14px`, `--r-lg: 18px`, `--r-xl: 22px`, `--r-pill: 9999px`
- **Whisper Shadows (Light):**
  - `--shadow-card`: `0 4px 16px rgba(15, 36, 33, 0.05), 0 1px 2px rgba(15, 36, 33, 0.03)`
  - `--shadow-dock`: `0 8px 24px rgba(15, 36, 33, 0.08), 0 2px 6px rgba(15, 36, 33, 0.04)`
- **Zero Gradients / Zero Glows:** Solid surfaces and crisp hairlines only.

## Spatial Architecture

- **Desktop 3-Pane Workspace (`>= 1024px` / `>= 1280px`):**
  - `.haven-layout`: Responsive CSS grid hosting persistent `248px` left rail (`.haven-rail`), fluid center workspace (`.haven-main-col`), and optional `312px` right *Today Pulse* rail (`.haven-pulse-rail`, shown at `>= 1280px` on Chat & Dashboard).
  - Left rail holds brand mark (`orbitMark`), primary navigation (`.haven-rail-item`), compact connected accounts with colored dots (`.acct-dot`), weekly spend/usage anchor card (`.haven-spend-anchor`), and footer controls.
  - Right *Today Pulse* rail displays upcoming agenda strips (`.haven-agenda-block`), pending draft approval card (`.haven-pulse-card.is-approval`), and active spend milestone alerts.
- **Mobile Single-Column + Floating Pill Nav (`< 1024px`):**
  - `.haven-mobile-nav`: Floating rounded-pill bottom bar (`Today` · `Ask AI` · `Schedule` · `Accounts`), `>= 44px` hit height, whisper dock shadow, safe-area inset aware (`env(safe-area-inset-bottom)`), paired with bottom padding so scrollable content and toasts never hide beneath the dock.
  - Full slide-out `#chat-drawer` remains accessible from the slim top bar for Tasks, Routing, Activity, Settings, Sign out, and Switch server.
- **Sign-In Screen:** Calm soft teal orbital illustration box (`.haven-signin-art`) with concentric SVG rings, Haven orbital mark, and pastel satellite dots — zero gradients, pure DOM/SVG.

## Brand Mark & Safety Rules

- **Haven Orbital Mark (`orbitMark`):** Soft circle track (`opacity: 0.32`) + bold partial orbital arc + solid center dot, rendered inside a rounded teal badge (`.brand-orb`, `.topbar-orb`, `.auth-orb`).
- **Strict Scope:** Google Classroom remains strictly read-only; Gmail replies require explicit human approval before send; weekly hard spend caps block over-budget AI calls; zero `innerHTML` / inline scripts.

## Figma Reference

- File: `https://www.figma.com/design/mXNdNbk1AhxF4sEUR4WNhc`
- System: **OrbitDesk · Haven v3.0**

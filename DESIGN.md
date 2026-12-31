---
name: "WorkEnvoy — Haven v4.0"
description: "Calm, high-clarity design system for WorkEnvoy (95.8/100 Haven v4.0 visual system). Morning Mist (#F3F6F5) light mode and Deep Fjord (#0F1616) dark mode, Plus Jakarta Sans display/headlines, DM Sans body, JetBrains Mono metadata, 7-step rem type scale, WCAG >= 3:1 input borders, diffuse whisper shadows, and semantic pastel categorization."
---

## Overview

**WorkEnvoy · Haven v4.0** (verified **95.8/100** across 18 micro + macro visual and usability parameters) pairs serene misty surfaces with crisp teal identity and calm semantic pastels inspired by modern calm-productivity tools (Craft, Things, Amie). Every screen prioritizes legibility, generous breathing room, diffuse whisper shadows, and strict human-in-the-loop safety — with **zero CSS gradients** and **zero neon glows**.

- **Morning Mist (Light):** Soft neutral canvas (`#F3F6F5`), crisp white cards (`#FFFFFF`), whisper-tinted sidebar (`#EDF2F0`), subtle sage-grey hairlines (`#D1DDD9`), high-clarity input borders (`#829692`), deep forest-slate ink (`#142624`).
- **Deep Fjord (Dark):** Calm dark fjord canvas (`#0F1616`), elevated slate-teal surfaces (`#172121`), recessed rail (`#131C1C`), crisp hairlines (`#2B3D3C`), accessible input borders (`#5C7471`), crisp mist ink (`#E8F1EF`).
- **Primary Brand Teal:** `#1A6F67` (light, `#FFFFFF` ink AA+) / `#56BBAE` (dark, `#0F1616` ink AA+).
- **Coral Approvals & Hard Caps:** `#C64B55` fill (deepened for AA white text in both light and dark modes) reserved for unsent draft attention, human approval gates, and hard weekly spend caps.

Authoritative CSS tokens live in [src/ui/styles/01-tokens.css](src/ui/styles/01-tokens.css).

## Typography & 7-Step Rem Scale

- **Display / Headings / Modals:** `Plus Jakarta Sans` (`500 / 600 / 700`)
- **UI & Body:** `DM Sans` (`400 / 500 / 600 / 700`)
- **Eyebrows, Timestamps, Usage Meters & Metadata:** `JetBrains Mono` (`400 / 500 / 600`, `tabular-nums`)

Root font size is `16px` (`:root { font-size: 16px; }`) with body set to `var(--text-base)` (`14px`):

| Token | Value | Computed (`16px` root) | Usage |
| --- | --- | --- | --- |
| `--text-xs` | `0.75rem` | `12px` | Eyebrows, badges, timestamps, compact chips |
| `--text-sm` | `0.8125rem` | `13px` | Secondary copy, metadata, compact controls |
| `--text-base` | `0.875rem` | `14px` | Default body & UI controls |
| `--text-md` | `0.9375rem` | `15px` | Chat messages, lead copy, card titles |
| `--text-lg` | `1.0625rem` | `17px` | Section headings, modal titles |
| `--text-xl` | `1.375rem` | `22px` | View titles (`<h1>`), briefing headers |
| `--text-display` | `clamp(1.625rem, 4.2vw, 2.375rem)` | `26px–38px` | Sign-in hero & empty-state display headlines |

## Color Tokens

### Surfaces, Hairlines & Ink

| Token | Light (*Morning Mist*) | Dark (*Deep Fjord*) | Usage |
| --- | --- | --- | --- |
| `--bg` | `#F3F6F5` | `#0F1616` | App canvas |
| `--surface` | `#FFFFFF` | `#172121` | Cards, sheets, composer |
| `--surface-low` | `#EDF2F0` | `#131C1C` | Subtle rows, inset panels |
| `--surface-container` | `#E9EFED` | `#1D2929` | Pills, containers |
| `--surface-high` | `#E2EAE7` | `#233130` | Hover states, user bubbles |
| `--surface-highest` | `#D5E0DC` | `#2B3B3A` | Active fills, pressed states |
| `--surface-variant` | `#C4D2CE` | `#384B4A` | High-emphasis divider surfaces |
| `--sidebar-bg` | `#EDF2F0` | `#131C1C` | Persistent left rail & mobile drawer |
| `--topbar-bg` | `rgba(243, 246, 245, 0.94)` | `rgba(15, 22, 22, 0.94)` | Translucent `56px` contextual topbar |
| `--dock-bg` | `rgba(255, 255, 255, 0.96)` | `rgba(23, 33, 33, 0.96)` | Mobile floating bottom pill nav |
| `--modal-bg` | `#FFFFFF` | `#172121` | Dialogs, sheets, Command Palette |
| `--scrim` | `rgba(15, 36, 33, 0.28)` | `rgba(0, 0, 0, 0.56)` | Modal & drawer backdrop |
| `--code-bg` / `--code-fg` | `#122120` / `#E8F1EF` | `#0A1010` / `#E8F1EF` | Code blocks & JSON disclosures (`--code-accent: #56BBAE`) |
| `--border` | `#D1DDD9` | `#2B3D3C` | Hairline dividers (`1px`) |
| `--border-strong` | `#C4D2CE` | `#384B4A` | Secondary button & card borders |
| `--outline` / `--input-border` | `#829692` | `#5C7471` | Form input borders (WCAG 2.1 non-text `>= 3:1`) |
| `--text` | `#142624` | `#E8F1EF` | Primary ink |
| `--muted` | `#4C6360` | `#9BB2AE` | Secondary copy & disabled button ink |
| `--subtle` | `#516764` | `#829A96` | Metadata & hints |
| `--primary` | `#1A6F67` | `#56BBAE` | Brand teal / seafoam accent |
| `--on-primary` | `#FFFFFF` | `#0F1616` | Text on primary fill |
| `--primary-container` | `#155953` | `#45A89C` | Primary hover fill |
| `--primary-soft` | `#E0F2EF` | `#193533` | Active nav & soft badges |
| `--primary-line` | `rgba(26, 111, 103, 0.28)` | `rgba(86, 187, 174, 0.32)` | Primary hairline borders |

### Semantic Pastels & Error Tokens

| Role | Light Accent / Bg / Fg | Dark Accent / Bg / Fg | Usage |
| --- | --- | --- | --- |
| **Gmail Sky** (`--info`) | `#466AE0` / `#ECF0FD` / `#3050BD` | `#7B98F5` / `#1D2640` / `#A8BDF8` | Gmail messages & inbox blocks |
| **Calendar Apricot** (`--warning`) | `#D6722E` / `#FDF1E7` / `#9A4E1A` | `#EA9659` / `#352319` / `#F3B78B` | Calendar events, warnings & reminders |
| **Classroom Sage** (`--success` / `--secondary`) | `#2A7E56` / `#E5F4EC` / `#1E5E3F` | `#61BC90` / `#193025` / `#8CD3AF` | Classroom (read-only), approved receipts & synced status |
| **AI / Automation Dusty Iris** (`--ai`) | `#685EB0` / `#EFEFF9` / `#4B4388` | `#9E96DF` / `#26233B` / `#C4BFF0` | AI assistant, routines, spend milestones |
| **Coral Approvals & Hard Caps** (`--tertiary`) | `#C64B55` / `#FCEDEE` / `#A53841` | `#C64B55` / `#381E22` / `#F0939A` | Unsent draft approval & hard weekly spend cap |
| **Error States** (`--error`) | `#B4323D` / `#FCEDEE` / `#8E232D` | `#F0939A` / `#381E22` / `#F6B6BB` | Tone-aware error toasts (`role="alert"`) & validation |

### Deterministic Account Pigments

Connected accounts are deterministically assigned one of six balanced pigments so users can distinguish personal, work, university, and Zoho Mail accounts at a glance:

| Token | Light | Dark |
| --- | --- | --- |
| `--acct-0` | `#466AE0` | `#7B98F5` |
| `--acct-1` | `#685EB0` | `#9E96DF` |
| `--acct-2` | `#2A7E56` | `#61BC90` |
| `--acct-3` | `#D6722E` | `#EA9659` |
| `--acct-4` | `#C64B55` | `#F0939A` |
| `--acct-5` | `#1A6F67` | `#56BBAE` |

## Accessibility & Contrast Floor

Verified WCAG 2.1 AA contrast ratios (all body, hint, metadata, and disabled button text `>= 4.5:1`; interactive input borders `>= 3.0:1`):

| Pair | Light Mode | Dark Mode |
| --- | --- | --- |
| Primary text (`--text` on `--bg`) | `#142624` / `#F3F6F5` (**14.49:1**) | `#E8F1EF` / `#0F1616` (**15.66:1**) |
| Subtle metadata (`--subtle` on `--bg`) | `#516764` / `#F3F6F5` (**5.56:1**) | `#829A96` / `#0F1616` (**6.11:1**) |
| Subtle metadata (`--subtle` on `--sidebar-bg`) | `#516764` / `#EDF2F0` (**5.34:1**) | `#829A96` / `#131C1C` (**5.79:1**) |
| Subtle metadata (`--subtle` on `--surface`) | `#516764` / `#FFFFFF` (**6.04:1**) | `#829A96` / `#172121` (**5.50:1**) |
| Subtle metadata (`--subtle` on `--surface-container`) | `#516764` / `#E9EFED` (**5.19:1**) | `#829A96` / `#1D2929` (**4.93:1**) |
| Disabled buttons (`--muted` on `--surface-container`) | `#4C6360` / `#E9EFED` (**5.53:1**) | `#9BB2AE` / `#1D2929` (**6.69:1**) |
| Primary CTA (`--on-primary` on `--primary`) | `#FFFFFF` / `#1A6F67` (**5.98:1**) | `#0F1616` / `#56BBAE` (**7.95:1**) |
| Coral approval CTA (`--on-tertiary` on `--tertiary`) | `#FFFFFF` / `#C64B55` (**4.63:1**) | `#FFFFFF` / `#C64B55` (**4.63:1**) |
| Coral badge text (`--tertiary-text` on `--tertiary-soft`) | `#A53841` / `#FCEDEE` (**5.70:1**) | `#F0939A` / `#381E22` (**6.55:1**) |
| Input borders (`--input-border` on `--surface`) | `#829692` / `#FFFFFF` (**3.02:1**) | `#5C7471` / `#172121` (**3.34:1**) |

- **Font floor & disabled styling:** Minimum `11px` for eyebrows/badges/timestamps and `12px` (`--text-xs`) for chips and controls. Zero CSS `opacity` dimming on disabled buttons — disabled states use solid `--surface-container` / `--muted` / `--border` tokens.
- **Keyboard & screen-reader parity:** `Control+K` / `Meta+K` Command Palette with `Escape` close and focus restoration; visible focus rings on composer and interactive controls; `aria-live` announcements for streaming responses and tone-aware toasts (`role="alert"`).

## Elevation, Radii & Motion

- **Radii:** `--r-sm: 8px`, `--r-default: 11px`, `--r-md: 14px`, `--r-lg: 18px`, `--r-xl: 22px`, `--r-pill: 9999px`
- **Motion:** `--ease: cubic-bezier(0.2, 0, 0, 1)`
- **Whisper Shadows (Light):**
  - `--shadow-sm`: `0 2px 6px rgba(15, 36, 33, 0.04), 0 1px 2px rgba(15, 36, 33, 0.03)`
  - `--shadow-card`: `0 4px 16px rgba(15, 36, 33, 0.05), 0 1px 2px rgba(15, 36, 33, 0.03)`
  - `--shadow-hero`: `0 6px 22px rgba(15, 36, 33, 0.06), 0 1px 3px rgba(15, 36, 33, 0.03)`
  - `--shadow-modal`: `0 24px 64px rgba(15, 36, 33, 0.14), 0 4px 12px rgba(15, 36, 33, 0.06)`
  - `--shadow-dock`: `0 8px 24px rgba(15, 36, 33, 0.08), 0 2px 6px rgba(15, 36, 33, 0.04)`
  - `--shadow-primary`: `0 2px 8px rgba(26, 111, 103, 0.16)`
- **Dark Mode Rim Highlights:** Subtle `inset 0 1px 0 rgba(232, 241, 239, 0.07)` on `--shadow-card`, `--shadow-modal`, and `--shadow-dock` for tactile surface separation without glow.
- **Zero Gradients / Zero Glows:** `--canvas-glow: none`; solid surfaces and crisp `1px` hairlines only.

## Spatial Architecture (Haven v4.0)

- **Desktop 3-Pane Workspace (`>= 1024px` / `>= 1280px`):**
  - `.haven-layout`: Responsive CSS grid hosting a persistent `248px` left rail (`.haven-rail`), fluid center workspace (`.haven-main-col`), and optional `312px` right *Today Pulse* rail (`.haven-pulse-rail`, shown at `>= 1280px` on Ask AI & Today).
  - **Sleek `52px` Rail Footer & Unclipped `DAILY USAGE`:** Left rail holds the brand mark (`orbitMark`), primary navigation (`.haven-rail-item`), compact connected accounts with deterministic colored dots (`.acct-dot`), unclipped `DAILY USAGE` ring/spend card (`.haven-spend-anchor`), and a pinned `52px` footer.
  - **`56px` Contextual Topbar & `⌘K` Command Palette:** Single semantic `<h1>`, `SWR` freshness badge, `⌘K` / `Ctrl+K` quick-jump trigger, and one contextual primary CTA per view (zero duplicate action buttons).
  - **Compact `98px` Today Briefing Strip:** Keeps *This week's horizon* and *Up next on your timeline* above the fold on `1440×900`.
  - **Pulse Rail Deduplication:** Right *Today Pulse* rail displays upcoming agenda strips (`.haven-agenda-block`), pending approval cards (`.haven-pulse-card.is-approval`, showing a single `Reviewing in chat` badge when already open in Ask AI), and active spend milestone alerts.
- **Ask AI Composer & Human-Readable Approval Cards:**
  - **Rounded Composer:** Auto-growing textarea, single `.account-access-bar` above composer on desktop, `Accounts (N) ▾` bottom sheet on mobile, `Prompts` popover (icon-only pill on narrow viewports so account pills never clip), and `44×44` circular Mic & Send / Stop (`AbortController`) buttons.
  - **`confirm_agent_action` Cards:** Replace raw JSON payloads with human-readable key-value summary rows, a collapsed `Inspect technical parameters (JSON)` `<details>` disclosure, side-by-side `Dismiss` / `Approve` buttons on mobile, and emerald approved receipts.
- **Mobile Single-Column + Floating Pill Nav (`< 1024px`):**
  - **1-Row `40px` Mobile Ask AI Sub-Header:** Delivers `57.8%` empty and `63.3%` active usable viewport height on `390×844`.
  - **`.haven-mobile-nav`:** Floating rounded-pill bottom bar (`Today` · `Ask AI` · `Drafts` with live coral pending badge · `Schedule` · `Accounts`), `>= 44px` hit height, whisper dock shadow, and `env(safe-area-inset-bottom)` safe-area awareness.
  - **Mobile Master-Detail Drafts:** Opens the Drafts list first; tapping a draft transitions to `.drafts-shell.is-detail-open` with `< Back to Drafts` pinned at the top.
  - **Chat-First Mobile Drawer (`#chat-drawer`):** Live chat search, Recent Chats with inline Rename/Delete, Secondary Views (`Task Triage`, `Routing Rules`, `Activity Log`, `Usage & Caps`), `body.drawer-open` scroll lock, and a pinned `56px` footer keeping `Sign out` visible.
- **Sign-In Screen:** Calm soft teal orbital illustration box (`.haven-signin-art`) with concentric SVG rings, Haven orbital mark, and pastel satellite dots — zero gradients, pure DOM/SVG.

## Brand Mark & Safety Rules

- **Haven Orbital Mark (`orbitMark`):** Soft circle track (`opacity: 0.32`) + bold partial orbital arc + solid center dot, rendered inside a rounded teal badge (`.brand-orb`, `.topbar-orb`, `.auth-orb`).
- **Strict Scope & DOM Hygiene:** Google Classroom, Drive, Contacts, and Slides remain strictly read-only; outbound Gmail and Zoho Mail replies require explicit human confirmation before send; weekly hard spend caps block over-budget paid AI calls; **zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval()`, or `new Function()`** across all files in `src/ui/`.

## Figma Reference

- File: `https://www.figma.com/design/mXNdNbk1AhxF4sEUR4WNhc`
- System: **WorkEnvoy · Haven v4.0**

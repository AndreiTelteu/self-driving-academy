---
name: SHUTO / EDENFALL — Pit-Wall Timing Tower
description: Icon-led race-control overlay for the SHUTO / EDENFALL procedural street-racing scene.
colors:
  ink: "#070c10"
  ink-deep: "#05090c"
  panel: "#0d171e"
  panel-raised: "#13212a"
  panel-inset: "#0a141a"
  line: "#29404d"
  line-soft: "#1f333e"
  line-strong: "#3a5869"
  text: "#e8f1f2"
  muted: "#8ba0ab"
  dim: "#667d89"
  sector-green: "#55f2a6"
  green-ink: "#04110c"
  sector-amber: "#ffb347"
  sector-violet: "#b18cff"
  timing-cyan: "#7cf7ff"
  alert-red: "#ff5c5c"
typography:
  display:
    fontFamily: "Barlow Condensed, Arial Narrow, Segoe UI, sans-serif"
    fontSize: "clamp(27px, 3vw, 36px)"
    fontWeight: 800
    lineHeight: 0.95
    letterSpacing: "0.015em"
  metric:
    fontFamily: "Rajdhani, Segoe UI, Arial, sans-serif"
    fontSize: "27px"
    fontWeight: 700
    lineHeight: 1.04
    letterSpacing: "0.01em"
    fontFeature: "tabular-nums"
  ui:
    fontFamily: "Rajdhani, Segoe UI, Arial, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0.03em"
  label:
    fontFamily: "Rajdhani, Segoe UI, Arial, sans-serif"
    fontSize: "10.5px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "0.16em"
  mono:
    fontFamily: "Consolas, SFMono-Regular, Cascadia Mono, monospace"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: 1.4
rounded:
  sharp: "0px"
  control: "3px"
  plaque: "4px"
spacing:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "12px"
  xl: "16px"
  2xl: "20px"
components:
  trigger-plaque:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    rounded: "{rounded.plaque}"
    padding: "0 14px 0 11px"
    height: "44px"
    typography: "{typography.label}"
  tower-dialog:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    rounded: "{rounded.sharp}"
    padding: "0px"
    width: "min(1080px, calc(100vw - 40px))"
    height: "min(760px, calc(100vh - 44px))"
  timing-tile:
    backgroundColor: "{colors.panel-inset}"
    textColor: "{colors.text}"
    rounded: "{rounded.sharp}"
    padding: "10px 11px"
    typography: "{typography.metric}"
  sector-chip:
    backgroundColor: "{colors.panel-inset}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "30px"
    typography: "{typography.label}"
  sector-action:
    backgroundColor: "{colors.panel-raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "6px 11px"
    height: "32px"
    typography: "{typography.label}"
  pit-row:
    backgroundColor: "{colors.panel-inset}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "5px 10px 5px 7px"
    height: "32px"
    typography: "{typography.ui}"
  field:
    backgroundColor: "{colors.ink-deep}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "7px 10px"
    height: "34px"
    typography: "{typography.ui}"
---

# Design System: SHUTO / EDENFALL — Pit-Wall Timing Tower

## Overview

**Creative North Star: "Pit-Wall Timing Tower"**

SHUTO / EDENFALL's overlay is a night-race race-control instrument laid over the living city, not a stack of web popups. Every number, state and action should read like a live sector on a pit-wall timing tower: carbon-black glass on a deep blue-slate ground, condensed labels paired with tabular numerals, saturated LED plates reserved for real state, and one consistent 24 px stroke icon family.

The HUD keeps the road first. Persistent prose never crosses the top centre of the screen; brand, route and race time stay in a compact top-left block, native panel triggers form an icon dock at top right, economy and taxi signals become corner chips above the minimap, and the instrument dial anchors the bottom right. Opening a panel replaces the road focus with a timing-tower dialog: a 64 px icon rail, a live header, a row of real metric tiles, and dense scannable rows or cards built from the same panels' actual data.

The visual world refuses the incumbent text walls, raw unstyled tables and dumped top-centre status lines. Full accessibility contracts, real read models, closed reasons and every existing action remain intact; long contract descriptions live in the accessibility tree, while the visible layer shows the next useful signal, the real values and the action path.

**Key Characteristics:**
- Carbon-black glass and deep blue-slate fields with thin sector lines and an inset construction grid.
- Sector LEDs reserved strictly for state: live/available, caution/pending, selected/profile and alert.
- Condensed display headings, Rajdhani interface text and tabular numerals for every changing value.
- Authored 24 px stroke icons across HUD, trigger dock, dialog rail, headings and PIT LANE.
- Icon-led timing-tower dialogs: 64 px icon rail, live header, metric tiles, data chips, compact rows.
- Corner-only live HUD: no persistent status prose in the top centre; the road stays clear.

## Colors

The palette is a cold carbon-to-slate instrument stack punctuated by four signal LEDs. Neutral surfaces do the structural work; saturated colour appears only where a real state or selection exists.

### Primary
- **Sector Green** (`{colors.sector-green}`): live header edge, active rail mark, selected filters, available/ready/verified states, primary live chips and speed/RPM readout accents. Text placed on a solid green plate uses **Green Ink** (`{colors.green-ink}`).
- **Sector Amber** (`{colors.sector-amber}`): attention without failure — pickups, active mission/tutorial status edges, pending states, warnings and keyboard keycaps.
- **Sector Violet** (`{colors.sector-violet}`): company level/projection bars, investment confirmation groups and learning explanation provenance.
- **Timing Cyan** (`{colors.timing-cyan}`): company trigger icon, fleet-service chip icons and secondary route/progress accents.

### Secondary
- **Alert Red** (`{colors.alert-red}`): explicit negative values (negative company profit), redline and critical danger only.

### Neutral
- **Carbon Ink** (`{colors.ink}`), **Deep Ink** (`{colors.ink-deep}`): page field, boot ground, dialog overlays and HUD corner grounding.
- **Pit Panel** (`{colors.panel}`), **Raised Panel** (`{colors.panel-raised}`), **Inset Panel** (`{colors.panel-inset}`): dialog shell, icon tiles, metric cards, table/chart wells and rows.
- **Sector Line** (`{colors.line}`), **Soft Line** (`{colors.line-soft}`), **Strong Line** (`{colors.line-strong}`): panel borders, row dividers, input strokes and rail separators.
- **Telemetry Text** (`{colors.text}`), **Muted Label** (`{colors.muted}`), **Dim Metal** (`{colors.dim}`): primary values, micro-labels/secondary stats and inactive icons/keycap legends.

### Named Rules
**The Reserved Sector Rule.** Green, amber and violet never appear as decoration. Each colour is bound to a real state or panel accent; if a value is unavailable, the dark neutral surface carries it, not a bright LED.

**The Full-Plate Rule.** Active states use a saturated plate or tint with readable foreground contrast, never a thin outline alone.

## Typography

**Display Font:** Barlow Condensed (self-hosted, weights 500–800; fallback Arial Narrow / Segoe UI)
**Body Font:** Rajdhani (self-hosted, weights 500–700; fallback Segoe UI / Arial)
**Code / File Font:** Consolas stack, used only for serialized save textareas and raw status fallbacks.

**Character:** Barlow Condensed gives headings and route names the narrow, vertical pit-board voice; Rajdhani carries motorsport-style interface labels and wide, tabular numerals for live speed, revenue and XP values. Both are local WOFF2 assets under `public/fonts/`; no system display face stands in for the brand voice.

### Hierarchy
- **Display** (`{typography.display}`): panel titles (`FLEET AND RIDES`, `COMPANY`, `PIT LANE`) and the boot lockup; uppercase, tight, dominant.
- **Metric** (`{typography.metric}`): four-to-five tile values in dialog headers and the speed dial; tabular numerals, ellipsis or two-line wrap for long states.
- **UI / Body** (`{typography.ui}`): card copy, table cells, notes, chips and PIT LANE rows; short, scannable lines.
- **Label** (`{typography.label}`): uppercase micro-labels for tile names, table headers, filter chips, keys and panel tags; wide tracking is reserved for these short labels.
- **Mono** (`{typography.mono}`): JSON/save-file text and raw fallback codes only.

### Named Rules
**The Tabular Readout Rule.** Every changing number — speed, timer, money, XP, ratings, counts — uses tabular numerals and fixed alignment so values never shift the layout while driving.

**The Label Ceiling Rule.** Wide tracking stays on short uppercase labels and never on sentences, descriptions or table paragraphs.

## Layout

The WebGL canvas fills the viewport. Overlay layout is viewport-driven and anchored to corners and instrument zones:

- **Top-left HUD:** brand lockup, route/event name, distance/weather or race timer/progress and position/gate. On narrow touch layouts the block drops below the wrapped trigger dock.
- **Top-right dock:** native panel triggers in a single row at 26 px / 36 px inset with 8 px gaps. A second row is allowed on mobile below 760 px; the dock moves top-left to keep clear of the mobile menu.
- **Top-centre:** reserved for transient event moments (countdown, finish, drift/toast, warnings) only. Persistent mode, ride, passenger, ETA or economy prose never appears here.
- **Bottom-left:** 89 px-radius minimap with district label, taxi/ride/passenger chips directly above it, and the live economy chip row above that. The economy row's bottom offset is driven by `--hud-stack-bottom` from the HUD resize calculation so it clears the map and taxi chips at every scale.
- **Bottom-right:** actor chip, three-plate mode strip and the circular speed/RPM dial, aligned to a common right edge.
- **Dialogs:** centred timing tower, width `min(1080px, calc(100vw - 40px))`, height `min(760px, calc(100vh - 44px))`; grid columns `64px minmax(0, 1fr)`. The rail stays fixed while the content column scrolls. Internal tables scroll inside their own wells so header, tiles and filters stay in place.
- **Pause / PIT LANE:** left-anchored 680 px panel with a two-column action grid grouped by SESSION / CAR / PROGRESS / DATA / SYSTEM; single column below 760 px.
- **Spacing rhythm:** 4 / 6 / 8 / 12 / 16 / 20 px steps for gaps, tile padding, dialog padding and section spacing.
- **Breakpoints:** 1180 px (smaller dock/dialog gutters, 5-tile grid wraps), 900 px (2-column tiles, 1-column charts/cards/sliders), 760 px (rail becomes horizontal top strip, dock moves top-left, pause/dialog single column), 460 px (one-column data grid, compact chip set on mobile HUD).

## Elevation & Depth

Depth is a hybrid of tonal layering and soft ambient shadows. The ground is flat; panels, tiles and rows stack by value contrast (ink → panel → raised panel → inset panel) plus thin sector lines. Shadows are soft and offset for floating instruments only: trigger plaques, the HUD chips, the timing-tower dialog and the PIT LANE panel. The panel overlay uses backdrop blur to isolate the modal focus; HUD chips and the trigger dock remain solid translucent ink rather than decorative glass.

Inside timing-tower dialogs, a faint 34 px construction grid sits behind content as a measurement-surface cue, while the modal layer dims and blurs the city. Focus is isolated with a 2 px green outline and 2 px offset on every interactive control; disabled controls drop to 42% opacity and stop responding.

### Shadow Vocabulary
- **Instrument lift** (`0 8px 24px rgba(0, 0, 0, .38)`): trigger plaques and corner HUD chips.
- **Modal lift** (`0 26px 80px rgba(0, 0, 0, .62)`): timing-tower dialog and PIT LANE panel.
- **Chip lift** (`0 10px 28px rgba(0, 0, 0, .42)`): consequence, destruction and learning notification strips.

## Shapes

The system is angular and instrument-like: dialogs, metric tiles, cards and data chips use 0 px corners; controls, filter chips, inputs and small buttons use 3 px; trigger plaques, rail marks and dialog icon tiles use 4 px. Active signal edges are straight 2 px top borders, never rounded pills.

Canvas HUD plates are chamfered rectangles with 4 px corner cuts (small keycaps use 3 px). Tiles and cards carry a 2 px top signal edge in a neutral or state colour; full 1 px borders complete the box. Icons are one authored 24 × 24 stroke family at 1.8 px weight with round caps/joins; canvas HUD icons mirror the same motif. No emoji or Unicode glyph stands in for an icon.

## Components

### Trigger Plaques
- **Shape:** 44 px tall plaque, 4 px radius, solid translucent ink, 1 px neutral border, 8 px gap.
- **Content:** 20 px authored icon + uppercase Rajdhani label. Icon colour maps to the panel accent: KPIs amber, City green, Fleet/Rides violet, Company cyan.
- **States:** hover raises 1 px and tints border toward green; expanded (`aria-expanded="true"`) flips to a solid green plate with green-ink text/icon; focus-visible uses the global green outline.

### Timing-Tower Dialog
- **Shell:** 0 px corners, 1 px sector border, 2 px top green signal edge on every panel, carbon gradient fill, 26 px / 80 px ambient shadow.
- **Header:** 48 px icon mark + uppercase 36 px Barlow Condensed title + one-line uppercase Rajdhani tagline + live status chip (green dot; amber when a data owner is unavailable) + compact Close icon button. No kicker or eyebrow sits above the title; the full panel description stays in the DOM for `aria-describedby` but is visually hidden.
- **Rail:** 64 px fixed column with eight authored icons; active mark is a green-tinted plate with matching border and green icon. Rail marks are decorative because the real controls are the native dock triggers.
- **Metrics:** 4 tiles in one row (5 in Company with a 3/2 wrap below 1180 px). Each tile has a micro-label, tabular value and one-line supporting fact; long status values switch to a 20 px two-line variant.
- **Status:** the host `role="status"` line is visually hidden while empty and expands into an amber signal strip with leading dot when a real result/refusal exists.
- **Body:** sections use full borders and top signal edges, not side stripes. Tables live in inset scroll wells with hidden horizontal scrollbars for chart tables and a thin bordered scrollbar for the Fleet table.

### Data Chips & State Rows
- **Data chips:** City dashboard lines are transformed into compact label/value chips with state-tinted top edges; the original prose lines stay in the DOM for accessibility/tests.
- **Mission and company cards:** leading 20 px icon tile, uppercase title, uppercase metadata line, 2-line clamped brief, and a state badge rendered from the real `data-state` attribute. Raw technical detail lines remain in the DOM as visually hidden accessible text.
- **Sector action buttons:** 32 px high (28 px in dense card/filter contexts), 3 px radius, 1 px strong line, leading 15 px icon; hover moves to raised teal; primary filters become solid green with green-ink text; disabled opacity 0.42.

### Metric & Instruction Tiles
- **Style:** inset carbon fill, full 1 px line border, 2 px top signal edge, 10–11 px padding; small uppercase label, large tabular value, small muted supporting line.
- **Usage:** real read-model values only; unavailable data prints `no data`/`UNAVAILABLE`, never an invented zero.

### PIT LANE Menu
- **Layout:** left-anchored 680 px angular panel with two-column action grid, grouped by uppercase group labels (SESSION, CAR, PROGRESS, DATA, SYSTEM); single column on mobile.
- **Row:** leading 24 px icon tile, uppercase label, right-aligned value/key in green when selected. Selected/hover row uses green tint, green border, green icon tile and green value. The run-on help line is reduced to a small muted footer separated by a hairline.

### HUD Corner Chips & Dial
- **Chips:** 30 px high (28 px compact), chamfered 4 px corners, translucent ink fill, 1 px border, 14–16 px icon, uppercase Rajdhani 10–11 px text. Live economy day plate uses solid green; last ride chip uses amber accent; passenger chip uses green-tinted live border; unavailable states use amber.
- **Dial:** 104 px-radius circular instrument with an inner disc, 260° RPM sector arc (green → amber → red), numbered ticks, 70 px tabular speed, `KM/H`, amber gear plate in the bottom arc gap and vehicle name. Mode strip uses three small plates with the active mode in solid green.

### HUD Ride Guidance
- **Waypoint beacon:** when an active ride has a real pickup or dropoff marker anchor, an on-screen target shows two pulsing downward chevrons, a pulse ring and a compact `P`/`D` + `PICKUP`/`DROPOFF` + distance plate in the target colour (cyan pickup, green dropoff).
- **Off-screen arrow:** when the target projects outside the viewport or behind the camera, a circular double-chevron arrow sits on an inset ellipse toward the target bearing relative to camera yaw, with the same label plate. Distance is always the real anchor-to-car metric distance, never an estimate.
- **No target, no arrow:** missing/foreign markers, terminal rides and race modes render nothing; no path or distance is invented.

### Inputs & Fields
- **Style:** inset carbon well, 1 px strong line, 3 px radius, 12 px Rajdhani text; selects carry a native arrow; text areas use the mono stack.
- **Focus:** global green outline with 2 px offset. Disabled controls dim to 0.42. Confirm flows keep the panel's existing explicit arm/confirm controls and now surface them as bordered violet-tinted groups.

## Do's and Don'ts

### Do:
- **Do** keep persistent HUD prose out of the top centre; place live signals in corner chip rows, the minimap/economy stack or the bottom-right instrument stack.
- **Do** preserve every real value, closed code, action, keybinding, DOM id, ARIA link and zero-listener/closed-zero-read contract while changing only presentation.
- **Do** use authored 24 px stroke icons from the shared icon family for dock, rail, headings, PIT LANE and action buttons.
- **Do** reserve green/amber/violet for real state and keep unavailable data neutral or explicitly amber-flagged.
- **Do** use tabular numerals and `no data` / `UNAVAILABLE` truthfully; never fabricate zero.
- **Do** keep the road visible: compact corner chips, fixed trigger dock, and a timing-tower dialog with a fixed icon rail and internal table scroll.
- **Do** keep long contract descriptions and technical diagnostics in the DOM for screen readers and tests while hiding them visually behind the metric/row layer.

### Don't:
- **Don't** dump mode, ride, passenger, ETA or economy sentences across the top centre of the HUD.
- **Don't** render raw long prose paragraphs or unstyled wide tables as the primary panel surface.
- **Don't** use emoji or Unicode glyphs as the icon system.
- **Don't** use system display faces (Arial Black/Impact) or gradient text for headings.
- **Don't** place kickers or eyebrows above headings.
- **Don't** use one-sided accent bars on cards or chips; use top signal edges, full borders, tints or leading icons.
- **Don't** let HUD chips overlap the minimap, mode strip or dial; resize calculations must keep `--hud-stack-bottom` clear of the map stack.
- **Don't** introduce XP-loss or penalty wording; all refusal/result copy stays truthful and penalty-free.

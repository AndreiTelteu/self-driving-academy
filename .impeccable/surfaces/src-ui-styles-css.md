---
version: 1
slug: "src-ui-styles-css"
primary_target: "src/ui/styles.css"
related_targets: ["index.html","src/ui/hud.js"]
---

# Surface brief — SHUTO / EDENFALL game overlay

Mode: Operate (game overlay: live driving HUD, PIT LANE menu, panel dock and
all new domain panels). Audience: the player mid-drive in a rain-slick neon
city, and the same player reading fleet/economy/mission/profile/save state
between runs. Job: keep the road visible, show only the next useful signal at
a glance, and let every panel be scanned and operated in seconds without
walls of prose or raw data dumps.

Success: the overlay reads as one authored in-world race-control instrument,
not a stack of generic popups. All real data, actions, accessibility
contracts, keyboard shortcuts, IDs and tests continue to work. Constraints:
no external runtime dependencies, no new renderer, no hidden domain state, no
XP-loss/penalty wording, all dialogs accessible with closed zero work.

## Direction contract

THESIS: A night-race pit-wall timing tower where every digit, state and
action reads like a live sector at speed; the category default of glassy dark
cards with long explanatory paragraphs and raw tables is refused.

OWN-WORLD: carbon-black and deep blue-slate ground; sector LED green #55f2a6,
amber #ffb347 and timing violet #b18cff reserved for real states; condensed
labels paired with tabular numerals; chamfered signal chips, icon rails, thin
sector markers and a faint construction grid inside panels.

STORY: the driver sees the road first and a few corner chips; pausing opens a
compact timing tower with icon navigation, live metric tiles and short rows;
every panel has one clear job and a single readable action path. The player
understands what is happening, what changed and what to do next without
reading prose.

FIRST VIEWPORT: road fills the frame; brand and route sign top-left; an
icon dock with four compact plaques top-right; no text dumped across the top
centre; bottom-left minimap plus wallet/mode chips; bottom-right speed dial
with a small mode strip; an open panel is a 940px timing tower with a 64px
left icon rail, a green live header, four concise metric tiles, filter chips
and dense, readable rows in sector colours.

FORM: grounded direction 7 of 7 (night-race pit-wall timing tower), raised by
the declined challengers: full saturated state plates (zoo map), focus
isolation (streaming wall), one micro-label rhythm (timetable rack), visible
construction grid (Crouwel specimen), stable live numeric readout (variable
font specimen); catalog challenger Metro Typographic Tiles stays competitive
as alternate. seed:2a0acfe315aa9dc4

FINISH: unreviewed and undocumented is unfinished; this build ends with the
finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

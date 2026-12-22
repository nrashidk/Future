# UI enhancements backlog — micro-interactions

Kept at the owner's request (2026-12-22) for future updates. Nothing here is
built in the product yet. The working mockups are on the Design canvas
"Future Path micro-interactions":
https://claude.ai/artifact/K6D6cEAKYYKwU3x1HFTzuB (press Play; every tile works).

Source: a short video, "10 High Craft Transitions AI Won't Do Unless You Ask".

| # | Interaction | Proposed place in Future Path | Notes |
|---|---|---|---|
| 1 | Toggle squash | Any on/off switch (Profile, school settings) | Knob widens while pressed, springs across. |
| 2 | Hold to confirm | My School: remove student, bulk delete, bulk password reset | Replaces a confirm dialog; hold 1.2 s, release early cancels. Keep a real undo or keep the dialog for bulk actions. |
| 3 | Magnetic button | Home page main call to action | Button leans toward the pointer; desktop only. |
| 4 | Tap pill glide | Assessment step 1 grade picker; language switch | Sliding indicator with slight overshoot. |
| 5 | Skeleton handoff | Results page while careers and narratives load | Skeleton in the final card shape, content fades in. |
| 6 | Button to progress | Last assessment step, "Get my report" | Button shrinks to a spinner during generation, then "Report ready". Also stops double clicks. |
| 7 | Origin-aware menu | Roster row "⋯" menu | Menu scales out from the button (transform-origin). |
| 8 | Search expand | Roster and superadmin Users header | Icon opens into a search field in place. |
| 9 | Velocity tilt | Career cards on the results page | Card rotates with pointer speed, settles back. |
| 10 | Liquid heart | Save a career to a shortlist | Needs a shortlist feature first; not in the product today. |

Not features today, only placeholders in the mockup: an "Email my report"
toggle (1) and a career shortlist (10). All names and figures on the canvas
are made up.

Rules for whoever builds these:
- Respect `prefers-reduced-motion`: show the end state with no movement.
- Mirror direction-dependent motion (pill glide, menu origin, search expand)
  under `dir="rtl"`; the Arabic pages must not slide the wrong way.
- Real `<button>` elements, 44 px touch targets, `aria-pressed` /
  `aria-expanded` where the state changes.
- One interaction per commit, checked in both languages.

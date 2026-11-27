# Changelog

## 0.3.1

- Reduce `phone_sequence`'s default `intervalMs` to 60 ms while preserving the 0–2000 ms range. The interval remains minimum spacing, not a guarantee that UI reactions have completed; per-step target verification and independently bounded Android bridge reads add latency beyond it. Keep the default for stable keyboard/static controls; use about 200–500 ms only when a known same-screen animation or debounce needs longer. Split and observe before continuing across screen/layout changes, and observe before deciding what to do after an uncertain action.

## 0.3.0
- Add point targets to `phone_sequence`, with native screenshot-pixel or normalized coordinates, and allow point and accessibility-selector steps in the same sequence. Point steps require a successful PNG in the referenced observation, cannot include selector options, and recheck the original accessibility structure and display geometry before each gesture; screenshot pixels and visual-only layout are not compared. Validate all steps before dispatch; multi-step sequences still require an anchor and coordinate batches are for the same stable screen without scrolling or navigation.

## 0.2.1

- Resolve a sequence target only after its chosen center matches across two successive fresh samples, with at most four samples per target. Each display-geometry and accessibility-tree bridge read is independently bounded; `intervalMs` remains the minimum spacing between taps and is unchanged by settling.
- Allow target bounds to overlap Android insets when the center of the original, unclamped bounds remains in the usable display area. A `within` rectangle may extend past the usable area if it overlaps it, but the chosen center must still be inside both the rectangle and usable area.

## 0.2.0

- Add `phone_sequence` for bounded batches of 1–16 accessibility-targeted taps. Each step resolves against a fresh accessibility observation; the starting package, display geometry, and required anchor stay pinned. Targets can use exact visible text or description and/or a resource ID, with optional one-based occurrence selection and a native-pixel `within` rectangle that requires the target center to be inside it. `intervalMs` defaults to 250 ms and is limited to 0–2000 ms. The sequence stops on invalid or ambiguous targets or dispatch errors, and reports its completed count, stop step, and whether an outcome is uncertain. It does not retry taps.
- Make phone tool schemas tolerant of known optional arguments that are irrelevant to the chosen action; those arguments are ignored rather than causing a schema rejection.
- Expose the full structured accessibility observation through Eval tool details, without placing screenshot image bytes in those details.
- Keep stale-observation refusals as a safety guard. A screen transition can still make a single action stale, and a dispatched action can still have an uncertain result; inspect the current screen before deciding what to do next.
- OMP provider/WebSocket transport failures are separate from phone dispatch and are not changed by this release.

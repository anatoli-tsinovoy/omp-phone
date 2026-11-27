# omp-phone

Use the live Android screen from [Oh My Pi](https://github.com/can1357/oh-my-pi) running on the phone in Termux. `/phone` is off by default and affects only the current OMP session. The plugin uses our [Termux:API accessibility build](https://github.com/anatoli-tsinovoy/termux-api/tree/accessibility) and its [matching CLI](https://github.com/anatoli-tsinovoy/termux-api-package/tree/accessibility); it does not require ADB, root, or a desktop relay at runtime.

## Install

1. Use OMP 19.2.1 or newer on Termux and Android 11 or newer. Install the matching-signer APK from the [accessibility build workflow](https://github.com/anatoli-tsinovoy/termux-api/actions/workflows/github_action_build.yml?query=branch%3Aaccessibility) (the APK is inside the run artifact), or build the `accessibility` app branch with JDK 17, Android SDK 35, and `./gradlew assembleDebug`. Do not uninstall Termux to bypass a signing mismatch. Enable **Termux:API** in Android **Settings → Accessibility**. If Android blocks a sideloaded app, use its app info's **Allow restricted settings** option before enabling the service.
2. Confirm `termux-accessibility list-displays` works in the same Termux environment that launches OMP.
3. Install the plugin, then start a fresh OMP session:

   ```sh
   omp plugin install github:anatoli-tsinovoy/omp-phone
   ```

To update an installed release after 0.2.1 is available, run `omp plugin upgrade omp-phone` in the same OMP environment. This upgrades the package from its recorded npm or Git source.

For a local checkout, run `npm ci --ignore-scripts` in the repository, then `omp plugin link "$PWD"` and start a fresh OMP session. To try it without installing, run `omp --extension ./src/index.ts` from the checkout instead. This avoids relying on the Termux Bun package installer for dependency setup.

### Install the bridge CLI if it is missing

This adds only the accessibility helper and leaves the Termux `termux-api` package installed:

```sh
pkg install termux-api git cmake clang
git clone --branch accessibility --single-branch \
  https://github.com/anatoli-tsinovoy/termux-api-package.git "$HOME/termux-api-package"
cmake -S "$HOME/termux-api-package" -B "$HOME/.cache/termux-api-package-build" \
  -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_POLICY_VERSION_MINIMUM=3.5
mkdir -p "$HOME/.local/bin"
install -m 755 "$HOME/.cache/termux-api-package-build/scripts/termux-accessibility" \
  "$HOME/.local/bin/termux-accessibility"
```

Include `$HOME/.local/bin` in `PATH` before starting OMP.

## Use

| Command | Effect |
| --- | --- |
| `/phone` or `/phone toggle` | Toggle phone use for this session |
| `/phone on` / `/phone off` | Explicitly enable or disable it |
| `/phone status` | Report activation and whether the CLI is on `PATH` |

While enabled, give OMP a specific task, e.g. “Open Android Settings and tell me the Android version without changing anything.” Leave the screen unlocked and untouched while OMP uses it. `/phone off` stops the plugin from issuing further phone calls; it does not toggle Android's service or undo a gesture already sent. New, switched, and branched sessions start off.

- `phone_observe` returns the accessibility window, control labels and pixel bounds, and an optional PNG (on by default; `screenshot: false` for a tree-only read). In Eval, the observation's `details` include the full structured accessibility data and geometry, not screenshot image bytes; use that structure instead of parsing JSON from the text rendering.
- `phone_action` takes a fresh, single-use `observationId` and performs one `tap`, `swipe`, `type`, `back`, `home`, or `recents`. Use native pixels for reported bounds or `space: "normalized"` with integer coordinates from 0 to 1000 per axis for a resized screenshot. Swipes use `x`, `y`, `toX`, `toY`; longer taps can long-press. `type` replaces the text of the focused input using Android accessibility; it is not keyboard emulation and does not submit. Text entry and system actions only target the default display. Known optional gesture fields that do not apply to the selected action are ignored; for example, `home` ignores gesture coordinates.
- Re-observe after every action. Android's gesture completion callback is not evidence that an app changed. Screen information is rechecked before dispatch; Android can still change the UI between that check and input. A failed or interrupted call may already have sent input, so inspect before deciding whether to try again. The staleness guard compares accessibility structure and display geometry, not screenshot pixels or custom-drawn visual changes.

### Bounded accessibility tap sequences

`phone_sequence` is a write tool that batches 1–16 taps. Each step is either an accessibility selector or a point target, and the two kinds may be mixed in one list. A selector step needs a `label` (exact visible text or description), a `resourceId`, or both; if both are provided, both must match. Matching is exact and case-sensitive. A point step has the form `{ "point": { "x": ..., "y": ..., "space": ... } }` and cannot include selector options such as `label`, `resourceId`, `occurrence`, or `within`. `anchor` is optional for one step; for multiple steps it is required and must be exact visible text or a description that remains on the screen. The full list of steps is validated before any gesture is sent.

Point steps require the supplied `observationId` to refer to an observation with a successful PNG. Use `x` and `y` from that screenshot in native screenshot pixels (omit `space`) or as integers from 0 to 1000 per axis (`space: "normalized"`). Before each point gesture, the original accessibility structure and display geometry are rechecked; screenshot pixels and visual-only layout are not compared. Use point steps only on the same stable screen, with no scrolling or navigation during the coordinate batch.

`intervalMs` sets the minimum spacing between taps (default `60`, range `0`–`2000` ms). Leave it at the default for stable keyboard or other static controls. If a known same-screen animation or debounce needs longer, choose about `200`–`500` ms. Resolving each target waits for its chosen center to match across two successive fresh samples, using at most four samples; each display-geometry and accessibility-tree bridge read is independently bounded. This per-step target verification adds latency beyond the tap spacing; the interval is not a guarantee that a UI transition has finished. Keep a sequence on one stable screen and layout: split it and observe before continuing across screen or layout changes, and observe before deciding what to do after an uncertain action. Optional `occurrence` selects a one-based match in top-to-bottom, then left-to-right order. Optional `within` is a native-pixel `{ left, top, right, bottom }` rectangle. It may extend beyond the usable display area if it overlaps that area, but the chosen center must remain inside both the rectangle and usable area. Target bounds may overlap Android insets only if the center of the original, unclamped bounds remains in the usable area; coordinates are never clamped.

Example arguments for tapping four labeled controls on one screen:

```json
{
  "observationId": "<fresh phone_observe observationId>",
  "anchor": "Available options",
  "steps": [
    { "label": "Option A" },
    { "label": "Option B" },
    { "label": "Option C" },
    { "label": "Option D" }
  ]
}
```
Example of a mixed selector-and-point list on one stable screen:

```json
{
  "observationId": "<fresh phone_observe observationId with successful PNG>",
  "anchor": "Available options",
  "steps": [
    { "point": { "x": 540, "y": 760, "space": "normalized" } },
    { "label": "Option A" }
  ]
}
```


The tool stops on an invalid or ambiguous target or a dispatch error, and returns `completed` and `total`; on stop, `stopped.step`, `stopped.reason`, and `stopped.dispatchUncertain` identify the stop. The completed count records Android gesture completions, not proof that the app changed. It never retries taps. Inspect the screen after a sequence before deciding what to do next; do not replay a stopped sequence or queue blind coordinates or scripts. For example, finish the four taps above, observe again, then decide whether a separate confirmation action is appropriate.

This is foreground control of a real device. Accessibility data and screenshots can contain private information and may be sent to the active model provider or recorded in the OMP transcript. Avoid sensitive screens; `screenshot: false` prevents capture but does not anonymize the tree. `/phone on` is not permission for purchases, messages, account or security changes, or other consequential actions beyond the user's request. To revoke the service itself, disable **Termux:API** under Android **Settings → Accessibility**.

## Design and development

[OMP's `/computer` implementation](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/slash-commands/builtin-modes.ts) activates a session-scoped desktop Eval prelude. Its [computer-use guidance](https://github.com/can1357/oh-my-pi/blob/main/docs/computer-use.md) favors accessibility context, the latest screenshot for coordinates, and fresh evidence after input. For desktop Eval work, `computer.run(fn, { timeout })` bounds an operation and `computer.wait(predicate)` synchronizes on observable state before the next action. `omp-phone` follows that loop with SDK-registered read/write tools instead of a desktop prelude. The SDK package layout follows [omp-seance](https://github.com/anatoli-tsinovoy/omp-seance).

```sh
npm ci --ignore-scripts
npm run check
bun test
```

# SatoriAI — Technical Quality Audit

**Date:** 2026-08-11 · **Commit:** `dbb1701` (v1.1.0) · **Scope:** `app/`, `src/`, theme + component layer
**Design context:** `.impeccable.md` — calm/deliberate/private, WCAG AA bar, existing cream-ink-sage direction retained

## Audit Health Score

| # | Dimension | Score | Key finding |
|---|-----------|-------|-------------|
| 1 | Accessibility | 2/4 | `fgSubtle` fails AA on every background it's used on, in both themes; zero status announcements during streaming |
| 2 | Performance | 3/4 | `scrollToEnd` fires per streamed token; ~300–750 ms of sequential network before first token |
| 3 | Responsive | 2/4 | Fixed `lineHeight` values don't scale with OS font size (app-wide); three sub-44dp targets; no tablet handling |
| 4 | Theming | 3/4 | Zero hard-coded colors outside `colors.ts`; loses points for the `fgSubtle` token and duplicated magic numbers |
| 5 | Anti-patterns | 3/4 | Palette, depth, and motion are genuinely distinctive; typography pairing is 2025 AI-default |
| **Total** | | **13/20** | **Acceptable — one point below the "Good" band** |

Issue counts: **3 P0 · 9 P1 · 12 P2 · 9 P3**

---

## Anti-Patterns Verdict — does this look AI-generated?

**Mostly no.** This passes the slop test on the dimensions that usually give AI work away, and it passes them because of real decisions rather than luck.

Verified absent across the whole tree: no gradients of any kind, no `BlurView`/glassmorphism, **no drop shadows at all** (`grep` for `shadowColor`/`elevation` returns nothing — containment is hairline borders and surface tints, exactly as `DESIGN.md` prescribes), no cyan-on-dark or purple-blue palette, no neon accents, no hero-metric stat tiles, no bounce or elastic easing, no modals. Screen titles are lowercase serif italic and left-aligned, which reads as an actual editorial voice. The enso mark is bespoke.

Two genuine tells remain:

1. **The typography pairing is the current AI monoculture.** Instrument Serif + Geist. Instrument Serif sits on the reflex-reject list precisely because it is the 2024–25 default "editorial" pick, and Geist is Vercel's house font — between them they fingerprint a large share of AI-generated projects. The palette says "somebody designed this"; the fonts say "generated in 2025." You chose to keep the current direction, so this is recorded as informational rather than as work to do — but a warm humanist serif with real quirk (the `DESIGN.md` reference itself describes Camera Plain's rounded terminals) would make the type carry as much personality as the color already does.
2. **Gray text on colored surfaces**, which the guidelines call out explicitly and which is also the headline accessibility failure below: `fgSubtle` (a warm gray) sits on `bubbleAssistant` and `accentSoft` surfaces. The fix is the same in both frames — use a tint of the surface instead of a neutral gray.

Two milder tendencies: every conversation-list row is wrapped in its own bordered card (not everything needs a container, and the rows carry no preview text to differentiate them), and the `LOCAL · GEMMA-3-4B-IT-Q4_K_M` metadata line repeats in uppercase under every single bubble — provenance is a feature here, but it currently shouts.

`MarkdownBody`'s blockquote uses `borderLeftWidth: 2` (`src/components/MarkdownBody.tsx:60`). That is a traditional typographic convention for quotations rather than a decorative accent stripe on a card or callout, so it is not treated as a violation — noted only so the distinction is on record. `ToolChip`'s source list uses a 1px hairline (`src/components/ToolChip.tsx:70`), which is fine.

---

## Executive Summary

The component layer is better engineered than the score suggests. `Button` and `IconButton` compute `hitSlop` against a `TOUCH_TARGET = 44` constant so they mathematically cannot ship an undersized target; `IconButton` makes `accessibilityLabel` a required typed prop; `Button` keeps its semantic label as the accessible name while swapping in a spinner and sets `accessibilityState={{ busy }}`. Dark-mode parity is compile-time enforced (`darkColors: typeof lightColors`). The streaming path deliberately disables markdown per token. These are not accidents.

The score is dragged down by three systemic issues that each touch many files at once:

1. **One bad token poisons ten screens.** `fgSubtle` measures **3.87:1** on light `bg` and **4.12:1** on dark `bg`, falling to **3.34:1** on dark assistant bubbles — all below the 4.5:1 AA floor for the 11–13px sizes it's actually used at. `src/theme/colors.ts:7` asserts "All pairings hit WCAG AA 4.5:1," which is false. Timestamps, section labels, tool-result URLs, placeholders, tab labels and every bubble's metadata line are affected.
2. **The app's central interaction is invisible to screen readers.** `accessibilityLiveRegion` and `AccessibilityInfo.announceForAccessibility` appear nowhere in the codebase. A blind user sends a message and receives no signal that a reply started, streamed, or finished.
3. **Fixed `lineHeight` defeats OS font scaling.** Every variant in `typography.ts` pairs a scalable `fontSize` with an absolute numeric `lineHeight`. React Native scales the former and not the latter, so at large accessibility text sizes glyphs outgrow their line boxes throughout the app.

Plus one hot-path performance bug: `scrollToEnd({ animated: true })` is keyed on the streaming *string*, so it re-fires 20–30× per second for the length of every reply.

**Recommended next steps:** fix the token and the announcements first (both small, both high-leverage), then the scroll throttle, then font scaling and touch targets.

---

## Detailed Findings

### P0 — Blocking

**[P0-1] No status announcements during streaming**
`app/chat/[id].tsx:127-152` · `src/ui/TypingDots.tsx` · `src/components/ToolChip.tsx` · Accessibility · WCAG 4.1.3 (Status Messages)
The streaming bubble, typing indicator, and tool-activity chip all mutate dynamically with no live region and no announcement. Screen-reader users get no feedback during the app's primary loop — send, wait, receive.
**Fix:** wrap the list footer in `<View accessibilityLiveRegion="polite">` for Android and call `AccessibilityInfo.announceForAccessibility()` on stream completion and on tool-search start/finish for cross-platform coverage.
**Command:** `/harden`

**[P0-2] `TypingDots` is not an accessibility element**
`src/ui/TypingDots.tsx:48-51` · Accessibility
It sets `accessibilityLabel` on a plain `View` without `accessible`. In React Native a label alone does not make a view focusable or announced, so the indicator is inert to TalkBack and VoiceOver. Same root cause as P0-1 and fixed alongside it.
**Fix:** add `accessible` to the wrapping `View`.
**Command:** `/harden`

**[P0-3] `scrollToEnd` fires on every streamed token**
`app/chat/[id].tsx:67-69` · Performance
```js
useEffect(() => { listRef.current?.scrollToEnd({ animated: true }); },
          [messages.length, streaming]);
```
`streaming` is the accumulated reply string, so the effect's dependency changes with every token. At 20–30 tokens/sec that starts and interrupts an animated native scroll 20–30 times a second for the whole reply, competing with token rendering for UI-thread time. React Compiler cannot help — it's an imperative ref call. It also force-scrolls even when the user has deliberately scrolled up to re-read something.
**Fix:** depend on an `isStreaming` boolean instead of the string, throttle intermediate nudges to ~200 ms with `animated: false`, and gate auto-scroll on the user already being near the bottom.
**Command:** `/optimize`

### P1 — Major

**[P1-1] `fgSubtle` fails WCAG AA everywhere it is used** — *systemic*
`src/theme/colors.ts:20,56` and ~11 call sites · Accessibility + Theming · WCAG 1.4.3

| Pairing | Light | Dark |
|---|---|---|
| on `bg` | 3.87:1 | 4.12:1 |
| on `surface` | 4.11:1 | 3.77:1 |
| on `surface2` / `bubbleAssistant` | 3.54:1 | 3.34:1 |

Call sites: `app/(tabs)/index.tsx:101` (timestamps) · `library.tsx:162,166,169` (status/date) · `settings.tsx:56,161` (section labels) · `(tabs)/_layout.tsx:14` (inactive tab labels, 11px) · `MessageBubble.tsx:120,129` (route/model, "Sources") · `ToolChip.tsx:89` (result URLs) · `Input.tsx:29` and `Composer.tsx:53` (placeholders).
**Fix:** darken to roughly `#6E6558` (light) and lighten to `#8A8175` (dark), or promote these call sites to `fgMuted`, which already passes at 5.2–7.6:1 everywhere. Correct the false claim in the file's header comment either way.
**Command:** `/colorize`

**[P1-2] Sign-out label fails contrast in dark mode**
`src/ui/Button.tsx:35` → `app/(tabs)/settings.tsx:150` · Accessibility · WCAG 1.4.3
`dangerFg #F2EEE3` on `danger #D9504D` = **3.48:1** in dark mode for a 16px label.
**Fix:** darken dark-mode `danger`, or set the label to a color clearing 4.5:1 against it.
**Command:** `/colorize`

**[P1-3] Fixed `lineHeight` blocks OS font scaling** — *systemic*
`src/theme/typography.ts` (every variant) · Responsive · WCAG 1.4.4
`body: 16/24`, `meta: 13/18`, `micro: 11/14` — RN scales `fontSize` with the OS setting but leaves numeric `lineHeight` fixed. At 200% text size glyphs overflow their line boxes: clipped ascenders and overlapping lines in bubbles, list rows, and tab labels.
**Fix:** express line height as a multiplier applied at render, or use `PixelRatio.getFontScale()` to scale the numeric values.
**Command:** `/adapt`

**[P1-4] Source citation links are 18dp tall**
`src/components/MessageBubble.tsx:133-144` · Responsive/A11y · WCAG 2.5.8
The `Pressable` wraps a `meta` line with no padding and no `hitSlop`, giving an 18dp hit area — under even the 24dp AA minimum, and 26dp under the 44dp bar this codebase enforces elsewhere.
**Fix:** `hitSlop={8}` or vertical padding.
**Command:** `/adapt`

**[P1-5] `ToolChip` announces a static label regardless of state**
`src/components/ToolChip.tsx:43` · Accessibility
Always announces `Web search: {query}` while the visible label moves through running → done (with count and domains) → error → interrupted. Screen-reader users cannot tell whether a search succeeded.
**Fix:** `accessibilityLabel={label}` — the computed string already exists on line 29.
**Command:** `/harden`

**[P1-6] Auth errors are never announced**
`app/(auth)/sign-in.tsx`, `sign-up.tsx`, `src/ui/Input.tsx:54-58` · Accessibility · WCAG 3.3.1, 4.1.3
Failure renders a plain `Text` with no live region, no focus move, and no `accessibilityState={{ invalid }}` on the input. A screen-reader user submitting bad credentials hears nothing.
**Fix:** announce the error and mark the field invalid.
**Command:** `/harden`

**[P1-7] Three sequential network round-trips before generation starts**
`src/llm/chat.ts:34-79` · Performance
`supabase.auth.getUser()` (a network revalidation, unlike the local `getSession()`) → insert user message → `Promise.all(profile fetch, fs stat)`, all awaited before `provider.chat()`. At mobile latencies that is roughly **300–750 ms added to every message** before the first token. `cloud_consent` is refetched from Postgres on every send despite already living in `settings.tsx` state.
**Fix:** use `getSession()` (already what `cloud.ts:27` relies on) and hoist `cloud_consent` into the auth/settings store, read synchronously.
**Command:** `/optimize`

**[P1-8] Conversation list refetches wholesale on every message**
`src/store/conversations.ts:56-71` · Performance
The realtime handler calls `get().load()` on any `conversations` change. Every turn writes `updated_at`, so the app's own write echoes back and triggers a full `SELECT *` plus a whole-array replacement — re-rendering every row in a list the user isn't even looking at.
**Fix:** merge the payload row in place; reserve full refetch for reconnect.
**Command:** `/optimize`

**[P1-9] Five unused dependencies, two of them large native modules**
`package.json` · Performance
`whisper.rn`, `@op-engineering/op-sqlite`, `react-native-mmkv`, `nativewind`, `tailwindcss` — none imported anywhere in `app/` or `src/` (no `className` usage, no `metro.config.js` for NativeWind). The two native libraries still autolink and register at launch, inflating the APK. Note `whisper.rn` and `op-sqlite` were installed deliberately ahead of v2.2 voice and v2.3 offline RAG — keep them if those ship soon, but `nativewind`, `tailwindcss`, and `mmkv` have no planned use.
**Fix:** drop the three unused ones now; decide on the two staged natives when v2.2 starts.
**Command:** `/optimize`

### P2 — Minor

Grouped where a single change addresses several.

**Touch targets under the 44dp bar** (`/adapt`) — `ToolChip` pill is 36dp (`ToolChip.tsx:41-57`: 8+8 padding + 20 content) and expanded result rows are 40dp (`:77-93`); the cloud-consent `Switch` (`settings.tsx:78-84`) has no wrapper padding. All clear the 24dp AA floor but miss the platform guideline the shared primitives already enforce.

**Large-text layout breakage** (`/adapt`) — tab bar is a fixed 84/64dp with an unbounded 11px label (`(tabs)/_layout.tsx:15-24`); the 26×26 avatar badge holds scalable `micro` text (`MessageBubble.tsx:71-87`, decorative so `maxFontSizeMultiplier={1}` is the fix); `Composer`'s `maxHeight: 140` gets cramped early at large scale.

**Missing heading semantics** (`/harden`) — no `accessibilityRole="header"` on `index.tsx:57`, `library.tsx:113`, `settings.tsx:45`, or the `Section` component, so heading navigation yields nothing on three screens. WCAG 1.3.1.

**Auth screens cannot scroll** (`/harden`) — `sign-in.tsx`/`sign-up.tsx` put content in a `KeyboardAvoidingView > View` with no `ScrollView`. On a 360×640dp phone with the keyboard open and an error showing, the submit button can become unreachable.

**Stale onboarding copy** (`/clarify`) — `app/chat/[id].tsx:121` still reads "Type below. Short asks stay on-device." Routing became cloud-first in v1.1.0, so this is now false and it is the first sentence a new user reads.

**Provenance line is noisy** (`/distill` or `/clarify`) — `LOCAL · GEMMA-3-4B-IT-Q4_K_M` in uppercase under every bubble. Transparency is a stated principle; the current treatment repeats the same string on every turn. Consider showing it once per run of same-route messages, or on tap.

**Every list row is a card** (`/layout`) — chat list and library wrap each row in a bordered `Surface` with no preview text, so rows are visually identical and the containers add weight without adding information.

**Android keyboard tracking is incomplete** (`/adapt`) — `app/chat/[id].tsx:46-59` listens only to `keyboardDidShow`/`Hide`, not `keyboardDidChangeFrame`, so switching to an emoji keyboard leaves `kbHeight` stale. `endCoordinates.height` may also double-count the bottom inset that `SafeAreaView` reserves separately on 3-button-nav devices — needs on-device confirmation. Cleanup itself is correct; no leak.

**No tablet or landscape treatment** (`/adapt`) — zero `useWindowDimensions`/`Dimensions` usage anywhere, while `app.json` sets `ios.supportsTablet: true` alongside `orientation: "portrait"`. On iPad the 82%-wide bubbles become 700–850dp — well past comfortable line length. Either drop tablet support or add a max content width.

**`ToolChip` query is untruncated** (`/adapt`) — `ToolChip.tsx:29-35`, an arbitrary model-generated string in an `alignSelf: 'flex-start'` pill with no `numberOfLines`, so a long query wraps and breaks the pill shape.

**`renderItem` memoization is unverified** (`/optimize`) — `app/chat/[id].tsx:96-106` inlines `renderItem`; `FlatList` cells are `PureComponent`, so an unstable identity would re-render every visible bubble per token. React Compiler currently prevents that, but `eslint-plugin-react-compiler` isn't installed, so a future refactor could silently reintroduce it with no CI signal.

**Filesystem stat on every send** (`/optimize`) — `isModelDownloaded()` (`chat.ts:78`) runs `getInfoAsync` unconditionally per message; cache it and invalidate on download or delete.

### P3 — Polish

Dead Expo boilerplate (`components/hello-wave.tsx`, `external-link.tsx`, `parallax-scroll-view.tsx`, `themed-text.tsx`, `themed-view.tsx`, `constants/theme.ts`, `hooks/*` — note `haptic-tab.tsx` and `ui/icon-symbol.tsx` *are* in use) · six palette tokens defined but never consumed (`dangerSoft`, `bubbleAccent`, `bubbleAccentFg`, `warning`, `borderStrong`, `fgDisabled` — disabled states use raw `opacity` instead of the last one) · empty `StyleSheet.create({})` at `Input.tsx:64` · `'Geist_500Medium'` hard-coded at `app/_layout.tsx:90` and `(tabs)/_layout.tsx:22` instead of the `fontFamily` token · `display` variant re-overridden inline in four places (should be a `displaySm` token) · the `s['5'] + 26 + s['2']` gutter repeated four times with `26` duplicated twice more · no `AbortSignal` passed on navigate-away so leaving mid-stream wastes local compute (the plumbing already exists at `types.ts:50`) · `danger` on `surface` at 4.42:1 in dark mode (`library.tsx:162`, marginal) · missing `textContentType` on both password fields.

---

## Patterns & Systemic Issues

1. **A design token asserted to be accessible, and never measured.** One token, eleven call sites, both themes. The comment claiming AA compliance made it invisible. Worth adding a contrast check to the token file itself — a small script that fails CI on any documented pairing under 4.5:1 would have caught this at authorship.
2. **Text scales, containers don't.** Fixed `lineHeight`, fixed tab-bar height, fixed avatar size, fixed composer cap. `allowFontScaling` is correctly never disabled, so text genuinely grows — into boxes that don't.
3. **Screen-reader support stops at the component boundary.** Primitives are meticulous; screen-level composition has no heading structure, no live regions, no error announcements. The gap is exactly where components can't help themselves.
4. **Per-message work that should be per-session.** Auth revalidation, consent fetch, filesystem stat — three of them, all on the hottest user action.
5. **Duplicated derived values.** Avatar gutter math, font-family strings, display type overrides — each a small bypass of the single source of truth the token system exists to provide.

---

## Positive Findings — keep doing these

- **`Button` and `IconButton` compute `hitSlop` from a `TOUCH_TARGET = 44` constant**, so every use is compliant by construction rather than by review. `IconButton` makes `accessibilityLabel` a required typed prop — a guardrail, not a convention.
- **Zero hard-coded colors outside `colors.ts`** across the entire tree, verified by grep. Dark parity is compile-time enforced via `darkColors: typeof lightColors`.
- **Depth is borders and tints only** — no shadows anywhere in the codebase. A committed, coherent, non-default choice.
- **The streaming path is deliberately engineered**: markdown disabled per token with an explanatory comment, streaming bubble isolated in `ListFooterComponent`, entrance animation capped to the last three items, `TypingDots` animating opacity on the UI thread via Reanimated worklets.
- **`getItemLayout` correctly omitted** for genuinely variable-height markdown bubbles — forcing a constant there would misalign scroll offsets. Omission is the right call, not a gap.
- **`EMPTY_MSGS` module constant** as the zustand selector fallback avoids the new-array-every-call footgun; store action identities are stable, so effect deps don't resubscribe.
- **`Button`'s loading state** keeps the semantic label as the accessible name while swapping the visual for a spinner, and sets `accessibilityState={{ busy }}`.
- **Splash, status bar, and navigation theme** are all correctly wired to the color scheme, with both light and dark splash assets present and matching the palette exactly.
- **`llama.rn` is dynamically imported** inside `getCtx()`, keeping the native binding out of the bundle entry path.

---

## Recommended Actions

1. **[P0/P1] `/harden`** — live region and completion announcements for streaming, `accessible` on `TypingDots`, state-aware `ToolChip` label, auth error announcement plus `invalid` state, heading roles on three screens, scroll fallback on auth screens.
2. **[P0/P1] `/optimize`** — throttle and de-string the auto-scroll, `getSession()` instead of `getUser()`, hoist `cloud_consent`, in-place conversation merge, cache the model stat, drop the three genuinely unused deps, add `eslint-plugin-react-compiler`.
3. **[P1] `/colorize`** — fix `fgSubtle` for AA in both themes, fix dark-mode `danger` contrast, correct the false claim in the token file header.
4. **[P1/P2] `/adapt`** — scalable line heights, the three sub-44dp targets, tab bar and avatar at large font scale, `ToolChip` truncation, `keyboardDidChangeFrame`, tablet max content width or drop `supportsTablet`.
5. **[P2] `/clarify`** — replace the now-false "Short asks stay on-device" empty state; decide how often provenance metadata needs to repeat.
6. **[P2/P3] `/typeset`** — add the missing `displaySm` token, route the two hard-coded font-family strings through `typography.ts`.
7. **[P2] `/layout`** — reconsider card-per-row in the chat and library lists; add preview text or drop the containers.
8. **[P3] `/polish`** — final pass: dead boilerplate, unused tokens, magic-number extraction, `AbortSignal` on unmount.

# YouTube AI Thumbnail Stamp

A [Violentmonkey](https://violentmonkey.github.io/) userscript. On YouTube list pages it stamps a large red **AI** across the thumbnail when YouTube has labeled that video as made with AI.

The script does not hide videos and does not guess. A video with no YouTube label stays unmarked.

Current script version: **1.0.0**. The `@version` header in `yt-ai-stamp.user.js` is the source of truth.

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Firefox, Edge, or Safari).
2. Open Violentmonkey → **+** → **Install from URL** and paste:

   `https://raw.githubusercontent.com/shuriken48/yt-ai-filter/refs/heads/main/yt-ai-stamp.user.js`

   Or create a new script, replace the editor contents with `yt-ai-stamp.user.js`, and save.
3. Reload any open YouTube tab.

The header namespace is `yt-ai-filter` and the author is `shuriken48`. `@homepageURL` is the GitHub repo and `@supportURL` is its issues list. `@downloadURL` and `@updateURL` both point at that raw file on `main`. Violentmonkey offers an update only when `@version` in the file is higher than the installed copy. Until then, paste the new file over the installed script and save.

It matches `https://www.youtube.com/*` and `https://youtube.com/*`. Embeds (`/embed/`) are excluded, and `@noframes` keeps it out of frames. `m.youtube.com` and YouTube Music are not matched.

## What it does

YouTube shows an **AI** badge under the title (accessibility label `AI: Content was made with AI`) and a **Made with AI** row in the description (“How this was made”). Those marks are not drawn on Home, Search, Subscriptions, channel grids, or the watch-page sidebar.

- The script scans `yt-thumbnail-view-model`, `ytd-thumbnail`, and the player end-screen stills (`a.ytp-videowall-still`, `a.ytp-modern-videowall-still`).
- It reads the video id from `/watch?v=` or `/shorts/`. Playlist and mix tiles are skipped.
- A thumbnail within about 800px of the viewport is looked up with `POST /youtubei/v1/next`. The request uses a field mask so the response is the title badge and the “How this was made” header, not the full watch payload.
- A title badge labeled `AI`, or a header that says “Made with AI”, gets the stamp. An auto-dubbed row in that same section does not.
- The stamp is red **AI** text, rotated, sized to the thumbnail (about 36% of its width, between 28px and 120px). Clicks pass through it.
- On an open watch page, a badge already in the title metadata is cached without a request.
- Lookups are anonymous (`GM_xmlhttpRequest` with `anonymous: true`) and go only to YouTube. Verdicts are stored in Violentmonkey under `yt-ai-v1:<videoId>`.

The stamp is not instant. Cards are checked as they come near the viewport, four lookups at a time. A card you have already checked is stamped on the next scan. A fresh homepage can sit unmarked for a short time, then fill in.

## Configuration

There is no settings UI. Constants are at the top of `yt-ai-stamp.user.js`. Save the script in Violentmonkey and reload YouTube after changing them.

| Constant | Default | Meaning |
| --- | --- | --- |
| `DEBUG` | `false` | Log lookups with the prefix `[yt-ai-stamp]` |
| `MAX_PARALLEL` | `4` | Lookups in flight at once |
| `AI_TTL_MS` | 14 days | How long a labeled verdict is kept |
| `CLEAN_TTL_MS` | 3 days | How long an unlabeled verdict is kept |
| `ERROR_BACKOFF_MS` | 60 seconds | Wait after a failed lookup before retrying that video |
| `RATE_LIMIT_PAUSE_MS` | 30 seconds | Pause the queue after HTTP 429 |
| `SCAN_WAIT_MS` | 200 ms | Minimum gap between DOM scans |
| `PRUNE_EVERY_MS` | 24 hours | How often expired cache keys are deleted |
| `FALLBACK_CLIENT_VERSION` | `2.20261222.00.00` | Innertube client version if the page has none |

The live client version is read from `INNERTUBE_CLIENT_VERSION` in the page when that string is present. Lookups send `hl: en` and `gl: US` so the label text comes back in English.

Grants: `GM_xmlhttpRequest`, `GM_getValue`, `GM_setValue`, `GM_deleteValue`, `GM_listValues`, `GM_addStyle`. `@connect` allows `www.youtube.com` and `youtube.com`.

## Known limits

- Only YouTube’s own label counts. A video the creator did not disclose, and that YouTube did not label, is not stamped.
- An unlabeled result stays cached for 3 days, so a label added later can take that long to show up. A labeled result stays cached for 14 days.
- YouTube’s hover preview plays on top of the stamp.
- The scan depends on the thumbnail tags above. If YouTube renames them, stamps stop until the selectors are updated.
- A failed lookup is not cached as “not AI”. It is retried after the error backoff.

## Files

- `yt-ai-stamp.user.js` — the userscript (only runtime file)

## License

MIT. See [LICENSE](LICENSE).

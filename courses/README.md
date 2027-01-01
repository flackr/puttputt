# Built-in Courses & Clubhouse JSON

All built-in courses and the 3D Clubhouse are standard `.puttputt.json` files that can be imported directly into the in-game **Course Designer**, edited visually, and exported back here.

## Directory Layout

- `courses/clubhouse.puttputt.json` — The 3D Clubhouse & Practice Putting Green loaded on startup.
- `courses/official/` — **Official** built-in courses (e.g., `coastal-breeze.puttputt.json`), discovered automatically and listed under the **Official** category.
- `courses/featured/` — **Featured** community/guest courses, discovered automatically and listed under the **Featured** category.
- Local player creations saved in the browser appear under the **Custom** category.

## Adding or Editing a Course

1. To edit an existing built-in course or the Clubhouse, open **Course Designer** → **Import JSON** and choose the file from `courses/`.
2. Make your edits, check the Designer's **Quality Check** and **🧠 Analyze** panel, click **Export JSON** (saves `<name>.puttputt.json`), and save the file into:
   - `courses/official/` for an Official course,
   - `courses/featured/` for a Featured course, or
   - `courses/clubhouse.puttputt.json` to update the Clubhouse.
3. Evaluate & visually verify your course from the CLI:
   - **Analyze routes, par, risk/reward & accessibility:** `npm run analyze -- courses/official/<file>.puttputt.json` (add `--hole <1..N>` or `--preset deep` for individual holes).
   - **Inspect rendered angles:** `npm run render -- courses/official/<file>.puttputt.json --hole 1 --out /tmp/hole1.png` (supports `--pos`, `--target`, `--yaw`, `--pitch`).
   - **Update catalog screenshots:** `npm run screenshots` (renders changed courses' `featuredHoleIndex` / `featuredView` into `public/course-screenshots/` and updates `manifest.json`; pass `-- --force` to regenerate all).
4. Run `npm test && npm run build` (or push to `main` for GitHub Pages deploy):
   - `scripts/generate-builtin-courses.mjs` automatically discovers `clubhouse.puttputt.json` plus all `*.json` files in `courses/official/` and `courses/featured/` (sorted alphabetically within each category).
   - `npm test` validates every JSON schema and compiles every hole to catch geometry issues before deploy, and `npm run build` runs `npm run verify-screenshots`.
   - Courses appear automatically in Solo Play, Multiplayer room selection, and the 3D VR Clubhouse Board with zero TypeScript edits!

See [docs/COURSE_FORMAT.md](../docs/COURSE_FORMAT.md) for the complete schema reference, screenshot/analysis CLI flags, and course design guidelines (risk/reward routing, subtle slopes, non-walkable moving hazards, and standing VR reachability).

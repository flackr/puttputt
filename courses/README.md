# Featured Built-in Courses

Drop any exported `.puttputt.json` (or `.json`) course file from the in-game **Course Designer** into this folder to automatically include it in the built-in course catalog.

## How it works

1. Build your course in the **Course Designer** and click **Export JSON** (saves `<course-name>.puttputt.json`).
2. Copy the JSON file into this `courses/` folder (make sure its `"id"` is unique).
3. Run `npm test && npm run build` (or push to `main` for GitHub Pages deploy):
   - `scripts/generate-builtin-courses.mjs` automatically discovers all `*.json` files here in alphabetical order.
   - `npm test` validates the JSON schema and compiles every hole to catch geometry errors before deploy.
   - The course automatically appears in Solo play, Multiplayer room creation, and the 3D VR Clubhouse Board — with zero TypeScript edits needed!
